// Identity verification: metadata first, then the downloaded file itself.
//
// Two different questions, deliberately answered by two different functions:
//
//   verifyMetadata — do independent sources agree that this work is what the caller asked
//                    for, and is its identifier registered?
//   verifyFile     — is the bytes-on-disk the same work, in a real format, complete?
//
// A DOI resolving is NOT a full text. An HTTP 200 PDF is NOT an identity match. Each
// function returns the individual checks it ran so a report can show which one failed
// instead of a single opaque verdict.
import { inspectDocument } from './formats.js'
import { looksLikeGate, normalizeArxivId, normalizeDoi, normalizeTitle, normalizeYear, titleSimilarity, tokenCoverage } from './text.js'

const MIN_TITLE_UNITS = 8
const MIN_CJK_CHARS = 4

function titleUnits(title) {
  const normalized = normalizeTitle(title)
  return { chars: normalized.replace(/ /g, '').length, cjk: /[\u3400-\u9fff]/.test(normalized) }
}

function check(id, ok, detail) {
  return { id, ok: Boolean(ok), detail }
}

/**
 * Cross-check a candidate against the registration agency and, when possible, Crossref.
 *
 * Missing fields are filled from Crossref before the agreement checks run, but the
 * *source* of every filled field is recorded in `filledFrom`, so a reader can tell an
 * OpenAlex title from a Crossref title.
 */
