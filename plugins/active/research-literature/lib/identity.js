// Identity: four different identifiers for four different questions.
//
//   Work ID       — "is this the same scholarly work?"        stable across versions, editions,
//                     translations, corrections and retractions.
//   Version ID    — "which version of that work?"             published / accepted / preprint /
//                     corrected / retracted. One work, many of these.
//   Content Hash  — "are these the same bytes?"               sha256 of the payload. Belongs
//                     to bytes, not to a work: two different works can share a hash only if
//                     someone republished one as the other, and one work legitimately has
//                     several hashes (preprint, published, a re-scan).
//   Artifact Ref  — "where can this exact content be checked?" hash + url + size + format.
//                     A mirror of the same bytes is the same artifact; a different byte
//                     stream is a different one even at the same URL.
//
// Collapsing these is how literature tools lie. "Same title" is not the same work (two
// papers can be called "Digital Divide in China"). "Same DOI in the file" is not the same
// work either — a DOI printed in a reference list is a citation, not an identity. The rules
// below are written so that every ambiguous case resolves to *not the same*, because a false
// merge silently deletes a distinct work while a false split only costs one extra record.
//
// Three-party responsibility, stated once so it stops being ambiguous:
//
//   literature (this bundle) — the only component that may *decide* identity. It computes
//       hashes, applies the rules below, and writes the record. Its verdicts carry the
//       evidence that produced them.
//   litdb    — an index *over* literature records, for search. Never authoritative: it may
//       be stale, partial, or built from another profile entirely. Reading a work ID out of
//       litdb and treating it as verification is a category error.
//   host     — owns session, workspace and policy: where the store lives, who may read it.
//       It must not decide scholarly identity, and the presence of a record in a workspace
//       proves nothing about what work the record describes.
import { createHash } from 'node:crypto'
import { normalizeArxivId, normalizeDoi, normalizeTitle, normalizeYear, titleSimilarity, titleTokens } from './text.js'

export const ID_KINDS = Object.freeze(['work', 'version', 'content', 'artifact'])

export const VERSION_TYPES = Object.freeze(['published', 'accepted', 'preprint', 'corrected', 'retracted', 'unknown'])

export const KNOWLEDGE_STATUS = Object.freeze(['current', 'corrected', 'retracted', 'withdrawn', 'unknown'])

function sha256(input) {
  return createHash('sha256').update(input).digest('hex')
}

function shortHash(text, length = 12) {
  return sha256(text).slice(0, length)
}

/** First author's surname-ish token, lowercased: "Lai Peisheng" → "lai"; "赖自清" → "赖". */
export function firstAuthorKey(authors) {
  const first = Array.isArray(authors) ? authors.find((entry) => typeof entry === 'string' && entry.trim() !== '') : null
  if (!first) return null
  const trimmed = first.trim()
  if (/[\u3400-\u9fff]/.test(trimmed)) return trimmed.replace(/\s+/g, '').slice(0, 2).toLowerCase()
  const parts = trimmed.split(/\s+/).filter(Boolean)
  const surname = parts.length > 1 && /,/.test(trimmed) ? parts[0].replace(/,/g, '') : parts[0]
  return normalizeTitle(surname) || null
}

/**
 * Work identity.
 *
 * Identifier first (DOI, then arXiv without version, then OSF without version) because those
 * are the only claims another party can check. Without one, title+year+first author — three
 * independent agreeing facts — and *only* then, with a stated weak confidence, title+year.
 * A bare title never becomes a work ID on its own.
 */
