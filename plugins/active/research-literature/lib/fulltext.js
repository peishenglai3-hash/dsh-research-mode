// Compliant full-text resolution.
//
// The rule this file encodes, and refuses to bend:
//
//   A full text is fetched only from a URL that the publisher, the repository or a
//   metadata index already publishes as open. No cookies, no credentials, no institutional
//   proxy, no scraping of a reader behind a wall, no guessing an internal PDF path.
//
// When nothing open exists, the answer is RESTRICTED with the reason — never a retry
// against the paywall, and never a "downloaded" record for an HTML landing page.
import { normalizeArxivId, normalizeDoi } from './text.js'

/**
 * The degradation chain, as data, in the order it must be tried.
 *
 * The order is a *rights* ordering, not a convenience ordering: a publisher's own open file
 * outranks a repository copy because it is the version of record; a repository copy outranks
 * a landing page because it is a file; local material comes after everything public because a
 * file the user already has needs no network; and institutional access comes last because it
 * requires an explicit authorisation this bundle does not hold.
 *
 * T4 and T5 are declared here and *not* implemented as automatic behaviour. That is the point
 * of listing them: a chain with silent holes looks like the chain ended, so the report says
 * "T5 is not configured" instead of pretending there was no further step.
 */
export const FULLTEXT_TIERS = Object.freeze([
  { id: 'T0', code: 'publisher_open_file', label: '出版方公开全文', automatic: true, note: 'a PDF the metadata source declares as published-version open access' },
  { id: 'T1', code: 'academic_api_or_repository', label: '学术 API / 开放库', automatic: true, note: 'arXiv, SocArXiv/OSF, i.e. a public repository file served by its own platform' },
  { id: 'T2', code: 'publisher_public_entry', label: '出版社公开入口', automatic: true, note: 'the DOI resolver itself serves a PDF to an unauthenticated GET' },
  { id: 'T3', code: 'author_or_institution_version', label: '作者/机构版本', automatic: true, note: 'an accepted manuscript deposited in a repository, declared as OA by the index' },
  { id: 'T4', code: 'user_local_material', label: '用户本地材料', automatic: true, note: 'a file the caller already has on disk; no network, rights unknown unless declared' },
  { id: 'T5', code: 'authorised_institutional_access', label: '明确授权的机构访问', automatic: false, note: 'requires credentials this bundle must never hold; reported as not configured, never attempted' },
])

const TIER_BY_ID = new Map(FULLTEXT_TIERS.map((tier) => [tier.id, tier]))

/** The tier a target belongs to, from what the metadata actually said about it. */
function tierFor(target) {
  if (target.kind === 'arxiv') return 'T1'
  if (target.kind === 'preprint-file') return 'T1'
  if (target.kind === 'doi-direct-pdf') return 'T2'
  if (target.kind === 'local-file') return 'T4'
  // A metadata-declared PDF: accepted/published decides between the version-of-record and a
  // deposited manuscript, which is the distinction T0 and T3 exist to keep.
  if (target.versionType === 'accepted' || target.versionType === 'submitted') return 'T3'
  return 'T0'
}

/** Ordered, de-duplicated list of openly published full-text targets, tagged with their tier. */
export function buildFulltextTargets(candidate) {
  const targets = []
  const push = (url, kind, versionType, note) => {
    if (!url || typeof url !== 'string') return
    const trimmed = url.trim()
    if (trimmed === '') return
    if (targets.some((entry) => entry.url === trimmed)) return
    const target = { url: trimmed, kind, versionType, note: note ?? null }
    target.tier = tierFor(target)
    targets.push(target)
  }

  const arxivId = normalizeArxivId(candidate?.arxivId)
  if (arxivId) {
    // arXiv serves every accepted submission as a PDF; the abs page is the citable form.
    push(`https://arxiv.org/pdf/${arxivId}`, 'arxiv', 'preprint', 'arXiv public PDF')
  }
  if (candidate?.primaryFile?.downloadUrl) {
    push(candidate.primaryFile.downloadUrl, 'preprint-file', 'preprint', `OSF file ${candidate.primaryFile.name ?? ''}`.trim())
  }
  if (candidate?.localFilePath) {
    push(`file://${candidate.localFilePath}`, 'local-file', 'unknown', 'a file the caller supplied')
  }
  if (candidate?.pdfUrl) {
    const kind = /arxiv\.org\/pdf\//i.test(candidate.pdfUrl) ? 'arxiv' : 'open-access-pdf'
    push(candidate.pdfUrl, kind, candidate.versionType === 'published' ? 'published' : candidate.versionType ?? 'unknown', 'metadata-declared OA PDF')
  }
  if (candidate?.landingUrl && /\.pdf(?:$|\?)/i.test(candidate.landingUrl)) {
    push(candidate.landingUrl, 'landing-pdf', candidate.versionType ?? 'published', 'landing URL is itself a PDF')
  }
  // Sort by tier so "tried in order" is true of the array, not just of the intent.
  const rank = (target) => FULLTEXT_TIERS.findIndex((tier) => tier.id === target.tier)
  return targets.sort((left, right) => rank(left) - rank(right))
}

