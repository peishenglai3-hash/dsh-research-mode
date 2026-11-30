// Minimal multi-parent Research State — **candidate schema, not frozen**.
//
// Why this file exists
// -------------------
// W05-D0-03 §3 established two things about state: it must not carry a `phase`/`step`
// enum (DEC-02 forbids a five-step cage), and a single `parentStateId` is not enough,
// because two concurrent successors then look like an ordinary chain and the overwrite
// is silent. This module widens that one field to `parentStateIds: string[]` (0, 1 or
// many parents) and derives the live frontier from the graph, never from `createdAt`.
//
// The load-bearing decisions, each with the failure it prevents:
//
//   1. Records are append-only files under `<project>/state/records/<stateId>.json`,
//      written with the `createIfAbsent` guard. There is no mutable index and no
//      read-modify-write counter, so the S3-style race (store.js's old review round
//      allocation) cannot reappear here.
//   2. A state id is *derived*, not random: either from the idempotency key or from the
//      semantic content. Submitting the same request twice therefore targets the same
//      file, the second write loses the create-if-absent guard, and the caller gets
//      `retry: true` instead of a phantom fork. Cross-process safe without a lock file.
//   3. The live frontier ("current state") is the set of DAG leaves. Two leaves are
//      legal. Nothing picks a winner by timestamp; if the frontier is ambiguous the
//      response says so and names the two ways out (a new record from one tip, or an
//      explicit merge).
//   4. A merge record must name every real parent, and a conflict between parents is
//      never resolved by the code. Unresolved or undeclared conflicts stay in the
//      record, the conflicted value is *left out* of the merged body (omitted, not
//      guessed), and `openConflicts` keeps reporting it until a later live merge
//      explicitly resolves it.
//   5. Rollback is a new record whose parent is the current tip and whose `rollbackOf`
//      points at the earlier state. History is never deleted and no file is rewritten.
//      The reverted-from tip stops being a tip because it now has a child — the same
//      mechanism every other append uses, not a special case.
//   6. Drafts live in `state/drafts/` with `evidenceLayer: false`, are overwritten in
//      place, and never appear in the graph. They are the scratch layer the immutable
//      evidence layer is not allowed to become.

import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'

import { ScienceError, isGuardRefusal, isMissing } from './errors.js'
import { createNodeIO } from './io.js'
import { assertProjectId, resolveProjectDir } from './paths.js'

/** Candidate schema label. Deliberately not a frozen contract (CONTEXT-W06 §7). */
export const STATE_SCHEMA = 'research/state/0-candidate'
/** Draft payloads are not evidence and are explicitly marked as such. */
export const DRAFT_SCHEMA = 'research/state-draft/0-candidate'

/** State id shape: short prefix + 32 hex chars, safe as a Windows file name. */
const STATE_ID = /^s_[0-9a-f]{32}$/
const DRAFT_ID = /^[A-Za-z0-9._-]{1,64}$/
const IDEMPOTENCY_KEY_MAX = 128

/** Sections whose items carry a caller-chosen `id`; they are the unit of merge conflicts. */
export const SECTIONS = ['questions', 'constraints', 'artifactRefs', 'unresolvedIssues', 'decisionRefs']

const UNKNOWN_PARENT = 'STATE_UNKNOWN_PARENT'
const NO_PROJECT = 'STATE_NO_PROJECT'
const BAD_REQUEST = 'STATE_BAD_REQUEST'
const MULTI_PARENT_NEEDS_MERGE = 'STATE_MULTI_PARENT_NEEDS_MERGE'
const UNKNOWN_CONFLICT = 'STATE_UNKNOWN_CONFLICT'
const ROLLBACK_NEEDS_TIP = 'STATE_ROLLBACK_NEEDS_TIP'
const CYCLE = 'STATE_GRAPH_CYCLE'

const fail = (message, code = BAD_REQUEST) => new ScienceError(message, { code, retryable: false })

/** Same-key-different-body: the caller must not receive the winner's body as if it were its own. */
export const IDEMPOTENCY_CONFLICT = 'STATE_IDEMPOTENCY_CONFLICT'
/** A user stop is in force, so appending would be expanding a stopped task. */
export const STOPPED = 'STATE_STOPPED'

/** Deterministic JSON: object keys sorted, so two equal bodies hash identically. */
export function stable(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`
  const keys = Object.keys(value).sort()
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stable(value[key])}`).join(',')}}`
}

/** Alias used by the intent / reflection / method modules, which hash their own bodies. */
export const stableJson = stable

const sha256 = (text) => createHash('sha256').update(text).digest('hex')

/** Alias used by the intent / reflection / method modules. */
export const sha256Hex = sha256

/** `<project>/state` — one directory per project, no global store. */
export function stateDir(workspace, projectId) {
  return join(resolveProjectDir(workspace, projectId), 'state')
}

/** Immutable state records. */
export function recordsDir(workspace, projectId) {
  return join(stateDir(workspace, projectId), 'records')
}

/** Mutable drafts, deliberately outside the evidence-bearing directories. */
export function draftsDir(workspace, projectId) {
  return join(stateDir(workspace, projectId), 'drafts')
}

/**
 * Accept a single parent id or a list, reject anything that is not a state id, and
 * return a sorted, duplicate-free list.
 *
 * Sorting is not cosmetic: the id of a content-addressed record hashes the parent list,
 * so `[a,b]` and `[b,a]` must not become two different merges.
 * @param {unknown} value caller input
 * @returns {string[]} normalized parents
 */
export function normalizeParents(value) {
  const list = value === undefined || value === null ? [] : Array.isArray(value) ? value : [value]
  const seen = new Set()
  for (const raw of list) {
    const id = typeof raw === 'string' ? raw.trim() : ''
    if (!STATE_ID.test(id)) throw fail(`not a state id: ${JSON.stringify(raw)}`)
    seen.add(id)
  }
  return [...seen].sort()
}

function normalizeOneId(value, label) {
  const id = typeof value === 'string' ? value.trim() : ''
  if (!STATE_ID.test(id)) throw fail(`${label} is not a state id: ${JSON.stringify(value)}`)
  return id
}

/**
 * Normalize one section: accept a JSON string (tool callers arrive as text) or an array,
 * require every item to be an object with a non-empty string `id`, and sort by id.
 * @param {unknown} value sections from a caller
 * @param {string} name section name, for the error text
 * @returns {object[]} normalized items
 */
export function normalizeSection(value, name) {
  if (value === undefined || value === null) return []
  let items = value
  if (typeof items === 'string') {
    if (items.trim() === '') return []
    try {
      items = JSON.parse(items)
    } catch (error) {
      throw fail(`${name} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  if (!Array.isArray(items)) throw fail(`${name} must be an array of objects`)
  const seen = new Set()
  const out = []
  for (const raw of items) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      throw fail(`${name} item must be an object, got ${Array.isArray(raw) ? 'array' : typeof raw}`)
    }
    const id = typeof raw.id === 'string' ? raw.id.trim() : ''
    if (id === '') throw fail(`${name} item is missing a string id: ${JSON.stringify(raw)}`)
    if (seen.has(id)) throw fail(`${name} has a duplicate id: ${id}`)
    seen.add(id)
    out.push({ ...raw, id })
  }
  return out.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
}

