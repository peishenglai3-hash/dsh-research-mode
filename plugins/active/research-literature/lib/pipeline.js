// The pipeline: discover → verify → resolve → download → validate → ingest.
//
// One function runs one work end to end and returns a fully populated result object: every
// step with its own elapsed time, every channel attempt, the exact URL downloaded, the
// sha256 of the stored bytes, and — when it stops — the concrete reason. Nothing is
// retried indefinitely, nothing is upgraded to a better-sounding status than the evidence
// supports, and a failure never becomes an exception: a caller that runs 5 works must get
// 5 results even when 2 of them die.
import { getJson, getText, httpGet, withRetry } from './http.js'
import { arxivById, crossrefByDoi, mergeDiscovery, osfByPreprintId, pickBest, rankScore, readLandingPage, resolveDoiHandle, searchArxiv, searchCrossref, searchCrossrefTitle, searchOpenAlex, searchOpenAlexTitle, searchOsf, openAlexByDoi } from './sources.js'
import { buildFulltextTargets, describeChain, planFulltext, probeDoiLanding } from './fulltext.js'
import { verifyFile, verifyMetadata } from './verify.js'
import { appendEvent, commitRecord, findDuplicate, openStore, recordIdFor } from './store.js'
import { contentHashOf, identityBundle } from './identity.js'
import { readFile } from 'node:fs/promises'
import { errorBrief, normalizeArxivId, normalizeDoi, normalizeTitle } from './text.js'
import { parseQuery, rankForQuery } from './relevance.js'
import { detectQueryIntent } from './titlemode.js'

export const STATES = Object.freeze([
  'FOUND',
  'METADATA_VERIFIED',
  'FULLTEXT_AVAILABLE',
  'DOWNLOADED',
  'FILE_VERIFIED',
  'INGESTED',
  'RESTRICTED',
  'FAILED',
])

/**
 * Legal transitions. Kept as data so a test can assert that no code path skips a state and
 * so the semantics are reviewable in one place instead of scattered through branches.
 */
export const TRANSITIONS = Object.freeze({
  // A direct PDF URL has no metadata to verify, so it may skip straight to full-text
  // resolution; the file check afterwards is then the only evidence there is.
  FOUND: ['METADATA_VERIFIED', 'FULLTEXT_AVAILABLE', 'RESTRICTED', 'FAILED'],
  // METADATA_VERIFIED → INGESTED is legal for exactly one reason: a dedupe hit against a
  // record that is already committed. No new payload is written, nothing is downloaded,
  // and the result carries `dedupe.reusedRecordId` so the shortcut is visible.
  METADATA_VERIFIED: ['FULLTEXT_AVAILABLE', 'INGESTED', 'RESTRICTED', 'FAILED'],
  FULLTEXT_AVAILABLE: ['DOWNLOADED', 'RESTRICTED', 'FAILED'],
  DOWNLOADED: ['FILE_VERIFIED', 'FAILED'],
  FILE_VERIFIED: ['INGESTED', 'FAILED'],
  INGESTED: [],
  RESTRICTED: [],
  FAILED: [],
})

export class TransitionError extends Error {
  constructor(from, to) {
    super(`illegal literature state transition ${from} → ${to}`)
    this.name = 'TransitionError'
    this.from = from
    this.to = to
  }
}

export function defaultDeps(overrides = {}) {
  return {
    httpGet,
    getJson,
    getText,
    crossrefByDoi,
    resolveDoiHandle,
    ...overrides,
  }
}

function now() {
  return Date.now()
}

function step(list, name, startedAt, payload) {
  list.push({ step: name, elapsedMs: now() - startedAt, ...payload })
}

function attemptSummary(attempts) {
  return (attempts ?? []).map((entry) => ({ attempt: entry.attempt, ok: entry.ok, elapsedMs: entry.elapsedMs, kind: entry.error?.kind ?? null, status: entry.error?.status ?? null, message: entry.error?.message ?? null }))
}

/**
 * Run discovery for one lookup.
 *
 * `lookup` is exactly one of:
 *   { query }        free text, all keyword channels
 *   { doi }          registration-agency-first lookup
 *   { arxivId }      arXiv record by id (via search on the id, which arXiv resolves)
 *   { osfId }        SocArXiv preprint by id
 *   { url }          a landing page the reader already has
 *   { pdfUrl }       a direct PDF URL with no metadata (diagnostic / negative-test path)
 */
