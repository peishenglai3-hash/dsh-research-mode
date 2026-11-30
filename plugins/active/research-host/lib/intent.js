// Research Intent — a small, lossy index over what the person actually said.
//
// Why this file exists
// -------------------
// AUTH-001 §07-① asks for a research intent that can be stated and revised in natural language:
// purpose, constraints, authorisation, budget, reserved decisions, stop conditions. Every one of
// those fields may be missing, and **no intent at all** must still allow exploration. Three rules
// decide the whole design:
//
//   1. The person's own words are authoritative. The structured fields are a *derived index* made
//      by rule matching, not by understanding. So every field item quotes its span, names the rule
//      that produced it, and the clauses that matched nothing are reported as `unparsed` instead of
//      being dropped. A reader can always check the index against the text.
//   2. Nothing here grants anything. An "authorisation" clause is stored as a *claim* with
//      `granted: false`; this module has no mechanism to change the host's tool policy, and says so
//      in every payload. Writing "you may use the network" into an intent does not enable a tool.
//   3. An intent is saved only when there is something to hand over or reuse. `save` refuses
//      without a `reason` of `handoff` or `reuse`, so a run can think out loud without leaving a
//      governance artefact behind. Revisions are append-only and read back as a chain, so the user
//      can see what changed and when it changed *in cause order* — the frontier is the chain's
//      leaves, never a timestamp.
//
// The same chain carries two operational records: `stop` and `resume`. They live here because a
// stop is the person talking about the intent of the run ("stop what you are doing"), and because
// one chain means one frontier: while any live tip is a `stop`, expansion is blocked everywhere
// (see `assertNotStopped` in state.js). Fail closed: an unreadable chain blocks writes rather than
// assuming the task is still running.
//
// Direction change (§④) is `assessDirectionImpact`: when the purpose in a later revision differs,
// the evidence already collected is *not* re-collected. Each existing item is classified as still
// valid, unaffected, needing re-check, or re-aimed, with the lexical test that produced the
// classification written into the payload.

import { join } from 'node:path'

import { ScienceError, isMissing } from './errors.js'
import { createNodeIO } from './io.js'
import { assertProjectId, resolveProjectDir } from './paths.js'
import { readJsonOrAbsent, readStateRecords, sha256Hex, stableJson } from './state.js'

// Re-exported so reflection.js and method.js depend on one module for the shared primitives
// instead of each reaching into state.js for a different subset of them.
export { readJsonOrAbsent, sha256Hex, stableJson }

/** Candidate schema label. Deliberately not frozen (CONTEXT-W07 §6: no schema freeze). */
export const INTENT_SCHEMA = 'research/intent/0-candidate'

const INTENT_ID = /^i_[0-9a-f]{32}$/
const MAX_TEXT = 20_000
const BAD_REQUEST = 'INTENT_BAD_REQUEST'
const NO_PROJECT = 'INTENT_NO_PROJECT'
const UNKNOWN_PARENT = 'INTENT_UNKNOWN_PARENT'
const REASON_REQUIRED = 'INTENT_REASON_REQUIRED'
const NOT_STOPPED = 'INTENT_NOT_STOPPED'

const fail = (message, code = BAD_REQUEST) => new ScienceError(message, { code, retryable: false })

/**
 * What a saved intent can be used for. Anything else is exploration and is not saved.
 * @type {readonly string[]}
 */
export const SAVE_REASONS = ['handoff', 'reuse']

/** The fields this module indexes. Order matters only for display. */
export const INTENT_FIELDS = [
  'purpose',
  'nonGoals',
  'constraints',
  'authorization',
  'budget',
  'reservedDecisions',
  'stopConditions',
  'resources',
]

/** Field ids carry the field name so a diff can say which field changed. */
function fieldItemId(field, text) {
  return `${field}:${sha256Hex(stableJson(text)).slice(0, 10)}`
}

// ---------------------------------------------------------------------------------------
// Rule table. Every rule quotes the marker it matched, and the marker is removed from the
// value so the field reads as the content rather than as "目的：目的内容".
// ---------------------------------------------------------------------------------------

const MARKERS = {
  purpose: /(?:研究目的|研究目标|目的|目标|研究问题|核心问题|重点(?:改成|改为|改到|改成了|改了|变成|是)|我想(?:要)?(?:搞清楚|弄清|弄明白|知道|验证|回答|做|研究)|我(?:想|要|打算)研究|这篇(?:论文|文章|稿子)?(?:要|想))/,
  nonGoals: /(?:不研究|不做|不要(?:做|问|碰|研究|涉及)|不(?:想问|涉及|打算做|是为了)|不是(?:为了|要研究)|排除|与此无关|无关的是|不碰)/,
  constraints: /(?:约束|限制|只能|必须|不能|不可以|不要|别|仅限|限于|只(?:看|做|用)|范围(?:是|限)?|口径(?:是|限)?|样本(?:是|限)?)/,
  authorization: /(?:授权|允许|可以使用|可以访问|可以读取|可以联网|我有权限|已获授权|凭证|许可)/,
  budget: /(?:预算|成本(?:控制)?|最多|不超过|上限|算力|字数|时间(?:限制)?(?:是|为)?|(?:一|二|三|四|五|六|七|八|九|十|两|半|\d+)\s*(?:天|周|个?月|小时|分钟|条|篇|页|次|万|千|元|块|百)(?:内|以内|之内)?)/,
  reservedDecisions: /(?:由我(?:来)?(?:决定|定|拍板)|我来定|保留(?:决策)?|未经我(?:同意|确认)|没有我的(?:确认|同意)|需要我(?:确认|批准|拍板)|先问我|问我再)/,
  stopConditions: /(?:停止(?:条件)?|就此打住|到此为止|不要继续|别再|就(?:停|收手)|停下来?|打住|如果(?:出现|发现|没有).{0,16}就(?:停|收手)|一旦.{0,16}就停|到.{0,8}为止)/,
  resources: /(?:资源|数据(?:来源|集)?|材料|文献|访谈对象|样本库|设备|语料|档案|数据库)/,
}