export async function verifyMetadata(candidate, deps = {}) {
  const checks = []
  const warnings = []
  const filledFrom = {}
  const identity = {
    title: candidate?.title ?? null,
    authors: [...(candidate?.authors ?? [])],
    year: normalizeYear(candidate?.year),
    venue: candidate?.venue ?? null,
    doi: normalizeDoi(candidate?.doi),
    arxivId: normalizeArxivId(candidate?.arxivId),
    osfId: candidate?.osfId ?? null,
    stableId: candidate?.stableId ?? null,
    channels: [...(candidate?.channels ?? [])],
    landingUrl: candidate?.landingUrl ?? null,
    versionType: candidate?.versionType ?? 'unknown',
  }
  if (!identity.stableId) {
    if (identity.doi) identity.stableId = `doi:${identity.doi}`
    else if (identity.arxivId) identity.stableId = `arXiv:${identity.arxivId}`
    else if (identity.osfId) identity.stableId = `OSF:${identity.osfId}`
  }

  const units = titleUnits(identity.title)
  checks.push(check('title_present', units.chars >= (units.cjk ? MIN_CJK_CHARS : MIN_TITLE_UNITS), `title="${String(identity.title ?? '').slice(0, 120)}" units=${units.chars}`))
  checks.push(check('year_present', Boolean(identity.year), `year=${identity.year}`))

  // Crossref by DOI: fills gaps and gives a second independent statement of the identity.
  let crossref = null
  if (identity.doi) {
    crossref = await deps.crossrefByDoi(identity.doi, deps).catch((error) => ({ ok: false, candidates: [], error: { kind: 'threw', message: String(error?.message ?? error) }, attempts: [], elapsedMs: 0 }))
    if (crossref?.candidates?.length) {
      const record = crossref.candidates[0]
      if (!identity.authors.length && record.authors.length) {
        identity.authors = record.authors
        filledFrom.authors = 'crossref'
      }
      if (!identity.year && record.year) {
        identity.year = record.year
        filledFrom.year = 'crossref'
      }
      if (!identity.venue && record.venue) {
        identity.venue = record.venue
        filledFrom.venue = 'crossref'
      }
      const similarity = titleSimilarity(identity.title, record.title)
      checks.push(check('crossref_title_agreement', similarity >= 0.5, `similarity=${similarity.toFixed(2)} crossref="${String(record.title ?? '').slice(0, 100)}"`))
      if (similarity < 0.5) warnings.push('crossref title disagrees with discovery title')
    } else {
      const notFound = crossref && (crossref.notFound || crossref.error?.status === 404)
      checks.push(check('crossref_record', false, notFound ? 'Crossref has no record for this DOI (data-level gap, not access)' : `Crossref lookup failed: ${crossref?.error?.kind ?? 'unknown'}`))
      warnings.push(notFound ? 'crossref_missing' : 'crossref_lookup_failed')
    }
  } else {
    checks.push(check('crossref_record', false, 'skipped: no DOI'))
  }

  // The registration agency is the authority on whether a DOI exists at all.
  let doiHandle = null
  if (identity.doi) {
    doiHandle = await deps.resolveDoiHandle(identity.doi, deps).catch((error) => ({ ok: false, error: { kind: 'threw', message: String(error?.message ?? error) }, attempts: [], elapsedMs: 0 }))
    checks.push(check('doi_registered', doiHandle?.ok && !doiHandle?.deleted, doiHandle?.notFound ? `doi.org reports handle not found for ${identity.doi}` : doiHandle?.ok ? `responseCode=${doiHandle.responseCode ?? 1}` : `doi.org lookup failed: ${doiHandle?.error?.kind ?? 'unknown'}`))
  } else {
    checks.push(check('doi_registered', false, 'skipped: no DOI (stable identifier is used instead)'))
  }

  const hasStableIdentifier = Boolean(identity.doi || identity.arxivId || identity.osfId)
  checks.push(check('stable_identifier', hasStableIdentifier, identity.stableId ?? 'none'))
  const authorsOk = identity.authors.length > 0
  if (!authorsOk) warnings.push('authors_missing_from_all_sources')
  checks.push(check('authors_present', authorsOk, `${identity.authors.length} author(s)`))
  checks.push(check('year_plausible', Boolean(identity.year && identity.year >= 1500 && identity.year <= 2100), `year=${identity.year}`))

  // A single-source, DOI-less, author-less record is not verified: there is nothing to
  // check it against. Two channels agreeing on title+year is the fallback.
  const titleAgreementAcrossChannels = (candidate.channels ?? []).length >= 2 && checks.find((entry) => entry.id === 'crossref_title_agreement')?.ok
  const identityEstablished = hasStableIdentifier || titleAgreementAcrossChannels
  checks.push(check('identity_established', identityEstablished, hasStableIdentifier ? `stable id ${identity.stableId}` : titleAgreementAcrossChannels ? 'two channels agree on title+year' : 'only one unverified source'))

  const failedChecks = checks.filter((entry) => entry.id !== 'crossref_record' && entry.id !== 'doi_registered' && !entry.ok)
  const status = failedChecks.length === 0 ? 'METADATA_VERIFIED' : 'FAILED'
  const reasons = failedChecks.map((entry) => entry.id)
  if (status === 'METADATA_VERIFIED' && (!doiHandle?.ok || !crossref?.candidates?.length) && !identity.arxivId && !identity.osfId) {
    // A DOI that no agency confirms and no second source corroborates is not verified.
    return {
      status: 'FAILED',
      identity,
      checks,
      warnings,
      filledFrom,
      reasons: ['identifier_unconfirmed'],
      crossref: { ok: Boolean(crossref?.candidates?.length), items: crossref?.candidates?.length ?? 0, error: crossref?.error ?? null, attempts: crossref?.attempts ?? [] },
      doiHandle: doiHandle ? { ok: doiHandle.ok, notFound: doiHandle.notFound, responseCode: doiHandle.responseCode, urls: doiHandle.urls, attempts: doiHandle.attempts } : null,
    }
  }

  return {
    status,
    identity,
    checks,
    warnings,
    filledFrom,
    reasons,
    crossref: {
      ok: Boolean(crossref?.candidates?.length),
      items: crossref?.candidates?.length ?? 0,
      error: crossref?.error ?? null,
      attempts: crossref?.attempts ?? [],
      elapsedMs: crossref?.elapsedMs ?? 0,
    },
    doiHandle: doiHandle
      ? { ok: doiHandle.ok, notFound: doiHandle.notFound, deleted: doiHandle.deleted, responseCode: doiHandle.responseCode, urls: doiHandle.urls, attempts: doiHandle.attempts, elapsedMs: doiHandle.elapsedMs }
      : null,
  }
}

/**
 * Verify the downloaded bytes.
 *
 * Returns status FILE_VERIFIED only when the format is real, the container is complete and
 * at least one identity signal was actually observed in the file. Otherwise the status
 * stays DOWNLOADED with the reason attached — "we have bytes" and "we have the paper" are
 * separate claims and this function refuses to blur them.
 */
