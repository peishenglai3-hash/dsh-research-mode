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
import { COMPONENT_PATTERNS, DATASET_TERMS, OBJECT_FAMILIES } from './vocab-w07.js'
import { detectQueryIntent, knownItemVerdict, titleMatchOf } from './titlemode.js'

/**
 * Dimension weights, fixed before the W07 retained evaluation set was run.
 *
 * W06 sums (topic .55 / object .20 / method .10 / sourceType .10 / time .05) are preserved as
 * WEIGHTS_V2 so the W06 g1a measurement can still be reproduced exactly. V3 splits some of the
 * topic weight off into three dimensions that were previously invisible, each because a W06
 * case failed for want of it:
 *
 *   dataset    .10 — a named survey (CEPS) was not a dimension, so 体育 papers won on 学生
 *   titleMatch .13 — a whole-title query could not tell the target from a shared suffix
 *   component  .10 — referee reports scored as if they were papers about Bourdieu
 *
 * Availability, DOI presence, citation count, channel rank and download success still appear
 * nowhere in this table, and `availabilityOf` still says `affectsRelevance: false`.
 */
export const WEIGHTS_V2 = Object.freeze({ topic: 0.55, object: 0.2, method: 0.1, sourceType: 0.1, time: 0.05 })
export const WEIGHTS = Object.freeze({ topic: 0.42, object: 0.16, dataset: 0.1, component: 0.1, titleMatch: 0.13, method: 0.08, sourceType: 0.07, time: 0.04 })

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
  const datasetTerms = DATASET_TERMS.filter((entry) => [...entry.zh, ...entry.en].some((alias) => compactQuery.includes(compact(alias)) || normalized.split(' ').includes(alias.toLowerCase())))
  const years = [...String(original).matchAll(/\b(1[5-9]\d{2}|20\d{2}|21\d{2})\b/g)].map((match) => Number(match[1]))

  const longestCjkTerm = [...knownTerms].filter((term) => compactQuery.includes(term)).sort((a, b) => b.length - a.length)[0] ?? ''
  const longestLatinTerm = [...methodTermsEn, ...sourceTypeTermsEn, ...latinWords].sort((a, b) => b.length - a.length)[0] ?? ''

  const scripts = new Set()
  // `compactQuery.length > 0` was used here until W07, which made every Latin query a "CJK
  // query" too. The consequence was not cosmetic: cjkCover() then ran over the Latin query and
  // matched arbitrary two-character substrings of it against the candidate ("rd", "ie", "it"
  // out of "Bourdieu habitus field capital reproduction"), inflating the topical score of
  // anything containing those letters. Found on 2026-11-30: a Bourdieu query promoted four
  // arXiv physics papers about "field" to ranks 2–5. The script must be detected, not assumed.
  if (hasCjk(compactQuery)) scripts.add('cjk')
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
    datasetTerms,
    yearToken: years.length ? years[0] : null,
    longestCjkTerm,
    longestLatinTerm,
    constrained: {
      object: objectTerms.length > 0 || objectTermsEn.length > 0,
      method: methodTerms.length > 0 || methodTermsEn.length > 0,
      sourceType: sourceTypeTerms.length > 0 || sourceTypeTermsEn.length > 0,
      dataset: datasetTerms.length > 0,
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

/**
 * Which side of a nested object pair a label names, if any.
 *
 * `城乡` is not `乡村`: the first asks about the contrast, the second about the rural side.
 * But the second is *inside* the first, so a paper about rural teachers is partial evidence
 * about an urban-rural question — and W06 scored it as no evidence at all, dropping a
 * hand-labelled relevant paper fifteen places (g1a-before-after.md §6).
 */
function familySideOf(label, { english = false } = {}) {
  for (const family of OBJECT_FAMILIES) {
    const table = english ? family.membersEn : family.members
    const side = table[label]
    if (side) return { family, side }
  }
  return null
}

const SIDE_SCORE = {
  both: { both: 1, urban: 0.6, rural: 0.6, county: 0.6, primary: 0.6, secondary: 0.6, tertiary: 0.6 },
  urban: { both: 0.7, urban: 1, rural: 0, county: 0.5, primary: 0.6, secondary: 0.6, tertiary: 0.6 },
  rural: { both: 0.7, urban: 0, rural: 1, county: 0.5, primary: 0.6, secondary: 0.6, tertiary: 0.6 },
  county: { both: 0.7, urban: 0.5, rural: 0.5, county: 1, primary: 0.6, secondary: 0.6, tertiary: 0.6 },
  primary: { both: 0.6, urban: 0.6, rural: 0.6, county: 0.6, primary: 1, secondary: 0.7, tertiary: 0 },
  secondary: { both: 0.6, urban: 0.6, rural: 0.6, county: 0.6, primary: 0.7, secondary: 1, tertiary: 0.7 },
  tertiary: { both: 0.6, urban: 0.6, rural: 0.6, county: 0.6, primary: 0, secondary: 0.7, tertiary: 1 },
}

const FAMILY_LABEL = {
  both: 'urban-and-rural',
  urban: 'urban side only',
  rural: 'rural side only',
  county: 'county-level whole',
  primary: 'primary stage',
  secondary: 'secondary stage',
  tertiary: 'tertiary stage',
}

/**
 * Fit against the query's stated object (population/place). Null when the query names none.
 *
 * Three outcomes per named object, and they are not the same thing:
 *   present  1.0   the candidate's object is the one asked about
 *   nested   <1    the candidate's object sits inside (or around) the one asked about, and
 *                  the score says which direction — a rural paper answers the rural half of
 *                  an urban-rural question, not none of it
 *   absent   0     a disjoint side of the same family, or no mention at all
 *
 * `policy.strictObject` collapses `nested` back to zero. That is a reader's choice, not a
 * defect: someone comparing urban and rural schools may genuinely not want single-side papers.
 */
function objectDimension(model, text, { policy = null } = {}) {
  const terms = [...model.objectTerms, ...model.objectTermsEn]
  if (terms.length === 0) return null
  const normalized = normalizeText(text)
  const words = new Set(normalized.split(' '))
  const compactText = compact(text)
  const strict = policy?.strictObject === true
  const hit = []
  const partial = []
  const missed = []
  let total = 0

  const credit = (label, base) => {
    total += base
    if (base >= 1) { hit.push(label); return }
    if (base > 0) { partial.push(`${label}=${base}`); return }
    missed.push(label)
  }

  for (const term of model.objectTerms) {
    if (compactText.includes(compact(term))) { credit(term, 1); continue }
    const renderings = BRIDGE[term] ?? []
    const bridged = renderings.find((rendering) => normalized.includes(rendering.toLowerCase()))
    if (bridged) { credit(`${term}→${bridged}`, BRIDGE_DISCOUNT); continue }
    const family = familySideOf(term)
    const nested = family ? nestedInCandidate(family, { compactText, words, english: false }) : null
    if (nested) { credit(`${term}~${nested.label}`, strict ? 0 : nested.credit); continue }
    credit(term, 0)
  }
  for (const term of model.objectTermsEn) {
    if (words.has(term)) { credit(term, 1); continue }
    const family = familySideOf(term, { english: true })
    const nested = family ? nestedInCandidate(family, { compactText, words, english: true }) : null
    if (nested) { credit(`${term}~${nested.label}`, strict ? 0 : nested.credit); continue }
    credit(term, 0)
  }

  const evidence = []
  if (hit.length) evidence.push(`object present: ${hit.join(', ')}`)
  if (partial.length) evidence.push(`object partially present (nested, not identical): ${partial.join(', ')}`)
  if (missed.length) evidence.push(`object absent: ${missed.join(', ')}`)
  return {
    score: round(total / terms.length),
    evidence,
    matched: hit,
    partial,
    missed,
  }
}

/**
 * Look for a *related* object label in the candidate and say what credit it earns.
 *
 * Both directions are checked, because the relation is not symmetric: a rural paper is a weak
 * answer to an urban-rural question (subset, 0.6), while an urban-rural paper is a reasonable
 * answer to a rural question (superset, 0.7) — it will discuss the rural side, at lower
 * resolution. Neither is zero, and a paper about cities only is still zero.
 */
function nestedInCandidate(queryFamily, { compactText, words, english }) {
  const { family, side } = queryFamily
  const table = english ? family.membersEn : family.members
  const ordered = english
    ? Object.entries(table).sort((left, right) => right[0].length - left[0].length)
    : Object.entries(table).sort((left, right) => right[0].length - left[0].length)
  for (const [label, candidateSide] of ordered) {
    const present = english ? words.has(label) || compactText.includes(label.replace(/\s+/g, '')) : compactText.includes(compact(label))
    if (!present) continue
    const matrix = SIDE_SCORE[side] ?? {}
    const credit = matrix[candidateSide]
    if (credit === undefined || credit === 0) {
      // Present, same family, but the wrong side — name it, so "absent" is not a guess.
      return { label, credit: 0, relation: 'disjoint', candidateSide }
    }
    if (credit === 1) return { label, credit: 1, relation: 'same', candidateSide }
    const relation = candidateSide === 'both' ? 'superset' : side === 'both' ? 'subset' : 'sibling'
    return { label, credit, relation, candidateSide }
  }
  return null
}

/**
 * A named data source is a discriminator, not a topic word.
 *
 * W06 §9.3 case 2: query "中国教育追踪调查 CEPS 城乡 教育" returned two sports-education
 * papers at #2 and #3. They matched 学生 and 调查 and 教育; they did not use the survey. Under
 * a subject-search reading that is defensible. Under the query's actual reading — "papers
 * using this survey" — it is noise, and the only reason it survived is that the survey was
 * parsed as four ordinary words.
 */
function datasetDimension(model, candidate, text) {
  const named = model.datasetTerms
  if (!named || named.length === 0) return null
  const normalized = normalizeText([candidate?.title, candidate?.abstract, candidate?.venue].filter(Boolean).join(' '))
  const compactText = normalized.replace(/ /g, '')
  const hit = []
  const missed = []
  for (const entry of named) {
    const aliases = [...entry.zh, ...entry.en]
    const found = aliases.find((alias) => compactText.includes(compact(alias)) || normalized.includes(alias.toLowerCase()))
    if (found) hit.push(`${entry.id}(${found})`)
    else missed.push(entry.id)
  }
  return {
    score: round(hit.length / named.length),
    evidence: hit.length
      ? [`named data source present: ${hit.join(', ')}`, ...(missed.length ? [`not found: ${missed.join(', ')}`] : [])]
      : [`named data source absent: ${missed.join(', ')} — the query asks about work that used this data, and nothing in this record says it did`],
    matched: hit,
    missed,
  }
}

/**
 * What kind of publication record this is.
 *
 * A Crossref record can be the article, or one artifact *around* the article: the decision
 * letter, the referee report, the author response, the editorial. W06 §9.3 case 3: three of
 * the top three for a Bourdieu query were `Decision letter for …` and `Review for …`.
 *
 * Two signals, because Crossref encodes the component twice and either alone can be noisy:
 * the title prefix ('Decision letter for "…"') and the DOI suffix ('…/v2/decision1'). The
 * classifier names which fired, so a reader can disagree with it.
 */
export function publicationComponent(candidate) {
  const title = String(candidate?.title ?? '')
  const doi = String(candidate?.doi ?? '')
  const type = String(candidate?.type ?? '').toLowerCase()
  for (const pattern of COMPONENT_PATTERNS) {
    const titleHit = pattern.title.find((regex) => regex.test(title))
    const doiHit = pattern.doiSuffix.find((regex) => regex.test(doi))
    if (!titleHit && !doiHit) continue
    return {
      kind: pattern.component,
      label: pattern.label,
      isPublicationOfSubject: false,
      signals: [
        ...(titleHit ? [{ signal: 'title_prefix', detail: `title matches ${titleHit}` }] : []),
        ...(doiHit ? [{ signal: 'doi_suffix', detail: `DOI suffix matches ${doiHit}` }] : []),
        ...(type === 'peer-review' ? [{ signal: 'crossref_type', detail: 'Crossref reports type=peer-review' }] : []),
      ],
      evidence: `this record describes ${pattern.label}, not a paper on the query's subject — it is annotation of a work, and ranking it as that work's content is a category error`,
    }
  }
  return {
    kind: 'article',
    label: 'publication',
    isPublicationOfSubject: true,
    signals: type ? [{ signal: 'crossref_type', detail: `type=${type}` }] : [],
    evidence: null,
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
export function scoreCandidate(candidate, model, options = {}) {
  const policy = options?.policy ?? null
  const intent = options?.intent ?? detectQueryIntent(model.original)
  const text = candidateText(candidate)
  const source = [candidate?.title, candidate?.abstract].filter(Boolean).join(' ')
  const normalizedText = normalizeText(source)
  const compactText = compact(source)
  const normalizedAll = normalizeText(text)

  const cjkQuery = model.scripts.includes('cjk')
  const literal = cjkQuery ? cjkCover(model, compactText) : []
  const latin = latinPhraseCover(model, normalizedText)
  const bridged = cjkQuery ? bridgedSegments(model, normalizedAll) : []
  const reversed = cjkQuery ? [] : reversedBridgeSegments(model, compactText)

  const cjkDenominator = cjkQuery ? model.contentChars : 0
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
  let topicScore = round(0.6 * coverageRatio + 0.4 * specificity)

  // One matched term out of many is not a weak match, it is a different subject that shares a
  // word. Observed 2026-11-30: arXiv's all-field search answers a社会学 query with physics
  // papers about "field", and they scored 0.78 — high enough for rank 2. The score was not
  // wrong about the overlap; it was wrong to treat one of five query terms as most of an
  // answer. The cap is stated, not hidden, and the reason is carried into uncertainty.
  const queryTermCount = model.scripts.includes('cjk')
    ? Math.max(1, Math.round(model.contentChars / 2))
    : model.latinWords.length
  const matchedTerms = literal.length + latin.reduce((sum, segment) => sum + segment.units, 0) + bridged.length + reversed.length
  // "One term out of many" has to be measured on the *share of the query* that matched, not on
  // the number of segments: an exact whole-title match is one long segment and is the best
  // possible answer, while a physics paper matching "field" is also one segment and is the
  // worst. Coverage tells the two apart; segment count does not. (Caught by the retained set's
  // known-title case, where the cap demoted the exact title match to position 5.)
  const singleGenericTerm = queryTermCount >= 3 && coverageRatio <= 0.4 && matchedTerms <= 1
  if (singleGenericTerm) topicScore = Math.min(topicScore, 0.3)
  const topicEvidence = [...evidence, `coverage=${round(coverageRatio)} longest=${round(longestMatched)}/${round(longestQueryTerm)}`]
  if (singleGenericTerm) topicEvidence.push(`capped: only ${matchedTerms} of ${queryTermCount} query terms matched — sharing one word is not sharing the question`)

  const topic = {
    score: dimensionsComparable ? topicScore : null,
    evidence: dimensionsComparable
      ? topicEvidence
      : ['no lexical or bridged overlap with the query'],
    coverage: round(coverageRatio),
    specificity: round(specificity),
    matchedTerms,
    queryTermCount,
    cappedForSingleTerm: singleGenericTerm,
  }
  const component = publicationComponent(candidate)
  const titleMatch = intent?.kind === 'whole_title' ? titleMatchOf(intent, candidate) : null
  const object = objectDimension(model, source, { policy })
  const dataset = datasetDimension(model, candidate, source)
  const method = methodDimension(model, candidate, source)
  const sourceType = sourceTypeDimension(model, candidate)
  const time = timeDimension(model, candidate)

  const dimensions = {
    topic,
    object,
    dataset,
    component: {
      // Null for a normal publication so the dimension does not dilute every score by a
      // constant: it applies only when the record is NOT a publication of the subject.
      score: component.isPublicationOfSubject ? null : 0,
      evidence: [component.evidence ?? `a publication record of type ${component.kind}`],
      classification: component,
    },
    titleMatch: titleMatch
      ? {
          score: titleMatch.similarity ?? null,
          evidence: titleMatch.evidence,
          band: titleMatch.band,
          exact: titleMatch.exact,
          missing: titleMatch.missing,
        }
      : null,
    method,
    sourceType,
    time,
  }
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
    uncertainty: uncertaintyOf({ dimensions, relevance, candidate, model, component, titleMatch, object, dataset, comparisons: { literal, latin, bridged, reversed } }),
    reasons: buildReasons(dimensions, relevance),
    policyApplied: policy ? { strictObject: policy.strictObject === true, sectionComponents: policy.sectionComponents !== false } : null,
  }
}

/**
 * How much the score should be trusted, reported as its own column.
 *
 * A relevance number with no error bar invites a reader to treat 0.61 and 0.62 as a difference.
 * This says which specific properties of the evidence make the number weak, and nothing here
 * changes the number itself — it is a separate field, exactly like availability, for the same
 * reason: a reader must be able to see the doubt without the doubt having silently moved the
 * ranking.
 */
export function uncertaintyOf({ dimensions, relevance, candidate, model, component, titleMatch, object, dataset, comparisons }) {
  const causes = []
  let score = 0

  if (relevance === null) {
    causes.push('relevance could not be measured at all (no shared script and no bridge hit); the ranking does not place this item')
    score += 1
  }
  const abstractless = typeof candidate?.abstract !== 'string' || candidate.abstract.trim() === ''
  if (abstractless) {
    causes.push('no abstract in the record: the fit is judged on the title alone, and a title is a summary written to attract, not to describe')
    score += 0.25
  }
  if (comparisons?.bridged?.length || comparisons?.reversed?.length) {
    causes.push('part of the match is a dictionary translation, not the same words: cross-script evidence is discounted 0.2 and named in the reasons')
    score += 0.2
  }
  if (dimensions?.topic?.cappedForSingleTerm) {
    causes.push(`only ${dimensions.topic.matchedTerms} of ${dimensions.topic.queryTermCount} query terms matched; the topical score was capped at 0.3 because one shared word is not one shared question`)
    score += 0.35
  } else if (dimensions?.topic?.specificity !== undefined && dimensions.topic.specificity !== null && dimensions.topic.specificity < 0.5 && dimensions.topic.score !== null) {
    causes.push(`only short generic fragments of the query matched (longest ${dimensions.topic.specificity.toFixed(2)} of the longest query term): sharing 教育 or 调查 is not sharing the question`)
    score += 0.2
  }
  if (object?.partial?.length) {
    causes.push(`research object is nested rather than identical: ${object.partial.join(', ')}`)
    score += 0.15
  }
  if (dataset && dataset.missed?.length) {
    causes.push(`the query names a data source that this record does not mention: ${dataset.missed.join(', ')}`)
    score += 0.3
  }
  if (component && !component.isPublicationOfSubject) {
    causes.push(`not a paper on the subject: ${component.label}`)
    score += 0.3
  }
  if (titleMatch && titleMatch.band !== 'match') {
    causes.push(`known-item search and the title does not match (${titleMatch.band}, similarity ${titleMatch.similarity})`)
    score += titleMatch.band === 'near_miss' ? 0.25 : 0.5
  }
  const year = Number(candidate?.year)
  if (!Number.isFinite(year)) {
    causes.push('no publication year in the record, so recency and version cannot be judged')
    score += 0.1
  }
  const channels = Array.isArray(candidate?.channels) ? candidate.channels.filter(Boolean) : []
  if (channels.length === 1) {
    causes.push(`a single channel (${channels[0]}) reports this record; no second index corroborates it`)
    score += 0.1
  }

  const bounded = Math.min(1, round(score))
  return {
    score: bounded,
    level: bounded >= 0.5 ? 'high' : bounded >= 0.25 ? 'medium' : 'low',
    causes,
    // Stated so no consumer re-reads this as a confidence bonus.
    affectsRelevance: false,
    note: causes.length ? 'these are reasons to check the item before relying on it; none of them changed its relevance score' : 'no weakness detected in the evidence used',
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
export function rankForQuery(candidates, model, { sort = 'relevance', policy = null, intent = null } = {}) {
  const resolvedIntent = intent ?? detectQueryIntent(model.original)
  const scored = (candidates ?? []).map((candidate) => ({ candidate, ...scoreCandidate(candidate, model, { policy, intent: resolvedIntent }), legacyScore: candidate?.score ?? null }))
  const comparable = scored.filter((entry) => entry.relevance !== null)
  const notComparable = scored.filter((entry) => entry.relevance === null)

  const byRelevance = (left, right) => (right.relevance ?? -1) - (left.relevance ?? -1)
    || (right.dimensions.topic?.matchedTerms ?? 0) - (left.dimensions.topic?.matchedTerms ?? 0)
    || (right.dimensions.topic?.coverage ?? 0) - (left.dimensions.topic?.coverage ?? 0)
    || (right.dimensions.topic?.score ?? 0) - (left.dimensions.topic?.score ?? 0)
    || (Number(right.candidate?.year ?? 0) - Number(left.candidate?.year ?? 0))
  const byAvailability = (left, right) => availabilityRank(right) - availabilityRank(left)

  comparable.sort(sort === 'availability' ? (left, right) => byAvailability(left, right) || byRelevance(left, right) : byRelevance)
  const ranked = comparable.map((entry, index) => ({ rank: index + 1, ...entry }))
  const notComparableView = notComparable.map((entry) => ({ rank: null, ...entry }))
  const knownItem = knownItemVerdict(resolvedIntent, ranked)
  const components = scored.filter((entry) => entry.dimensions?.component?.classification?.kind && entry.dimensions.component.classification.kind !== 'article')
  const withUncertainty = (entry) => entry.uncertainty ?? null
  return {
    query: model.original,
    originalQuery: model.original,
    sort,
    ranked,
    notComparable: notComparableView,
    totalCandidates: scored.length,
    measurable: ranked.length,
    notMeasurable: notComparableView.length,
    // What the caller asked for: a known item, or a subject. Reported, not assumed.
    intent: {
      kind: resolvedIntent.kind,
      title: resolvedIntent.title,
      confidence: resolvedIntent.confidence,
      signals: resolvedIntent.signals,
      reason: resolvedIntent.reason,
    },
    knownItem,
    // W07: records that describe a paper's apparatus rather than a paper. Separated so a
    // caller can show them without mixing them into the answers, and so a reader who wants
    // them back can name them.
    components: components.map((entry) => ({
      rank: entry.rank ?? null,
      title: entry.candidate?.title ?? null,
      doi: entry.candidate?.doi ?? null,
      kind: entry.dimensions.component.classification.kind,
      label: entry.dimensions.component.classification.label,
      signals: entry.dimensions.component.classification.signals,
    })),
    // An explicit, checkable statement of what the ranking did NOT use.
    rankingUsed: ['topic', 'object', 'dataset', 'component', 'titleMatch', 'method', 'sourceType', 'time'],
    rankingIgnored: ['availability', 'doi presence', 'citation count', 'channel rank', 'download success'],
    weights: { ...WEIGHTS },
    uncertaintyPresent: ranked.filter((entry) => withUncertainty(entry)).length,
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