export async function discover(lookup, deps, options = {}) {
  const steps = []
  const channels = []
  const startedAt = now()
  const email = options.mailto ?? ''
  const limit = Math.min(25, Math.max(1, options.limit ?? 8))
  const log = (entry) => {
    channels.push(entry)
  }

  if (lookup.doi) {
    const doi = normalizeDoi(lookup.doi)
    if (!doi) {
      step(steps, 'discover', startedAt, { status: 'FAILED', detail: `not a DOI: ${lookup.doi}` })
      return { candidates: [], channels, steps, error: { reason: 'invalid_doi', detail: `"${lookup.doi}" is not a syntactically valid DOI` } }
    }
    const [handle, openalex, crossref] = await Promise.all([
      resolveDoiHandle(doi, deps),
      openAlexByDoi(doi, deps),
      crossrefByDoi(doi, deps),
    ])
    log({ channel: 'doi', ok: Boolean(handle.ok), notFound: Boolean(handle.notFound), elapsedMs: handle.elapsedMs, attempts: attemptSummary(handle.attempts), count: handle.urls?.length ?? 0, error: handle.error ?? null, urls: handle.urls ?? [] })
    log({ channel: 'openalex', ok: Boolean(openalex.ok), elapsedMs: openalex.elapsedMs, attempts: attemptSummary(openalex.attempts), count: openalex.candidates?.length ?? 0, error: openalex.error ?? null })
    log({ channel: 'crossref', ok: Boolean(crossref.ok), elapsedMs: crossref.elapsedMs, attempts: attemptSummary(crossref.attempts), count: crossref.candidates?.length ?? 0, error: crossref.error ?? null })
    if (handle.notFound && !(openalex.candidates?.length) && !(crossref.candidates?.length)) {
      step(steps, 'discover', startedAt, { status: 'FAILED', detail: `DOI ${doi} is not registered at doi.org and no metadata index knows it` })
      return { candidates: [], channels, steps, error: { reason: 'doi_not_found', detail: `doi.org reports no handle for ${doi}` } }
    }
    const candidates = mergeDiscovery([{ candidates: openalex.candidates ?? [] }, { candidates: crossref.candidates ?? [] }])
    if (candidates.length === 0) {
      step(steps, 'discover', startedAt, { status: 'FAILED', detail: 'DOI resolves but no channel returned metadata' })
      return { candidates, channels, steps, error: { reason: 'no_metadata', detail: `no metadata for ${doi}` } }
    }
    step(steps, 'discover', startedAt, { status: 'FOUND', detail: `${candidates.length} candidate(s) for DOI ${doi}` })
    return { candidates, channels, steps, error: null, doiHandle: { ok: handle.ok, notFound: handle.notFound, urls: handle.urls ?? [] } }
  }

  if (lookup.arxivId) {
    const id = normalizeArxivId(lookup.arxivId)
    if (!id) {
      step(steps, 'discover', startedAt, { status: 'FAILED', detail: `not an arXiv id: ${lookup.arxivId}` })
      return { candidates: [], channels, steps, error: { reason: 'invalid_arxiv_id', detail: `"${lookup.arxivId}" is not an arXiv identifier` } }
    }
    const result = await arxivById(id, deps)
    log({ channel: 'arxiv', ok: result.ok, elapsedMs: result.elapsedMs, attempts: attemptSummary(result.attempts), count: result.count, error: result.error })
    if (!result.ok) {
      step(steps, 'discover', startedAt, { status: 'FAILED', detail: `arXiv API failed: ${result.error?.kind ?? 'unknown'}` })
      return { candidates: [], channels, steps, error: { reason: 'arxiv_unavailable', detail: result.error?.message ?? 'arXiv API failed' } }
    }
    const candidates = mergeDiscovery([result])
    step(steps, 'discover', startedAt, { status: candidates.length ? 'FOUND' : 'FAILED', detail: `${candidates.length} candidate(s) for arXiv:${id}` })
    return { candidates, channels, steps, error: candidates.length ? null : { reason: 'no_metadata', detail: `arXiv returned no entry for ${id}` } }
  }

  if (lookup.osfId) {
    const result = await osfByPreprintId(lookup.osfId, deps)
    log({ channel: 'socarxiv', ok: result.ok, elapsedMs: result.elapsedMs, attempts: attemptSummary(result.attempts), count: result.candidates?.length ?? 0, error: result.error })
    const candidates = mergeDiscovery([{ candidates: result.candidates ?? [] }])
    step(steps, 'discover', startedAt, { status: candidates.length ? 'FOUND' : 'FAILED', detail: `${candidates.length} candidate(s) for OSF:${lookup.osfId}` })
    return { candidates, channels, steps, error: candidates.length ? null : { reason: 'no_metadata', detail: `OSF returned no preprint ${lookup.osfId}` } }
  }

  if (lookup.url) {
    const result = await readLandingPage({ url: lookup.url, deps })
    log({ channel: 'landing', ok: result.ok, elapsedMs: result.elapsedMs, attempts: attemptSummary(result.attempts), count: result.count, error: result.error, note: result.note ?? null })
    const candidates = mergeDiscovery([result])
    step(steps, 'discover', startedAt, { status: candidates.length ? 'FOUND' : 'FAILED', detail: result.ok ? `${candidates.length} candidate(s) from landing page` : `landing page failed: ${result.error?.kind ?? 'unknown'}` })
    if (!result.ok) return { candidates: [], channels, steps, error: { reason: 'landing_unavailable', detail: result.error?.message ?? 'landing page failed' } }
    return { candidates, channels, steps, error: candidates.length ? null : { reason: 'no_metadata_on_page', detail: 'the page published no citation_* metadata' } }
  }

  if (lookup.pdfUrl) {
    const candidate = {
      title: lookup.title ?? null,
      authors: [],
      year: null,
      venue: null,
      doi: null,
      arxivId: null,
      osfId: null,
      stableId: null,
      landingUrl: null,
      pdfUrl: lookup.pdfUrl,
      isOa: null,
      oaStatus: 'unknown',
      versionType: 'unknown',
      channels: ['direct-url'],
    }
    step(steps, 'discover', startedAt, { status: 'FOUND', detail: 'direct PDF URL supplied; no metadata lookup performed' })
    return { candidates: [candidate], channels, steps, error: null, direct: true }
  }

  const query = String(lookup.query ?? '').trim()
  if (query === '') {
    step(steps, 'discover', startedAt, { status: 'FAILED', detail: 'empty query' })
    return { candidates: [], channels, steps, error: { reason: 'empty_query', detail: 'no query, DOI, arXiv id, OSF id or URL supplied' } }
  }
  const intent = detectQueryIntent(query)
  const policy = options.policy ?? null
  // A whole-title query gets the title fields as well. A subject query does not: asking
  // Crossref's title field for a list of keywords returns nothing useful and costs a request.
  const titleMode = intent.kind === 'whole_title' && options.titleChannels !== false
  const [openalex, arxiv, crossref, socarxiv, crossrefTitle, openalexTitle] = await Promise.all([
    searchOpenAlex({ query, perPage: limit, getJson: deps.getJson, mailto: email }),
    searchArxiv({ query, maxResults: Math.min(limit, 10), deps }),
    searchCrossref({ query, rows: Math.min(limit, 10), deps }),
    searchOsf({ query, size: Math.min(limit, 10), deps }),
    titleMode ? searchCrossrefTitle({ query: intent.title ?? query, rows: Math.min(limit, 10), deps }) : null,
    titleMode ? searchOpenAlexTitle({ query: intent.title ?? query, perPage: Math.min(limit, 10), getJson: deps.getJson, mailto: email }) : null,
  ])
  for (const result of [openalex, arxiv, crossref, socarxiv, crossrefTitle, openalexTitle].filter(Boolean)) {
    log({
      channel: result.channel,
      ok: result.ok,
      elapsedMs: result.elapsedMs,
      attempts: attemptSummary(result.attempts),
      count: result.count ?? 0,
      error: result.error ?? null,
      url: result.url ?? null,
      note: result.note ?? null,
    })
  }
  // Crossref keyword search is a poor relevance engine but a useful corroborator; its rows
  // are included and ranked on their own fit, never promoted because they are downloadable.
  const merged = mergeDiscovery([openalex, arxiv, crossref, socarxiv, crossrefTitle, openalexTitle].filter(Boolean))
  // Ordering happens here and only here for a keyword search: by relevance to the query,
  // with availability carried alongside and reported but not scored.
  const ranking = rankForQuery(merged, parseQuery(query), { policy, intent })
  const candidates = orderByRanking(merged, ranking)
  const okChannels = channels.filter((entry) => entry.ok).length
  step(steps, 'discover', startedAt, {
    status: candidates.length ? 'FOUND' : 'FAILED',
    detail: `${candidates.length} candidate(s) from ${okChannels}/${channels.length} channels; ${ranking.measurable} relevance-measurable, ${ranking.notMeasurable} not lexically comparable`,
  })
  if (candidates.length === 0 && okChannels === 0) {
    return { candidates, channels, steps, ranking, error: { reason: 'all_channels_failed', detail: channels.map((entry) => `${entry.channel}:${entry.error?.kind ?? 'unknown'}`).join(', ') } }
  }
  return {
    candidates,
    channels,
    steps,
    ranking,
    intent: { kind: intent.kind, title: intent.title, confidence: intent.confidence, signals: intent.signals, reason: intent.reason },
    titleChannels: titleMode ? 'queried (crossref-title, openalex-title)' : 'not queried (subject search)',
    error: candidates.length ? null : { reason: 'no_candidates', detail: `every channel answered but none matched "${query}"` },
  }
}