const MARKER_STRIP = /^(?:算了|不过|另外|其实|然后|研究目的|研究目标|目的|目标|研究问题|核心问题|重点是|重点改成|重点改为|重点变成|我想搞清楚|我想弄清楚|我想弄明白|我想知道|我想验证|我想回答|我想要|我想研究|我要研究|我打算研究|我想|我要|打算|约束是?|限制是?|预算(?:是|为)?|成本控制在|成本控制为|成本|停止条件(?:是)?|授权(?:是)?)\s*[:：，,]?\s*/

/** Discourse markers and acknowledgements that carry no intent. Reported, not silently dropped. */
const FILLER = /^(?:算了|好吧|好|嗯+|哦|ok|OK|行|可以|收到|明白|谢谢|那个)[。！!，,\s]*$/

/**
 * Split text into clauses while keeping the original span of each one.
 *
 * Commas split too: in Chinese a comma usually separates one facet of the intent from the next
 * ("只看我们学院，两周内"), and indexing a whole sentence under three fields is useless. The cost is
 * that a value which continues after a comma is cut; `mergeShortFragments` puts those back.
 * @param {string} text
 * @returns {{ id: string, span: [number, number], quote: string }[]}
 */
export function splitClauses(text) {
  const clauses = []
  const boundary = /[\n。；;！!？?，,]+/g
  let cursor = 0
  const push = (start, end) => {
    const raw = text.slice(start, end)
    const trimmed = raw.replace(/^[\s\-*•·]+|^\d+[.)、]\s*/u, (match) => ' '.repeat(match.length))
    const value = trimmed.trim()
    if (value === '') return
    const offset = start + trimmed.indexOf(value)
    clauses.push({ id: `c${clauses.length + 1}`, span: [offset, offset + value.length], quote: value })
  }
  for (;;) {
    const match = boundary.exec(text)
    if (match === null) {
      push(cursor, text.length)
      break
    }
    push(cursor, match.index)
    cursor = match.index + match[0].length
    if (cursor >= text.length) break
  }
  return clauses
}

/**
 * Put back the fragments the comma splitter cut too early.
 *
 * "我想知道，为什么……" would otherwise become a purpose of "我想知道" (four characters of nothing)
 * plus an unparsed clause. A clause whose marker matched but whose value is shorter than four
 * characters absorbs the next clause, up to three times. The absorbed text is re-sliced from the
 * source, so the comma stays in the quote and the span still points at the original characters.
 * @param {{ id: string, span: [number, number], quote: string }[]} clauses
 * @param {string} text
 */
export function mergeShortFragments(clauses, text) {
  const out = []
  let index = 0
  while (index < clauses.length) {
    const current = clauses[index]
    let merged = { ...current }
    let attempts = 0
    for (;;) {
      const { fields } = classifyClause(merged.quote)
      if (fields.length === 0) break
      if (markerRemainder(merged.quote).length >= 2) break
      if (attempts >= 3 || index + 1 >= clauses.length) break
      index += 1
      attempts += 1
      const next = clauses[index]
      merged = { id: current.id, span: [current.span[0], next.span[1]], quote: text.slice(current.span[0], next.span[1]) }
    }
    out.push(merged)
    index += 1
  }
  return out
}

/**
 * Index one clause against the rule table.
 *
 * A clause may legitimately carry more than one field ("只能看我们学院，两周内" is a constraint and
 * a budget). Both are recorded, and the clause is flagged so the user can see it was counted twice
 * rather than having one field silently win.
 * @param {string} quote
 * @returns {{ fields: string[], rules: string[], multiField: boolean }}
 */
export function classifyClause(quote) {
  const fields = []
  const rules = []
  for (const field of INTENT_FIELDS) {
    const rule = MARKERS[field]
    if (rule instanceof RegExp && rule.test(quote)) {
      fields.push(field)
      rules.push(rule.source)
    }
  }
  return { fields, rules, multiField: fields.length > 1 }
}

/** What is left of a clause once its leading marker is removed. May be empty. */
function markerRemainder(quote) {
  return quote.replace(MARKER_STRIP, '').trim()
}

/** Remove the leading marker so a field value reads as content. */
function stripMarker(quote) {
  const remainder = markerRemainder(quote)
  return remainder === '' ? quote.trim() : remainder
}

/**
 * Extract the structured index from raw text. Pure: no IO, no clocks.
 *
 * The output is deliberately verbose about its own weakness: `confidence` is `explicit` only when a
 * marker matched, `unparsed` lists the clauses nothing matched, and `needsUserConfirmation` names
 * every item a person should look at before trusting the index.
 * @param {string} text
 */