export function workIdFor(candidate) {
  const doi = normalizeDoi(candidate?.doi)
  if (doi) return { id: `work:doi:${doi}`, basis: 'doi', strength: 'identifier', key: doi }
  const arxiv = normalizeArxivId(candidate?.arxivId)
  if (arxiv) {
    const base = arxiv.replace(/v\d+$/, '')
    return { id: `work:arxiv:${base}`, basis: 'arxiv', strength: 'identifier', key: base }
  }
  const osf = typeof candidate?.osfId === 'string' && candidate.osfId.trim() !== '' ? candidate.osfId.trim().replace(/_v\d+$/, '').toLowerCase() : null
  if (osf) return { id: `work:osf:${osf}`, basis: 'osf', strength: 'identifier', key: osf }
  const title = normalizeTitle(candidate?.title)
  if (title === '') return null
  const year = normalizeYear(candidate?.year)
  const author = firstAuthorKey(candidate?.authors)
  if (author) {
    return { id: `work:ti:${shortHash(`${title}|${year ?? 'unknown'}|${author}`)}`, basis: 'title_year_author', strength: 'title_year_author', key: `${title}|${year ?? 'unknown'}|${author}` }
  }
  // Weak on purpose: title+year collides across journals, translations and series reports.
  // Recorded with a `weak:` prefix so nothing downstream can mistake it for an identifier.
  return { id: `work:ti:weak:${shortHash(`${title}|${year ?? 'unknown'}`)}`, basis: 'title_year', strength: 'weak', key: `${title}|${year ?? 'unknown'}` }
}

/**
 * Version identity — *within* a work.
 *
 * A published version is identified by its own DOI (the version-of-record DOI differs from
 * a preprint DOI, and that difference is exactly the distinction being preserved). A preprint
 * is identified by the platform identifier *including* its version suffix, because arXiv v1
 * and v3 are different files with different text. Anything else falls back to the content
 * hash: if we cannot name the version, we at least name the bytes.
 */
export function versionIdFor(candidate, { contentSha256 = null } = {}) {
  const work = workIdFor(candidate)
  if (!work) return null
  const published = String(candidate?.versionType ?? '') === 'published' || String(candidate?.versionType ?? '') === 'accepted'
  const arxiv = normalizeArxivId(candidate?.arxivId)
  const osf = typeof candidate?.osfId === 'string' && candidate.osfId.trim() !== '' ? candidate.osfId.trim().toLowerCase() : null
  const doi = normalizeDoi(candidate?.doi)
  const knowledge = knowledgeStatusFor(candidate)

  let type = 'unknown'
  if (knowledge === 'retracted') type = 'retracted'
  else if (knowledge === 'corrected') type = 'corrected'
  else if (candidate?.versionType === 'published' || candidate?.versionType === 'accepted') type = published ? 'published' : 'accepted'
  else if (arxiv || candidate?.versionType === 'preprint') type = 'preprint'
  else if (osf) type = 'preprint'

  let key = null
  if (type === 'retracted' || type === 'corrected') key = normalizeDoi(candidate?.updateDoi) ?? contentSha256?.slice(0, 16) ?? 'notice'
  else if (type === 'published' && doi) key = doi
  else if (type === 'preprint' && arxiv) key = arxiv
  else if (type === 'preprint' && osf) key = osf
  else if (contentSha256) key = `h:${contentSha256.slice(0, 16)}`
  else if (doi) key = doi
  else key = 'unversioned'

  return {
    id: `version:${type}@${work.id}#${key}`,
    workId: work.id,
    type,
    key,
    // A version known only by its hash is a version we cannot name; say so.
    identifiedBy: key.startsWith('h:') ? 'content_hash' : 'identifier',
  }
}

/** Retraction/correction state, from metadata only. Never inferred from text. */
export function knowledgeStatusFor(candidate) {
  const update = String(candidate?.updateType ?? '').toLowerCase()
  if (candidate?.isRetracted === true || update === 'retraction' || update === 'removal') return 'retracted'
  if (update === 'correction' || update === 'erratum') return 'corrected'
  if (update === 'withdrawal') return 'withdrawn'
  if (Array.isArray(candidate?.updateTypes) && candidate.updateTypes.some((entry) => String(entry).toLowerCase() === 'retraction')) return 'retracted'
  return 'current'
}

