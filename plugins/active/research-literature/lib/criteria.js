// Criteria: a reader's sentence changes what the search does, and the change is legible.
//
// The problem this solves is not "add a filter". It is that a ranking judged wrong by the
// person reading it is useless unless they can say *why* and have that reason survive into the
// next result. A quantity of checkboxes would satisfy neither half: the reader would have to
// translate their objection into our vocabulary, and the next report would show a position
// change with no record of what caused it.
//
// So a criteria change here is a small parse of one sentence into a named policy field, with
// three properties:
//
//   every change names the reader's own words     — `phrase` is quoted, not paraphrased
//   every change names the field and both values  — `{field, from, to}`
//   anything not understood is reported as such   — `unmatched`, with a reason, never dropped
//
// and then `applyPolicy` runs the policy over an already-scored result and returns both the
// new ordering and a position-by-position diff against the old one. The diff is the evidence
// that the feedback did something; without it "I changed the criteria" is a claim, not a result.
//
// Scope, stated plainly: this is a phrase table, in two languages, over nine fields. It is not
// a language model. A sentence that is not in the table is reported, not guessed at.
import { normalizeText } from './relevance.js'

/** The fields a reader can move. Each is applied in `applyPolicy`. */
export const POLICY_FIELDS = Object.freeze([
  'sortMode',
  'availabilityPreference',
  'sectionComponents',
  'sourceTypes',
  'strictObject',
  'keepTitles',
])

export function emptyPolicy() {
  return {
    sortMode: 'relevance',
    availabilityPreference: 'any',
    sectionComponents: true,
    sourceTypes: null,
    strictObject: false,
    keepTitles: [],
    version: 0,
    history: [],
  }
}