export function extractIntent(text) {
  const source = typeof text === 'string' ? text : ''
  const fields = Object.fromEntries(INTENT_FIELDS.map((field) => [field, []]))
  const clauses = []
  const unparsed = []
  const ambiguousClauses = []
  const filler = []

  for (const clause of mergeShortFragments(splitClauses(source), source)) {
    if (FILLER.test(clause.quote)) {
      filler.push({ span: clause.span, quote: clause.quote, why: 'discourse marker, not a statement of intent' })
      continue
    }
    const { fields: hits, multiField, rules } = classifyClause(clause.quote)
    clauses.push({ ...clause, fields: hits, multiField })
    if (hits.length === 0) {
      unparsed.push({ span: clause.span, quote: clause.quote, why: 'no rule in this module matched this clause; it is kept as raw text only' })
      continue
    }
    if (multiField) {
      ambiguousClauses.push({
        span: clause.span,
        quote: clause.quote,
        fields: hits,
        why: 'one clause matched several fields, so it is indexed under each of them',
      })
    }
    for (const field of hits) {
      const value = stripMarker(clause.quote)
      const item = {
        id: fieldItemId(field, value),
        text: value,
        quote: clause.quote,
        span: clause.span,
        rule: rules[hits.indexOf(field)],
        confidence: value.length >= 4 ? 'explicit' : 'weak',
      }
      if (field === 'authorization') {
        // The load-bearing denial: a sentence in an intent cannot grant a capability.
        item.granted = false
        item.requestedScope = value
        item.enforcement = 'host tool policy and the session sandbox; this record cannot grant anything'
      }
      fields[field].push(item)
    }
  }

  // "我看重的不是 X，是 Y": the person put X outside the scope in the same breath as naming Y. The
  // purpose clause is kept whole (nothing is thrown away), and X is *also* indexed as a non-goal so
  // a later scope-drift check has something to compare against. This is still a rule, not reading.
  for (const item of [...fields.purpose]) {
    const negation = /不是(.{2,80}?)[，,]\s*是(.+)$/.exec(item.text)
    if (negation === null) continue
    const excluded = negation[1].trim()
    if (excluded.length < 2) continue
    fields.nonGoals.push({
      id: fieldItemId('nonGoals', excluded),
      text: excluded,
      quote: item.quote,
      span: item.span,
      rule: 'purpose-negation-split',
      confidence: 'explicit',
      derivedFrom: item.id,
      note: 'split out of a purpose clause that named what is *not* the goal; the purpose clause itself is unchanged',
    })
  }

  const needsUserConfirmation = []
  for (const field of INTENT_FIELDS) {
    for (const item of fields[field]) {
      if (item.confidence === 'weak') {
        needsUserConfirmation.push({ field, itemId: item.id, reason: 'the value after the marker is very short, so it may be a fragment' })
      }
      if (field === 'authorization') {
        needsUserConfirmation.push({ field, itemId: item.id, reason: 'an authorisation sentence is a claim; it does not grant a capability here' })
      }
      if (field === 'budget' && !/\d|[一二三四五六七八九十两]/.test(item.text)) {
        needsUserConfirmation.push({ field, itemId: item.id, reason: 'a budget with no number cannot be checked against anything' })
      }
    }
  }

  const present = INTENT_FIELDS.filter((field) => fields[field].length > 0)
  return {
    schema: INTENT_SCHEMA,
    frozen: false,
    level: 'index',
    text: source,
    textChars: source.length,
    clauses,
    fields,
    present,
    missing: INTENT_FIELDS.filter((field) => fields[field].length === 0),
    unparsed,
    ambiguousClauses,
    filler,
    needsUserConfirmation,
    // No field is required. Not even a purpose. This is the "exploration needs no intent" rule.
    explorationAllowedWithoutIntent: true,
    authority: authorityFooter(),
    method: 'clause split + marker rules; the text is authoritative and the fields are a derived index, so a miss is not evidence that the user never said it',
  }
}

/** Every payload says the same thing about permission, so no caller has to infer it. */
function authorityFooter() {
  return {
    grantsPermissions: false,
    changesSessionPolicy: false,
    note: 'an intent records what the person said; it cannot grant a tool, a path, a credential or a network call. Permission is enforced by the host tool policy and the session sandbox, which this record does not touch.',
  }
}

// ---------------------------------------------------------------------------------------
// Storage: `<project>/intent/records/<intentId>.json`, append-only, one chain, leaves =
// current revision. No index file, no counter, no timestamp ordering.
// ---------------------------------------------------------------------------------------

/** @param {string} workspace @param {string} projectId */
export function intentDir(workspace, projectId) {
  return join(resolveProjectDir(workspace, projectId), 'intent')
}

/** @param {string} workspace @param {string} projectId */
export function intentRecordsDir(workspace, projectId) {
  return join(intentDir(workspace, projectId), 'records')
}

/**
 * Assert that `<project>/project.json` exists. Shared with reflection.js and method.js so all three
 * answer "is this really a research project" the same way.
 * @param {string} workspace
 * @param {string} projectId
 * @param {object} [io]
 */
export async function assertProjectExists(workspace, projectId, io = createNodeIO()) {
  const dir = resolveProjectDir(workspace, projectId)
  const doc = await readJsonOrAbsent(io, join(dir, 'project.json'))
  if (!doc.present) throw fail(`no Research Mode project under this workspace: ${projectId}`, NO_PROJECT)
  return dir
}

function intentBody(record) {
  return {
    kind: record.kind ?? 'intent',
    parentIntentId: record.parentIntentId ?? null,
    text: record.text ?? '',
    fields: record.fields ?? null,
    reason: record.reason ?? null,
  }
}

/**
 * Derive the chain's frontier. Pure and timestamp-free, exactly like the state graph: a revision is
 * current because nothing follows it, not because it is the newest.
 * @param {object[]} records
 */
export function deriveIntentChain(records) {
  const byId = new Map(records.map((record) => [record.intentId, record]))
  const children = new Map()
  const dangling = []
  for (const record of records) {
    const parent = record.parentIntentId
    if (parent === null || parent === undefined) continue
    if (!byId.has(parent)) {
      dangling.push({ intentId: record.intentId, missingParent: parent })
      continue
    }
    const list = children.get(parent) ?? []
    list.push(record.intentId)
    children.set(parent, list)
  }
  const tips = records
    .filter((record) => (children.get(record.intentId) ?? []).length === 0)
    .map((record) => record.intentId)
    .sort()
  const stops = tips.filter((id) => byId.get(id).kind === 'stop')
  return {
    tips,
    tipCount: tips.length,
    ambiguous: tips.length > 1,
    // Fail closed: one live stop is enough to block, however the chain branched.
    stopped: stops.length > 0,
    stopStateId: stops[0] ?? null,
    danglingParents: dangling,
    ordering: 'tips are ordered by id bytes for stable output; that order is presentation, not authority',
  }
}