function normalizeIdempotencyKey(value) {
  if (value === undefined || value === null) return null
  const key = typeof value === 'string' ? value.trim() : ''
  if (key === '') throw fail('idempotencyKey must be a non-empty string')
  if (key.length > IDEMPOTENCY_KEY_MAX) throw fail(`idempotencyKey is longer than ${IDEMPOTENCY_KEY_MAX} characters`)
  if (/[\u0000-\u001f]/.test(key)) throw fail('idempotencyKey must not contain control characters')
  return key
}

/**
 * The semantic body of a record: everything an id may legitimately be derived from.
 * Excludes `createdAt`, `authoredBy` and `notes`, because those differ between two
 * submissions of the same intent and would turn a retry into a fork.
 */
function identityBody(body) {
  return {
    kind: body.kind,
    parentStateIds: body.parentStateIds,
    rollbackOf: body.rollbackOf ?? null,
    questions: body.questions ?? [],
    constraints: body.constraints ?? [],
    artifactRefs: body.artifactRefs ?? [],
    unresolvedIssues: body.unresolvedIssues ?? [],
    decisionRefs: body.decisionRefs ?? [],
    // The *requested* resolutions, not the derived conflict report: the report is
    // recomputable from parents + resolutions, so hashing it would only make the id
    // depend on this module's version.
    merge: body.mergeRequest ?? null,
  }
}

/**
 * Derive the identity of a record.
 *
 * Two mechanisms, both deterministic:
 *   - with an idempotency key the id is a function of (project, key) only, so a retry that
 *     even differs in content still lands on the same record and is reported as a retry;
 *   - without a key the id is a function of the semantic body, so re-recording identical
 *     content on identical parents is the same state rather than a second fork branch.
 * @returns {{ stateId: string, contentHash: string, identity: 'idempotency-key' | 'content' }}
 */
export function deriveIdentity(projectId, body, idempotencyKey) {
  const contentHash = sha256(stable(identityBody(body)))
  if (idempotencyKey) {
    return {
      stateId: `s_${sha256(`idem\u0000${projectId}\u0000${idempotencyKey}`).slice(0, 32)}`,
      contentHash,
      identity: 'idempotency-key',
    }
  }
  return { stateId: `s_${contentHash.slice(0, 32)}`, contentHash, identity: 'content' }
}

async function readJsonVersioned(io, path) {
  let observed
  try {
    observed = await io.readTextVersioned(path)
  } catch (error) {
    if (isMissing(error)) return { present: false, text: null, version: null }
    throw error
  }
  if (observed === undefined || observed.present !== true) return { present: false, text: null, version: null }
  return observed
}

/** Alias used by the intent / reflection / method modules, which read their own records. */
export const readJsonOrAbsent = readJsonVersioned

async function assertProjectExists(workspace, projectId, io) {
  const dir = resolveProjectDir(workspace, projectId)
  const doc = await readJsonVersioned(io, join(dir, 'project.json'))
  if (!doc.present) {
    throw fail(`no Research Mode project under this workspace: ${projectId}`, NO_PROJECT)
  }
  return dir
}

/**
 * Load every record for one project and verify what can be verified cheaply.
 *
 * Records are trusted only after their id and content hash are recomputed from their own
 * fields. A mismatch is reported, never repaired: the file is append-only, so an external
 * edit is a tamper signal, not something this module may silently fix.
 * @returns {Promise<{ records: object[], stray: string[], problems: object[] }>}
 */
async function loadRecords(workspace, projectId, io) {
  const dir = recordsDir(workspace, projectId)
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
    if (/^s_[0-9a-f]{32}\.json$/.test(entry.name)) files.push(entry.name)
    else stray.push(entry.name)
  }
  const records = []
  const problems = []
  for (const name of files.sort()) {
    let text
    try {
      const doc = await readJsonVersioned(io, join(dir, name))
      if (!doc.present) {
        problems.push({ file: name, problem: 'vanished-between-listing-and-read' })
        continue
      }
      text = doc.text
    } catch (error) {
      problems.push({ file: name, problem: `unreadable: ${error instanceof Error ? error.message : String(error)}` })
      continue
    }
    let record
    try {
      record = JSON.parse(text)
    } catch {
      problems.push({ file: name, problem: 'unreadable-json' })
      continue
    }
    const expectedId = name.replace(/\.json$/, '')
    if (record?.stateId !== expectedId) {
      problems.push({ file: name, problem: `stateId ${JSON.stringify(record?.stateId)} does not match filename` })
      continue
    }
    if (record.schema !== STATE_SCHEMA) {
      // An unknown schema version is reported and left readable, never downgraded to "empty".
      problems.push({ file: name, problem: `unknown schema ${JSON.stringify(record.schema)}` })
    }
    const declared = deriveIdentity(projectId, record, record.idempotencyKey)
    if (declared.contentHash !== record.contentHash) {
      problems.push({ file: name, problem: 'contentHash does not match the recorded body' })
    }
    if (record.identity === 'content' && declared.stateId !== record.stateId) {
      problems.push({ file: name, problem: 'stateId does not match the content it names' })
    }
    if (record.identity === 'idempotency-key' && declared.stateId !== record.stateId) {
      problems.push({ file: name, problem: 'stateId does not match the idempotency key it names' })
    }
    records.push(record)
  }
  return { records, stray, problems }
}