export function contentHashOf(buffer) {
  if (!Buffer.isBuffer(buffer)) return null
  return sha256(buffer)
}

/**
 * Artifact reference: the hash plus everything needed to re-check the same bytes.
 *
 * The URL is provenance, not identity — the same bytes may be served from a publisher, an
 * arXiv mirror and an institutional repository, and all three are one artifact.
 */
export function artifactRefFor({ sha256, url = null, finalUrl = null, bytes = null, format = null }) {
  if (!sha256) return null
  return {
    id: `artifact:sha256:${sha256}`,
    sha256,
    url,
    finalUrl,
    bytes,
    format,
  }
}

/** The full four-part identity of one concrete acquisition. */
export function identityBundle({ candidate, buffer = null, download = null }) {
  const sha256 = buffer ? contentHashOf(buffer) : null
  const work = workIdFor(candidate)
  const version = versionIdFor(candidate, { contentSha256: sha256 })
  return {
    work,
    version,
    content: sha256 ? { sha256, bytes: buffer.length } : null,
    artifact: sha256 ? artifactRefFor({ sha256, url: download?.url ?? null, finalUrl: download?.finalUrl ?? null, bytes: buffer.length, format: download?.contentType ?? null }) : null,
    knowledgeStatus: knowledgeStatusFor(candidate),
    // The rule a reader can check: which contract produced which decision.
    responsibilities: {
      literature: 'decides work/version identity from evidence and computes hashes',
      litdb: 'index over records only; never authoritative for identity',
      host: 'session, workspace and policy; never decides scholarly identity',
    },
  }
}

export const DUPLICATE_KINDS = Object.freeze([
  'same_artifact',
  'same_version',
  'same_work_new_version',
  'different_work_similar_title',
  'different_work',
  'uncertain',
])

/**
 * Classify the relationship between an incoming candidate and an existing record.
 *
 * The distinctions this exists to preserve, each of which has a real-world trigger:
 *   same_artifact            re-fetching the same file from the same or another mirror
 *   same_version             same version, but the bytes differ (a re-scan, a repaired PDF)
 *   same_work_new_version    preprint vs published, arXiv v1 vs v3, correction notice
 *   different_work_similar_title  two papers that share a title (translation, series report)
 *
 * `uncertain` is returned rather than guessed whenever the evidence does not support a
 * merge, and the caller must not merge on `uncertain`.
 */