/**
 * Apply a relevance ordering to a candidate array, in place of the merge order.
 *
 * Mutates nothing but the array order: every candidate keeps its position in the result,
 * including the ones with no declared full text and the ones whose relevance could not be
 * measured. Dropping either class is the failure this whole change exists to prevent.
 */
export function orderByRanking(candidates, ranking) {
  const position = new Map()
  for (const entry of ranking.ranked) position.set(entry.candidate, entry)
  for (const entry of ranking.notComparable) position.set(entry.candidate, entry)
  const ordered = [...candidates].sort((left, right) => {
    const a = position.get(left)
    const b = position.get(right)
    // Measured relevance first, ordered; unmeasurable afterwards, in their original order.
    const aMeasured = a?.relevance !== null && a?.relevance !== undefined
    const bMeasured = b?.relevance !== null && b?.relevance !== undefined
    if (aMeasured && bMeasured) return b.relevance - a.relevance
    if (aMeasured) return -1
    if (bMeasured) return 1
    return 0
  })
  return ordered.map((candidate) => {
    const entry = position.get(candidate)
    candidate.relevance = entry?.relevance ?? null
    candidate.relevanceRank = entry?.rank ?? null
    candidate.relevanceDimensions = entry ? Object.fromEntries(Object.entries(entry.dimensions).map(([name, dimension]) => [name, dimension?.score ?? null])) : null
    candidate.relevanceReasons = entry?.reasons ?? []
    candidate.availability = entry?.availability ?? null
    candidate.comparability = entry?.comparability ?? null
    candidate.relevanceUncertainty = entry?.uncertainty ?? null
    candidate.componentKind = entry?.dimensions?.component?.classification?.kind ?? null
    return candidate
  })
}