function summarize(record) {
  const counts = {}
  for (const section of SECTIONS) counts[section] = Array.isArray(record[section]) ? record[section].length : 0
  return {
    stateId: record.stateId,
    kind: record.kind,
    parentStateIds: record.parentStateIds,
    createdAt: record.createdAt,
    authoredBy: record.authoredBy,
    idempotencyKey: record.idempotencyKey,
    rollbackOf: record.rollbackOf ?? null,
    notes: record.notes ?? null,
    counts,
    mergeResult: record.merge?.result ?? null,
    unresolvedConflicts: record.merge?.unresolvedConflicts?.length ?? 0,
  }
}

/**
 * Derive the live frontier and the visible structure from the records alone.
 *
 * Pure and timestamp-free: `createdAt` is copied into the output for the reader's benefit
 * and is never used to order, rank or select. Presentation order is the state id's byte
 * order, stated as such in the output so nobody mistakes it for authority.
 * @param {string} projectId
 * @param {object[]} records
 * @param {{ includeHistory?: boolean, stray?: string[], problems?: object[] }} [options]
 */
export function deriveGraph(projectId, records, options = {}) {
  const byId = new Map(records.map((record) => [record.stateId, record]))
  const childrenOf = new Map()
  const dangling = []
  for (const record of records) {
    for (const parentId of record.parentStateIds) {
      if (!byId.has(parentId)) {
        dangling.push({ stateId: record.stateId, missingParent: parentId })
        continue
      }
      const list = childrenOf.get(parentId) ?? []
      list.push(record.stateId)
      childrenOf.set(parentId, list)
    }
  }
  for (const list of childrenOf.values()) list.sort()

  const tips = records
    .filter((record) => (childrenOf.get(record.stateId) ?? []).length === 0)
    .map((record) => record.stateId)
    .sort()
  const roots = records.filter((record) => record.parentStateIds.length === 0).map((record) => record.stateId).sort()

  // Reverse reachability: which leaves a node can still reach. A cycle would mean a
  // tampered store; report it instead of hanging.
  const tipSets = new Map()
  const inFlight = new Set()
  const tipsFrom = (id) => {
    if (tipSets.has(id)) return tipSets.get(id)
    if (inFlight.has(id)) throw new ScienceError(`cycle in state graph at ${id}`, { code: CYCLE, retryable: false })
    inFlight.add(id)
    const kids = childrenOf.get(id) ?? []
    const set = new Set()
    if (kids.length === 0) set.add(id)
    else for (const kid of kids) for (const tip of tipsFrom(kid)) set.add(tip)
    inFlight.delete(id)
    tipSets.set(id, set)
    return set
  }

  // A fork is "open" unless every branch under the parent ends in exactly one shared tip.
  // That is precisely what an explicit merge of all branches produces, and nothing else does.
  const forks = []
  for (const [parentId, kids] of childrenOf) {
    if (kids.length < 2) continue
    const sets = kids.map((kid) => tipsFrom(kid))
    let common = new Set(sets[0] ?? [])
    for (const set of sets.slice(1)) common = new Set([...common].filter((tip) => set.has(tip)))
    forks.push({
      parentId,
      childIds: kids,
      open: common.size !== 1,
      resolvedBy: common.size === 1 ? [...common][0] : null,
      commonTips: [...common].sort(),
    })
  }
  forks.sort((a, b) => (a.parentId < b.parentId ? -1 : a.parentId > b.parentId ? 1 : 0))

  // Topological order (parents before children) so a later merge can resolve an earlier
  // merge's conflict, and so history reads in cause order rather than timestamp order.
  const order = []
  const pending = new Map(records.map((record) => [record.stateId, record.parentStateIds.filter((id) => byId.has(id)).length]))
  const ready = records.filter((record) => pending.get(record.stateId) === 0).map((record) => record.stateId).sort()
  while (ready.length > 0) {
    const id = ready.shift()
    order.push(id)
    for (const kid of childrenOf.get(id) ?? []) {
      const left = pending.get(kid) - 1
      pending.set(kid, left)
      if (left === 0) ready.push(kid)
    }
    ready.sort()
  }
  if (order.length !== records.length) {
    for (const record of records) if (!order.includes(record.stateId)) order.push(record.stateId)
  }

  const merges = []
  const conflicts = new Map()
  for (const id of order) {
    const record = byId.get(id)
    if (record.kind !== 'merge') continue
    const live = tipsFrom(id).size > 0
    const info = record.merge ?? {}
    merges.push({
      mergeId: id,
      parentStateIds: record.parentStateIds,
      result: info.result ?? 'unknown',
      resolutions: info.resolutions ?? [],
      unresolvedConflictIds: (info.unresolvedConflicts ?? []).map((conflict) => conflict.id),
      candidateConflictIds: (info.candidateConflicts ?? []).map((conflict) => conflict.id),
      isTip: tips.includes(id),
      live,
    })
    if (!live) continue
    for (const resolution of info.resolutions ?? []) conflicts.delete(resolution.id)
    for (const conflict of info.unresolvedConflicts ?? []) conflicts.set(conflict.id, { ...conflict, mergeId: id })
  }
  const openConflicts = [...conflicts.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))

  const graph = {
    schema: STATE_SCHEMA,
    frozen: false,
    projectId,
    recordCount: records.length,
    roots,
    tips,
    tipCount: tips.length,
    ambiguous: tips.length > 1,
    ambiguityNote: tips.length > 1
      ? 'more than one live tip: nothing is selected by timestamp. Continue from one tip with a new record, or merge them explicitly.'
      : 'single live tip',
    ordering: 'tips, roots, forks and conflicts are ordered by id bytes for stable output; that order is presentation, not authority',
    tipSummary: tips.map((id) => summarize(byId.get(id))),
    forks,
    forkCount: forks.filter((fork) => fork.open).length,
    merges,
    openConflicts,
    danglingParents: dangling,
    strayRecords: options.stray ?? [],
    integrityProblems: options.problems ?? [],
  }
  if (options.includeHistory) {
    graph.history = order.map((id) => summarize(byId.get(id)))
  }
  return graph
}