async function loadIntentRecords(workspace, projectId, io) {
  const dir = intentRecordsDir(workspace, projectId)
  let entries
  try {
    entries = await io.readdir(dir)
  } catch (error) {
    if (isMissing(error)) return { records: [], stray: [], problems: [] }
    throw error
  }
  const files = []
  const stray = []
  for (const entry of entries) {
    if (!entry.isFile()) continue
    if (/^i_[0-9a-f]{32}\.json$/.test(entry.name)) files.push(entry.name)
    else stray.push(entry.name)
  }
  const records = []
  const problems = []
  for (const name of files.sort()) {
    const doc = await readJsonOrAbsent(io, join(dir, name)).catch(() => ({ present: false }))
    if (!doc.present) {
      problems.push({ file: name, problem: 'vanished-between-listing-and-read' })
      continue
    }
    let record
    try {
      record = JSON.parse(doc.text)
    } catch {
      problems.push({ file: name, problem: 'unreadable-json' })
      continue
    }
    const expected = name.replace(/\.json$/, '')
    if (record?.intentId !== expected) {
      problems.push({ file: name, problem: `intentId ${JSON.stringify(record?.intentId)} does not match filename` })
      continue
    }
    if (record.schema !== INTENT_SCHEMA) problems.push({ file: name, problem: `unknown schema ${JSON.stringify(record.schema)}` })
    const declared = `i_${sha256Hex(stableJson(intentBody(record))).slice(0, 32)}`
    if (record.identity === 'content' && declared !== record.intentId) {
      problems.push({ file: name, problem: 'intentId does not match the content it names' })
    }
    records.push(record)
  }
  return { records, stray, problems }
}

function summarizeIntent(record) {
  const fields = record.fields ?? {}
  const counts = {}
  for (const field of INTENT_FIELDS) counts[field] = Array.isArray(fields[field]) ? fields[field].length : 0
  return {
    intentId: record.intentId,
    kind: record.kind ?? 'intent',
    parentIntentId: record.parentIntentId ?? null,
    reason: record.reason ?? null,
    authoredBy: record.authoredBy ?? null,
    purpose: (fields.purpose ?? []).map((item) => item.text),
    counts,
    textChars: typeof record.text === 'string' ? record.text.length : 0,
  }
}

/**
 * Read the current revision(s), the chain and the permission statement. Never creates anything.
 * @param {string} workspace
 * @param {string} projectId
 * @param {{ includeRevisions?: boolean }} [options]
 * @param {object} [io]
 */
export async function readIntent(workspace, projectId, { includeRevisions = true } = {}, io = createNodeIO()) {
  assertProjectId(projectId)
  await assertProjectExists(workspace, projectId, io)
  const { records, stray, problems } = await loadIntentRecords(workspace, projectId, io)
  const chain = deriveIntentChain(records)
  const byId = new Map(records.map((record) => [record.intentId, record]))
  const tips = chain.tips.map((id) => byId.get(id))
  const payload = {
    schema: INTENT_SCHEMA,
    frozen: false,
    projectId,
    recordCount: records.length,
    tips: chain.tips,
    tipCount: chain.tipCount,
    ambiguous: chain.ambiguous,
    stopped: chain.stopped,
    stopStateId: chain.stopStateId,
    current: tips.map((record) => ({ ...summarizeIntent(record), fields: record.fields ?? {} })),
    authority: authorityFooter(),
    constraintNote: 'no intent is required to explore: an absent record means nobody has written one, not that the user refused',
    strayRecords: stray,
    integrityProblems: problems,
    danglingParents: chain.danglingParents,
  }
  if (includeRevisions) {
    payload.revisions = records
      .map((record) => summarizeIntent(record))
      .sort((a, b) => (a.intentId < b.intentId ? -1 : a.intentId > b.intentId ? 1 : 0))
  }
  return payload
}

function normalizeReason(value) {
  const reason = typeof value === 'string' ? value.trim() : ''
  if (reason === '') {
    throw fail(
      `an intent is saved only for a handover or a reuse, so save needs one of ${SAVE_REASONS.join(' | ')}; `
      + 'exploration needs no saved intent — use op=parse to see the index without writing anything',
      REASON_REQUIRED,
    )
  }
  if (!SAVE_REASONS.includes(reason)) {
    throw fail(`unknown save reason ${JSON.stringify(reason)}; use one of ${SAVE_REASONS.join(' | ')}`, REASON_REQUIRED)
  }
  return reason
}

