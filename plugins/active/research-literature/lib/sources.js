// Discovery and resolution channels for research-literature.
//
// Five independent channels, each returning the same candidate shape:
//
//   openalex  — api.openalex.org  (CC0 metadata + OA locations; the primary index)
//   arxiv     — export.arxiv.org  (Atom; preprint full texts)
//   crossref  — api.crossref.org  (publisher-registered DOI metadata)
//   doi       — doi.org handle API (existence + landing target for one DOI)
//   socarxiv  — api.osf.io SocArXiv (preprints; the only channel that covers Chinese-
//               language social science with a public full text, and it often has no DOI)
//   landing   — a user-supplied article URL, read through Highwire `citation_*` meta tags
//
// Every function takes `{ getJson, httpGet }` so the network is injectable. A channel
// failure is data, not an exception: it returns `ok:false` with the error kind, status and
// attempt count, and the caller records it. A run that loses one channel still finishes;
// a run that loses every channel reports FAILED with all the reasons attached.
import { findDoi, normalizeArxivId, normalizeDoi, normalizeTitle, normalizeYear, parseCitationMeta, titleSimilarity } from './text.js'
import { parseQuery, scoreCandidate } from './relevance.js'

export const CHANNELS = ['openalex', 'crossref', 'doi', 'arxiv', 'socarxiv', 'landing']

export const OPENALEX_API = 'https://api.openalex.org'
export const ARXIV_API = 'https://export.arxiv.org/api/query'
export const CROSSREF_API = 'https://api.crossref.org'
export const DOI_API = 'https://doi.org/api/handles'
export const OSF_API = 'https://api.osf.io/v2'

const POLITE = 'dsh-research-literature/0.1 (+https://github.com/peishenglai3-hash/dsh-research-mode)'

function emptyCandidate(seed = {}) {
  return {
    title: null,
    authors: [],
    year: null,
    venue: null,
    doi: null,
    arxivId: null,
    osfId: null,
    stableId: null,
    landingUrl: null,
    pdfUrl: null,
    isOa: false,
    oaStatus: 'unknown',
    versionType: 'unknown',
    license: null,
    publisher: null,
    citedBy: null,
    type: null,
    channels: [],
    ...seed,
  }
}

function channelResult(channel, extra) {
  return {
    channel,
    ok: false,
    url: null,
    elapsedMs: 0,
    attempts: [],
    count: 0,
    candidates: [],
    error: null,
    ...extra,
  }
}

function failure(channel, url, result) {
  return channelResult(channel, {
    ok: false,
    url: typeof url === 'string' ? url : String(url ?? ''),
    elapsedMs: result.elapsedMs,
    attempts: result.attempts,
    error: {
      kind: result.error?.kind ?? 'unknown',
      status: result.error?.status ?? null,
      message: String(result.error?.message ?? result.error ?? 'unknown error').slice(0, 400),
    },
  })
}

// --- OpenAlex --------------------------------------------------------------------

export function openAlexWorkToCandidate(work) {
  if (!work || typeof work !== 'object') return null
  const best = work.best_oa_location ?? null
  const locations = Array.isArray(work.locations) ? work.locations : []
  const pdfFromBest = best?.pdf_url ?? null
  const pdfFromAny = locations.map((location) => location?.pdf_url).find(Boolean) ?? null
  const landing = best?.landing_page_url ?? work.primary_location?.landing_page_url ?? locations.map((l) => l?.landing_page_url).find(Boolean) ?? null
  const authors = (work.authorships ?? []).map((entry) => entry?.author?.display_name).filter(Boolean)
  return emptyCandidate({
    title: work.display_name ?? work.title ?? null,
    authors,
    year: normalizeYear(work.publication_year),
    venue: work.primary_location?.source?.display_name ?? null,
    doi: normalizeDoi(work.doi ?? ''),
    landingUrl: typeof landing === 'string' ? landing : null,
    pdfUrl: pdfFromBest ?? pdfFromAny,
    isOa: Boolean(work.open_access?.is_oa),
    oaStatus: work.open_access?.oa_status ?? 'unknown',
    versionType: best?.version === 'publishedVersion' ? 'published' : best?.version === 'acceptedVersion' ? 'accepted' : best?.version === 'submittedVersion' ? 'preprint' : 'unknown',
    license: best?.license ?? null,
    publisher: work.primary_location?.source?.host_organization_name ?? null,
    citedBy: Number.isFinite(work.cited_by_count) ? work.cited_by_count : null,
    type: work.type ?? null,
    channels: ['openalex'],
    raw: undefined,
  })
}