/** Read the derived frontier. Never creates anything. */
export async function readStateGraph(workspace, projectId, { includeHistory = false, focusStateId } = {}, io = createNodeIO()) {
  assertProjectId(projectId)
  await assertProjectExists(workspace, projectId, io)
  const { records, stray, problems } = await loadRecords(workspace, projectId, io)
  const graph = deriveGraph(projectId, records, { includeHistory, stray, problems })
  if (focusStateId !== undefined && focusStateId !== null) {
    const focusId = normalizeOneId(focusStateId, 'focusStateId')
    const byId = new Map(records.map((record) => [record.stateId, record]))
    const record = byId.get(focusId)
    if (!record) throw fail(`unknown state: ${focusId}`, UNKNOWN_PARENT)
    // Ancestors are what a handoff needs; descendants tell whether the state is still live.
    const ancestors = []
    const stack = [...record.parentStateIds]
    const seen = new Set()
    while (stack.length > 0) {
      const id = stack.pop()
      if (seen.has(id)) continue
      seen.add(id)
      ancestors.push(id)
      for (const parentId of byId.get(id)?.parentStateIds ?? []) stack.push(parentId)
    }
    graph.focus = {
      state: summarize(record),
      ancestorIds: ancestors.sort(),
      isTip: graph.tips.includes(focusId),
    }
  }
  return graph
}

/**
 * Read the raw records, for callers that need item bodies rather than the summarized graph
 * (direction-impact classification and the reflection scan both do).
 * @param {string} workspace
 * @param {string} projectId
 * @param {object} [io]
 */
export async function readStateRecords(workspace, projectId, io = createNodeIO()) {
  assertProjectId(projectId)
  await assertProjectExists(workspace, projectId, io)
  const { records, stray, problems } = await loadRecords(workspace, projectId, io)
  return { records, stray, problems }
}

function unknownParent(ids, label = 'parent') {
  const list = ids.map((id) => String(id)).join(', ')
  return fail(`${label} does not exist in this project: ${list}`, UNKNOWN_PARENT)
}

/** Compare an incoming body with an existing record's semantic fields. */
function differingFields(record, body) {
  const existing = identityBody(record)
  const incoming = identityBody(body)
  const diffs = []
  for (const key of ['kind', 'parentStateIds', 'rollbackOf', 'questions', 'constraints', 'artifactRefs', 'unresolvedIssues', 'decisionRefs', 'merge']) {
    if (stable(existing[key]) !== stable(incoming[key])) diffs.push(key === 'merge' ? 'merge.resolutions' : key)
  }
  return diffs
}

/**
 * Refuse to hand a caller somebody else's body under its own key (W07 D4 §④).
 *
 * W06 already *reported* `contentMismatch: true` when the same idempotency key arrived with a
 * different body, and left the caller holding the winner's record. That report is not a guard:
 * an agent that reads `state` and carries on has silently adopted a state it did not write, and
 * the mismatch shows up only in a field nobody reads. So the call layer now refuses instead of
 * returning the winner: the caller gets an error naming the fields that were not applied, and it
 * has to decide — new key for a genuinely new request, or drop the retry.
 *
 * A same-key-same-body retry is still a retry: `retry: true` with nothing discarded is returned
 * unchanged, because there is no conflict to report.
 * @param {object} result value of `recordState` / `mergeStates`
 * @returns {object} the same result when it is a clean retry or an applied write
 */
export function assertNoSilentReuse(result) {
  if (result === null || typeof result !== 'object') return result
  if (result.retry !== true || result.contentMismatch !== true) return result
  const discarded = Array.isArray(result.discarded) ? result.discarded : []
  throw new ScienceError(
    `idempotency key ${JSON.stringify(result.state?.idempotencyKey ?? null)} already names a different body; `
    + `refused rather than returning the stored state as if it were yours. `
    + `not applied: ${discarded.join(', ') || '(unknown fields)'}. `
    + `stored state: ${result.state?.stateId}. `
    + 'use a new idempotencyKey for a genuinely new request, or read research_state_tips to adopt the stored one deliberately',
    { code: IDEMPOTENCY_CONFLICT, retryable: false },
  )
}

/**
 * A user stop must stop expansion, not just be recorded (W07 D4 §⑤-⑥).
 *
 * `intent.js` derives "stopped" from the leaves of its own append-only chain. The import is
 * dynamic because intent.js reads this module's graph (a static import both ways would close the
 * cycle while the modules are being initialised). Failing closed is deliberate: if the control
 * chain cannot be read, the write is refused rather than silently allowed.
 * @param {string} workspace
 * @param {string} projectId
 * @param {object} io
 * @param {string} action name used in the refusal text
 */
export async function assertNotStopped(workspace, projectId, io, action) {
  const { readControl } = await import('./intent.js')
  let control
  try {
    control = await readControl(workspace, projectId, io)
  } catch (error) {
    throw new ScienceError(
      `cannot read the intent/stop chain, so ${action} is refused rather than assuming the task is running: `
      + `${error instanceof Error ? error.message : String(error)}`,
      { code: STOPPED, retryable: false, cause: error },
    )
  }
  if (control?.stopped !== true) return control
  throw new ScienceError(
    `the user stopped this run (${control.stopStateId}); ${action} would expand a stopped task. `
    + `nothing is appended. Resume explicitly with research_intent op=resume before adding work`,
    { code: STOPPED, retryable: false },
  )
}

/**
 * Append one record, or explain why the append was a retry.
 *
 * `createIfAbsent` is the whole concurrency story: two processes computing the same id
 * both try to create the same file, exactly one wins, and the loser re-reads the winner
 * and reports `retry: true`. No index, no lock, no counter.
 */
