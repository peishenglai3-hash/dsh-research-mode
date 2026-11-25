// Text normalization and identity helpers for research-literature.
//
// Nothing here touches the network or the filesystem: every function is a pure
// transformation, so the identity rules that decide "is this the same paper?" can be
// tested exactly, without a fixture server.
//
// The rules are deliberately conservative. A false merge silently deletes a distinct
// work; a false duplicate only costs one extra record. Every ambiguous case therefore
// resolves to "not the same".

const DIACRITICS = /[\u0300-\u036f]/g
const CJK = /[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff]/

/** Lowercase ASCII DOI with publisher prefixes removed. Returns null when not a DOI. */
export function normalizeDoi(input) {
  if (typeof input !== 'string') return null
  let value = input.trim()
  if (value === '') return null
  value = value
    .replace(/^doi:\s*/i, '')
    .replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '')
    .replace(/^https?:\/\/doi\.org\//i, '')
  // Trailing punctuation sneaks in from citation strings and from sentence ends.
  value = value.replace(/[.,;:)\]}'"]+$/, '').replace(/^[([{'"]+/, '')
  value = value.toLowerCase()
  if (!/^10\.\d{4,9}\/\S+$/.test(value)) return null
  return value
}

/** Extract the first DOI-looking substring from free text, or null. */
export function findDoi(text) {
  if (typeof text !== 'string') return null
  const match = text.match(/10\.\d{4,9}\/[^\s"'<>,;)\]]+/)
  return match ? normalizeDoi(match[0]) : null
}

/** arXiv identifier in either the modern (2403.14702v1) or legacy (cs/0112017) form. */
export function normalizeArxivId(input) {
  if (typeof input !== 'string') return null
  let value = input.trim()
  if (value === '') return null
  value = value
    .replace(/^https?:\/\/arxiv\.org\/(?:abs|pdf)\//i, '')
    .replace(/^arxiv:\s*/i, '')
    .replace(/\.pdf$/i, '')
  const modern = value.match(/^(\d{4}\.\d{4,5})(v\d+)?$/)
  if (modern) return `${modern[1]}${modern[2] ?? ''}`
  const legacy = value.match(/^([a-z-]+(?:\.[a-z]{2})?\/\d{7})(v\d+)?$/i)
  if (legacy) return `${legacy[1]}${legacy[2] ?? ''}`
  return null
}

/**
 * Fold a title to a comparison key.
 *
 * Keeps CJK characters (Chinese titles have no word separators, so dropping them would
 * leave almost nothing) and folds everything else to lowercase ASCII words separated by
 * single spaces. NFKD plus diacritic stripping makes "Bourdieu" and "Bourdieu" with a
 * combining accent compare equal without a Unicode table.
 */
export function normalizeTitle(input) {
  if (typeof input !== 'string') return ''
  return input
    .normalize('NFKD')
    .replace(DIACRITICS, '')
    .toLowerCase()
    .replace(/[^a-z0-9\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ')
}

/** Distinctive tokens for fuzzy title matching: everything except stopwords and 1-char noise. */
export function titleTokens(input) {
  const normalized = normalizeTitle(input)
  if (normalized === '') return []
  const parts = normalized.split(' ')
  const out = new Set()
  for (const part of parts) {
    if (part.length >= 2) out.add(part)
  }
  // A Chinese title with no spaces still needs tokens: use character bigrams.
  if (out.size <= 1 && CJK.test(normalized)) {
    const chars = [...normalized.replace(/ /g, '')]
    for (let i = 0; i + 1 < chars.length; i += 1) out.add(chars[i] + chars[i + 1])
  }
  return [...out]
}

/** 0..1 share of `needle` tokens present in `haystack` (as a normalized string). */
export function tokenCoverage(needle, haystackNormalized) {
  const tokens = titleTokens(needle)
  if (tokens.length === 0) return 0
  let hit = 0
  for (const token of tokens) if (haystackNormalized.includes(token)) hit += 1
  return hit / tokens.length
}

/**
 * Jaccard-ish title agreement: the share of the shorter token set that appears in the
 * longer one. Robust to subtitle differences in one direction and to truncation in one
 * direction; not a symmetric edit distance, and it does not need to be — it only gates a
 * "same work?" decision that a DOI check has already failed to settle.
 */
export function titleSimilarity(left, right) {
  const a = titleTokens(left)
  const b = titleTokens(right)
  if (a.length === 0 || b.length === 0) return 0
  const setB = new Set(b)
  const setA = new Set(a)
  let shared = 0
  for (const token of setA) if (setB.has(token)) shared += 1
  const shorter = Math.min(setA.size, setB.size)
  return shorter === 0 ? 0 : shared / shorter
}

export function normalizeYear(input) {
  if (typeof input === 'number' && Number.isInteger(input) && input > 1200 && input < 2200) return input
  if (typeof input !== 'string') return null
  const match = input.match(/(1[5-9]\d{2}|20\d{2}|21\d{2})/)
  return match ? Number.parseInt(match[1], 10) : null
}

/**
 * Stable identity key for dedupe and for the record directory name.
 *
 * Order of authority, exactly as the work package requires: DOI first, then a stable
 * platform identifier, then normalized title+year. A candidate with all three missing is
 * not ingestible at all, so the caller never reaches this function with an empty object.
 */
export function identityKey(candidate) {
  const doi = normalizeDoi(candidate?.doi)
  if (doi) return `doi:${doi}`
  const arxiv = normalizeArxivId(candidate?.arxivId)
  if (arxiv) return `arxiv:${arxiv.replace(/v\d+$/, '')}`
  const osf = typeof candidate?.osfId === 'string' ? candidate.osfId.trim().replace(/_v\d+$/, '') : ''
  if (osf) return `osf:${osf.toLowerCase()}`
  const title = normalizeTitle(candidate?.title)
  const year = normalizeYear(candidate?.year)
  if (title === '') return null
  return `title:${title}|${year ?? 'unknown'}`
}

export function decodeHtmlEntities(text) {
  if (typeof text !== 'string') return ''
  const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }
  return text.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (whole, body) => {
    if (body[0] === '#') {
      const hex = body[1] === 'x' || body[1] === 'X'
      const code = Number.parseInt(hex ? body.slice(2) : body.slice(1), hex ? 16 : 10)
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : whole
    }
    const lower = body.toLowerCase()
    return Object.prototype.hasOwnProperty.call(named, lower) ? named[lower] : whole
  })
}

/** Collapse runs of whitespace, including the ideographic space used by Chinese pages. */
export function collapseWs(text) {
  return String(text ?? '').replace(/[\s\u3000]+/g, ' ').trim()
}

/**
 * Read Highwire/Google-Scholar `citation_*` meta tags out of a landing page.
 *
 * This is the discovery channel that matters for Chinese social science: a large share of
 * Chinese journal platforms (Magtech, ijournals, university journals) publish these tags
 * and nothing else machine-readable, and almost none of them are in Crossref.
 */
export function parseCitationMeta(html) {
  const out = {
    title: null,
    authors: [],
    issued: null,
    journal: null,
    doi: null,
    pdfUrl: null,
    issn: null,
    volume: null,
    issue: null,
    firstPage: null,
    ogTitle: null,
    siteName: null,
  }
  if (typeof html !== 'string') return out
  const metaTags = [...html.matchAll(/<meta\b[^>]*>/gi)].map((m) => m[0])
  const attrs = (tag) => {
    const map = {}
    for (const m of tag.matchAll(/([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*("([^"]*)"|'([^']*)')/g)) {
      map[m[1].toLowerCase()] = decodeHtmlEntities(m[3] ?? m[4] ?? '')
    }
    return map
  }
  const authors = []
  for (const tag of metaTags) {
    const a = attrs(tag)
    const key = (a.name ?? a.property ?? '').toLowerCase()
    const content = collapseWs(a.content ?? '')
    if (content === '') continue
    if (key === 'citation_title') out.title ??= content
    else if (key === 'citation_author' || key === 'citation_authors') authors.push(content)
    else if (key === 'citation_publication_date' || key === 'citation_date') out.issued ??= content
    else if (key === 'citation_journal_title') out.journal ??= content
    else if (key === 'citation_doi' || key === 'dc.identifier') out.doi ??= findDoi(content) ?? out.doi
    else if (key === 'citation_pdf_url') out.pdfUrl ??= content
    else if (key === 'citation_issn') out.issn ??= content
    else if (key === 'citation_volume') out.volume ??= content
    else if (key === 'citation_issue') out.issue ??= content
    else if (key === 'citation_firstpage') out.firstPage ??= content
    else if (key === 'og:title') out.ogTitle ??= content
    else if (key === 'og:site_name') out.siteName ??= content
  }
  if (out.title === null && out.ogTitle !== null) out.title = out.ogTitle
  // Splitting on whitespace is the only separator Highwire gives; a single field carrying
  // "雒自新 薛青青" is two authors, not one name with a space.
  out.authors = authors
    .flatMap((entry) => (CJK.test(entry) ? entry.split(/\s+/).filter(Boolean) : [entry]))
    .map((entry) => collapseWs(entry))
    .filter(Boolean)
  return out
}

/** Cheap markers of an interstitial login / paywall / error page. */
export function looksLikeGate(text) {
  const head = String(text ?? '').slice(0, 8000).toLowerCase()
  if (head === '') return false
  const markers = [
    'sign in to continue',
    'log in to continue',
    'login required',
    'please log in',
    'institutional access',
    'access denied',
    '403 forbidden',
    'captcha',
    'cloudflare',
    'enable javascript and cookies',
    'purchase this article',
    'rent this article',
    'get access',
  ]
  return markers.some((marker) => head.includes(marker))
}

/** Human-readable first line of an error, bounded, for reports. */
export function errorBrief(error, max = 300) {
  const message = error instanceof Error ? error.message : String(error ?? '')
  const oneLine = collapseWs(message).replace(/[\r\n]+/g, ' ')
  return oneLine.length > max ? `${oneLine.slice(0, max)}…` : oneLine
}