/**
 * Which tiers the chain actually walked, and which it did not reach.
 *
 * Reported with every resolution so a reader can tell "no open full text exists" from "our
 * chain stopped at a tier we do not implement".
 */
export function describeChain(targets = [], { attempted = [], outcome = null } = {}) {
  const used = new Set(targets.map((target) => target.tier))
  return {
    order: FULLTEXT_TIERS.map((tier) => tier.id),
    reached: [...used].sort(),
    attemptedTiers: [...new Set(attempted)].sort(),
    notConfigured: FULLTEXT_TIERS.filter((tier) => !tier.automatic).map((tier) => ({ id: tier.id, code: tier.code, label: tier.label, note: tier.note })),
    outcome,
    tierLabels: Object.fromEntries(FULLTEXT_TIERS.map((tier) => [tier.id, tier.label])),
  }
}

export function tierLabel(id) {
  return TIER_BY_ID.get(id)?.label ?? null
}

/**
 * Follow the DOI resolver to see what the publisher actually serves.
 *
 * Used only to *classify* a dead end, never to fetch through it: the request asks for the
 * first kilobytes of the landing page so a paywall can be named instead of guessed.
 */
export async function probeDoiLanding(doi, deps) {
  const normalized = normalizeDoi(doi)
  if (!normalized) return { ok: false, kind: 'input', reason: 'not a DOI' }
  const url = `https://doi.org/${normalized}`
  const httpGetWithRetry = deps.getText ?? deps.httpGet
  const result = await httpGetWithRetry(url, {
    collect: 'head',
    headBytes: 3072,
    maxBytes: 3 * 1024 * 1024,
    headers: { accept: 'text/html,application/xhtml+xml,application/pdf;q=0.9,*/*;q=0.8' },
    retry: { maxAttempts: 3 },
  })
  if (!result.ok) {
    return {
      url,
      ok: false,
      kind: result.error?.kind ?? 'unknown',
      status: result.error?.status ?? null,
      attempts: result.attempts,
      elapsedMs: result.elapsedMs,
      reason: String(result.error?.message ?? ''),
    }
  }
  const head = result.value.body.subarray(0, 1024).toString('latin1')
  return {
    url,
    finalUrl: result.value.url,
    status: result.value.status,
    contentType: result.value.contentType,
    redirects: result.value.redirects,
    isPdf: head.startsWith('%PDF-'),
    isHtml: /^\s*<(!doctype html|html)/i.test(head),
    head: head.slice(0, 512),
    attempts: result.attempts,
    elapsedMs: result.elapsedMs,
    ok: true,
    kind: null,
    reason: null,
  }
}

/**
 * Decide the next move for one candidate after metadata verification.
 *
 * Returns one of:
 *   { outcome: 'download', targets: [...] }         — try these, in order
 *   { outcome: 'restricted', reason, detail }        — nothing open; do not attempt access
 *   { outcome: 'failed', reason, detail }            — no route at all (no identifier, no URL)
 */
export function planFulltext(candidate, { landing = null } = {}) {
  const targets = buildFulltextTargets(candidate)
  if (targets.length > 0) return { outcome: 'download', targets }
  if (landing && landing.ok && landing.isPdf) {
    return { outcome: 'download', targets: [{ url: landing.finalUrl ?? landing.url, kind: 'doi-direct-pdf', versionType: 'published', note: 'DOI resolver served a PDF directly' }] }
  }
  if (landing && landing.status === 401) {
    return { outcome: 'restricted', reason: 'publisher_requires_authentication', detail: `DOI resolver returned HTTP 401 at ${landing.finalUrl ?? landing.url}` }
  }
  if (landing && landing.status === 403) {
    return { outcome: 'restricted', reason: 'publisher_forbidden', detail: `DOI resolver returned HTTP 403 at ${landing.finalUrl ?? landing.url}` }
  }
  if (landing && landing.ok && landing.isHtml) {
    const closed = candidate?.isOa === false || String(candidate?.oaStatus ?? '').toLowerCase() === 'closed'
    return {
      outcome: 'restricted',
      reason: closed ? 'closed_access_landing_page' : 'no_open_pdf_declared',
      detail: `DOI resolves to an HTML landing page (${landing.finalUrl ?? landing.url}); no open PDF was declared by any channel`,
    }
  }
  if (landing && !landing.ok && landing.kind === 'http') {
    return { outcome: 'failed', reason: 'doi_resolution_http_error', detail: `DOI resolver returned HTTP ${landing.status}` }
  }
  if (landing && !landing.ok) {
    return { outcome: 'failed', reason: 'doi_resolution_failed', detail: `${landing.kind}: ${landing.reason}` }
  }
  return {
    outcome: 'failed',
    reason: 'no_fulltext_route',
    detail: 'no OA PDF, no arXiv id, no OSF file and no PDF-serving DOI target was found',
  }
}