function emptyResult(request) {
  return {
    runId: null,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    elapsedMs: 0,
    request,
    status: 'FAILED',
    reason: null,
    detail: null,
    identity: null,
    steps: [],
    channels: [],
    candidate: null,
    candidateCount: 0,
    pickedBy: null,
    ranking: null,
    dedupe: null,
    fulltext: null,
    download: null,
    verification: null,
    metadata: null,
    record: null,
    variantsSeen: [],
  }
}

/**
 * Run one work through the whole pipeline.
 *
 * options:
 *   storeRoot   — where to ingest. Omit to stop after FILE_VERIFIED (a dry run that still
 *                 downloads and validates, but writes no store).
 *   skipIngest  — download and verify, do not ingest.
 *   mailto      — polite-pool contact for OpenAlex
 *   limit       — candidates per channel
 *   maxDownloadAttempts — how many target URLs to try (default 3)
 *   deps        — transport injection for tests
 */
export async function runOne(request, options = {}) {
  const deps = defaultDeps(options.deps ?? {})
  const result = emptyResult(request)
  const startedAt = now()
  const runId = `run-${new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}-${Math.random().toString(16).slice(2, 8)}`
  result.runId = runId
  let current = 'FOUND'
  let store = null

  const transition = (to) => {
    const allowed = TRANSITIONS[current] ?? []
    if (!allowed.includes(to)) throw new TransitionError(current, to)
    current = to
    result.status = to
    result.steps.push({ step: `state:${to}`, at: new Date().toISOString(), elapsedMs: now() - startedAt })
  }

  if (options.storeRoot) {
    store = await openStore(options.storeRoot)
    await appendEvent(store, { event: 'run_started', runId, request })
  }

  try {
    // --- 1. discover -------------------------------------------------------------
    // Local material (T4) is the one lookup with nothing to discover: the caller already has
    // the file. It still goes through verification, and its rights stay unknown.
    const discovery = request.localFile
      ? {
          direct: true,
          channels: [{ channel: 'local-file', ok: true, count: 1, elapsedMs: 0, attempts: [], error: null }],
          steps: [{ step: 'discover', status: 'FOUND', elapsedMs: 0, detail: `local material: ${request.localFile}` }],
          candidates: [{
            title: request.title ?? null,
            authors: request.authors ?? [],
            year: request.year ?? null,
            venue: null,
            doi: request.doi ?? null,
            arxivId: null,
            osfId: null,
            stableId: null,
            landingUrl: null,
            pdfUrl: null,
            localFilePath: request.localFile,
            isOa: null,
            oaStatus: 'unknown',
            versionType: 'unknown',
            license: request.license ?? null,
            channels: ['local-file'],
          }],
          error: null,
        }
      : await discover(request, deps, { mailto: options.mailto, limit: options.limit })
    result.steps.push(...discovery.steps)
    result.channels = discovery.channels
    result.candidateCount = discovery.candidates.length
    if (discovery.error) {
      current = 'FOUND'
      transition('FAILED')
      result.reason = discovery.error.reason
      result.detail = discovery.error.detail
      return finish(result, startedAt, store, runId)
    }
    result.status = 'FOUND'
    current = 'FOUND'

    // A keyword run chooses by relevance to what was asked. An identifier lookup has
    // nothing to be relevant to, so pickBest falls back to reachability and the result says
    // so in `pickedBy`.
    const candidate = pickBest(discovery.candidates, { query: request.query })
    result.pickedBy = candidate?.__pickedBy ?? null
    result.ranking = discovery.ranking
      ? { measurable: discovery.ranking.measurable, notMeasurable: discovery.ranking.notMeasurable, totalCandidates: discovery.ranking.totalCandidates, rankingUsed: discovery.ranking.rankingUsed, rankingIgnored: discovery.ranking.rankingIgnored }
      : null
    result.candidate = summarizeCandidate(candidate)
    result.variantsSeen = discovery.candidates
      .filter((entry) => entry !== candidate && entry.doi !== candidate?.doi)
      .slice(0, 5)
      .map(summarizeCandidate)
    if (!candidate) {
      transition('FAILED')
      result.reason = 'no_candidates'
      result.detail = 'discovery returned no usable candidate'
      return finish(result, startedAt, store, runId)
    }

    // --- 2. verify metadata ------------------------------------------------------
    const verifyStart = now()
    if (discovery.direct) {
      // Nothing to verify: the caller handed us a URL (or a local file) and no identity claims.
      // The file check downstream is the only evidence, and the record says exactly that.
      result.metadata = {
        status: 'SKIPPED',
        reason: request.localFile ? 'local_material_no_metadata' : 'direct_url_no_metadata',
        identity: { title: candidate.title ?? null, authors: candidate.authors ?? [], year: candidate.year ?? null, venue: candidate.venue ?? null, doi: candidate.doi ?? null, arxivId: candidate.arxivId ?? null, osfId: candidate.osfId ?? null, stableId: candidate.stableId ?? null, channels: candidate.channels ?? ['direct-url'], landingUrl: null, versionType: 'unknown', knowledgeStatus: 'unknown' },
        checks: [],
        warnings: [request.localFile ? 'no_metadata_for_local_material' : 'no_metadata_for_direct_url'],
        reasons: [],
        filledFrom: {},
      }
      result.identity = result.metadata.identity
      step(result.steps, 'verify_metadata', verifyStart, { status: 'SKIPPED', detail: request.localFile ? 'local material supplied: no identity claims to verify' : 'direct URL supplied: no identity claims to verify' })
    } else {
      const metadata = await verifyMetadata(candidate, deps)
      result.metadata = metadata
      result.identity = metadata.identity
      step(result.steps, 'verify_metadata', verifyStart, {
        status: metadata.status,
        detail: `${metadata.checks.filter((entry) => entry.ok).length}/${metadata.checks.length} checks passed; warnings=[${metadata.warnings.join(',')}]`,
        checks: metadata.checks,
      })
      if (metadata.status !== 'METADATA_VERIFIED') {
        transition('FAILED')
        result.reason = `metadata_${metadata.reasons.join('_') || 'unverified'}`
        result.detail = metadata.checks.filter((entry) => !entry.ok).map((entry) => `${entry.id}: ${entry.detail}`).join('; ')
        return finish(result, startedAt, store, runId)
      }
      transition('METADATA_VERIFIED')
    }

    // --- 3. dedupe before spending a download ------------------------------------
    if (store) {
      const duplicate = findDuplicate(store.index, candidate, result.metadata.identity)
      if (duplicate) {
        result.dedupe = {
          duplicate: true,
          matchedRecordId: duplicate.id,
          match: duplicate.match,
          nearDuplicate: duplicate.nearDuplicate ?? null,
          reused: true,
          skippedDownload: true,
        }
        await appendEvent(store, { event: 'duplicate_skipped', runId, recordId: duplicate.id, match: duplicate.match })
        // The work is already in the store: report the state the work is in, not a new one.
        transition('INGESTED')
        result.detail = `already ingested as ${duplicate.id} (match: ${duplicate.match}); download and ingest skipped`
        result.record = {
          recordId: duplicate.id,
          sha256: duplicate.record.sha256 ?? null,
          bytes: duplicate.record.bytes ?? null,
          payloadPath: duplicate.record.payloadPath ?? null,
          reused: true,
        }
        return finish(result, startedAt, store, runId)
      }
      result.dedupe = { duplicate: false, matchedRecordId: null, match: null, reused: false, skippedDownload: false }
    }

    // --- 4. local material (T4) --------------------------------------------------
    // A file the caller already has. No network, no resolver, and rights are unknown unless
    // declared — which is why a review pack built from one can only ever be reference-only.
    if (request.localFile) {
      const resolveStart = now()
      let localBytes = null
      try {
        localBytes = await readFile(String(request.localFile))
      } catch (error) {
        transition('FAILED')
        result.reason = 'local_file_unreadable'
        result.detail = errorBrief(error)
        step(result.steps, 'resolve_fulltext', resolveStart, { status: 'FAILED', detail: `local file unreadable: ${errorBrief(error)}` })
        return finish(result, startedAt, store, runId)
      }
      result.fulltext = {
        outcome: 'download',
        tier: 'T4',
        reason: null,
        detail: `local material ${request.localFile} (${localBytes.length} bytes)`,
        targets: [{ url: null, kind: 'local-file', tier: 'T4', note: 'caller-supplied file on disk' }],
        chain: describeChain([{ tier: 'T4' }], { attempted: ['T4'], outcome: 'local' }),
        landing: null,
      }
      step(result.steps, 'resolve_fulltext', resolveStart, { status: 'FULLTEXT_AVAILABLE', detail: `T4 local material, ${localBytes.length} bytes` })
      transition('FULLTEXT_AVAILABLE')
      result.download = {
        attempted: 0,
        log: [],
        succeeded: true,
        url: null,
        finalUrl: null,
        contentType: null,
        bytes: localBytes.length,
        sha256: contentHashOf(localBytes),
        versionType: 'unknown',
        fetchedAt: new Date().toISOString(),
        tier: 'T4',
        source: 'user_local_material',
      }
      step(result.steps, 'download', now(), { status: 'DOWNLOADED', detail: `${localBytes.length} bytes read from ${request.localFile}; nothing fetched` })
      transition('DOWNLOADED')
      // From here on the local file follows exactly the same validation and ingest path as a
      // fetched one: a local file is not trusted just because the caller supplied it.
      return await verifyAndIngest({ result, buffer: localBytes, request, store, options, startedAt, runId, transition, step })
    }

    // --- 4. resolve a compliant full text ---------------------------------------
    const resolveStart = now()
    const targets = buildFulltextTargets(candidate)
    let plan = planFulltext(candidate)
    let landing = null
    if (plan.outcome !== 'download') {
      landing = await probeDoiLanding(result.metadata.identity.doi ?? candidate.doi, deps)
      plan = planFulltext(candidate, { landing })
    }
    result.fulltext = {
      outcome: plan.outcome,
      // Which rung of the degradation chain this resolution sits on, and which rungs were not
      // available at all. `T5` is declared and not implemented; saying so is the point.
      tier: plan.targets?.[0]?.tier ?? null,
      chain: describeChain(plan.targets ?? targets, { attempted: (plan.targets ?? targets).map((target) => target.tier), outcome: plan.outcome }),
      reason: plan.reason ?? null,
      detail: plan.detail ?? null,
      targets: plan.targets ?? targets,
      landing: landing ? { url: landing.url, finalUrl: landing.finalUrl ?? null, status: landing.status ?? null, contentType: landing.contentType ?? null, isPdf: Boolean(landing.isPdf), isHtml: Boolean(landing.isHtml), kind: landing.kind ?? null, attempts: attemptSummary(landing.attempts) } : null,
    }
    step(result.steps, 'resolve_fulltext', resolveStart, { status: plan.outcome === 'download' ? 'FULLTEXT_AVAILABLE' : plan.outcome.toUpperCase(), detail: plan.detail ?? `${plan.targets?.length ?? 0} target(s)` })
    if (plan.outcome === 'restricted') {
      transition('RESTRICTED')
      result.reason = plan.reason
      result.detail = plan.detail
      return finish(result, startedAt, store, runId)
    }
    if (plan.outcome !== 'download') {
      transition('FAILED')
      result.reason = plan.reason ?? 'no_fulltext_route'
      result.detail = plan.detail ?? 'no compliant full-text route'
      return finish(result, startedAt, store, runId)
    }
    transition('FULLTEXT_AVAILABLE')

    // --- 5. download -------------------------------------------------------------
    const maxAttempts = Math.min(5, Math.max(1, options.maxDownloadAttempts ?? 3))
    const downloadLog = []
    let downloaded = null
    const downloadStart = now()
    for (const target of (plan.targets ?? []).slice(0, maxAttempts)) {
      const attemptStart = now()
      const response = await withRetry(async () => {
        const value = await deps.httpGet(target.url, {
          collect: 'buffer',
          maxBytes: 96 * 1024 * 1024,
          headers: { accept: 'application/pdf,application/octet-stream,application/vnd.openxmlformats-officedocument.wordprocessingml.document;q=0.9,*/*;q=0.5' },
        })
        return value
      }, { maxAttempts: 3, backoffMs: [400, 1600] })
      const entry = {
        url: target.url,
        kind: target.kind,
        ok: response.ok,
        elapsedMs: now() - attemptStart,
        attempts: attemptSummary(response.attempts),
        retried: response.attempts.length > 1,
      }
      if (response.ok) {
        entry.status = response.value.status
        entry.contentType = response.value.contentType
        entry.bytes = response.value.bytes
        entry.sha256 = response.value.sha256
        entry.finalUrl = response.value.url
        entry.redirects = response.value.redirects?.length ?? 0
        downloadLog.push(entry)
        downloaded = { target, response: response.value }
        break
      }
      entry.error = {
        kind: response.error?.kind ?? 'unknown',
        status: response.error?.status ?? null,
        message: errorBrief(response.error),
      }
      downloadLog.push(entry)
      // A 401/403 means the URL is not open. Trying the next target is fine; retrying the
      // same one is not, and `withRetry` already refused to.
      if (response.error?.status === 401 || response.error?.status === 403) continue
    }
    result.download = {
      attempted: downloadLog.length,
      log: downloadLog,
      succeeded: Boolean(downloaded),
      url: downloaded?.target?.url ?? null,
      finalUrl: downloaded?.response?.url ?? null,
      contentType: downloaded?.response?.contentType ?? null,
      bytes: downloaded?.response?.bytes ?? null,
      sha256: downloaded?.response?.sha256 ?? null,
      versionType: downloaded?.target?.versionType ?? null,
      fetchedAt: downloaded ? new Date().toISOString() : null,
    }
    step(result.steps, 'download', downloadStart, {
      status: downloaded ? 'DOWNLOADED' : 'FAILED',
      detail: downloaded
        ? `${downloaded.response.bytes} bytes from ${downloaded.target.url}`
        : downloadLog.map((entry) => `${entry.url} → ${entry.error?.kind}${entry.error?.status ? `/${entry.error.status}` : ''}`).join('; '),
    })
    if (!downloaded) {
      const authFailure = downloadLog.some((entry) => entry.error?.status === 401 || entry.error?.status === 403)
      transition(authFailure ? 'RESTRICTED' : 'FAILED')
      result.reason = authFailure ? 'publisher_requires_authentication' : `download_${downloadLog.at(-1)?.error?.kind ?? 'failed'}`
      result.detail = downloadLog.map((entry) => `${entry.url}: ${entry.error?.message ?? 'unknown'}`).join(' | ')
      return finish(result, startedAt, store, runId)
    }
    transition('DOWNLOADED')

    // --- 6/7. validate the bytes, then ingest -------------------------------------
    // Shared with the local-material path so a caller-supplied file is checked exactly like
    // a fetched one. step and 	ransition are passed in because they close over this run's
    // ledger, which is what keeps one ordered account of what happened.
    return await verifyAndIngest({ result, buffer: downloaded.response.body, request, candidate, store, options, startedAt, runId, transition, step })
  } catch (error) {
    result.status = 'FAILED'
    current = 'FAILED'
    result.reason = error instanceof TransitionError ? 'internal_transition_error' : 'internal_error'
    result.detail = errorBrief(error)
    result.steps.push({ step: 'internal_error', elapsedMs: now() - startedAt, status: 'FAILED', detail: errorBrief(error) })
    return finish(result, startedAt, store, runId)
  }
}