export function classifyRelation(incoming, existing) {
  const left = incoming ?? {}
  const right = existing ?? {}

  if (left.contentSha256 && right.sha256 && left.contentSha256 === right.sha256) {
    return { kind: 'same_artifact', merge: false, reason: 'identical sha256: the same bytes are already stored' }
  }

  const leftDoi = normalizeDoi(left.doi)
  const rightDoi = normalizeDoi(right.doi)
  if (leftDoi && rightDoi && leftDoi !== rightDoi) {
    const sameTitle = titleSimilarity(left.title, right.title) >= 0.8
    return sameTitle
      ? { kind: 'same_work_new_version', merge: false, reason: `distinct DOIs (${leftDoi} vs ${rightDoi}) with a matching title: a version pair, a correction or a duplicate registration — kept separate` }
      : { kind: 'different_work', merge: false, reason: `distinct DOIs (${leftDoi} vs ${rightDoi})` }
  }
  if (leftDoi && rightDoi && leftDoi === rightDoi) {
    return { kind: 'same_version', merge: true, reason: `same DOI ${leftDoi}` }
  }

  const leftArxiv = normalizeArxivId(left.arxivId)?.replace(/v\d+$/, '') ?? null
  const rightArxiv = normalizeArxivId(right.arxivId)?.replace(/v\d+$/, '') ?? null
  if (leftArxiv && rightArxiv && leftArxiv === rightArxiv) {
    const leftVersion = normalizeArxivId(left.arxivId) ?? ''
    const rightVersion = normalizeArxivId(right.arxivId) ?? ''
    return leftVersion === rightVersion
      ? { kind: 'same_version', merge: true, reason: `same arXiv version ${leftVersion}` }
      : { kind: 'same_work_new_version', merge: false, reason: `arXiv versions ${rightVersion} → ${leftVersion}: different files, kept as separate records` }
  }
  const leftOsf = String(left.osfId ?? '').toLowerCase()
  const rightOsf = String(right.osfId ?? '').toLowerCase()
  if (leftOsf && rightOsf && leftOsf.replace(/_v\d+$/, '') === rightOsf.replace(/_v\d+$/, '')) {
    return leftOsf === rightOsf
      ? { kind: 'same_version', merge: true, reason: `same OSF preprint version ${leftOsf}` }
      : { kind: 'same_work_new_version', merge: false, reason: `OSF versions ${rightOsf} → ${leftOsf}: different files, kept as separate records` }
  }

  const similarity = titleSimilarity(left.title, right.title)
  const leftYear = normalizeYear(left.year)
  const rightYear = normalizeYear(right.year)
  const leftAuthor = firstAuthorKey(left.authors)
  const rightAuthor = firstAuthorKey(right.authors)
  const authorsAgree = leftAuthor !== null && rightAuthor !== null && leftAuthor === rightAuthor
  const authorsDiffer = leftAuthor !== null && rightAuthor !== null && leftAuthor !== rightAuthor

  if (similarity >= 0.9 && authorsDiffer) {
    return { kind: 'different_work_similar_title', merge: false, reason: `titles agree (${similarity.toFixed(2)}) but first authors differ (${rightAuthor} vs ${leftAuthor})` }
  }
  if (similarity >= 0.9 && authorsAgree && leftYear !== null && rightYear !== null && Math.abs(leftYear - rightYear) > 1) {
    return { kind: 'different_work_similar_title', merge: false, reason: `same title and author but years ${rightYear} vs ${leftYear}: a series, a reprint or two distinct reports` }
  }
  if (similarity >= 0.9 && authorsAgree && leftYear === rightYear) {
    return { kind: 'same_version', merge: true, reason: 'title, first author and year agree and neither record carries a conflicting identifier' }
  }
  if (similarity >= 0.7) {
    return { kind: 'uncertain', merge: false, reason: `titles overlap at ${similarity.toFixed(2)} without an identifier to settle it; not merged` }
  }
  return { kind: 'different_work', merge: false, reason: `titles differ (${similarity.toFixed(2)})` }
}

/**
 * Identity verdict for a downloaded file.
 *
 * The load-bearing rule of the whole contract: a DOI string appearing in the file is not
 * identity evidence. It may be a citation. A DOI the *reader* can trust has to be in the
 * front matter — where a publisher prints the article's own identifier — or be corroborated
 * by the title. `zone` is therefore part of the verdict, and `reference_zone_only` is an
 * explicit, non-passing outcome rather than a weaker pass.
 */
export const FRONT_MATTER_CHARS = 6000