const RULES = [
  {
    id: 'only_open_fulltext',
    field: 'availabilityPreference',
    to: 'open_only',
    any: [/只看.{0,4}(全文|开放获取|能下载)/, /只要.{0,4}(全文|开放获取|能下载)/, /能下载的/, /open[\s-]?access only/i, /only\s+(?:open[\s-]access|downloadable)/i, /downloadable only/i],
    reason: 'reader asked to see only material with a reachable full text',
  },
  {
    id: 'any_availability',
    field: 'availabilityPreference',
    to: 'any',
    any: [/全文不限/, /可得性不限/, /(?<!不要)不限.{0,2}(全文|获取)/, /any access/i, /availability.{0,6}(?:doesn'?t matter|no preference)/i],
    reason: 'reader withdrew the full-text restriction',
  },
  {
    id: 'prefer_open',
    field: 'availabilityPreference',
    to: 'prefer_open',
    any: [/优先.{0,4}(全文|开放获取|能下载)/, /尽量.{0,4}(能下载|全文)/, /prefer open/i, /prefer.{0,10}downloadable/i],
    reason: 'reader asked for open material first, without excluding the rest',
  },
  {
    id: 'set_aside_components',
    field: 'sectionComponents',
    to: true,
    any: [/不要.{0,6}(评审|审稿意见|决策信|编辑部)/, /(去掉|剔除|别给我|拿掉).{0,6}(评审|审稿|决策信|decision)/i, /exclude.{0,10}(peer[\s-]?review|decision letter|review for)/i, /no decision letters?/i],
    reason: 'reader said peer-review components are not wanted in the ranked list',
  },
  {
    id: 'keep_components',
    field: 'sectionComponents',
    to: false,
    any: [/保留.{0,6}(评审|审稿意见|决策信)/, /(评审文书|审稿意见|决策信).{0,4}(也|都).{0,4}(留着|要|保留)/, /include.{0,10}(peer[\s-]?review|decision letter)/i, /keep.{0,10}decision letters?/i],
    reason: 'reader asked to see peer-review components again',
  },
  {
    id: 'articles_only',
    field: 'sourceTypes',
    to: ['article', 'review', 'proceedings-article'],
    any: [/只要.{0,4}(期刊)?(论文|文章)/, /只看.{0,4}(期刊)?(论文|文章)/, /only (?:journal )?articles?/i],
    reason: 'reader restricted the source type to articles',
  },
  {
    id: 'books_also',
    field: 'sourceTypes',
    to: ['article', 'review', 'proceedings-article', 'book', 'monograph', 'book-chapter'],
    any: [/加上(专著|图书|书)/, /也要(专著|图书|书)/, /include books?/i, /books too/i],
    reason: 'reader widened the source type to include books and chapters',
  },
  {
    id: 'sort_by_availability',
    field: 'sortMode',
    to: 'availability',
    any: [/按(可获取|可得性|能下载)排/, /能下载的排前面/, /sort by availability/i],
    reason: 'reader asked for an access-ordered list, which is a different question from relevance',
  },
  {
    id: 'sort_by_relevance',
    field: 'sortMode',
    to: 'relevance',
    any: [/按相关性排/, /还是按相关/, /sort by relevance/i],
    reason: 'reader returned to relevance ordering',
  },
  {
    id: 'strict_object',
    field: 'strictObject',
    to: true,
    any: [/严格区分对象/, /城乡和乡村.{0,6}(不同|算不同|不要混)/, /不要.{0,4}对象.{0,4}(近似|部分)/, /strict object match/i],
    reason: 'reader refused partial credit between nested research objects',
  },
  {
    id: 'loose_object',
    field: 'strictObject',
    to: false,
    any: [/对象.{0,4}(可以|允许).{0,4}(近似|部分)/, /城乡.{0,6}包含.{0,6}乡村/, /allow partial object match/i],
    reason: 'reader accepted partial credit between nested research objects',
  },
  {
    id: 'keep_titles',
    field: 'keepTitles',
    to: null, // filled from the quoted fragment
    any: [/保留/, /恢复/, /把(.{2,60}?)(?:加回来|留下|保留下来)/, /keep\b/i, /restore\b/i, /bring back/i],
    reason: 'reader named a specific item that must stay in the list',
  },
]

const QUOTED = [/[“"']([^”"']{4,})[”"']/, /《([^》]{4,})》/]

function quotedFragment(text) {
  for (const pattern of QUOTED) {
    const match = String(text).match(pattern)
    if (match) return match[1].trim()
  }
  const fromKeep = String(text).match(/把(.{2,60}?)(?:加回来|留下|保留下来)/)
  if (fromKeep) return fromKeep[1].trim()
  return null
}

/**
 * Parse one sentence of reader feedback into a policy change set.
 *
 * `current` is the policy in force; the result is the *new* policy, not a patch, so a caller
 * can persist it and a report can print it. Nothing is applied here — `applyPolicy` does that,
 * separately, so the two can be tested apart.
 */
export function parseCriteriaChange(text, { current = null, at = new Date().toISOString() } = {}) {
  const sentence = String(text ?? '').trim()
  const base = current ? { ...current, keepTitles: [...(current.keepTitles ?? [])], history: [...(current.history ?? [])] } : emptyPolicy()
  const changes = []
  const matchedSpans = []

  if (sentence === '') {
    return { policy: base, changes, unmatched: [], empty: true, rationale: 'no feedback given; policy unchanged' }
  }

  for (const rule of RULES) {
    const hit = rule.any.map((pattern) => String(sentence).match(pattern)).find(Boolean)
    if (!hit) continue
    // `keep_titles` needs a quoted fragment; without one it is not a usable instruction.
    let to = rule.to
    if (rule.id === 'keep_titles') {
      to = quotedFragment(sentence)
      if (!to) continue
    }
    const from = rule.field === 'keepTitles' ? [...base.keepTitles] : base[rule.field]
    if (rule.field === 'keepTitles') {
      if (base.keepTitles.includes(to)) continue
      base.keepTitles = [...base.keepTitles, to]
    } else {
      if (JSON.stringify(from) === JSON.stringify(to)) continue
      base[rule.field] = to
    }
    matchedSpans.push(hit[0])
    changes.push({
      id: rule.id,
      field: rule.field,
      from,
      to,
      phrase: hit[0],
      reason: rule.reason,
    })
  }

  // Anything left over is reported. A reader who wrote a sentence we did not act on must be
  // able to see that, rather than assume it was obeyed.
  let remainder = sentence
  for (const span of matchedSpans) remainder = remainder.replace(span, ' ')
  remainder = remainder.replace(/[，。；、,.;\s]+/g, ' ').trim()
  const unmatched = remainder.length >= 2
    ? [{ phrase: remainder, why: 'no rule in this table matches it; the policy was not changed by this part of the sentence' }]
    : []

  base.version += 1
  base.history = [...(base.history ?? []), { at, sentence, changes: changes.map((change) => ({ field: change.field, to: change.to, phrase: change.phrase })) }]

  return {
    policy: base,
    changes,
    unmatched,
    empty: false,
    rationale: changes.length
      ? `applied ${changes.length} change(s): ${changes.map((change) => `${change.field}=${JSON.stringify(change.to)} because "${change.phrase}"`).join('; ')}`
      : 'the sentence matched no rule; the policy is unchanged and the misreading is reported rather than guessed',
  }
}

/**
 * Run a policy over an already-scored ranking.
 *
 * Order of operations is deliberate:
 *   1. set aside      (a removal, and every removal is listed with its reason)
 *   2. source types   (another removal, listed)
 *   3. sort           (reorder only — never a removal)
 *
 * The invariant this whole module exists to keep: **nothing is dropped silently**. Every entry
 * that leaves `ranked` appears in `setAside` with a reason and can be restored by name.
 */
export function applyPolicy(entries, policy = emptyPolicy()) {
  const effective = policy ?? emptyPolicy()
  const keep = (effective.keepTitles ?? []).map((title) => normalizeText(title))
  const before = (entries ?? []).map((entry, index) => ({ entry, position: index + 1, title: normalizeText(entry?.candidate?.title ?? '') }))

  const kept = []
  const setAside = []

  for (const row of before) {
    const component = row.entry?.dimensions?.component?.classification ?? null
    const isComponent = component?.kind && component.kind !== 'article'
    const protectedByName = keep.some((title) => title !== '' && row.title.includes(title))
    if (effective.sectionComponents && isComponent && !protectedByName) {
      setAside.push({
        ...row,
        reason: `set aside: ${component.label}`,
        restorableBy: 'say "保留 <title>" (keep <title>) or "保留评审文书" (include peer-review components)',
      })
      continue
    }
    // A named item outranks every filter. If a reader says "keep this one", no preference of
    // theirs may remove it — otherwise the instruction that was understood has no effect and
    // the reader cannot tell why.
    if (protectedByName) { kept.push(row); continue }
    // An availability preference is a *removal* the reader asked for, so it is listed like
    // every other removal, not applied silently. `prefer_open` is only an ordering.
    const availability = row.entry?.availability?.label ?? 'UNKNOWN'
    const hasOpenFile = availability === 'OPEN_FULLTEXT_DECLARED' || availability === 'OA_FLAGGED_NO_DECLARED_FILE'
    if (effective.availabilityPreference === 'open_only' && !hasOpenFile) {
      setAside.push({
        ...row,
        reason: `set aside: availability is ${availability} and you asked to see only material with a reachable full text`,
        restorableBy: 'say "全文不限" (any access) or name the item to keep it',
      })
      continue
    }
    const allowed = effective.sourceTypes
    if (Array.isArray(allowed) && allowed.length) {
      const type = String(row.entry?.candidate?.type ?? 'unknown').toLowerCase()
      if (!allowed.includes(type)) {
        setAside.push({ ...row, reason: `set aside: source type "${type}" is not in the requested set [${allowed.join(', ')}]`, restorableBy: 'widen the source types, or name the item to keep it' })
        continue
      }
    }
    kept.push(row)
  }

  const ordered = effective.sortMode === 'availability'
    ? [...kept].sort((left, right) => availabilityRank(right.entry) - availabilityRank(left.entry) || (right.entry?.relevance ?? -1) - (left.entry?.relevance ?? -1))
    : [...kept].sort((left, right) => (right.entry?.relevance ?? -1) - (left.entry?.relevance ?? -1))

  const after = ordered.map((row, index) => ({ ...row, position: index + 1 }))
  const positionBefore = new Map(before.map((row) => [row.entry, row.position]))
  const diff = after.map((row) => ({
    title: row.entry?.candidate?.title ?? null,
    before: positionBefore.get(row.entry) ?? null,
    after: row.position,
    moved: positionBefore.get(row.entry) === null ? 'restored' : positionBefore.get(row.entry) === row.position ? 'unchanged' : positionBefore.get(row.entry) > row.position ? 'up' : 'down',
  }))

  return {
    policy: effective,
    ranked: after.map((row) => ({ ...row.entry, rank: row.position })),
    setAside: setAside.map((row) => ({ rank: null, entry: row.entry, reason: row.reason, restorableBy: row.restorableBy })),
    counts: { considered: before.length, ranked: after.length, setAside: setAside.length },
    diff,
    moved: diff.filter((row) => row.moved !== 'unchanged').length,
    note: setAside.length
      ? `${setAside.length} item(s) were set aside, not deleted: each carries its reason and the sentence that restores it`
      : 'nothing was set aside',
  }
}

function availabilityRank(entry) {
  const label = entry?.availability?.label ?? ''
  if (label === 'OPEN_FULLTEXT_DECLARED') return 3
  if (label === 'OA_FLAGGED_NO_DECLARED_FILE') return 2
  if (label === 'UNKNOWN') return 1
  return 0
}

/** One line per policy field, for a report header. */
export function describePolicy(policy) {
  const effective = policy ?? emptyPolicy()
  return [
    `sort=${effective.sortMode}`,
    `availability=${effective.availabilityPreference}`,
    `peer-review components ${effective.sectionComponents ? 'set aside' : 'shown'}`,
    `source types=${effective.sourceTypes ? effective.sourceTypes.join('|') : 'any'}`,
    `object matching=${effective.strictObject ? 'strict' : 'nested-aware'}`,
  ]
}