/**
 * Steps 6 and 7: validate the bytes, then ingest.
 *
 * Extracted so the local-material path (T4) and the fetched path run the *same* checks. A file
 * the caller supplied gets no shortcut: it is screened for format, completeness, gate pages and
 * identity exactly like a downloaded one, because "it is my own file" is a claim about
 * provenance, not about the bytes.
 */
async function verifyAndIngest({ result, buffer, request, candidate, store, options, startedAt, runId, transition, step }) {
  const verifyFileStart = now()
  const fileVerification = verifyFile(buffer, result.metadata.identity)
  result.verification = fileVerification
  step(result.steps, 'verify_file', verifyFileStart, {
    status: fileVerification.status,
    detail: `${fileVerification.format} ${fileVerification.bytes} bytes; evidence=[${fileVerification.evidence.map((entry) => entry.kind).join(',')}]`,
    checks: fileVerification.checks,
  })
  if (fileVerification.status !== 'FILE_VERIFIED') {
    transition('FAILED')
    result.reason = fileVerification.reasons.includes('not_a_document')
      ? 'downloaded_not_a_document'
      : fileVerification.reasons.includes('identity_reference_zone_only')
        ? 'identity_reference_zone_only'
        : `file_${fileVerification.reasons.join('_')}`
    result.detail = fileVerification.checks.filter((entry) => !entry.ok).map((entry) => `${entry.id}: ${entry.detail}`).join('; ')
    // The bytes are not ingested. A short fingerprint is kept for the report instead.
    result.download.rejectedSample = buffer.subarray(0, 160).toString('utf8').replace(/\s+/g, ' ')
    return finish(result, startedAt, store, runId)
  }
  transition('FILE_VERIFIED')

  if (!store || options.skipIngest) {
    result.detail = 'download and file verification completed; ingest skipped by request'
    return finish(result, startedAt, store, runId)
  }

  const ingestStart = now()
  const recordId = recordIdFor(result.metadata.identity)
  const kinds = identityBundle({ candidate: result.metadata.identity, buffer, download: result.download })
  const meta = {
    recordId,
    runId,
    // Four identifiers, four questions — stored separately so nothing downstream has to
    // guess which one a field means. See lib/identity.js.
    identityKinds: {
      workId: kinds.work?.id ?? null,
      versionId: kinds.version?.id ?? null,
      contentSha256: kinds.content?.sha256 ?? null,
      artifactId: kinds.artifact?.id ?? null,
      workBasis: kinds.work?.basis ?? null,
      workStrength: kinds.work?.strength ?? null,
      versionType: kinds.version?.type ?? null,
      versionIdentifiedBy: kinds.version?.identifiedBy ?? null,
      knowledgeStatus: kinds.knowledgeStatus,
    },
    identityKey: recordIdentityKey(result.metadata.identity),
    identity: result.metadata.identity,
    request: { ...request },
    metadata: { status: result.metadata.status, checks: result.metadata.checks, warnings: result.metadata.warnings, filledFrom: result.metadata.filledFrom ?? {} },
    candidate: summarizeCandidate(candidate),
    // Restated at the top level, because this is the field the pack-mode decision reads and a
    // decision must not depend on a reader knowing where to dig in the record.
    license: candidate?.license ?? null,
    licenseSource: candidate?.license ? 'discovery metadata (Crossref licence URL / OpenAlex best location)' : null,
    variantsSeen: result.variantsSeen,
    channels: result.channels.map((entry) => ({ channel: entry.channel, ok: entry.ok, count: entry.count ?? 0, elapsedMs: entry.elapsedMs })),
    download: {
      url: result.download.url,
      finalUrl: result.download.finalUrl,
      contentType: result.download.contentType,
      bytes: result.download.bytes,
      sha256: result.download.sha256,
      fetchedAt: result.download.fetchedAt,
      versionType: result.download.versionType,
      tier: result.download.tier ?? result.fulltext?.tier ?? null,
      source: result.download.source ?? 'network',
      retried: result.download.log.some((entry) => entry.retried),
    },
    verification: {
      status: fileVerification.status,
      format: fileVerification.format,
      evidence: fileVerification.evidence,
      checks: fileVerification.checks,
      inspection: fileVerification.inspection,
      identityLocator: fileVerification.identityLocator,
      contentSafety: fileVerification.contentSafety,
    },
    fulltextChain: result.fulltext?.chain ?? null,
    steps: result.steps,
    status: 'INGESTED',
  }
  const committed = await commitRecord(store, { meta, payloadBuffer: buffer, payloadExtension: fileVerification.format })
  result.record = {
    recordId,
    sha256: committed.payload.sha256,
    bytes: committed.payload.bytes,
    payloadPath: committed.payload.path,
    metaPath: store.meta(recordId),
    reused: false,
  }
  step(result.steps, 'ingest', ingestStart, { status: 'INGESTED', detail: `record ${recordId} with payload.${committed.payload.extension} (${committed.payload.bytes} bytes)` })
  transition('INGESTED')
  return finish(result, startedAt, store, runId)
}