function normalizeFields(value) {
  if (value === undefined || value === null) return null
  let parsed = value
  if (typeof parsed === 'string') {
    if (parsed.trim() === '') return null
    try {
      parsed = JSON.parse(parsed)
    } catch (error) {
      throw fail(`fields is not valid JSON: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  if (typeof parsed !== 'object' || Array.isArray(parsed)) throw fail('fields must be an object keyed by field name')
  const out = Object.fromEntries(INTENT_FIELDS.map((field) => [field, []]))
  for (const [key, items] of Object.entries(parsed)) {
    if (!INTENT_FIELDS.includes(key)) throw fail(`unknown intent field ${JSON.stringify(key)}; known: ${INTENT_FIELDS.join(', ')}`)
    if (!Array.isArray(items)) throw fail(`fields.${key} must be an array`)
    for (const item of items) {
      if (item === null || typeof item !== 'object' || Array.isArray(item)) throw fail(`fields.${key} item must be an object`)
      const text = typeof item.text === 'string' ? item.text.trim() : ''
      if (text === '') throw fail(`fields.${key} item is missing a non-empty text`)
      const id = typeof item.id === 'string' && item.id.trim() !== '' ? item.id.trim() : fieldItemId(key, text)
      const normalized = { ...item, id, text }
      if (key === 'authorization') {
        // Re-normalised on the way in as well: an edited field cannot smuggle in `granted: true`.
        normalized.granted = false
        normalized.enforcement = 'host tool policy and the session sandbox; this record cannot grant anything'
      }
      out[key].push(normalized)
    }
    out[key].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  }
  return out
}

/**
 * Append one revision. Refuses without a save reason, refuses to auto-attach to one of several
 * live tips, and reports a repeat submission as a retry instead of a second branch.
 * @param {string} workspace
 * @param {string} projectId
 * @param {{ text?: string, reason?: string, parentIntentId?: string | null, fields?: object | string, authoredBy?: string, createdAt?: string }} input
 * @param {object} [io]
 */
export async function saveIntent(workspace, projectId, input = {}, io = createNodeIO()) {
  assertProjectId(projectId)
  await assertProjectExists(workspace, projectId, io)
  // The stop gate lives in state.js because state writes need it too.
  const { assertNotStopped } = await import('./state.js')
  await assertNotStopped(workspace, projectId, io, 'research_intent op=save')

  const reason = normalizeReason(input.reason)
  const text = typeof input.text === 'string' ? input.text : ''
  if (text.trim() === '') throw fail('save needs the text the user actually wrote; an empty intent is nothing to hand over')
  if (text.length > MAX_TEXT) throw fail(`intent text is longer than ${MAX_TEXT} characters`)

  const fields = normalizeFields(input.fields) ?? extractIntent(text).fields

  const { records } = await loadIntentRecords(workspace, projectId, io)
  const chain = deriveIntentChain(records)
  const byId = new Map(records.map((record) => [record.intentId, record]))
  let parentIntentId = null
  if (input.parentIntentId !== undefined && input.parentIntentId !== null && input.parentIntentId !== '') {
    const parent = String(input.parentIntentId).trim()
    if (!INTENT_ID.test(parent)) throw fail(`parentIntentId is not an intent id: ${JSON.stringify(input.parentIntentId)}`)
    if (!byId.has(parent)) throw fail(`parentIntentId does not exist in this project: ${parent}`, UNKNOWN_PARENT)
    parentIntentId = parent
  } else if (chain.tipCount === 1) {
    // A single live revision is unambiguous; continuing it is what a revision means.
    parentIntentId = chain.tips[0]
  } else if (chain.tipCount > 1) {
    throw fail(
      `this project has ${chain.tipCount} live intent revisions (${chain.tips.join(', ')}); name parentIntentId so the revision continues one of them instead of starting a third branch`,
      UNKNOWN_PARENT,
    )
  }

  const body = { kind: 'intent', parentIntentId, text, fields, reason }
  // Re-submitting the same words on the same parent is a retry, not a second identical revision.
  // Without this, "save, then save again" would add a revision that says nothing new and make the
  // chain longer than the user's actual changes. Compared without `parentIntentId`, because the new
  // revision's parent is by definition the old record: that field always differs here.
  const withoutParent = (value) => ({ kind: value.kind, text: value.text, fields: value.fields, reason: value.reason })
  const parent = parentIntentId === null ? null : byId.get(parentIntentId)
  if (parent && parent.kind === 'intent' && stableJson(withoutParent(intentBody(parent))) === stableJson(withoutParent(body))) {
    return {
      schema: INTENT_SCHEMA,
      frozen: false,
      applied: false,
      retry: true,
      retryKind: 'identical-to-parent',
      intentId: parent.intentId,
      revision: summarizeIntent(parent),
      graph: {
        tips: chain.tips,
        tipCount: chain.tipCount,
        ambiguous: chain.ambiguous,
        stopped: chain.stopped,
        ordering: 'the current revision is the chain leaf, not the newest by timestamp',
      },
      authority: authorityFooter(),
    }
  }

  const record = {
    schema: INTENT_SCHEMA,
    identity: 'content',
    intentId: `i_${sha256Hex(stableJson(body)).slice(0, 32)}`,
    ...body,
    authoredBy: input.authoredBy ?? 'unattributed (reported)',
    createdAt: input.createdAt ?? new Date().toISOString(),
    authority: { grantsPermissions: false },
  }

  const dir = intentRecordsDir(workspace, projectId)
  await io.mkdir(dir)
  const path = join(dir, `${record.intentId}.json`)
  const existing = await readJsonOrAbsent(io, path)
  let applied = false
  if (!existing.present) {
    try {
      await io.writeText(path, `${JSON.stringify(record, null, 2)}\n`, { kind: 'createIfAbsent' })
      applied = true
    } catch (error) {
      if (!(error?.code === 'FS_STALE_VERSION' || error?.code === 'FS_NOT_OBSERVED')) throw error
    }
  }
  const after = await readIntent(workspace, projectId, { includeRevisions: false }, io)
  return {
    schema: INTENT_SCHEMA,
    frozen: false,
    applied,
    retry: !applied,
    intentId: record.intentId,
    revision: summarizeIntent(record),
    graph: {
      tips: after.tips,
      tipCount: after.tipCount,
      ambiguous: after.ambiguous,
      stopped: after.stopped,
      ordering: 'the current revision is the chain leaf, not the newest by timestamp',
    },
    authority: authorityFooter(),
  }
}

// ---------------------------------------------------------------------------------------
// Stop / resume. Same chain, two more kinds.
// ---------------------------------------------------------------------------------------

/**
 * Record "the user stopped" or "the user resumes". A stop freezes what was in flight (the state
 * tips and the installed methods) so a later reader can see exactly what was halted, instead of
 * having to reconstruct it from timestamps.
 * @param {string} workspace
 * @param {string} projectId
 * @param {{ kind: 'stop' | 'resume', text?: string, parentIntentId?: string, authoredBy?: string, createdAt?: string }} input
 * @param {object} [io]
 */
export async function recordControl(workspace, projectId, input = {}, io = createNodeIO()) {
  assertProjectId(projectId)
  await assertProjectExists(workspace, projectId, io)
  const kind = input.kind
  if (kind !== 'stop' && kind !== 'resume') throw fail(`control kind must be stop or resume, got ${JSON.stringify(kind)}`)
  const text = typeof input.text === 'string' ? input.text.slice(0, MAX_TEXT) : ''

  const { records } = await loadIntentRecords(workspace, projectId, io)
  const chain = deriveIntentChain(records)
  if (kind === 'resume' && chain.stopped !== true) {
    throw fail('this run is not stopped, so there is nothing to resume', NOT_STOPPED)
  }
  if (kind === 'stop' && chain.stopped === true) {
    throw fail(`this run is already stopped (${chain.stopStateId}); recording a second stop would add nothing`, BAD_REQUEST)
  }

  let parentIntentId = null
  if (input.parentIntentId !== undefined && input.parentIntentId !== null && input.parentIntentId !== '') {
    parentIntentId = String(input.parentIntentId).trim()
    if (!INTENT_ID.test(parentIntentId)) throw fail(`parentIntentId is not an intent id: ${JSON.stringify(input.parentIntentId)}`)
    if (!records.some((record) => record.intentId === parentIntentId)) {
      throw fail(`parentIntentId does not exist in this project: ${parentIntentId}`, UNKNOWN_PARENT)
    }
  } else if (chain.tipCount === 1) {
    parentIntentId = chain.tips[0]
  } else if (chain.tipCount > 1) {
    throw fail(
      `this project has ${chain.tipCount} live intent revisions (${chain.tips.join(', ')}); name parentIntentId so the ${kind} attaches to the run you mean`,
      UNKNOWN_PARENT,
    )
  }

  // What was in flight at the moment of the stop. Read, never inferred later.
  let frozen = null
  if (kind === 'stop') {
    const { readStateGraph } = await import('./state.js')
    const graph = await readStateGraph(workspace, projectId, {}, io).catch(() => null)
    frozen = {
      stateTips: graph?.tips ?? null,
      recordCount: graph?.recordCount ?? null,
      openConflicts: (graph?.openConflicts ?? []).map((conflict) => conflict.id),
    }
  }

  const body = { kind, parentIntentId, text, fields: null, reason: null }
  const record = {
    schema: INTENT_SCHEMA,
    identity: 'content',
    intentId: `i_${sha256Hex(stableJson({ ...body, frozen })).slice(0, 32)}`,
    ...body,
    frozen,
    authoredBy: input.authoredBy ?? 'user (reported)',
    createdAt: input.createdAt ?? new Date().toISOString(),
    authority: { grantsPermissions: false },
  }
  const dir = intentRecordsDir(workspace, projectId)
  await io.mkdir(dir)
  const path = join(dir, `${record.intentId}.json`)
  const existing = await readJsonOrAbsent(io, path)
  let applied = false
  if (!existing.present) {
    try {
      await io.writeText(path, `${JSON.stringify(record, null, 2)}\n`, { kind: 'createIfAbsent' })
      applied = true
    } catch (error) {
      if (!(error?.code === 'FS_STALE_VERSION' || error?.code === 'FS_NOT_OBSERVED')) throw error
    }
  }
  return {
    schema: INTENT_SCHEMA,
    frozen: false,
    applied,
    retry: !applied,
    kind,
    intentId: record.intentId,
    parentIntentId,
    frozen,
    stopped: kind === 'stop' ? true : false,
    effect: kind === 'stop'
      ? 'state records, merges, intent revisions and method installation are refused until an explicit resume'
      : 'expansion is allowed again; the stop record stays readable in the chain',
  }
}

/**
 * Cheap read of the stop state, used by every write path in this package.
 * @param {string} workspace
 * @param {string} projectId
 * @param {object} [io]
 */
export async function readControl(workspace, projectId, io = createNodeIO()) {
  const { records } = await loadIntentRecords(workspace, projectId, io)
  const chain = deriveIntentChain(records)
  return {
    stopped: chain.stopped,
    stopStateId: chain.stopStateId,
    tips: chain.tips,
    tipCount: chain.tipCount,
    ambiguous: chain.ambiguous,
    derivation: 'any live leaf of the intent chain that is a stop blocks expansion; ambiguity resolves toward stopping, never toward expanding',
  }
}

// ---------------------------------------------------------------------------------------
// Direction change: what survives a new purpose, and what has to be looked at again.
// ---------------------------------------------------------------------------------------

const STOP_BIGRAMS = new Set([
  '我们', '的是', '一个', '这个', '那个', '就是', '可以', '不是', '没有', '这样', '那些', '什么', '怎么',
  '他们', '因为', '所以', '如果', '但是', '而且', '以及', '进行', '通过', '对于', '关于', '已经',
])

/**
 * Tokenize for the overlap test: latin words plus CJK bigrams.
 *
 * Chinese has no spaces, so a word-level overlap test needs a tokenizer this package does not
 * have. Bigrams are a deliberate approximation: they over-report overlap for common function-word
 * pairs (filtered by a small stoplist) and under-report for synonym pairs. The payload says so, and
 * every classification carries the shared terms it was based on so a reader can disagree with it.
 * @param {string} value
 * @returns {Set<string>}
 */
export function overlapTokens(value) {
  const text = String(value ?? '').toLowerCase()
  const tokens = new Set()
  for (const word of text.match(/[a-z][a-z0-9_-]{2,}/g) ?? []) tokens.add(word)
  const han = text.match(/[\u4e00-\u9fff]+/g) ?? []
  for (const run of han) {
    for (let index = 0; index + 2 <= run.length; index += 1) {
      const bigram = run.slice(index, index + 2)
      if (!STOP_BIGRAMS.has(bigram)) tokens.add(bigram)
    }
  }
  return tokens
}

/**
 * Do two texts share enough to call it an overlap? Two shared tokens minimum, and at least 15% of
 * the smaller set. Both numbers are heuristics and are printed in the payload rather than hidden.
 * @param {Set<string>} a @param {Set<string>} b
 */
export function overlapOf(a, b) {
  const shared = [...a].filter((token) => b.has(token)).sort()
  const smaller = Math.min(a.size, b.size) || 1
  return { shared, ratio: shared.length / smaller, overlaps: shared.length >= 2 && shared.length / smaller >= 0.15 }
}

function fieldTexts(fields, field) {
  return (fields?.[field] ?? []).map((item) => item.text).join(' ； ')
}

/**
 * Compare two intent revisions and classify the work already done against the difference.
 *
 * The rule that matters: **changing the question does not invalidate an observation**. An artifact
 * recorded under the old purpose is still a true record of what was seen; it may become *less
 * relevant*, and a decision that was justified by the old purpose may lose its warrant. So evidence
 * is marked `still-valid` with a relevance flag, decisions and questions are re-checked, and
 * `artifactsToRecollect` is reported as 0 rather than turning a change of mind into a redo.
 * @param {string} workspace
 * @param {string} projectId
 * @param {{ fromIntentId?: string, toIntentId?: string }} [options]
 * @param {object} [io]
 */
export async function assessDirectionImpact(workspace, projectId, options = {}, io = createNodeIO()) {
  assertProjectId(projectId)
  await assertProjectExists(workspace, projectId, io)
  const { records } = await loadIntentRecords(workspace, projectId, io)
  if (records.length === 0) {
    throw fail('no saved intent, so there is no direction to change; use research_intent op=save with a reason first')
  }
  const byId = new Map(records.map((record) => [record.intentId, record]))
  const chain = deriveIntentChain(records)
  const toId = options.toIntentId ?? chain.tips.find((id) => byId.get(id).kind === 'intent') ?? chain.tips[0]
  const to = byId.get(String(toId))
  if (!to) throw fail(`toIntentId does not exist: ${toId}`, UNKNOWN_PARENT)
  const fromId = options.fromIntentId ?? to.parentIntentId
  const from = fromId === null || fromId === undefined ? null : byId.get(String(fromId))
  if (fromId !== null && fromId !== undefined && !from) throw fail(`fromIntentId does not exist: ${fromId}`, UNKNOWN_PARENT)

  const changed = []
  const dropped = []
  for (const field of INTENT_FIELDS) {
    const before = stableJson(from?.fields?.[field] ?? [])
    const after = stableJson(to.fields?.[field] ?? [])
    if (before === after) continue
    const hadBefore = (from?.fields?.[field] ?? []).length > 0
    const hasAfter = (to.fields?.[field] ?? []).length > 0
    // A field the newer text simply does not restate is not a change of direction. Treating it as
    // one would mark the whole project as affected every time somebody wrote a shorter sentence.
    // It is still reported, under `droppedFields`, because a removed constraint may matter.
    if (hadBefore && !hasAfter) dropped.push(field)
    else changed.push(field)
  }

  // The lexical test only uses the fields that actually changed: testing the whole purpose against
  // every item would mark the entire project as affected, which is the behaviour this is meant to
  // avoid.
  const changedTerms = new Set()
  for (const field of changed) {
    for (const item of [...(from?.fields?.[field] ?? []), ...(to.fields?.[field] ?? [])]) {
      for (const token of overlapTokens(item.text)) changedTerms.add(token)
    }
  }

  const { records: stateRecords } = await readStateRecords(workspace, projectId, io)
  const graph = stateRecords.length > 0
    ? (await import('./state.js')).deriveGraph(projectId, stateRecords)
    : { tips: [], recordCount: 0, openConflicts: [] }
  const tipSet = new Set(graph.tips)
  const live = stateRecords.filter((record) => tipSet.has(record.stateId))

  const items = []
  for (const record of live) {
    for (const section of ['questions', 'constraints', 'artifactRefs', 'unresolvedIssues', 'decisionRefs']) {
      for (const item of record[section] ?? []) {
        const tokens = overlapTokens(`${item.text ?? ''} ${item.note ?? ''} ${item.kind ?? ''}`)
        const overlap = overlapOf(tokens, changedTerms)
        let disposition = 'unaffected'
        let because = 'no shared term with the changed intent fields'
        if (section === 'artifactRefs') {
          disposition = 'still-valid'
          because = 'an observation does not become false because the question changed; it can become less relevant'
        } else if (section === 'decisionRefs') {
          disposition = overlap.overlaps ? 'needs-recheck' : 'unaffected'
          because = overlap.overlaps
            ? 'this decision was justified by wording that changed, so its warrant may have lapsed'
            : 'no shared term with the changed fields'
        } else if (section === 'questions') {
          disposition = overlap.overlaps ? 're-aimed' : 'unaffected'
          because = overlap.overlaps ? 'the question overlaps the changed purpose, so it is re-aimed rather than discarded' : 'no shared term with the changed fields'
        } else if (section === 'unresolvedIssues') {
          disposition = overlap.overlaps ? 'needs-recheck' : 'unaffected'
          because = overlap.overlaps ? 'the issue is phrased in the old terms' : 'no shared term with the changed fields'
        }
        const relevance = section === 'artifactRefs'
          ? (overlap.overlaps ? 'on-target' : 'may-be-off-target')
          : undefined
        items.push({
          section,
          itemId: item.id,
          stateId: record.stateId,
          text: item.text ?? null,
          disposition,
          relevance,
          sharedTerms: overlap.shared,
          overlapRatio: Number(overlap.ratio.toFixed(3)),
          because,
        })
      }
    }
  }

  const byDisposition = (name) => items.filter((item) => item.disposition === name)
  const recheck = [...byDisposition('needs-recheck'), ...byDisposition('re-aimed')]
  return {
    schema: INTENT_SCHEMA,
    frozen: false,
    projectId,
    fromIntentId: from?.intentId ?? null,
    toIntentId: to.intentId,
    changedFields: changed,
    unchangedFields: INTENT_FIELDS.filter((field) => !changed.includes(field) && !dropped.includes(field)),
    droppedFields: dropped,
    droppedNote: dropped.length === 0
      ? null
      : `these fields appear in the earlier revision and not in the newer text (${dropped.join(', ')}); they are not counted as a change of direction. If a constraint was meant to be removed, say so explicitly`,
    stateTips: graph.tips,
    itemCount: items.length,
    items,
    reusable: [...byDisposition('still-valid'), ...byDisposition('unaffected')],
    recheck,
    cost: {
      itemsTotal: items.length,
      itemsReusable: items.length - recheck.length,
      itemsToRecheck: recheck.length,
      // The number that keeps a change of direction from becoming a redo.
      artifactsToRecollect: 0,
      artifactsStillValid: byDisposition('still-valid').length,
    },
    notRedone: [
      'artifacts are not re-collected: they record what was seen, not what was concluded',
      'unaffected questions and constraints are not rewritten',
      'the state history is not replayed; only the live tip items are classified',
    ],
    method: 'overlap = latin words plus CJK bigrams, shared>=2 and >=15% of the smaller set; a match is evidence of overlap, a miss is not proof of relevance',
    authority: authorityFooter(),
  }
}

// ---------------------------------------------------------------------------------------
// Tool surface.
// ---------------------------------------------------------------------------------------

function intentTool(name, description, properties, required, execute, concurrencySafe = false) {
  return {
    name,
    description,
    parameters: { type: 'object', additionalProperties: false, properties, required },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    isConcurrencySafe: () => concurrencySafe,
    execute,
  }
}

const MAX_OUTPUT = 200_000

function asText(value) {
  const text = JSON.stringify(value, null, 2)
  if (text.length <= MAX_OUTPUT) return text
  return JSON.stringify({ truncated: true, chars: text.length, preview: text.slice(0, MAX_OUTPUT) }, null, 2)
}

/**
 * One tool, five operations, because the operations share one chain and one semantics.
 * @param {(exec: object) => Promise<{ workspace: string, io: object }>} resolve
 */
export function intentTools(resolve) {
  return [
    intentTool(
      'research_intent',
      'Research Intent: state or revise, in the user\'s own words, the purpose, constraints, authorisation, budget, reserved decisions and stop conditions of a study. op=parse indexes the text WITHOUT writing anything (no saved intent is required to explore). op=save appends one revision and is refused without reason=handoff|reuse, because an intent is recorded only when something must be handed over or reused. op=show lists every revision with its frontier leaf. op=impact classifies existing evidence, questions and decisions against a changed purpose, and reports what is still valid instead of redoing the work. op=stop freezes expansion; op=resume lifts it. No operation grants a permission: an authorisation clause is stored as granted:false, and the host tool policy is what actually enforces access.',
      {
        projectId: { type: 'string', description: 'Project id.' },
        op: { type: 'string', description: 'parse | save | show | impact | stop | resume.' },
        text: { type: 'string', description: 'The user\'s own words, verbatim. For op=stop / op=resume, optionally why.' },
        reason: { type: 'string', description: 'op=save: handoff | reuse. Required: it is the evidence that the intent is needed beyond this run.' },
        parentIntentId: { type: 'string', description: 'The revision this one continues. Defaults to the single live tip; required when several tips are live.' },
        fields: { type: 'object', description: 'Optional edited index: {field: [{id, text}]}. Omit to use the derived index of `text`.', additionalProperties: true },
        authoredBy: { type: 'string', description: 'REPORTED author (person or model). Not verified.' },
        fromIntentId: { type: 'string', description: 'op=impact: the earlier revision. Defaults to the parent of toIntentId.' },
        toIntentId: { type: 'string', description: 'op=impact: the later revision. Defaults to the live intent tip.' },
        includeRevisions: { type: 'boolean', description: 'op=show: list every revision (default true).' },
      },
      ['projectId', 'op'],
      async (args, exec) => {
        const { workspace, io } = await resolve(exec)
        const op = String(args.op ?? '')
        if (op === 'parse') {
          if (typeof args.text !== 'string' || args.text.trim() === '') {
            throw fail('op=parse needs the text the user wrote')
          }
          const parsed = extractIntent(args.text)
          return asText({ ...parsed, saved: false, note: 'nothing was written: parsing is not saving' })
        }
        if (op === 'save') return asText(await saveIntent(workspace, args.projectId, args, io))
        if (op === 'show') {
          return asText(await readIntent(workspace, args.projectId, { includeRevisions: args.includeRevisions !== false }, io))
        }
        if (op === 'impact') return asText(await assessDirectionImpact(workspace, args.projectId, args, io))
        if (op === 'stop') {
          return asText(await recordControl(workspace, args.projectId, { kind: 'stop', text: args.text, authoredBy: args.authoredBy }, io))
        }
        if (op === 'resume') {
          return asText(await recordControl(workspace, args.projectId, { kind: 'resume', text: args.text, authoredBy: args.authoredBy }, io))
        }
        throw fail(`unknown intent op: ${JSON.stringify(args.op)}; use parse, save, show, impact, stop or resume`)
      },
    ),
  ]
}
