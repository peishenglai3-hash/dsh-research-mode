// Whole-title lookup: "I already know the article I want, find that one."
//
// Why this file exists
// --------------------
// W06 reported `cn-03` as the failure it could not fix: the query was a complete Chinese
// article title, the target existed in a reachable index, and the search returned three
// unrelated papers that shared the title's last few characters (自然保护地 / 评价 / 重构).
// Nothing in the pipeline could tell the difference between
//
//     "find the paper called X"                    — a known-item search, one right answer
//     "find papers about X"                        — a subject search, many acceptable answers
//
// so a known-item search that found nothing was reported as a subject search that found four
// mediocre answers. That is a worse failure than an empty result, because the reader has no
// way to see that the target is missing.
//
// This module adds the distinction. It does not add a magic recall channel: a title that no
// reachable index holds still cannot be returned, and pretending otherwise would be the exact
// dishonesty these audits are for. What it adds is that the *outcome becomes legible*:
//
//   whole-title query + target found      → resolved, with the match evidence
//   whole-title query + target not found  → known_item_not_found, with the closest near-miss
//                                            and its similarity, and no pretence that the
//                                            ranked list answers the question
//
// The similarity measure is the one already in text.js (token Jaccard/blend over normalized
// titles), because a second, private similarity measure is how two parts of one system start
// disagreeing about whether two titles are the same title.
import { normalizeTitle, titleSimilarity } from './text.js'

/** A title is "whole" when the query is shaped like one, not when it is long. */
export const TITLE_THRESHOLD = Object.freeze({
  /** Similarity at or above this is treated as the requested item. */
  resolved: 0.86,
  /** Above this it is a plausible near-miss worth showing to the reader. */
  nearMiss: 0.5,
  /** CJK characters that make an unquoted query title-shaped. */
  cjkChars: 12,
})

const CJK = /[\u3400-\u9fff\uf900-\ufaff]/g
const QUOTED_PATTERNS = [
  /^\s*《([^》]{4,})》\s*$/,
  /^\s*[“"']([^”"']{4,})[”"']\s*$/,
  /^\s*title\s*[:：]\s*(.+)$/i,
]

function cjkCount(text) {
  return (String(text).match(CJK) ?? []).length
}

/**
 * Decide what kind of search the caller asked for.
 *
 * Deliberately conservative. A false "whole title" reading is expensive: it turns a subject
 * search into a one-answer search and would report every result as a near-miss. So an
 * unquoted query only counts as a title when it is long *and* has few tokens — the shape of a
 * title, not merely a lot of characters.
 */
export function detectQueryIntent(rawQuery) {
  const original = typeof rawQuery === 'string' ? rawQuery : ''
  const trimmed = original.trim()
  const signals = []

  for (const pattern of QUOTED_PATTERNS) {
    const match = trimmed.match(pattern)
    if (match) {
      signals.push({ signal: 'quoted_or_prefixed', detail: 'the query is explicitly delimited as a title' })
      return {
        kind: 'whole_title',
        title: match[1].trim(),
        original,
        signals,
        confidence: 1,
        reason: 'explicitly delimited as a title, so exactly one item is being requested',
      }
    }
  }

  const cjk = cjkCount(trimmed)
  if (cjk === 0) {
    return { kind: 'keyword_query', title: null, original, signals, confidence: 0, reason: 'no CJK and no explicit title delimiter: treated as a subject search' }
  }

  const tokens = trimmed.split(/\s+/).filter(Boolean)
  const punctuation = /[、，。：；？！—…·]/.test(trimmed)
  if (cjk >= TITLE_THRESHOLD.cjkChars && tokens.length <= 3) {
    signals.push({ signal: 'cjk_length', detail: `${cjk} CJK characters in ${tokens.length} whitespace token(s)` })
    if (punctuation) signals.push({ signal: 'title_punctuation', detail: 'inner 、/：/—— punctuation, typical of a Chinese article title' })
    return {
      kind: 'whole_title',
      title: trimmed,
      original,
      signals,
      confidence: punctuation ? 0.85 : 0.7,
      reason: `title-shaped: ${cjk} CJK characters with at most 3 tokens${punctuation ? ' and inner title punctuation' : ''}`,
    }
  }

  return { kind: 'keyword_query', title: null, original, signals, confidence: 0, reason: `subject search: ${cjk} CJK characters in ${tokens.length} token(s)` }
}