export async function searchOpenAlex({ query, perPage = 10, signal, getJson, mailto = '' }, deps = {}) {
  const http = getJson ?? deps.getJson
  const url = new URL(`${OPENALEX_API}/works`)
  url.searchParams.set('search', String(query ?? ''))
  url.searchParams.set('per-page', String(Math.min(50, Math.max(1, perPage))))
  if (mailto) url.searchParams.set('mailto', mailto)
  const result = await http(url.toString(), { signal, headers: { 'user-agent': POLITE, accept: 'application/json' }, retry: { maxAttempts: 3 } })
  if (!result.ok) return failure('openalex', url.toString(), result)
  const rows = Array.isArray(result.value?.json?.results) ? result.value.json.results : []
  const candidates = rows.map(openAlexWorkToCandidate).filter(Boolean)
  return channelResult('openalex', { ok: true, url: url.toString(), elapsedMs: result.elapsedMs, attempts: result.attempts, count: candidates.length, candidates })
}

export async function openAlexByDoi(doi, deps = {}) {
  const http = deps.getJson
  const normalized = normalizeDoi(doi)
  if (!normalized) return { ok: false, error: { kind: 'input', message: 'not a DOI' }, candidates: [], attempts: [], elapsedMs: 0 }
  const url = `${OPENALEX_API}/works/doi:${encodeURIComponent(normalized)}`
  const result = await http(url, { headers: { 'user-agent': POLITE, accept: 'application/json' }, retry: { maxAttempts: 3 } })
  if (!result.ok) {
    if (result.error?.status === 404) {
      return { ok: true, candidates: [], attempts: result.attempts, elapsedMs: result.elapsedMs, url, notFound: true }
    }
    return { ok: false, error: { kind: result.error?.kind, status: result.error?.status, message: String(result.error?.message ?? '') }, candidates: [], attempts: result.attempts, elapsedMs: result.elapsedMs, url }
  }
  const candidate = openAlexWorkToCandidate(result.value?.json)
  return { ok: true, candidates: candidate ? [candidate] : [], attempts: result.attempts, elapsedMs: result.elapsedMs, url }
}

// --- arXiv -----------------------------------------------------------------------

