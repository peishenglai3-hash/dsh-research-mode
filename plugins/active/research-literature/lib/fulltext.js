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

/** Ordered, de-duplicated list of openly published full-text targets. */
export function buildFulltextTargets(candidate) {
  const targets = []
  const push = (url, kind, versionType, note) => {
    if (!url || typeof url !== 'string') return
    const trimmed = url.trim()
    if (trimmed === '') return
    if (targets.some((entry) => entry.url === trimmed)) return
    targets.push({ url: trimmed, kind, versionType, note: note ?? null })
  }

  const arxivId = normalizeArxivId(candidate?.arxivId)
  if (arxivId) {
    // arXiv serves every accepted submission as a PDF; the abs page is the citable form.
    push(`https://arxiv.org/pdf/${arxivId}`, 'arxiv', 'preprint', 'arXiv public PDF')
  }
  if (candidate?.primaryFile?.downloadUrl) {
    push(candidate.primaryFile.downloadUrl, 'preprint-file', 'preprint', `OSF file ${candidate.primaryFile.name ?? ''}`.trim())
  }
  if (candidate?.pdfUrl) {
    const kind = /arxiv\.org\/pdf\//i.test(candidate.pdfUrl) ? 'arxiv' : 'open-access-pdf'
    push(candidate.pdfUrl, kind, candidate.versionType === 'published' ? 'published' : 'preprint', 'metadata-declared OA PDF')
  }
  if (candidate?.landingUrl && /\.pdf(?:$|\?)/i.test(candidate.landingUrl)) {
    push(candidate.landingUrl, 'landing-pdf', candidate.versionType ?? 'published', 'landing URL is itself a PDF')
  }
  return targets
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