async function appendRecord(workspace, projectId, body, meta, io) {
  const dir = recordsDir(workspace, projectId)
  await io.mkdir(dir)
  const identity = deriveIdentity(projectId, body, meta.idempotencyKey)
  const path = join(dir, `${identity.stateId}.json`)
  const record = {
    schema: STATE_SCHEMA,
    stateId: identity.stateId,
    identity: identity.identity,
    contentHash: identity.contentHash,
    projectId,
    kind: body.kind,
    parentStateIds: body.parentStateIds,
    createdAt: meta.createdAt ?? new Date().toISOString(),
    authoredBy: meta.authoredBy ?? 'unattributed (reported)',
    idempotencyKey: meta.idempotencyKey ?? null,
    rollbackOf: body.rollbackOf ?? null,
    inheritedFrom: body.inheritedFrom ?? null,
    questions: body.questions ?? [],
    constraints: body.constraints ?? [],
    artifactRefs: body.artifactRefs ?? [],
    unresolvedIssues: body.unresolvedIssues ?? [],
    decisionRefs: body.decisionRefs ?? [],
    notes: meta.notes ?? null,
    mergeRequest: body.mergeRequest ?? null,
    merge: body.merge ?? null,
  }

  const existing = await readJsonVersioned(io, path)
  let wrote = false
  if (!existing.present) {
    try {
      await io.writeText(path, `${JSON.stringify(record, null, 2)}\n`, { kind: 'createIfAbsent' })
      wrote = true
    } catch (error) {
      if (!isGuardRefusal(error)) throw error
    }
  }

  const loaded = await loadRecords(workspace, projectId, io)
  const graph = deriveGraph(projectId, loaded.records, { stray: loaded.stray, problems: loaded.problems })
  if (wrote) {
    // A sibling has exactly the same parent set. Discovering one here is how a fork becomes
    // visible at the moment it opens, instead of being reconstructed later from a hunch.
    const parentKey = body.parentStateIds.join(',')
    const siblings = loaded.records
      .filter((other) => other.stateId !== identity.stateId)
      .filter((other) => body.parentStateIds.length > 0 && other.parentStateIds.join(',') === parentKey)
      .map((other) => other.stateId)
      .sort()
    return {
      schema: STATE_SCHEMA,
      frozen: false,
      applied: true,
      retry: false,
      projectId,
      state: summarize(record),
      graph,
      divergence: {
        parentStateIds: body.parentStateIds,
        siblingStateIds: siblings.sort(),
        // A second child of the same parent is a fork and is reported as one, not smoothed over.
        fork: body.parentStateIds.length === 1 && siblings.length > 0,
      },
    }
  }

  const winner = loaded.records.find((candidate) => candidate.stateId === identity.stateId)
  if (!winner) {
    throw fail(`state record ${identity.stateId} exists but could not be read back`)
  }
  const diffs = differingFields(winner, body)
  return {
    schema: STATE_SCHEMA,
    frozen: false,
    applied: false,
    retry: true,
    retryKind: identity.identity === 'idempotency-key' ? 'idempotency-key' : 'content-identical',
    contentMismatch: diffs.length > 0,
    // What the caller asked for and what the stored record holds differ: say exactly which
    // fields were not applied instead of quietly dropping the request.
    discarded: diffs,
    projectId,
    state: summarize(winner),
    graph,
  }
}

/**
 * Record a state whose parent is at most one earlier state.
 * @param {string} workspace
 * @param {string} projectId
 * @param {object} input see the tool schema in `stateTools`
 * @param {object} [io]
 */
export async function recordState(workspace, projectId, input = {}, io = createNodeIO()) {
  assertProjectId(projectId)
  await assertProjectExists(workspace, projectId, io)
  await assertNotStopped(workspace, projectId, io, 'research_state_record')
  const parents = normalizeParents(input.parentStateIds ?? input.parentStateId)
  if (parents.length > 1) {
    throw fail(
      `research_state_record accepts at most one parent; ${parents.length} parents must go through research_state_merge so the merge is visible`,
      MULTI_PARENT_NEEDS_MERGE,
    )
  }
  const { records } = await loadRecords(workspace, projectId, io)
  const byId = new Map(records.map((record) => [record.stateId, record]))
  for (const parentId of parents) if (!byId.has(parentId)) throw unknownParent([parentId])

  const rollbackOf = input.rollbackOf === undefined || input.rollbackOf === null || input.rollbackOf === ''
    ? null
    : normalizeOneId(input.rollbackOf, 'rollbackOf')

  let inherited = null
  const sections = {}
  for (const section of SECTIONS) sections[section] = normalizeSection(input[section], section)

  if (rollbackOf !== null) {
    const target = byId.get(rollbackOf)
    if (!target) throw unknownParent([rollbackOf], 'rollbackOf')
    if (parents.length !== 1) throw fail('a rollback needs exactly one parent: the tip it rolls back from', ROLLBACK_NEEDS_TIP)
    const tipSet = new Set(deriveGraph(projectId, records).tips)
    if (!tipSet.has(parents[0])) {
      throw fail(
        `a rollback must start from a current tip; tips are ${[...tipSet].sort().join(', ') || '(none)'}`,
        ROLLBACK_NEEDS_TIP,
      )
    }
    // Omitted sections are inherited from the state being restored, and the record says so.
    const inheritedSections = []
    for (const section of SECTIONS) {
      const provided = input[section] !== undefined && input[section] !== null && !(
        typeof input[section] === 'string' && input[section].trim() === ''
      )
      if (!provided) {
        sections[section] = (target[section] ?? []).map((item) => ({ ...item }))
        inheritedSections.push(section)
      }
    }
    inherited = { stateId: rollbackOf, sections: inheritedSections }
  }

  const body = {
    kind: rollbackOf === null ? 'state' : 'rollback',
    parentStateIds: parents,
    rollbackOf,
    inheritedFrom: inherited,
    ...sections,
  }
  return appendRecord(workspace, projectId, body, {
    idempotencyKey: normalizeIdempotencyKey(input.idempotencyKey),
    authoredBy: input.authoredBy,
    notes: input.notes,
    createdAt: input.createdAt,
  }, io)
}

/**
 * Detect conflicts between parents mechanically: an item id present in more than one
 * parent with different content, or present in one and missing from another. The result
 * is advisory input to the merge; it is never applied on the caller's behalf.
 */
export function detectConflicts(parentRecords) {
  const conflicts = []
  for (const section of SECTIONS) {
    const ids = new Set()
    for (const parent of parentRecords) for (const item of parent[section] ?? []) ids.add(item.id)
    for (const id of [...ids].sort()) {
      const values = parentRecords.map((parent) => {
        const item = (parent[section] ?? []).find((candidate) => candidate.id === id)
        return { parentId: parent.stateId, value: item ?? null }
      })
      const present = values.filter((entry) => entry.value !== null)
      const distinct = new Set(present.map((entry) => stable(entry.value)))
      if (present.length === 0) continue
      if (present.length < parentRecords.length) {
        conflicts.push({ id: `${section}:${id}`, section, itemId: id, kind: 'removed', values })
      } else if (distinct.size > 1) {
        conflicts.push({ id: `${section}:${id}`, section, itemId: id, kind: 'changed', values })
      }
    }
  }
  return conflicts
}