export function locateIdentityEvidence({ text = '', identity = {}, xmpTitle = null }) {
  const normalized = String(text ?? '')
  const front = normalized.slice(0, FRONT_MATTER_CHARS)
  const doi = normalizeDoi(identity?.doi)
  const arxiv = normalizeArxivId(identity?.arxivId)
  const evidence = []

  let doiZone = null
  if (doi) {
    const at = normalized.toLowerCase().indexOf(doi)
    if (at >= 0) doiZone = at < FRONT_MATTER_CHARS ? 'front_matter' : 'reference_zone'
    evidence.push({ kind: doiZone ? 'doi_in_text' : 'doi_absent_from_text', zone: doiZone, detail: doiZone ? `${doi} at offset ${at} of ${normalized.length}` : doi })
  }
  let arxivZone = null
  if (arxiv) {
    const bare = arxiv.replace(/v\d+$/, '').toLowerCase()
    const at = normalized.toLowerCase().indexOf(bare)
    if (at >= 0) arxivZone = at < FRONT_MATTER_CHARS ? 'front_matter' : 'reference_zone'
    evidence.push({ kind: arxivZone ? 'arxiv_id_in_text' : 'arxiv_id_absent_from_text', zone: arxivZone, detail: arxivZone ? `${arxiv} at offset ${at}` : arxiv })
  }

  const xmpSimilarity = xmpTitle && identity?.title ? titleSimilarity(xmpTitle, identity.title) : null
  const metadataTitleOk = xmpSimilarity !== null && xmpSimilarity >= 0.8
  if (xmpSimilarity !== null) {
    evidence.push({ kind: metadataTitleOk ? 'title_in_document_metadata' : 'title_differs_in_document_metadata', detail: `${xmpTitle} (similarity ${xmpSimilarity.toFixed(2)})` })
  }

  const tokens = identity?.title ? titleTokens(identity.title) : []
  const coverageOf = (haystack) => {
    if (tokens.length === 0) return 0
    const set = new Set(haystack)
    let hit = 0
    for (const token of tokens) if (set.has(token)) hit += 1
    return hit / tokens.length
  }
  const frontTokens = normalizeTitle(front).split(' ').filter(Boolean)
  const allTokens = normalizeTitle(normalized).split(' ').filter(Boolean)
  const frontCoverage = coverageOf(frontTokens)
  const allCoverage = coverageOf(allTokens)
  if (tokens.length) {
    evidence.push({ kind: coverageOf(frontTokens) >= 0.6 ? 'title_tokens_in_text' : 'title_tokens_sparse_in_text', zone: frontCoverage >= 0.6 ? 'front_matter' : 'sparse', detail: `front coverage=${frontCoverage.toFixed(2)}` })
    if (frontCoverage < 0.6) evidence.push({ kind: coverageOf(allTokens) >= 0.6 ? 'title_tokens_in_text' : 'title_tokens_sparse_in_text', zone: coverageOf(allTokens) >= 0.6 ? 'body_only' : 'sparse', detail: `whole-document coverage=${allCoverage.toFixed(2)}` })
  }

  // A strong signal is one a publisher prints about the article itself: its own DOI, its own
  // arXiv id, its own title — and in the front matter, not in the bibliography.
  const strong = evidence.filter((entry) => {
    if (entry.kind === 'doi_in_text' || entry.kind === 'arxiv_id_in_text') return entry.zone === 'front_matter'
    if (entry.kind === 'title_in_document_metadata') return true
    if (entry.kind === 'title_tokens_in_text') return entry.zone === 'front_matter'
    return false
  })
  const weak = evidence.filter((entry) => {
    if (entry.kind === 'doi_in_text' || entry.kind === 'arxiv_id_in_text') return entry.zone === 'reference_zone'
    if (entry.kind === 'title_tokens_in_text') return entry.zone === 'body_only'
    return false
  })

  return {
    evidence,
    frontMatterChars: FRONT_MATTER_CHARS,
    doiZone,
    arxivZone,
    frontCoverage,
    allCoverage,
    metadataTitleOk,
    strong,
    weak,
    // Passing requires a strong signal. Weak-only is reported as weak-only.
    verified: strong.length > 0,
    verdict: strong.length > 0
      ? `strong evidence: ${strong.map((entry) => `${entry.kind}${entry.zone ? `@${entry.zone}` : ''}`).join(',')}`
      : weak.length > 0
        ? `weak evidence only (${weak.map((entry) => `${entry.kind}@${entry.zone}`).join(',')}): a DOI or a title that appears only away from the front matter cannot identify the file — it may be a citation`
        : 'no identity evidence in the readable text',
  }
}
