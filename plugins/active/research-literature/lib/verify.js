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
import { locateIdentityEvidence, knowledgeStatusFor } from './identity.js'
import { scanForInjection } from './safety.js'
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
  // Retraction/correction is orthogonal to access: a retracted paper is still downloadable,
  // and the record must say so instead of presenting it as current knowledge.
  const knowledgeStatus = knowledgeStatusFor(candidate)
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
  // Reported, not gated. A registered identifier is the strongest basis but not the only one;
  // `identity_established` below decides, and it accepts channel agreement.
  checks.push(check('stable_identifier', hasStableIdentifier, identity.stableId ?? 'none (see identity_established)'))
  const authorsOk = identity.authors.length > 0
  if (!authorsOk) warnings.push('authors_missing_from_all_sources')
  checks.push(check('authors_present', authorsOk, `${identity.authors.length} author(s)`))
  checks.push(check('year_plausible', Boolean(identity.year && identity.year >= 1500 && identity.year <= 2100), `year=${identity.year}`))

  // A single-source, DOI-less, author-less record is not verified: there is nothing to
  // check it against. But a DOI is NOT the only way to establish an identity — Chinese
  // social-science articles frequently have no registered DOI at all, and requiring one
  // would make the whole Chinese-language literature permanently unverifiable. Two
  // independent channels agreeing on title+year+authors is a real, checkable basis, and
  // `mergeDiscovery` only puts two channels in one candidate when they already agreed.
  const channels = [...new Set(candidate.channels ?? [])]
  const multiChannel = channels.length >= 2
  const identityEstablished = hasStableIdentifier || multiChannel
  checks.push(check(
    'identity_established',
    identityEstablished,
    hasStableIdentifier
      ? `stable id ${identity.stableId}`
      : multiChannel
        ? `${channels.length} independent channels agree on this work: ${channels.join(', ')}`
        : 'one source, no identifier: nothing to corroborate the title against',
  ))
  if (!hasStableIdentifier && multiChannel) warnings.push('no_registered_identifier_identity_from_channel_agreement')
  // Reported, not gated: a retracted paper still *is* that paper (identity), and refusing it
  // outright would hide a fact worth recording. It is surfaced on `knowledgeStatus` instead,
  // and the state gate stays about identity and access only.
  checks.push(check('no_retraction_notice', knowledgeStatus === 'current', knowledgeStatus === 'current' ? 'no retraction/correction notice in the metadata' : `metadata reports ${knowledgeStatus}`))
  if (knowledgeStatus !== 'current') warnings.push(`knowledge_status_${knowledgeStatus}`)

  const INFORMATIONAL = new Set(['crossref_record', 'doi_registered', 'no_retraction_notice', 'stable_identifier'])
  const failedChecks = checks.filter((entry) => !INFORMATIONAL.has(entry.id) && !entry.ok)
  const status = failedChecks.length === 0 ? 'METADATA_VERIFIED' : 'FAILED'
  const reasons = failedChecks.map((entry) => entry.id)
  // If the identity rests on a DOI, two independent parties have to agree that the DOI
  // exists: the registration agency (doi.org handle) or Crossref. A DOI that OpenAlex
  // invented or normalized wrong fails here even though every other check passed.
  const doiRestingUnconfirmed = Boolean(identity.doi) && !doiHandle?.ok && !crossref?.candidates?.length
  if (status === 'METADATA_VERIFIED' && doiRestingUnconfirmed) {
    return {
      status: 'FAILED',
      identity: { ...identity, knowledgeStatus },
      knowledgeStatus,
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
    identity: { ...identity, knowledgeStatus },
    knowledgeStatus,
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
  // Identity evidence is graded by *where* in the document it appears. A DOI printed in a
  // reference list is a citation, not an identifier, and treating it as one is how a wrong
  // file gets ingested as the right paper. See identity.js locateIdentityEvidence().
  const located = locateIdentityEvidence({ text, identity, xmpTitle: inspection.xmpTitle ?? null })
  evidence.push(...located.evidence)

  const identityOk = located.verified
  checks.push(check('identity_evidence', identityOk, located.verdict))

  const hardFailures = checks.filter((entry) => ['non_empty', 'format_supported', 'magic_ok', 'complete', 'not_gate_page'].includes(entry.id) && !entry.ok)
  for (const entry of hardFailures) reasons.push(entry.id)
  if (!identityOk) reasons.push(located.weak.length > 0 ? 'identity_reference_zone_only' : 'identity_unverified')

  return {
    // `reviewRequired` is set when the file looks like a real document but the only identity
    // signals sit away from the front matter. That is precisely the case a human can settle
    // in a few seconds and no rule here can settle at all.
    status: hardFailures.length === 0 && identityOk ? 'FILE_VERIFIED' : 'DOWNLOADED',
    format: inspection.format,
    bytes: buffer.length,
    checks,
    evidence,
    identityLocator: {
      frontMatterChars: located.frontMatterChars,
      doiZone: located.doiZone,
      arxivZone: located.arxivZone,
      frontCoverage: located.frontCoverage,
      allCoverage: located.allCoverage,
      metadataTitleOk: located.metadataTitleOk,
      strong: located.strong.map((entry) => ({ kind: entry.kind, zone: entry.zone ?? null })),
      weak: located.weak.map((entry) => ({ kind: entry.kind, zone: entry.zone ?? null })),
      verdict: located.verdict,
    },
    reviewRequired: hardFailures.length === 0 && !identityOk,
    reasons,
    // The file's own text is untrusted. Scanning it here means every caller — tool, CLI,
    // report — carries the finding, and none of them has to remember to look.
    contentSafety: scanForInjection(text),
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