function recordIdentityKey(identity) {
  const doi = normalizeDoi(identity?.doi)
  if (doi) return `doi:${doi}`
  if (identity?.arxivId) return `arxiv:${String(identity.arxivId).replace(/v\d+$/, '')}`
  if (identity?.osfId) return `osf:${String(identity.osfId).replace(/_v\d+$/, '').toLowerCase()}`
  return `title:${normalizeTitle(identity?.title)}|${identity?.year ?? 'unknown'}`
}

function summarizeCandidate(candidate) {
  if (!candidate) return null
  return {
    title: candidate.title ?? null,
    authors: candidate.authors ?? [],
    year: candidate.year ?? null,
    venue: candidate.venue ?? null,
    doi: candidate.doi ?? null,
    arxivId: candidate.arxivId ?? null,
    osfId: candidate.osfId ?? null,
    landingUrl: candidate.landingUrl ?? null,
    pdfUrl: candidate.pdfUrl ?? null,
    isOa: candidate.isOa,
    oaStatus: candidate.oaStatus,
    versionType: candidate.versionType,
    // The licence is a property of the work, and it is the only thing that can authorise a
    // portable pack. It was discovered by every channel and then dropped here, so every stored
    // record claimed "rights unknown" and portable mode could never be reached. Found on
    // 2026-11-30 while running both pack modes for the audit.
    license: candidate.license ?? null,
    type: candidate.type ?? null,
    isbn: candidate.isbn ?? null,
    edition: candidate.edition ?? null,
    translator: candidate.translator ?? null,
    language: candidate.language ?? null,
    channels: candidate.channels ?? [],
    // Two numbers, never merged: what the query asked for vs what can be fetched.
    score: candidate.score ?? rankScore(candidate),
    relevance: candidate.relevance ?? null,
    relevanceRank: candidate.relevanceRank ?? null,
    relevanceDimensions: candidate.relevanceDimensions ?? null,
    availability: candidate.availability ?? null,
    comparability: candidate.comparability ?? null,
    pickedBy: candidate.__pickedBy ?? null,
  }
}