function normalizeResolutions(value, parents) {
  if (value === undefined || value === null) return []
  let items = value
  if (typeof items === 'string') {
    try {
      items = JSON.parse(items)
    } catch (error) {
      throw fail(`resolutions is not valid JSON: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  if (!Array.isArray(items)) throw fail('resolutions must be an array')
  const out = []
  const seen = new Set()
  for (const raw of items) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw fail('resolution must be an object')
    const id = typeof raw.id === 'string' ? raw.id.trim() : ''
    if (id === '') throw fail('resolution is missing a string id')
    if (seen.has(id)) throw fail(`duplicate resolution for ${id}`)
    seen.add(id)
    const disposition = raw.disposition ?? 'resolved'
    if (disposition !== 'resolved' && disposition !== 'open') {
      throw fail(`resolution ${id} has an unknown disposition: ${JSON.stringify(disposition)}`)
    }
    let kept = null
    if (raw.kept !== undefined && raw.kept !== null && raw.kept !== '') {
      kept = normalizeOneId(raw.kept, `resolution ${id} kept`)
      if (!parents.includes(kept)) throw fail(`resolution ${id} keeps ${kept}, which is not one of the merge parents`)
    }
    let merged
    if (raw.merged !== undefined && raw.merged !== null) {
      if (typeof raw.merged !== 'object' || Array.isArray(raw.merged)) throw fail(`resolution ${id} merged must be an object`)
      merged = raw.merged
    }
    if (disposition === 'resolved' && kept === null && merged === undefined) {
      throw fail(`resolution ${id} claims resolved but names neither kept nor merged`)
    }
    out.push({ id, disposition, kept, merged: merged ?? null, note: typeof raw.note === 'string' ? raw.note : null })
  }
  return out.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
}

/**
 * Merge two or more states into one new record.
 *
 * Non-conflicting items are unioned (mechanical, not a judgement). A conflicted item is
 * taken from the parent the caller named, or from the caller's `merged` object, or it is
 * **left out** and reported as unresolved. The code never picks a side.
 */
export async function mergeStates(workspace, projectId, input = {}, io = createNodeIO()) {
  assertProjectId(projectId)
  await assertProjectExists(workspace, projectId, io)
  await assertNotStopped(workspace, projectId, io, 'research_state_merge')
  const parents = normalizeParents(input.parentStateIds)
  if (parents.length < 2) throw fail(`a merge needs at least two parents; got ${parents.length}`, BAD_REQUEST)
  const { records } = await loadRecords(workspace, projectId, io)
  const byId = new Map(records.map((record) => [record.stateId, record]))
  const missing = parents.filter((id) => !byId.has(id))
  if (missing.length > 0) throw unknownParent(missing)
  const parentRecords = parents.map((id) => byId.get(id))
  const candidateConflicts = detectConflicts(parentRecords)
  const resolutions = normalizeResolutions(input.resolutions, parents)
  const known = new Set(candidateConflicts.map((conflict) => conflict.id))
  // A conflict an earlier live merge left open can be closed here by supplying a value.
  // It cannot be closed by naming a parent, because the item may exist in neither parent.
  const liveOpenIds = new Set(deriveGraph(projectId, records).openConflicts.map((conflict) => conflict.id))
  const unknown = resolutions
    .filter((resolution) => !known.has(resolution.id) && !liveOpenIds.has(resolution.id))
    .map((resolution) => resolution.id)
  if (unknown.length > 0) {
    throw fail(
      `resolution names a conflict that neither exists between these parents nor is open: ${unknown.join(', ')}; candidates are ${[...known].sort().join(', ') || '(none)'}`,
      UNKNOWN_CONFLICT,
    )
  }
  const carried = resolutions.filter((resolution) => !known.has(resolution.id))
  for (const resolution of carried) {
    if (resolution.disposition !== 'resolved' || resolution.merged === null) {
      throw fail(
        `resolution ${resolution.id} closes a conflict left open by an earlier merge and must supply merged (a parent value is not available)`,
        UNKNOWN_CONFLICT,
      )
    }
  }
  const byConflict = new Map(resolutions.map((resolution) => [resolution.id, resolution]))

  const mergedSections = {}
  const conflictLog = []
  const openConflicts = []
  const autoFilled = {}
  for (const section of SECTIONS) {
    const items = new Map()
    const sectionConflicts = candidateConflicts.filter((conflict) => conflict.section === section)
    for (const conflict of sectionConflicts) {
      const resolution = byConflict.get(conflict.id)
      if (resolution === undefined || resolution.disposition === 'open') {
        const entry = { ...conflict, disposition: resolution === undefined ? 'undeclared' : 'open' }
        conflictLog.push(entry)
        openConflicts.push(entry)
        continue
      }
      // Resolved: the caller named the winner or supplied the merged value.
      const source = resolution.kept === null
        ? null
        : (parentRecords.find((parent) => parent.stateId === resolution.kept)?.[section] ?? [])
          .find((item) => item.id === conflict.itemId)
      const value = resolution.merged ?? source ?? null
      if (value === null) {
        const entry = { ...conflict, disposition: 'resolved-but-missing-value' }
        conflictLog.push(entry)
        openConflicts.push(entry)
        continue
      }
      items.set(conflict.itemId, value)
      conflictLog.push({
        id: conflict.id,
        section,
        itemId: conflict.itemId,
        kind: conflict.kind,
        disposition: 'resolved',
        resolvedBy: resolution.kept ?? 'merged-value',
        note: resolution.note,
        values: conflict.values,
      })
    }
    let filled = 0
    for (const parent of parentRecords) {
      for (const item of parent[section] ?? []) {
        if (items.has(item.id)) continue
        if (candidateConflicts.some((conflict) => conflict.section === section && conflict.itemId === item.id)) continue
        items.set(item.id, item)
        filled += 1
      }
    }
    autoFilled[section] = filled
    mergedSections[section] = [...items.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  }
  for (const resolution of carried) {
    const [section, ...rest] = resolution.id.split(':')
    const itemId = rest.join(':')
    if (!SECTIONS.includes(section) || itemId === '') {
      throw fail(`resolution id is not <section>:<itemId>: ${resolution.id}`, UNKNOWN_CONFLICT)
    }
    const value = { ...resolution.merged, id: resolution.merged.id ?? itemId }
    mergedSections[section] = [...mergedSections[section].filter((item) => item.id !== itemId), value]
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    conflictLog.push({
      id: resolution.id,
      section,
      itemId,
      kind: 'carried-open',
      disposition: 'resolved',
      resolvedBy: 'merged-value',
      note: resolution.note,
      values: [],
    })
  }

  const body = {
    kind: 'merge',
    parentStateIds: parents,
    rollbackOf: null,
    mergeRequest: { resolutions },
    ...mergedSections,
    merge: {
      result: openConflicts.length === 0 ? 'complete' : 'partial',
      candidateConflicts,
      resolutions,
      conflicts: conflictLog,
      // Only what is still open. `conflicts` keeps the full story, including the ones that
      // were closed here, so a reader can audit the decision rather than see its absence.
      unresolvedConflicts: openConflicts,
      autoFilled,
      // Stated in the record itself: nothing below was chosen by the implementation.
      policy: 'non-conflicting items are unioned; a conflicted item comes from an explicit resolution or is omitted',
    },
  }
  return appendRecord(workspace, projectId, body, {
    idempotencyKey: normalizeIdempotencyKey(input.idempotencyKey),
    authoredBy: input.authoredBy,
    notes: input.notes,
    createdAt: input.createdAt,
  }, io)
}

// ---------------------------------------------------------------------------------------
// Drafts: the mutable layer that is not evidence.
// ---------------------------------------------------------------------------------------

function draftPath(workspace, projectId, draftId) {
  if (!DRAFT_ID.test(draftId)) throw fail(`not a draft id: ${JSON.stringify(draftId)}`)
  if (draftId === '.' || draftId === '..') throw fail(`not a draft id: ${JSON.stringify(draftId)}`)
  return join(draftsDir(workspace, projectId), `${draftId}.json`)
}

/**
 * Save (or overwrite) a draft. Drafts are mutable on purpose and carry
 * `evidenceLayer: false`, so nothing downstream can mistake a half-formed state for one.
 */
export async function saveDraft(workspace, projectId, input = {}, io = createNodeIO()) {
  assertProjectId(projectId)
  await assertProjectExists(workspace, projectId, io)
  const draftId = typeof input.draftId === 'string' && input.draftId.trim() !== ''
    ? input.draftId.trim()
    : `d_${Date.now().toString(36)}_${randomUUID().slice(0, 8)}`
  const path = draftPath(workspace, projectId, draftId)
  await io.mkdir(draftsDir(workspace, projectId))
  const body = input.body === undefined ? null : input.body
  const draft = {
    schema: DRAFT_SCHEMA,
    draftId,
    projectId,
    evidenceLayer: false,
    mutable: true,
    savedAt: new Date().toISOString(),
    note: typeof input.note === 'string' ? input.note : null,
    body,
  }
  const text = `${JSON.stringify(draft, null, 2)}\n`
  // No guard: a draft is meant to be revised in place. The revision is reported so a
  // caller can tell two saves apart without trusting a clock.
  await io.writeText(path, text)
  return {
    schema: DRAFT_SCHEMA,
    frozen: false,
    projectId,
    draftId,
    path,
    evidenceLayer: false,
    revision: sha256(text).slice(0, 16),
    note: 'drafts are mutable and are not part of the state graph or the evidence layer',
  }
}

export async function loadDraft(workspace, projectId, draftId, io = createNodeIO()) {
  assertProjectId(projectId)
  await assertProjectExists(workspace, projectId, io)
  const path = draftPath(workspace, projectId, draftId)
  const doc = await readJsonVersioned(io, path)
  if (!doc.present) throw fail(`no draft named ${draftId}`, BAD_REQUEST)
  return { schema: DRAFT_SCHEMA, frozen: false, projectId, draft: JSON.parse(doc.text), evidenceLayer: false }
}

export async function listDrafts(workspace, projectId, io = createNodeIO()) {
  assertProjectId(projectId)
  await assertProjectExists(workspace, projectId, io)
  const dir = draftsDir(workspace, projectId)
  let entries
  try {
    entries = await io.readdir(dir)
  } catch (error) {
    if (isMissing(error)) return { schema: DRAFT_SCHEMA, frozen: false, projectId, drafts: [], evidenceLayer: false }
    throw error
  }
  const drafts = []
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue
    const doc = await readJsonVersioned(io, join(dir, entry.name)).catch(() => ({ present: false }))
    if (!doc.present) continue
    try {
      const parsed = JSON.parse(doc.text)
      drafts.push({ draftId: parsed.draftId, savedAt: parsed.savedAt, note: parsed.note ?? null })
    } catch {
      drafts.push({ draftId: entry.name.replace(/\.json$/, ''), problem: 'unreadable-json' })
    }
  }
  drafts.sort((a, b) => String(a.draftId).localeCompare(String(b.draftId)))
  return { schema: DRAFT_SCHEMA, frozen: false, projectId, drafts, evidenceLayer: false }
}

export async function discardDraft(workspace, projectId, draftId, io = createNodeIO()) {
  assertProjectId(projectId)
  await assertProjectExists(workspace, projectId, io)
  const path = draftPath(workspace, projectId, draftId)
  const doc = await readJsonVersioned(io, path)
  if (!doc.present) return { schema: DRAFT_SCHEMA, projectId, draftId, discarded: false, reason: 'absent' }
  // Removing a draft is not removing evidence: no record, no review, no artifact refers to it.
  const { rm } = await import('node:fs/promises')
  await rm(path, { force: true })
  return { schema: DRAFT_SCHEMA, projectId, draftId, discarded: true, evidenceLayer: false }
}

// ---------------------------------------------------------------------------------------
// Tool definitions. The helper mirrors index.js on purpose: this module owns its own tool
// surface so index.js only gains one registration loop.
// ---------------------------------------------------------------------------------------

function stateTool(name, description, properties, required, execute, concurrencySafe = false) {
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

const MAX_TEXT = 200_000

function asText(value) {
  const text = JSON.stringify(value, null, 2)
  if (text.length <= MAX_TEXT) return text
  return JSON.stringify({ truncated: true, chars: text.length, preview: text.slice(0, MAX_TEXT) }, null, 2)
}

const itemArray = {
  type: 'array',
  description: 'Items carrying a string id; extra fields are preserved. A JSON string is also accepted.',
  items: { type: 'object', additionalProperties: true },
}

/**
 * Build the state tool set.
 * @param {(exec: object) => Promise<{ workspace: string, io: object }>} resolve
 * @returns {object[]} tool definitions
 */
export function stateTools(resolve) {
  return [
    stateTool(
      'research_state_record',
      'Append one Research State record under .research/projects/<id>/state/records (append-only, candidate schema, NOT frozen). parentStateIds may hold 0 or 1 state; for two or more parents use research_state_merge. The live frontier is derived from the DAG leaves, never from timestamps. Repeating the same idempotency key, or the same content on the same parents, is reported as retry:true and writes nothing; reusing a key for a DIFFERENT body is refused with STATE_IDEMPOTENCY_CONFLICT instead of returning the stored record, so a caller can never adopt somebody else\'s state by accident. While the user has stopped the run (research_intent op=stop) every append is refused with STATE_STOPPED. Passing rollbackOf creates a new record whose parent is the current tip and whose body is inherited from the earlier state: history is never deleted.',
      {
        projectId: { type: 'string', description: 'Project id from research_project_create.' },
        parentStateIds: {
          type: 'array',
          description: 'Parent state ids: [] for a first state, [id] for a successor. Two or more require research_state_merge.',
          items: { type: 'string' },
        },
        parentStateId: { type: 'string', description: 'Convenience alias for a single parent.' },
        rollbackOf: { type: 'string', description: 'State id to restore. Creates a new record; nothing is deleted.' },
        questions: itemArray,
        constraints: itemArray,
        artifactRefs: itemArray,
        unresolvedIssues: itemArray,
        decisionRefs: itemArray,
        notes: { type: 'string', description: 'Free-text note. Not part of the state identity.' },
        authoredBy: { type: 'string', description: 'REPORTED author (person or model). Not verified.' },
        idempotencyKey: { type: 'string', description: 'Caller key: the same key always maps to the same record, so a retry is not mistaken for a fork.' },
        createdAt: { type: 'string', description: 'Optional ISO timestamp to record. It is stored and never used to choose the current state.' },
      },
      ['projectId'],
      async (args, exec) => {
        const { workspace, io } = await resolve(exec)
        // W07 §④: a same-key-different-body write is refused at the call layer, never returned
        // as a body the caller can silently adopt. See assertNoSilentReuse.
        return asText(assertNoSilentReuse(await recordState(workspace, args.projectId, args, io)))
      },
    ),
    stateTool(
      'research_state_tips',
      'Read the derived Research State frontier: the DAG leaves (0, 1 or several legal tips), forks, merges, unresolved conflicts and integrity problems. Read-only. More than one tip means the frontier is ambiguous; this tool never picks a winner by timestamp.',
      {
        projectId: { type: 'string', description: 'Project id.' },
        includeHistory: { type: 'boolean', description: 'Include every record in cause (topological) order, for a handoff or an audit.' },
        focusStateId: { type: 'string', description: 'Optional state id: also return its ancestors and whether it is still a tip.' },
      },
      ['projectId'],
      async (args, exec) => {
        const { workspace, io } = await resolve(exec)
        return asText(await readStateGraph(workspace, args.projectId, {
          includeHistory: args.includeHistory === true,
          focusStateId: args.focusStateId,
        }, io))
      },
      true,
    ),
    stateTool(
      'research_state_merge',
      'Record an explicit merge of two or more states. Each real parent is named in the record. Conflicts between parents are detected mechanically; non-conflicting items are unioned, a conflicted item is taken only from an explicit resolution (kept:<stateId> or merged:{...}) and is otherwise omitted and reported as unresolved. Nothing is resolved automatically.',
      {
        projectId: { type: 'string', description: 'Project id.' },
        parentStateIds: { type: 'array', description: 'Two or more state ids to merge.', items: { type: 'string' } },
        resolutions: {
          type: 'array',
          description: 'Per-conflict decisions: {id, disposition: resolved|open, kept?: stateId, merged?: object, note?}. Conflicts left out stay unresolved.',
          items: { type: 'object', additionalProperties: true },
        },
        notes: { type: 'string', description: 'Free-text note.' },
        authoredBy: { type: 'string', description: 'REPORTED author. Not verified.' },
        idempotencyKey: { type: 'string', description: 'Caller key, so a retried merge is reported as a retry.' },
      },
      ['projectId', 'parentStateIds'],
      async (args, exec) => {
        const { workspace, io } = await resolve(exec)
        return asText(assertNoSilentReuse(await mergeStates(workspace, args.projectId, args, io)))
      },
    ),
    stateTool(
      'research_state_draft',
      'Manage mutable state drafts under .research/projects/<id>/state/drafts (evidenceLayer:false). Drafts are overwritten in place and never enter the state graph, so a half-formed state cannot be mistaken for evidence. op: save | load | list | discard.',
      {
        projectId: { type: 'string', description: 'Project id.' },
        op: { type: 'string', description: 'save | load | list | discard.' },
        draftId: { type: 'string', description: 'Draft id ([A-Za-z0-9._-]{1,64}); generated on save when omitted.' },
        body: { type: 'object', description: 'Draft content for op=save. Any JSON object.', additionalProperties: true },
        note: { type: 'string', description: 'Optional note stored with the draft.' },
      },
      ['projectId', 'op'],
      async (args, exec) => {
        const { workspace, io } = await resolve(exec)
        const op = String(args.op ?? '')
        if (op === 'save') return asText(await saveDraft(workspace, args.projectId, args, io))
        if (op === 'load') {
          if (!args.draftId) throw fail('op=load needs a draftId')
          return asText(await loadDraft(workspace, args.projectId, args.draftId, io))
        }
        if (op === 'list') return asText(await listDrafts(workspace, args.projectId, io))
        if (op === 'discard') {
          if (!args.draftId) throw fail('op=discard needs a draftId')
          return asText(await discardDraft(workspace, args.projectId, args.draftId, io))
        }
        throw fail(`unknown draft op: ${JSON.stringify(args.op)}; use save, load, list or discard`)
      },
    ),
  ]
}
