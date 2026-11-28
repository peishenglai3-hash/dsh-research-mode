// Relevance: "is this candidate about what was asked", kept strictly separate from
// "can this candidate be downloaded".
//
// Why this file exists
// --------------------
// The W05 ranking scored a candidate by whether it carried a DOI (+30), a declared PDF
// (+25) and an OA flag (+20), with a citation-count bonus on top — and topical fit was not
// in the formula at all. A measured consequence, 2026-11-28, query "中国城乡数字鸿沟 教育":
// every open-access hit scored 90–95.8 while four substantively on-topic closed-access
// articles all scored exactly 15 (title+authors+year, nothing else). The ordering was a
// download-feasibility ordering wearing a relevance label. This module replaces that, for
// sorting, with dimensions that only describe fit:
//
//   topic       — how much of the query's content is present in the candidate's own text
//   object      — whether the population/place the query names is the one studied
//   method      — only when the query names a method
//   sourceType  — only when the query names a kind of publication
//   time        — only when the query names a year
//
// Availability is computed too, but it is returned in its own field and NEVER enters the
// relevance number. A high-relevance item that cannot be downloaded stays at its relevance
// position and says so; it is not demoted into invisibility.
//
// What this is not
// ----------------
// It is a lexical/gazetteer model. It has no semantics. It will rank a paper that says
// "digital divide" over one that makes the same argument in different words, and it cannot
// tell a deep engagement from a passing mention. Every score ships with the evidence that
// produced it so a reader can disagree with the ranking instead of having to trust it.
import { BRIDGE, METHOD_TERMS, METHOD_TERMS_EN, OBJECT_TERMS, OBJECT_TERMS_EN, SOURCE_TYPE_TERMS, SOURCE_TYPE_TERMS_EN, STOPWORDS_CJK, STOPWORDS_EN } from './lexicon.js'

/** Dimension weights, fixed before the retained evaluation set was run. */
export const WEIGHTS = Object.freeze({ topic: 0.55, object: 0.2, method: 0.1, sourceType: 0.1, time: 0.05 })

/** A cross-script (bridged) match is weaker evidence of fit than a literal one. */
export const BRIDGE_DISCOUNT = 0.8