async function finish(result, startedAt, store, runId) {
  result.finishedAt = new Date().toISOString()
  result.elapsedMs = now() - startedAt
  if (store) {
    await appendEvent(store, {
      event: 'run_finished',
      runId,
      status: result.status,
      reason: result.reason ?? null,
      recordId: result.record?.recordId ?? null,
      elapsedMs: result.elapsedMs,
      detail: result.detail ?? null,
    }).catch(() => {})
  }
  return result
}

/**
 * Run a manifest of requests and return one report object.
 *
 * `expect` is what the manifest author believed should happen. A mismatch is reported as
 * `expectationMismatch: true` and does not change the observed status — the run records
 * what happened, and the report shows where the author's belief was wrong.
 */
export async function runManifest(manifest, options = {}) {
  const startedAt = now()
  const results = []
  // itemLimit bounds how many works run; limit is the per-channel candidate count and
  // must not be reused here (a manifest of 13 was silently truncated to 8 by that mix-up).
  const itemLimit = options.itemLimit ?? manifest.items?.length ?? 0
  const items = (manifest.items ?? []).slice(0, itemLimit)
  for (const item of items) {
    const request = {}
    for (const key of ['query', 'doi', 'arxivId', 'osfId', 'url', 'pdfUrl', 'title']) {
      if (item[key] !== undefined) request[key] = item[key]
    }
    const result = await runOne(request, {
      ...options,
      storeRoot: item.noStore ? null : options.storeRoot,
      skipIngest: item.skipIngest ?? options.skipIngest,
    })
    results.push({
      id: item.id,
      category: item.category ?? null,
      expectation: item.expect ?? null,
      expectationMismatch: item.expect ? item.expect !== result.status : false,
      status: result.status,
      reason: result.reason ?? null,
      result,
    })
  }
  const byStatus = {}
  for (const entry of results) byStatus[entry.status] = (byStatus[entry.status] ?? 0) + 1
  return {
    manifest: manifest.name ?? null,
    startedAt: new Date(startedAt).toISOString(),
    finishedAt: new Date().toISOString(),
    elapsedMs: now() - startedAt,
    storeRoot: options.storeRoot ?? null,
    itemCount: results.length,
    byStatus,
    mismatches: results.filter((entry) => entry.expectationMismatch).map((entry) => entry.id),
    results,
  }
}