/** True when a candidate's own title is the title that was asked for. */
export function titleMatchOf(intent, candidate) {
  const wanted = normalizeTitle(intent?.title ?? '')
  const actual = normalizeTitle(candidate?.title ?? '')
  if (wanted === '' || actual === '') {
    return { similarity: null, band: 'unmeasurable', exact: false, wantedTokens: [], missing: [], evidence: ['no normalized title on one side'] }
  }
  // A Crossref component record quotes the article title inside its own title
  // ('Decision letter for "Field, Capital, and Habitus…"'). Printing the quoted inner title
  // and nothing else would make this record look like the article. The similarity is computed
  // against the record's own title on purpose, so the component stays visibly not-the-article.
  const similarity = titleSimilarity(intent.title, candidate?.title)
  const wantedTokens = wanted.split(' ').filter(Boolean)
  const actualTokens = new Set(actual.split(' ').filter(Boolean))
  const missing = wantedTokens.filter((token) => !actualTokens.has(token))
  const band = similarity >= TITLE_THRESHOLD.resolved
    ? 'match'
    : similarity >= TITLE_THRESHOLD.nearMiss
      ? 'near_miss'
      : 'different_title'
  return {
    similarity: Math.round(similarity * 1000) / 1000,
    band,
    exact: wanted === actual,
    wantedTokens,
    missing,
    evidence: [`title similarity ${similarity.toFixed(2)} to the requested title`, missing.length ? `missing title token(s): ${missing.join(', ')}` : 'no requested title token missing'],
  }
}

/**
 * The known-item verdict for one search.
 *
 * `entries` is the ranked list (each with `.candidate`). The verdict is about the *query*, not
 * about the ranking: when a whole title was asked for and nothing matches it, the ranking has
 * still done its job — it is the search that failed, and it must say so by name.
 */
export function knownItemVerdict(intent, entries) {
  if (intent?.kind !== 'whole_title') {
    return { requested: null, applicable: false, resolved: null, verdict: 'not_a_known_item_search', note: null }
  }
  const scored = (entries ?? [])
    .map((entry) => ({ entry, match: titleMatchOf(intent, entry?.candidate) }))
    .filter((row) => row.match.similarity !== null)
    .sort((left, right) => right.match.similarity - left.match.similarity)
  const best = scored[0] ?? null
  const closest = best
    ? { rank: best.entry?.rank ?? null, title: best.entry?.candidate?.title ?? null, similarity: best.match.similarity, doi: best.entry?.candidate?.doi ?? null }
    : null
  if (best && best.match.similarity >= TITLE_THRESHOLD.resolved) {
    return {
      requested: intent.title,
      applicable: true,
      resolved: true,
      verdict: 'known_item_found',
      resolvedAt: closest,
      closest,
      note: `the requested title was returned at similarity ${closest.similarity}`,
    }
  }
  return {
    requested: intent.title,
    applicable: true,
    resolved: false,
    verdict: 'known_item_not_found',
    resolvedAt: null,
    closest,
    note: closest && closest.similarity >= TITLE_THRESHOLD.nearMiss
      ? `no title matched; the closest candidate is ${closest.similarity} — a near-miss, NOT the requested item`
      : 'no title matched and nothing came close: the requested item is not in the channels that answered',
    // What the caller must not do, written where the caller reads it.
    instruction: 'Do not present the ranked list as the answer to a known-item search. Report the miss.',
  }
}