function xmlText(fragment) {
  return String(fragment ?? '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_all, code) => String.fromCodePoint(Number(code)))
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim()
}

export function parseArxivFeed(xml) {
  const entries = [...String(xml ?? '').matchAll(/<entry>([\s\S]*?)<\/entry>/g)].map((match) => match[1])
  return entries
    .map((entry) => {
      const id = normalizeArxivId((entry.match(/<id>([^<]+)<\/id>/) ?? [])[1] ?? '')
      if (!id) return null
      const title = xmlText((entry.match(/<title>([\s\S]*?)<\/title>/) ?? [])[1])
      const authors = [...entry.matchAll(/<author>[\s\S]*?<name>([\s\S]*?)<\/name>[\s\S]*?<\/author>/g)].map((m) => xmlText(m[1])).filter(Boolean)
      const published = (entry.match(/<published>([^<]+)<\/published>/) ?? [])[1] ?? null
      const doiRaw = (entry.match(/<arxiv:doi[^>]*>([^<]+)<\/arxiv:doi>/) ?? [])[1] ?? null
      const journalRef = xmlText((entry.match(/<arxiv:journal_ref[^>]*>([\s\S]*?)<\/arxiv:journal_ref>/) ?? [])[1])
      const pdfLink = (entry.match(/<link[^>]*title="pdf"[^>]*href="([^"]+)"/) ?? [])[1] ?? `https://arxiv.org/pdf/${id}`
      return emptyCandidate({
        title: title || null,
        authors,
        year: normalizeYear(published),
        venue: journalRef || 'arXiv',
        doi: normalizeDoi(doiRaw ?? ''),
        arxivId: id,
        stableId: `arXiv:${id}`,
        landingUrl: `https://arxiv.org/abs/${id}`,
        pdfUrl: pdfLink,
        isOa: true,
        oaStatus: 'green',
        versionType: 'preprint',
        license: null,
        type: 'preprint',
        channels: ['arxiv'],
      })
    })
    .filter(Boolean)
}

/**
 * One arXiv record by identifier.
 *
 * `search_query=all:id:…` is rejected by export.arxiv.org with HTTP 400; identifiers go
 * through `id_list`, which is also what the API documents for exact lookups.
 */
export async function arxivById(id, deps = {}) {
  const normalized = normalizeArxivId(id)
  if (!normalized) {
    return { channel: 'arxiv', ok: false, url: null, elapsedMs: 0, attempts: [], count: 0, candidates: [], error: { kind: 'input', status: null, message: `not an arXiv id: ${id}` } }
  }
  const textGet = deps.getText ?? deps.httpGet
  const url = new URL(ARXIV_API)
  url.searchParams.set('id_list', normalized.replace(/v\d+$/, ''))
  url.searchParams.set('max_results', '5')
  const result = await textGet(url.toString(), { headers: { 'user-agent': POLITE, accept: 'application/atom+xml' }, retry: { maxAttempts: 3 } })
  if (!result.ok) return failure('arxiv', url.toString(), result)
  const candidates = parseArxivFeed(result.value.body.toString('utf8'))
  return channelResult('arxiv', { ok: true, url: url.toString(), elapsedMs: result.elapsedMs, attempts: result.attempts, count: candidates.length, candidates })
}

export async function searchArxiv({ query, maxResults = 10, deps = {}, getJson }) {
  // arXiv's API speaks Atom, not JSON, so this channel needs the raw text transport.
  const httpGet = deps.getText ?? deps.httpGet
  const url = new URL(ARXIV_API)
  url.searchParams.set('search_query', `all:${String(query ?? '').trim()}`)
  url.searchParams.set('start', '0')
  url.searchParams.set('max_results', String(Math.min(30, Math.max(1, maxResults))))
  const result = await httpGet(url.toString(), { headers: { 'user-agent': POLITE, accept: 'application/atom+xml' }, retry: { maxAttempts: 3 } })
  if (!result.ok) return failure('arxiv', url.toString(), result)
  const candidates = parseArxivFeed(result.value.body.toString('utf8'))
  return channelResult('arxiv', { ok: true, url: url.toString(), elapsedMs: result.elapsedMs, attempts: result.attempts, count: candidates.length, candidates })
}

// --- Crossref --------------------------------------------------------------------

export function crossrefItemToCandidate(item) {
  if (!item || typeof item !== 'object') return null
  const authors = (item.author ?? [])
    .map((author) => [author.given, author.family].filter(Boolean).join(' ') || author.name || null)
    .filter(Boolean)
  const issued = item.issued?.['date-parts']?.[0]?.[0] ?? item['published-print']?.['date-parts']?.[0]?.[0] ?? item.created?.['date-parts']?.[0]?.[0] ?? null
  const license = (item.license ?? []).map((entry) => entry?.URL).find(Boolean) ?? null
  return emptyCandidate({
    title: Array.isArray(item.title) ? item.title[0] ?? null : item.title ?? null,
    authors,
    year: normalizeYear(issued),
    venue: Array.isArray(item['container-title']) ? item['container-title'][0] ?? null : null,
    doi: normalizeDoi(item.DOI ?? ''),
    landingUrl: item.URL ?? (item.DOI ? `https://doi.org/${item.DOI}` : null),
    pdfUrl: null,
    isOa: null,
    oaStatus: 'unknown',
    versionType: 'published',
    license,
    publisher: item.publisher ?? null,
    citedBy: Number.isFinite(item['is-referenced-by-count']) ? item['is-referenced-by-count'] : null,
    type: item.type ?? null,
    channels: ['crossref'],
  })
}

export async function searchCrossref({ query, rows = 10, deps = {} }, _unused) {
  const http = deps.getJson
  const url = new URL(`${CROSSREF_API}/works`)
  url.searchParams.set('query', String(query ?? ''))
  url.searchParams.set('rows', String(Math.min(50, Math.max(1, rows))))
  const result = await http(url.toString(), { headers: { 'user-agent': POLITE, accept: 'application/json' }, retry: { maxAttempts: 3 } })
  if (!result.ok) return failure('crossref', url.toString(), result)
  const items = Array.isArray(result.value?.json?.message?.items) ? result.value.json.message.items : []
  const candidates = items.map(crossrefItemToCandidate).filter(Boolean)
  return channelResult('crossref', { ok: true, url: url.toString(), elapsedMs: result.elapsedMs, attempts: result.attempts, count: candidates.length, candidates })
}

// --- title channels -----------------------------------------------------------------
//
// A known-item search ("find the paper called X") and a subject search ("find papers about X")
// are different queries against different fields, and Crossref's `query` field does not
// expose the difference. These two channels ask the index for the title specifically.
//
// They are not a recall guarantee. If an index does not hold the title, no field makes it
// appear — which is why the caller pairs them with the known-item verdict in titlemode.js
// rather than treating "title channel returned rows" as "the target was found".

export async function searchCrossrefTitle({ query, rows = 10, deps = {} }) {
  const http = deps.getJson
  const url = new URL(`${CROSSREF_API}/works`)
  url.searchParams.set('query.title', String(query ?? ''))
  url.searchParams.set('rows', String(Math.min(50, Math.max(1, rows))))
  const result = await http(url.toString(), { headers: { 'user-agent': POLITE, accept: 'application/json' }, retry: { maxAttempts: 3 } })
  if (!result.ok) return failure('crossref-title', url.toString(), result)
  const items = Array.isArray(result.value?.json?.message?.items) ? result.value.json.message.items : []
  const candidates = items.map(crossrefItemToCandidate).filter(Boolean).map((candidate) => ({ ...candidate, channels: ['crossref-title'] }))
  return channelResult('crossref-title', { ok: true, url: url.toString(), elapsedMs: result.elapsedMs, attempts: result.attempts, count: candidates.length, candidates })
}

export async function searchOpenAlexTitle({ query, perPage = 10, signal, getJson, mailto = '' }, deps = {}) {
  const http = getJson ?? deps.getJson
  const url = new URL(`${OPENALEX_API}/works`)
  // Quoted so OpenAlex treats the string as a phrase; the quotes are part of the filter value.
  url.searchParams.set('filter', `title.search:"${String(query ?? '').replace(/"/g, '')}"`)
  url.searchParams.set('per-page', String(Math.min(50, Math.max(1, perPage))))
  if (mailto) url.searchParams.set('mailto', mailto)
  const result = await http(url.toString(), { signal, headers: { 'user-agent': POLITE, accept: 'application/json' }, retry: { maxAttempts: 3 } })
  if (!result.ok) return failure('openalex-title', url.toString(), result)
  const rows = Array.isArray(result.value?.json?.results) ? result.value.json.results : []
  const candidates = rows.map(openAlexWorkToCandidate).filter(Boolean).map((candidate) => ({ ...candidate, channels: ['openalex-title'] }))
  return channelResult('openalex-title', { ok: true, url: url.toString(), elapsedMs: result.elapsedMs, attempts: result.attempts, count: candidates.length, candidates })
}

export async function crossrefByDoi(doi, deps = {}) {  const http = deps.getJson
  const normalized = normalizeDoi(doi)
  if (!normalized) return { ok: false, candidates: [], error: { kind: 'input', message: 'not a DOI' }, attempts: [], elapsedMs: 0 }
  const url = `${CROSSREF_API}/works/${encodeURIComponent(normalized)}`
  const result = await http(url, { headers: { 'user-agent': POLITE, accept: 'application/json' }, retry: { maxAttempts: 3 } })
  if (!result.ok) {
    const notFound = result.error?.status === 404
    return { ok: notFound, notFound, candidates: [], error: { kind: result.error?.kind, status: result.error?.status, message: String(result.error?.message ?? '') }, attempts: result.attempts, elapsedMs: result.elapsedMs, url }
  }
  const candidate = crossrefItemToCandidate(result.value?.json?.message)
  return { ok: true, candidates: candidate ? [candidate] : [], attempts: result.attempts, elapsedMs: result.elapsedMs, url }
}

// --- doi.org handle API -----------------------------------------------------------

/**
 * Existence check for one DOI, from the registration agency itself.
 *
 * This is what makes "核验" more than an OpenAlex lookup: a DOI that OpenAlex invents or
 * normalizes wrong still has to be registered at doi.org. `notFound` is a real answer,
 * not an error — the DOI does not exist.
 */
export async function resolveDoiHandle(doi, deps = {}) {
  const http = deps.getJson
  const normalized = normalizeDoi(doi)
  if (!normalized) {
    return { channel: 'doi', ok: false, deleted: false, notFound: false, error: { kind: 'input', message: `not a DOI: ${doi}` }, attempts: [], elapsedMs: 0, urls: [], url: null }
  }
  const url = `${DOI_API}/${encodeURIComponent(normalized)}`
  const result = await http(url, { headers: { 'user-agent': POLITE, accept: 'application/json' }, retry: { maxAttempts: 3 } })
  if (!result.ok) {
    const notFound = result.error?.status === 404
    return {
      channel: 'doi',
      ok: notFound,
      notFound,
      deleted: false,
      error: notFound ? null : { kind: result.error?.kind, status: result.error?.status, message: String(result.error?.message ?? '') },
      attempts: result.attempts,
      elapsedMs: result.elapsedMs,
      urls: [],
      url,
    }
  }
  const payload = result.value?.json ?? {}
  const values = Array.isArray(payload.values) ? payload.values : []
  const urls = values.filter((entry) => entry?.type === 'URL' && typeof entry?.data?.value === 'string').map((entry) => entry.data.value)
  return {
    channel: 'doi',
    ok: payload.responseCode === 1,
    notFound: payload.responseCode === 100,
    deleted: payload.responseCode === 102,
    responseCode: payload.responseCode,
    urls,
    attempts: result.attempts,
    elapsedMs: result.elapsedMs,
    url,
  }
}

// --- SocArXiv / OSF ---------------------------------------------------------------

function osfPreprintToCandidate(preprint) {
  if (!preprint || typeof preprint !== 'object') return null
  const attributes = preprint.attributes ?? {}
  const contributors = preprint.embeds?.contributors?.data ?? []
  const authors = contributors
    .filter((entry) => entry?.attributes?.bibliographic !== false)
    .map((entry) => entry?.embeds?.users?.data?.attributes?.full_name ?? entry?.attributes?.unregistered_contributor ?? null)
    .filter(Boolean)
  const primaryFile = preprint.relationships?.primary_file?.links?.related?.href ?? null
  const html = preprint.links?.html ?? (preprint.id ? `https://osf.io/preprints/socarxiv/${preprint.id}/` : null)
  return emptyCandidate({
    title: attributes.title ?? null,
    authors,
    year: normalizeYear(attributes.date_published ?? attributes.date_created),
    venue: 'SocArXiv',
    doi: normalizeDoi(attributes.doi ?? '') ?? findDoi(attributes.doi ?? ''),
    osfId: preprint.id ?? null,
    stableId: preprint.id ? `OSF:${preprint.id}` : null,
    landingUrl: html,
    pdfUrl: null,
    isOa: true,
    oaStatus: 'green',
    versionType: 'preprint',
    license: attributes.license_record?.copyright_holders ? null : null,
    publisher: 'OSF Preprints',
    type: 'preprint',
    channels: ['socarxiv'],
    primaryFileApi: primaryFile,
  })
}

async function osfPrimaryFile(preprint, deps) {
  const href = preprint?.relationships?.primary_file?.links?.related?.href
  if (!href) return null
  const result = await deps.getJson(href, { headers: { 'user-agent': POLITE, accept: 'application/json' }, retry: { maxAttempts: 3 } })
  if (!result.ok) return null
  const data = result.value?.json?.data
  if (!data) return null
  return {
    name: data.attributes?.name ?? null,
    size: data.attributes?.size ?? null,
    downloadUrl: data.links?.download ?? null,
  }
}

export async function searchOsf({ query, size = 10, deps = {} }) {
  const url = new URL(`${OSF_API}/preprints/`)
  url.searchParams.set('filter[provider]', 'socarxiv')
  url.searchParams.set('filter[title]', String(query ?? ''))
  url.searchParams.set('page[size]', String(Math.min(50, Math.max(1, size))))
  url.searchParams.set('embed', 'contributors')
  const result = await deps.getJson(url.toString(), { headers: { 'user-agent': POLITE, accept: 'application/vnd.api+json' }, retry: { maxAttempts: 3 } })
  if (!result.ok) return failure('socarxiv', url.toString(), result)
  const rows = Array.isArray(result.value?.json?.data) ? result.value.json.data : []
  const candidates = rows.map(osfPreprintToCandidate).filter(Boolean)
  return channelResult('socarxiv', { ok: true, url: url.toString(), elapsedMs: result.elapsedMs, attempts: result.attempts, count: candidates.length, candidates })
}

export async function osfByPreprintId(id, deps = {}) {
  const clean = String(id ?? '').trim()
  if (!clean) return { ok: false, candidates: [], error: { kind: 'input', message: 'missing OSF id' }, attempts: [], elapsedMs: 0 }
  const url = `${OSF_API}/preprints/${encodeURIComponent(clean)}/?embed=contributors`
  const result = await deps.getJson(url, { headers: { 'user-agent': POLITE, accept: 'application/vnd.api+json' }, retry: { maxAttempts: 3 } })
  if (!result.ok) return { ok: false, candidates: [], error: { kind: result.error?.kind, status: result.error?.status, message: String(result.error?.message ?? '') }, attempts: result.attempts, elapsedMs: result.elapsedMs, url }
  const candidate = osfPreprintToCandidate(result.value?.json?.data)
  if (candidate) {
    const file = await osfPrimaryFile(result.value?.json?.data, deps)
    candidate.primaryFile = file
    if (file?.downloadUrl) candidate.pdfUrl = file.downloadUrl
  }
  return { ok: true, candidates: candidate ? [candidate] : [], attempts: result.attempts, elapsedMs: result.elapsedMs, url }
}

// --- User-supplied landing page ---------------------------------------------------

/**
 * Read metadata from an article landing page.
 *
 * This is the channel for a reader who already has the article open in a browser: it uses
 * the page's own Highwire tags, so the identity comes from the publisher, not from a model
 * guess. It never guesses a PDF URL that the page did not publish.
 */
export async function readLandingPage({ url, deps = {} }) {
  const textGet = deps.getText ?? deps.httpGet
  const result = await textGet(url, { collect: 'buffer', maxBytes: 8 * 1024 * 1024, headers: { 'user-agent': POLITE, accept: 'text/html,application/xhtml+xml' }, retry: { maxAttempts: 3 } })
  if (!result.ok) return failure('landing', url, result)
  const html = result.value.body.toString('utf8')
  const meta = parseCitationMeta(html)
  const candidate = emptyCandidate({
    title: meta.title,
    authors: meta.authors,
    year: normalizeYear(meta.issued),
    venue: meta.journal,
    doi: meta.doi,
    landingUrl: result.value.url ?? url,
    pdfUrl: meta.pdfUrl ? new URL(meta.pdfUrl, result.value.url ?? url).toString() : null,
    isOa: Boolean(meta.pdfUrl),
    oaStatus: meta.pdfUrl ? 'unknown' : 'unknown',
    versionType: 'published',
    type: 'article',
    channels: ['landing'],
    landingMeta: { issn: meta.issn, volume: meta.volume, issue: meta.issue, firstPage: meta.firstPage },
  })
  return channelResult('landing', {
    ok: true,
    url: result.value.url ?? url,
    elapsedMs: result.elapsedMs,
    attempts: result.attempts,
    count: candidate.title ? 1 : 0,
    candidates: candidate.title ? [candidate] : [],
    note: candidate.title ? null : 'no citation_* meta tags found on the page',
  })
}

// --- Merging ----------------------------------------------------------------------

function mergeCandidates(left, right) {
  const merged = { ...left }
  for (const [key, value] of Object.entries(right)) {
    if (key === 'channels') continue
    if (key === 'authors') {
      if ((!merged.authors || merged.authors.length === 0) && value?.length) merged.authors = value
      continue
    }
    if (key === 'isOa') {
      if (value === true) merged.isOa = true
      continue
    }
    if (merged[key] === null || merged[key] === undefined || merged[key] === '' || merged[key] === 'unknown') {
      if (value !== null && value !== undefined && value !== '' && value !== 'unknown') merged[key] = value
    }
  }
  merged.channels = [...new Set([...(left.channels ?? []), ...(right.channels ?? [])])]
  // A published version outranks a preprint when both are known.
  if (left.versionType === 'preprint' && right.versionType === 'published') merged.versionType = 'published'
  return merged
}

/**
 * Merge channel results into one ranked candidate list.
 *
 * Two candidates are the same work when their identity keys agree (DOI, then arXiv, then
 * OSF, then title+year), or — only when neither has any stable identifier — when the
 * titles agree at 0.9 and the years are within one. Two DOIs that differ are never merged
 * even if their titles match: that is a correction, a translation or a duplicate
 * registration, and collapsing it would destroy information.
 */
export function mergeDiscovery(results) {
  const byKey = new Map()
  const pool = []
  for (const result of results) {
    for (const candidate of result.candidates ?? []) {
      pool.push(candidate)
    }
  }
  for (const candidate of pool) {
    const stable = candidate.doi ? `doi:${candidate.doi}` : candidate.arxivId ? `arxiv:${candidate.arxivId.replace(/v\d+$/, '')}` : candidate.osfId ? `osf:${String(candidate.osfId).replace(/_v\d+$/, '')}` : null
    if (stable && byKey.has(stable)) {
      byKey.set(stable, mergeCandidates(byKey.get(stable), candidate))
      continue
    }
    if (!stable) {
      // Fuzzy merge against identifier-less candidates only.
      let mergedInto = null
      for (const [key, existing] of byKey) {
        if (!key.startsWith('fuzzy:')) continue
        if (titleSimilarity(existing.title, candidate.title) >= 0.9 && Math.abs((existing.year ?? 0) - (candidate.year ?? 0)) <= 1) {
          byKey.set(key, mergeCandidates(existing, candidate))
          mergedInto = key
          break
        }
      }
      if (mergedInto) continue
      const key = `fuzzy:${normalizeTitle(candidate.title)}|${candidate.year ?? 'unknown'}`
      byKey.set(key, candidate)
      continue
    }
    byKey.set(stable, candidate)
  }
  return [...byKey.values()].map((candidate) => ({
    ...candidate,
    channels: [...new Set(candidate.channels ?? [])].sort(),
    score: rankScore(candidate),
  }))
}

/**
 * LEGACY acquisition-priority score. NOT a relevance score, and no longer used to order
 * results or to choose what to ingest.
 *
 * Kept because the W05 CLI prints it and the W05 regression manifest was recorded against
 * it; its arithmetic is therefore frozen. Read what it rewards: +30 DOI, +25 declared PDF,
 * +20 OA flag, +15 arXiv, +15 OSF, and a citation-count bonus. That is a list of reasons a
 * *download* will succeed. On 2026-11-28 a real query ("中国城乡数字鸿沟 教育") showed the
 * consequence — the three open-access hits scored 90/93.11/95.79 while four on-topic
 * closed-access articles scored exactly 15 each, because 15 is what title+authors+year is
 * worth when nothing is downloadable. The ordering was availability, labelled as relevance.
 *
 * Use `availabilityScore` when the value you want is "how reachable is this", and
 * `lib/relevance.js` when the value you want is "is this about what was asked". They are
 * different questions and must not share a number.
 */
export function rankScore(candidate) {
  let score = 0
  if (candidate.doi) score += 30
  if (candidate.pdfUrl) score += 25
  if (candidate.isOa === true) score += 20
  if (candidate.arxivId) score += 15
  if (candidate.osfId) score += 15
  if (candidate.year) score += 5
  if (candidate.authors?.length) score += 5
  if (candidate.title) score += 5
  if (candidate.citedBy) score += Math.min(10, Math.log10(candidate.citedBy + 1) * 4)
  return Math.round(score * 100) / 100
}

/**
 * How reachable is this candidate? Same arithmetic as `rankScore`, named for what it is.
 *
 * Sort by this only when the caller has explicitly asked for "what can I actually get", and
 * never present the result as a relevance ordering.
 */
export function availabilityScore(candidate) {
  return rankScore(candidate)
}

/**
 * Pick the single candidate a run should follow through.
 *
 * With a topical query, ordering is `scoreCandidate` relevance — the same number the search
 * output shows — so what gets ingested is what the ranking said was on topic. A candidate
 * whose relevance cannot be measured (no shared script, no bridge hit) is only chosen when
 * nothing is measurable at all, and the result then says `pickedBy: 'unmeasured_fallback'`
 * instead of pretending it won on relevance.
 *
 * Without a query (exact DOI / arXiv / OSF / URL lookups) there is nothing to be relevant
 * to, so the legacy availability order still decides — that path is "fetch exactly this",
 * and reachability is the only sensible tie-break.
 */
export function pickBest(candidates, options = {}) {
  if (!Array.isArray(candidates) || candidates.length === 0) return null
  const query = typeof options.query === 'string' ? options.query.trim() : ''
  if (query === '') return [...candidates].sort((left, right) => rankScore(right) - rankScore(left))[0]
  const model = options.model ?? parseQuery(query)
  const measured = candidates
    .map((candidate) => ({ candidate, scoring: scoreCandidate(candidate, model) }))
    .filter((entry) => entry.scoring.relevance !== null)
    .sort((left, right) => right.scoring.relevance - left.scoring.relevance)
  if (measured.length > 0) {
    const winner = measured[0].candidate
    // Attached, not side-channel: the caller records *why* this work was chosen.
    winner.__pickedBy = 'relevance'
    winner.__relevance = measured[0].scoring.relevance
    return winner
  }
  const fallback = [...candidates].sort((left, right) => rankScore(right) - rankScore(left))[0]
  fallback.__pickedBy = 'unmeasured_fallback'
  fallback.__relevance = null
  return fallback
}