const MIN_CJK_MATCH = 2
const CJK = /[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff]/
const CJK_G = /[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff]/g
const LATIN_WORD = /[a-z0-9]+(?:['’-][a-z0-9]+)*/g

// Reverse of BRIDGE: English rendering → the Chinese term it came from. Built once, so a
// Chinese query can match an English title and an English query a Chinese title.
const BRIDGE_REVERSE = (() => {
  const map = new Map()
  for (const [term, renderings] of Object.entries(BRIDGE)) {
    for (const rendering of renderings) {
      const key = rendering.toLowerCase()
      if (!map.has(key)) map.set(key, new Set())
      map.get(key).add(term)
    }
  }
  return map
})()

function hasCjk(text) {
  return CJK.test(String(text ?? ''))
}

/** Lowercase, strip diacritics, keep CJK and [a-z0-9] as words, collapse spaces. */
export function normalizeText(input) {
  if (typeof input !== 'string') return ''
  return input
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ')
}

function compact(text) {
  return normalizeText(text).replace(/ /g, '')
}

/** Mark [start,end) ranges, longest-first, without letting a later match overwrite an earlier one. */
function markFirstClaim(text, terms, marks, value) {
  const ordered = [...new Set(terms)].filter(Boolean).sort((a, b) => b.length - a.length)
  for (const term of ordered) {
    if (term.length === 0) continue
    let from = 0
    for (;;) {
      const at = text.indexOf(term, from)
      if (at < 0) break
      let free = true
      for (let i = at; i < at + term.length; i += 1) if (marks[i] !== 0) free = false
      if (free) {
        for (let i = at; i < at + term.length; i += 1) marks[i] = value
        from = at + term.length
      } else {
        from = at + 1
      }
    }
  }
}

/**
 * Turn a free-text query into a model the scorer can use.
 *
 * The original string is preserved verbatim: a report must be able to show what was asked,
 * not a normalized shadow of it.
 */
export function parseQuery(query) {
  const original = typeof query === 'string' ? query : ''
  const normalized = normalizeText(original)
  const compactQuery = normalized.replace(/ /g, '')
  const latinWordsAll = normalized.match(LATIN_WORD) ?? []
  const latinWords = latinWordsAll.filter((word) => !STOPWORDS_EN.has(word))

  // Marks over the space-free CJK string: 0 = unclaimed, 1 = protected by a known term,
  // 2 = filler (excluded from the coverage denominator).
  const marks = new Uint8Array(compactQuery.length)
  const knownTerms = []
  for (const term of [...OBJECT_TERMS, ...METHOD_TERMS, ...SOURCE_TYPE_TERMS, ...Object.keys(BRIDGE)]) {
    if (hasCjk(term)) knownTerms.push(compact(term))
  }
  markFirstClaim(compactQuery, knownTerms, marks, 1)
  markFirstClaim(compactQuery, STOPWORDS_CJK.map(compact), marks, 2)

  let contentChars = 0
  for (let i = 0; i < marks.length; i += 1) if (marks[i] !== 2) contentChars += 1

  const objectTerms = OBJECT_TERMS.filter((term) => compactQuery.includes(term))
  const objectTermsEn = OBJECT_TERMS_EN.filter((term) => {
    const words = normalized.split(' ')
    return words.includes(term) || normalized.includes(` ${term} `) || normalized === term
  })
  const methodTerms = METHOD_TERMS.filter((term) => compactQuery.includes(term))
  const methodTermsEn = METHOD_TERMS_EN.filter((term) => normalized.split(' ').includes(term))
  const sourceTypeTerms = SOURCE_TYPE_TERMS.filter((term) => compactQuery.includes(term))
  const sourceTypeTermsEn = SOURCE_TYPE_TERMS_EN.filter((term) => normalized.split(' ').includes(term))
  const years = [...String(original).matchAll(/\b(1[5-9]\d{2}|20\d{2}|21\d{2})\b/g)].map((match) => Number(match[1]))

  const longestCjkTerm = [...knownTerms].filter((term) => compactQuery.includes(term)).sort((a, b) => b.length - a.length)[0] ?? ''
  const longestLatinTerm = [...methodTermsEn, ...sourceTypeTermsEn, ...latinWords].sort((a, b) => b.length - a.length)[0] ?? ''

  const scripts = new Set()
  if (compactQuery.length > 0) scripts.add('cjk')
  if (latinWords.length > 0) scripts.add('latin')

  return {
    original,
    normalized,
    compactQuery,
    scripts: [...scripts],
    marks,
    contentChars,
    latinWords,
    objectTerms,
    objectTermsEn,
    methodTerms,
    methodTermsEn,
    sourceTypeTerms,
    sourceTypeTermsEn,
    yearToken: years.length ? years[0] : null,
    longestCjkTerm,
    longestLatinTerm,
    constrained: {
      object: objectTerms.length > 0 || objectTermsEn.length > 0,
      method: methodTerms.length > 0 || methodTermsEn.length > 0,
      sourceType: sourceTypeTerms.length > 0 || sourceTypeTermsEn.length > 0,
      time: years.length > 0,
    },
  }
}

/**
 * Greedy longest-match cover of the query's CJK content by substrings of `haystack`.
 *
 * Greedy-left-longest is deliberate: it produces a small set of long, explainable segments
 * ("数字鸿沟" rather than "数字"+"鸿沟") and the evidence line can name exactly which
 * ones matched. A stopword position inside a match does not block it — the phrase is real —
 * but it is not counted in the denominator either.
 */
export function cjkCover(model, haystackCompact) {
  const { compactQuery, marks } = model
  const covered = new Uint8Array(compactQuery.length)
  const segments = []
  let i = 0
  while (i < compactQuery.length) {
    if (covered[i] || marks[i] === 2) {
      i += 1
      continue
    }
    let matched = 0
    const maxLength = Math.min(compactQuery.length - i, 40)
    for (let length = maxLength; length >= MIN_CJK_MATCH; length -= 1) {
      const piece = compactQuery.slice(i, i + length)
      if (piece.length < MIN_CJK_MATCH) continue
      if (haystackCompact.includes(piece)) {
        matched = length
        break
      }
    }
    if (matched >= MIN_CJK_MATCH) {
      let contentHit = 0
      for (let k = i; k < i + matched; k += 1) {
        covered[k] = 1
        if (marks[k] !== 2) contentHit += 1
      }
      segments.push({ text: compactQuery.slice(i, i + matched), length: matched, contentChars: contentHit, via: 'literal' })
      i += matched
    } else {
      i += 1
    }
  }
  return segments
}

/** Longest contiguous run of query words that appears contiguously in the candidate. */
function latinPhraseCover(model, haystackNormalized) {
  const words = model.latinWords
  const segments = []
  const used = new Set()
  for (let length = Math.min(4, words.length); length >= 1; length -= 1) {
    for (let start = 0; start + length <= words.length; start += 1) {
      const slice = words.slice(start, start + length)
      if (slice.some((_word, offset) => used.has(start + offset))) continue
      const phrase = slice.join(' ')
      if (haystackNormalized.includes(phrase)) {
        for (let offset = 0; offset < length; offset += 1) used.add(start + offset)
        segments.push({ text: phrase, length, units: length, via: 'literal' })
        break
      }
    }
  }
  return segments
}

/**
 * Bridged matches: query terms that appear in the candidate only through the cross-script
 * dictionary. Reported separately because translated evidence is weaker and a reader must
 * be able to see that translation did the work.
 */
function bridgedSegments(model, haystackNormalized) {
  const segments = []
  const encountered = new Set()
  for (let i = 0; i < model.compactQuery.length; i += 1) {
    for (let length = Math.min(8, model.compactQuery.length - i); length >= MIN_CJK_MATCH; length -= 1) {
      const piece = model.compactQuery.slice(i, i + length)
      const renderings = BRIDGE[piece]
      if (!renderings) continue
      if (encountered.has(piece) || encountered.has(piece.slice(0, 1) + i)) continue
      const hit = renderings.find((rendering) => haystackNormalized.includes(rendering.toLowerCase()))
      if (!hit) continue
      let contentHit = 0
      for (let k = i; k < i + length; k += 1) if (model.marks[k] !== 2) contentHit += 1
      if (contentHit === 0) continue
      encountered.add(piece)
      segments.push({ text: piece, length, contentChars: contentHit, via: 'bridge', rendering: hit })
      break
    }
  }
  return segments
}

/** English query terms that reach a Chinese title only through the reverse bridge. */
function reversedBridgeSegments(model, haystackCompact) {
  const segments = []
  const words = model.latinWords
  for (let start = 0; start < words.length; start += 1) {
    for (let length = Math.min(4, words.length - start); length >= 1; length -= 1) {
      const phrase = words.slice(start, start + length).join(' ')
      const terms = BRIDGE_REVERSE.get(phrase)
      if (!terms) continue
      const hit = [...terms].find((term) => haystackCompact.includes(compact(term)))
      if (!hit) continue
      segments.push({ text: phrase, length, units: length * 2, via: 'bridge', rendering: hit })
      start += length - 1
      break
    }
  }
  return segments
}

function candidateText(candidate) {
  return [candidate?.title, candidate?.venue, candidate?.publisher, candidate?.abstract, (candidate?.authors ?? []).join(' ')]
    .filter((part) => typeof part === 'string' && part !== '')
    .join(' ')
}

function round(value) {
  return Math.round(value * 1000) / 1000
}

/** Fit against the query's stated object (population/place). Null when the query names none. */
function objectDimension(model, text) {
  const terms = [...model.objectTerms, ...model.objectTermsEn]
  if (terms.length === 0) return null
  const hit = []
  const missed = []
  for (const term of model.objectTerms) {
    if (compact(text).includes(compact(term))) hit.push(term)
    else {
      const renderings = BRIDGE[term] ?? []
      const bridged = renderings.find((rendering) => normalizeText(text).includes(rendering.toLowerCase()))
      if (bridged) hit.push(`${term}→${bridged}`)
      else missed.push(term)
    }
  }
  for (const term of model.objectTermsEn) {
    if (normalizeText(text).split(' ').includes(term)) hit.push(term)
    else missed.push(term)
  }
  return {
    score: round(hit.length / terms.length),
    evidence: hit.length ? [`object present: ${hit.join(', ')}`] : [`object absent: ${missed.join(', ')}`],
    matched: hit,
    missed,
  }
}

function methodDimension(model, candidate, text) {
  const terms = [...model.methodTerms, ...model.methodTermsEn]
  if (terms.length === 0) return null
  const normalized = normalizeText(text)
  const compactText = compact(text)
  const hit = []
  for (const term of model.methodTerms) {
    if (compactText.includes(compact(term))) hit.push(term)
    else {
      const renderings = BRIDGE[term] ?? []
      const bridged = renderings.find((rendering) => normalized.includes(rendering.toLowerCase()))
      if (bridged) hit.push(`${term}→${bridged}`)
    }
  }
  for (const term of model.methodTermsEn) if (normalized.split(' ').includes(term)) hit.push(term)
  // A design term is rarely in a title; a preprint/report type is weak corroboration that
  // the work follows the named design, an essay-type venue is weak corroboration against it.
  return { score: hit.length ? round(Math.min(1, 0.6 + 0.2 * hit.length)) : 0.3, evidence: hit.length ? [`method present: ${hit.join(', ')}`] : ['method named in query but absent from candidate metadata (titles rarely name designs; 0.3 is a floor, not evidence of absence)'] }
}

const SOURCE_TYPE_MAP = [
  { query: ['期刊论文', '论文', 'journal-article', 'article'], types: ['article', 'preprint', 'proceedings-article'] },
  { query: ['学位论文', '博士论文', '硕士论文', 'dissertation', 'thesis'], types: ['dissertation'] },
  { query: ['专著', '著作', '原著', '经典', '原典', 'book', 'monograph', 'collected-works', 'original'], types: ['book', 'monograph', 'book-chapter'] },
  { query: ['报告', '研究报告', '蓝皮书', '白皮书', 'report', 'working-paper'], types: ['report', 'working-paper', 'dataset'] },
  { query: ['预印本', '工作论文', 'preprint'], types: ['preprint'] },
  { query: ['会议论文', 'conference'], types: ['proceedings-article'] },
  { query: ['综述', '综述文章', 'review'], types: ['review', 'article'] },
  { query: ['手册', '教科书', '教材', 'handbook', 'textbook'], types: ['book', 'reference-book'] },
]

function sourceTypeDimension(model, candidate) {
  const terms = [...model.sourceTypeTerms, ...model.sourceTypeTermsEn]
  if (terms.length === 0) return null
  const wanted = SOURCE_TYPE_MAP.filter((entry) => entry.query.some((token) => terms.includes(token)))
  const type = String(candidate?.type ?? '').toLowerCase()
  const versionType = String(candidate?.versionType ?? '').toLowerCase()
  const actual = type || versionType || 'unknown'
  if (wanted.length === 0) return { score: 0.5, evidence: [`query names a publication kind (${terms.join(',')}) with no mapping; neutral 0.5`] }
  const ok = wanted.some((entry) => entry.types.includes(actual) || (entry.types.includes('preprint') && versionType === 'preprint'))
  return { score: ok ? 1 : 0.2, evidence: [`query wants ${terms.join(',')}; candidate type=${actual} version=${versionType || 'unknown'}`] }
}

function timeDimension(model, candidate) {
  if (!model.constrained.time) return null
  const year = Number(candidate?.year)
  if (!Number.isFinite(year)) return { score: 0.2, evidence: [`query names year ${model.yearToken}; candidate year unknown`] }
  const delta = Math.abs(year - model.yearToken)
  const score = delta === 0 ? 1 : delta <= 1 ? 0.85 : delta <= 3 ? 0.6 : delta <= 10 ? 0.35 : 0.1
  return { score, evidence: [`query names year ${model.yearToken}; candidate year ${year} (Δ${delta})`] }
}

/**
 * Availability, as its own object. This is the column that used to be the ranking.
 *
 * `label` is descriptive only. Nothing in this function is allowed to reach
 * `scoreCandidate(...).relevance`.
 */
export function availabilityOf(candidate) {
  const pdfDeclared = typeof candidate?.pdfUrl === 'string' && candidate.pdfUrl !== ''
  const oaFlag = candidate?.isOa === true
  const oaStatus = String(candidate?.oaStatus ?? 'unknown').toLowerCase()
  const evidence = []
  if (pdfDeclared) evidence.push('metadata declares a PDF URL')
  if (oaFlag) evidence.push('metadata index flags the work open access')
  if (oaStatus !== 'unknown' && oaStatus !== '') evidence.push(`oa_status=${oaStatus}`)
  if (candidate?.arxivId) evidence.push(`arXiv ${candidate.arxivId}`)
  if (candidate?.osfId) evidence.push(`OSF ${candidate.osfId}`)
  const label = pdfDeclared || candidate?.arxivId || candidate?.osfId
    ? 'OPEN_FULLTEXT_DECLARED'
    : oaFlag || oaStatus === 'gold' || oaStatus === 'green'
      ? 'OA_FLAGGED_NO_DECLARED_FILE'
      : oaStatus === 'closed'
        ? 'CLOSED'
        : 'UNKNOWN'
  return {
    label,
    pdfDeclared,
    oaFlag,
    oaStatus,
    evidence,
    // Named explicitly so no reader mistakes this for relevance.
    affectsRelevance: false,
  }
}

/**
 * Score one candidate against one query.
 *
 * Returns `relevance: null` when the two are not lexically comparable — a Chinese query and
 * a Chinese-less candidate with no bridge hit. Null means "not measured", and the ranker
 * keeps such candidates in a separate, explicitly-labelled block rather than sorting them
 * to the bottom as if they had scored zero.
 */
export function scoreCandidate(candidate, model) {
  const text = candidateText(candidate)
  const source = [candidate?.title, candidate?.abstract].filter(Boolean).join(' ')
  const normalizedText = normalizeText(source)
  const compactText = compact(source)
  const normalizedAll = normalizeText(text)

  const literal = cjkCover(model, compactText)
  const latin = latinPhraseCover(model, normalizedText)
  const bridged = bridgedSegments(model, normalizedAll)
  const reversed = model.scripts.includes('cjk') ? [] : reversedBridgeSegments(model, compactText)

  const cjkDenominator = model.contentChars
  const latinDenominator = model.latinWords.length

  let coverage = 0
  let matchedWeight = 0
  let denominator = 0
  let longestMatched = 0
  const evidence = []

  if (cjkDenominator > 0) {
    let hit = 0
    for (const segment of literal) hit += segment.contentChars
    for (const segment of bridged) hit += segment.contentChars * BRIDGE_DISCOUNT
    coverage += hit
    denominator += cjkDenominator
    const longestLiteral = literal.reduce((max, segment) => Math.max(max, segment.length), 0)
    const longestBridged = bridged.reduce((max, segment) => Math.max(max, segment.length * BRIDGE_DISCOUNT), 0)
    longestMatched = Math.max(longestMatched, longestLiteral, longestBridged)
    matchedWeight += hit
    if (literal.length) evidence.push(`literal CJK: ${literal.map((s) => s.text).join(' / ')}`)
    if (bridged.length) evidence.push(`bridged: ${bridged.map((s) => `${s.text}→${s.rendering}`).join(' / ')}`)
  }
  if (latinDenominator > 0) {
    let hit = 0
    for (const segment of latin) hit += segment.units
    for (const segment of reversed) hit += segment.units * BRIDGE_DISCOUNT
    coverage += hit
    denominator += latinDenominator
    matchedWeight += hit
    const longestLatinUnits = latin.reduce((max, segment) => Math.max(max, segment.units), 0)
    if (longestLatinUnits) longestMatched = Math.max(longestMatched, longestLatinUnits * 2)
    if (latin.length) evidence.push(`literal latin: ${latin.map((s) => s.text).join(' / ')}`)
    if (reversed.length) evidence.push(`bridged: ${reversed.map((s) => `${s.text}→${s.rendering}`).join(' / ')}`)
  }

  void matchedWeight
  const queryScripts = model.scripts
  const candidateHasCjk = hasCjk(source)
  const candidateHasLatin = /[a-z]/.test(normalizeText(source))
  const sharedScript = (queryScripts.includes('cjk') && candidateHasCjk) || (queryScripts.includes('latin') && candidateHasLatin)
  const bridgedHit = bridged.length + reversed.length > 0
  const dimensionsComparable = sharedScript || bridgedHit || (literal.length + latin.length) > 0

  const coverageRatio = denominator > 0 ? Math.min(1, coverage / denominator) : 0
  // Normalizing by the longest *known* query term is what stops "数字乡村" from scoring the
  // same as "数字鸿沟" just because both are two characters long.
  const longestQueryTerm = model.scripts.includes('cjk')
    ? Math.max(MIN_CJK_MATCH, model.longestCjkTerm.length)
    : Math.max(1, (model.longestLatinTerm || '').length / 4)
  const specificity = Math.min(1, longestMatched / longestQueryTerm)
  const topicScore = round(0.6 * coverageRatio + 0.4 * specificity)

  const topic = {
    score: dimensionsComparable ? topicScore : null,
    evidence: dimensionsComparable
      ? [...evidence, `coverage=${round(coverageRatio)} longest=${round(longestMatched)}/${round(longestQueryTerm)}`]
      : ['no lexical or bridged overlap with the query'],
    coverage: round(coverageRatio),
    specificity: round(specificity),
  }
  const object = objectDimension(model, source)
  const method = methodDimension(model, candidate, source)
  const sourceType = sourceTypeDimension(model, candidate)
  const time = timeDimension(model, candidate)

  const dimensions = { topic, object, method, sourceType, time }
  const applicable = Object.entries(dimensions)
    .filter(([, dimension]) => dimension && dimension.score !== null && dimension.score !== undefined)
    .map(([name, dimension]) => ({ name, score: dimension.score, weight: WEIGHTS[name] }))
  const applicableWeight = applicable.reduce((sum, entry) => sum + entry.weight, 0)
  const relevance = !dimensionsComparable
    ? null
    : applicableWeight === 0
      ? null
      : round(applicable.reduce((sum, entry) => sum + entry.score * entry.weight, 0) / Math.max(applicableWeight, 1e-9))

  return {
    originalQuery: model.original,
    relevance,
    comparability: relevance === null ? 'not_comparable' : 'comparable',
    comparabilityReason: relevance === null
      ? `query scripts [${queryScripts.join(',') || 'none'}] vs candidate text has no shared script and no bridge hit`
      : null,
    dimensions,
    applicableDimensions: applicable.map((entry) => entry.name),
    availability: availabilityOf(candidate),
    reasons: buildReasons(dimensions, relevance),
  }
}

function buildReasons(dimensions, relevance) {
  const parts = []
  for (const [name, dimension] of Object.entries(dimensions)) {
    if (!dimension || dimension.score === null || dimension.score === undefined) continue
    parts.push(`${name}=${dimension.score}`)
  }
  if (relevance === null) parts.push('relevance not measurable (no comparable script)')
  return parts
}

/**
 * Order a candidate list for a query.
 *
 * Three outcomes, and the split between them is the point:
 *   ranked              — relevance measured; ordered by it
 *   notComparable       — relevance not measurable; kept, not demoted to "irrelevant"
 *   (nothing is dropped for being unavailable)
 */
export function rankForQuery(candidates, model, { sort = 'relevance' } = {}) {
  const scored = (candidates ?? []).map((candidate) => ({ candidate, ...scoreCandidate(candidate, model), legacyScore: candidate?.score ?? null }))
  const comparable = scored.filter((entry) => entry.relevance !== null)
  const notComparable = scored.filter((entry) => entry.relevance === null)

  const byRelevance = (left, right) => (right.relevance ?? -1) - (left.relevance ?? -1)
    || (right.dimensions.topic?.score ?? 0) - (left.dimensions.topic?.score ?? 0)
    || (Number(right.candidate?.year ?? 0) - Number(left.candidate?.year ?? 0))
  const byAvailability = (left, right) => availabilityRank(right) - availabilityRank(left)

  comparable.sort(sort === 'availability' ? (left, right) => byAvailability(left, right) || byRelevance(left, right) : byRelevance)
  const ranked = comparable.map((entry, index) => ({ rank: index + 1, ...entry }))
  const notComparableView = notComparable.map((entry) => ({ rank: null, ...entry }))
  return {
    query: model.original,
    originalQuery: model.original,
    sort,
    ranked,
    notComparable: notComparableView,
    totalCandidates: scored.length,
    measurable: ranked.length,
    notMeasurable: notComparableView.length,
    // An explicit, checkable statement of what the ranking did NOT use.
    rankingUsed: ['topic', 'object', 'method', 'sourceType', 'time'],
    rankingIgnored: ['availability', 'doi presence', 'citation count', 'channel rank', 'download success'],
  }
}

function availabilityRank(entry) {
  const label = entry?.availability?.label ?? ''
  if (label === 'OPEN_FULLTEXT_DECLARED') return 3
  if (label === 'OA_FLAGGED_NO_DECLARED_FILE') return 2
  if (label === 'UNKNOWN') return 1
  return 0
}

/** One human-readable line per ranked candidate, for a report or a terminal. */
export function explainEntry(entry) {
  const dimensions = Object.entries(entry.dimensions)
    .filter(([, dimension]) => dimension && dimension.score !== null && dimension.score !== undefined)
    .map(([name, dimension]) => `${name} ${dimension.score.toFixed(2)}`)
  const relevance = entry.relevance === null ? 'not measurable' : entry.relevance.toFixed(3)
  return `#${entry.rank ?? '-'} relevance=${relevance} [${dimensions.join(' | ')}] availability=${entry.availability.label}${entry.availability.pdfDeclared ? '' : ' (no declared file)'} — ${String(entry.candidate?.title ?? '').slice(0, 90)}`
}