export function verifyFile(buffer, identity) {
  const inspection = inspectDocument(buffer)
  const checks = []
  const evidence = []
  const reasons = []

  checks.push(check('non_empty', buffer.length > 1024, `${buffer.length} bytes`))
  const formatOk = inspection.format === 'pdf' || inspection.format === 'docx'
  checks.push(check('format_supported', formatOk, `sniffed=${inspection.format}`))
  if (inspection.format === 'html') {
    checks.push(check('not_gate_page', !looksLikeGate(inspection.textSample), looksLikeGate(inspection.textSample) ? 'HTML markers of a login/paywall page' : 'HTML, not a document'))
    reasons.push('not_a_document')
  } else {
    checks.push(check('not_gate_page', true, 'binary document, no HTML gate markers'))
  }
  if (inspection.format === 'pdf') {
    checks.push(check('magic_ok', inspection.magicOk, `%PDF- at offset ${inspection.magicOffset}`))
    checks.push(check('complete', inspection.eofOk, inspection.eofOk ? '%%EOF marker present' : 'no %%EOF marker (truncated transfer?)'))
  } else if (inspection.format === 'docx') {
    checks.push(check('magic_ok', inspection.magicOk, 'PK\\x03\\x04 + word/document.xml present'))
    checks.push(check('complete', inspection.eofOk, 'zip central directory readable'))
  } else {
    checks.push(check('magic_ok', false, `unsupported format ${inspection.format}`))
    checks.push(check('complete', false, 'not a document'))
  }

  const text = inspection.textSample ?? ''
  const normalizedText = normalizeTitle(text)

  const doi = normalizeDoi(identity?.doi)
  const doiInText = doi ? text.toLowerCase().includes(doi) : false
  if (doi) evidence.push({ kind: doiInText ? 'doi_in_text' : 'doi_absent_from_text', detail: doi })

  const xmp = inspection.xmpTitle ?? null
  const metadataTitleSimilarity = xmp && identity?.title ? titleSimilarity(xmp, identity.title) : null
  if (xmp && identity?.title) {
    evidence.push({ kind: metadataTitleSimilarity >= 0.8 ? 'title_in_document_metadata' : 'title_differs_in_document_metadata', detail: `${xmp} (similarity ${metadataTitleSimilarity.toFixed(2)})` })
  }

  const coverage = identity?.title ? tokenCoverage(identity.title, normalizedText) : 0
  if (identity?.title) evidence.push({ kind: coverage >= 0.6 ? 'title_tokens_in_text' : 'title_tokens_sparse_in_text', detail: `coverage=${coverage.toFixed(2)}` })

  const arxiv = normalizeArxivId(identity?.arxivId)
  const arxivInText = arxiv ? text.toLowerCase().includes(arxiv.replace(/v\d+$/, '').toLowerCase()) : false
  if (arxiv) evidence.push({ kind: arxivInText ? 'arxiv_id_in_text' : 'arxiv_id_absent_from_text', detail: arxiv })

  checks.push(check('identity_evidence', evidence.some((entry) => /^(doi_in_text|title_in_document_metadata|title_tokens_in_text|arxiv_id_in_text)$/.test(entry.kind)), evidence.map((entry) => entry.kind).join(',') || 'no readable text'))

  const hardFailures = checks.filter((entry) => ['non_empty', 'format_supported', 'magic_ok', 'complete', 'not_gate_page'].includes(entry.id) && !entry.ok)
  const identityOk = checks.find((entry) => entry.id === 'identity_evidence')?.ok
  for (const entry of hardFailures) reasons.push(entry.id)
  if (!identityOk) reasons.push('identity_unverified')

  return {
    status: hardFailures.length === 0 && identityOk ? 'FILE_VERIFIED' : 'DOWNLOADED',
    format: inspection.format,
    bytes: buffer.length,
    checks,
    evidence,
    reasons,
    // Stored with the record so a reader knows what was actually read, not what was hoped.
    inspection: {
      format: inspection.format,
      version: inspection.version ?? null,
      streamsSeen: inspection.streamsSeen,
      inflatedBytes: inspection.inflatedBytes,
      textExtracted: inspection.textExtracted,
      xmpTitle: inspection.xmpTitle ?? null,
      textChars: (inspection.textSample ?? '').length,
      error: inspection.error ?? null,
    },
  }
}
