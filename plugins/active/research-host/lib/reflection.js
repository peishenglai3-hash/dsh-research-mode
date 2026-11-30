// Research Reflection — a process check somebody can ask for, and a boundary drawn in code.
//
// Why this file exists
// -------------------
// AUTH-001 §07-②: process reflection must be *invocable*, must fire on observable trouble
// (evidence mismatch, thin explanation, ineffective repetition, scope drift, or an explicit
// request), must state the problem with its basis and the cost of each adjustment, must let the
// person accept **or reject and carry on**, and must hand back only when the change touches the
// core direction, the viewpoint, the evidence standard, permission or the budget.
//
// Three decisions carry that:
//
//   1. Every signal is derived from something on disk — a state item, an artifact pair, a review
//      decision, two identical record bodies. No signal is a mood. `observed` names the locator the
//      reader can open, and `basis` names the rule that produced it.
//   2. Reflection is not a per-step tax. Proactive scans are bounded (`maxPerProject`,
//      `minRecordsBetween`), and a blocked signal bypasses the budget because a citation that
//      points at nothing cannot wait for a quota.
//   3. Autonomy is decided by `classifyProposedAction`, not by prose. Retry, re-read, format, a
//      narrower scope: in-scope, proceed. Purpose, viewpoint, evidence standard, permission,
//      budget, deletion, publication: hand back. Anything unclassified also hands back, because
//      "I do not know" is not permission.
//
// A rejection is honoured: the signature of a rejected signal is suppressed, so the same proposal
// is not raised again, and `continueWith` says plainly that work may proceed.

import { join } from 'node:path'

import { ScienceError, isMissing } from './errors.js'
import { createNodeIO } from './io.js'
import { assertProjectId, resolveProjectDir } from './paths.js'
import { listArtifactsDetailed, listReviewsDetailed } from './store.js'
import {
  assertProjectExists, readIntent, readJsonOrAbsent, sha256Hex, stableJson,
} from './intent.js'
import { deriveGraph, readStateRecords } from './state.js'

/** Candidate schema label. Not frozen (CONTEXT-W07 §6). */
export const REFLECTION_SCHEMA = 'research/reflection/0-candidate'

const REFLECTION_ID = /^r_[0-9a-f]{32}$/
const BAD_REQUEST = 'REFLECTION_BAD_REQUEST'
const UNKNOWN_REFLECTION = 'REFLECTION_UNKNOWN'
const CORE_CHANGE_NEEDS_USER = 'REFLECTION_CORE_CHANGE_NEEDS_USER'

/** The five triggers AUTH-001 names. */
export const SIGNAL_KINDS = [
  'user-requested',
  'evidence-mismatch',
  'insufficient-explanation',
  'ineffective-repetition',
  'scope-drift',
]

/** Defaults for the anti-per-step-tax budget. */
export const BUDGET_DEFAULTS = { maxPerProject: 4, minRecordsBetween: 2 }

const fail = (message, code = BAD_REQUEST) => new ScienceError(message, { code, retryable: false })

/**
 * Classify a proposed action as staying inside the run or requiring the person.
 *
 * Fail closed: core-change patterns are tested first, and an action matching neither table is
 * `unclassified`, which is treated as a hand-back. The tables are the executable form of the rule
 * "ordinary retries and in-scope repairs may proceed; a change of direction, viewpoint, evidence
 * standard, permission or budget must go back to the user".
 * @param {string} action the change somebody (or the model) proposes, in words
 * @returns {{ tier: 'in-scope' | 'core-change' | 'unclassified', id: string | null, why: string }}
 */
export function classifyProposedAction(action) {
  const text = String(action ?? '')
  for (const rule of CORE_CHANGE_RULES) {
    if (rule.pattern.test(text)) return { tier: 'core-change', id: rule.id, why: rule.why }
  }
  for (const rule of IN_SCOPE_RULES) {
    if (rule.pattern.test(text)) return { tier: 'in-scope', id: rule.id, why: rule.why }
  }
  return {
    tier: 'unclassified',
    id: null,
    why: 'this module has no rule for this change, and "not covered" is not permission: hand it back to the user',
  }
}

const CORE_CHANGE_RULES = [
  { id: 'change-purpose', pattern: /(改(?:变|动)?(?:目的|目标|问题|方向|题目)|(?:换掉|换一个|改掉|重设|推翻|放弃)(?:研究)?(?:问题|目的|目标|方向|题目|框架|论点)|(?:研究)?(?:问题|目的|目标|方向|题目)(?:换掉|改掉|重做)|重新立论|重新破题|purpose|goal|question|thesis|reframe|direction)/i, why: 'a change of purpose or question invalidates the warrant of work already done' },
  { id: 'change-viewpoint', pattern: /(观点|立场|结论|论点|判断|viewpoint|stance|conclusion|claim|argument)/i, why: 'a conclusion is the author\'s, not a repair' },
  { id: 'change-evidence-standard', pattern: /(证据标准|可信度|显著性水平|判定标准|接受标准|放宽|收紧标准|evidence standard|threshold|significance|rigor|validity criterion)/i, why: 'loosening or tightening what counts as evidence is a methodological decision' },
  { id: 'change-permission', pattern: /(权限|授权|联网|网络|凭据|凭证|密钥|沙箱|permission|authorization|network|credential|secret|sandbox)/i, why: 'permission is the host policy\'s, and this module cannot grant it' },
  { id: 'change-budget', pattern: /(预算|成本|费用|工期|截止|延期|budget|cost|deadline|spend|quota)/i, why: 'spending more time or money is the person\'s call' },
  { id: 'destroy-evidence', pattern: /(删除|丢弃|销毁|清空|覆盖掉|delete|discard|destroy|wipe|erase)/i, why: 'the evidence layer is append-only; removing something must be explicit' },
  { id: 'publish', pattern: /(发布|推送|公开|上传|投稿|publish|push to|release|upload|submit)/i, why: 'publication is irreversible and outside a research run' },
]

const IN_SCOPE_RULES = [
  { id: 'retry', pattern: /(重试|再试一次|重新跑|重跑|retry|rerun|re-run|try again)/i, why: 'a retry repeats an unchanged step, which is what a retry is' },
  { id: 'reread', pattern: /(重读|再读|复查|核对|复算|re-read|reread|recheck|cross-check)/i, why: 'checking existing evidence again does not change the claim' },
  { id: 'fix-detail', pattern: /(错别字|格式|排版|笔误|措辞|typo|format|layout|wording|spacing)/i, why: 'presentation repair does not touch the substance' },
  { id: 'narrow-in-scope', pattern: /(缩小范围|收窄|更具体|限定在|narrow|tighten|narrower)/i, why: 'narrowing inside the declared scope removes work rather than adding a claim' },
  { id: 'record-evidence', pattern: /(补录|补充记录|记录该 artifact|record the artifact|record artifact|append the evidence)/i, why: 'recording an observation that already exists adds no new claim' },
  { id: 'park-issue', pattern: /(记为未决|留为未决|先搁置|park|leave open|mark unresolved)/i, why: 'parking an issue keeps it visible without asserting anything' },
]

// ---------------------------------------------------------------------------------------
// Storage: `<project>/reflection/records/<id>.json`, append-only, two kinds.
// ---------------------------------------------------------------------------------------

/** @param {string} workspace @param {string} projectId */
export function reflectionDir(workspace, projectId) {
  assertProjectId(projectId)
  return join(resolveProjectDir(workspace, projectId), 'reflection')
}

/** @param {string} workspace @param {string} projectId */
export function reflectionRecordsDir(workspace, projectId) {
  return join(reflectionDir(workspace, projectId), 'records')
}

async function loadReflectionRecords(workspace, projectId, io) {
  const dir = reflectionRecordsDir(workspace, projectId)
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
    if (/^r_[0-9a-f]{32}\.json$/.test(entry.name)) files.push(entry.name)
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
    if (record?.reflectionId !== name.replace(/\.json$/, '')) {
      problems.push({ file: name, problem: 'reflectionId does not match filename' })
      continue
    }
    records.push(record)
  }
  return { records, stray, problems }
}

/**
 * Append one record under the create-if-absent guard. Returns whether it landed.
 * @param {string} workspace @param {string} projectId @param {object} body @param {object} io
 */
async function appendReflection(workspace, projectId, body, io) {
  const record = {
    schema: REFLECTION_SCHEMA,
    identity: 'content',
    ...body,
  }
  record.reflectionId = `r_${sha256Hex(stableJson(body)).slice(0, 32)}`
  const dir = reflectionRecordsDir(workspace, projectId)
  await io.mkdir(dir)
  const path = join(dir, `${record.reflectionId}.json`)
  const existing = await readJsonOrAbsent(io, path)
  let applied = false
  if (!existing.present) {
    try {
      await io.writeText(path, `${JSON.stringify(record, null, 2)}\n`, { kind: 'createIfAbsent' })
      applied = true
    } catch (error) {
      if (!(error?.code === 'FS_STALE_VERSION' || error?.code === 'FS_NOT_OBSERVED')) throw error
    }
  } else {
    // A collision between two different bodies under one id is not a retry. Saying so is the whole
    // point: silently returning "already there" would drop a decision the user just made (this bit
    // once, when a decision record inherited the id field of the reflection it was about).
    let stored = null
    try {
      stored = JSON.parse(existing.text)
    } catch {
      stored = null
    }
    if (stored !== null && stableJson({ ...stored, reflectionId: undefined }) !== stableJson({ ...record, reflectionId: undefined })) {
      throw fail(
        `reflection id collision at ${path}: an existing record with a different body has the same id. `
        + 'Nothing was written; this is a bug signal, not a retry',
      )
    }
  }
  return { record, applied }
}

// ---------------------------------------------------------------------------------------
// The scan. Signals, then budget, then suppression.
// ---------------------------------------------------------------------------------------

function alternativeOf(id, change, cost, extra = {}) {
  const tier = classifyProposedAction(change)
  return {
    id,
    change,
    tier: tier.tier === 'unclassified' ? 'core-change' : tier.tier,
    tierRule: tier.id,
    tierWhy: tier.why,
    cost: { estimated: true, ...cost },
    reversible: extra.reversible ?? true,
    ...extra,
  }
}

/**
 * Signals that need nothing but the project directory.
 * @param {{ records: object[], artifacts: object, reviews: object[], graph: object, intent: object | null }} facts
 */
function detectSignals(facts) {
  const signals = []
  const tips = new Set(facts.graph.tips)
  const live = facts.records.filter((record) => tips.has(record.stateId))
  const artifactById = new Map((facts.artifacts.artifacts ?? []).map((artifact) => [artifact.id, artifact]))
  const reviewById = new Map(facts.reviews.map((review) => [review.artifactId, review]))
  const damaged = (facts.artifacts.problems ?? []).filter((problem) => problem.state !== 'ok')

  // (1) Evidence mismatch: a cited artifact is absent, torn, or rejected/revise-only.
  for (const record of live) {
    for (const ref of record.artifactRefs ?? []) {
      const id = String(ref.artifactId ?? '').trim()
      if (id === '') continue
      const artifact = artifactById.get(id)
      const review = reviewById.get(id)
      const observed = []
      if (!artifact) {
        observed.push({ locator: `.research/projects/${facts.projectId}/artifacts/${id}`, value: 'absent', note: 'no artifact sidecar with this id' })
      }
      const damagedEntry = damaged.find((problem) => problem.artifactId === id)
      if (damagedEntry) observed.push({ locator: `.research/projects/${facts.projectId}/artifacts/`, value: damagedEntry.state, note: damagedEntry.detail })
      if (review && (review.decision === 'reject' || review.decision === 'revise')) {
        observed.push({
          locator: `.research/projects/${facts.projectId}/reviews/${id}.json`,
          value: review.decision,
          note: `round ${review.round ?? '?'} ${review.decision}: the cited artifact is being questioned`,
        })
      }
      if (observed.length === 0) continue
      signals.push({
        kind: 'evidence-mismatch',
        severity: !artifact ? 'blocking' : 'advisory',
        problem: !artifact
          ? `state ${record.stateId} cites artifact ${id}, which is not in this project`
          : `state ${record.stateId} cites artifact ${id}, whose latest review is ${review?.decision ?? 'flagged'}`,
        observed,
        signatureSeed: `${record.stateId}|${id}|${observed.map((entry) => entry.value).join(',')}`,
        alternatives: [
          alternativeOf('record-it', `补录 artifact ${id}：把这句话指向的证据真的记下来`, { steps: 1, humanDecisions: 0, writes: 1, mayLoseWork: false, estimatedMinutes: 2 }),
          alternativeOf('mark-unverified', '把这条引用记为未核实（这句话保留，证据状态改为 unverified）', { steps: 1, humanDecisions: 0, writes: 1, mayLoseWork: false, estimatedMinutes: 1 }),
          alternativeOf('recheck-with-reviewer', '请审查者重新判断这个 artifact 能不能支撑这句话', { steps: 2, humanDecisions: 1, writes: 0, mayLoseWork: false, estimatedMinutes: 15 }),
        ],
      })
    }
  }

  // (2) Thin explanation: questions and issues with no evidence attached at all.
  for (const record of live) {
    const questionCount = (record.questions ?? []).length
    const evidenceCount = (record.artifactRefs ?? []).length
    if (questionCount > 0 && evidenceCount === 0) {
      signals.push({
        kind: 'insufficient-explanation',
        severity: 'advisory',
        problem: `state ${record.stateId} carries ${questionCount} question(s) and no artifact at all`,
        observed: [
          { locator: `.research/projects/${facts.projectId}/state/records/${record.stateId}.json`, value: { questions: questionCount, artifactRefs: 0 }, note: 'nothing in this state points at anything that was observed' },
        ],
        signatureSeed: `${record.stateId}|no-evidence`,
        alternatives: [
          alternativeOf('record-evidence', '补录一条能支撑这些问题的最小事实现场（一条访谈摘录、一张表、一段原文）', { steps: 1, humanDecisions: 0, writes: 1, mayLoseWork: false, estimatedMinutes: 10 }),
          alternativeOf('narrow-scope', '把问题收窄到手上证据能回答的那个版本', { steps: 1, humanDecisions: 0, writes: 1, mayLoseWork: false, estimatedMinutes: 5 }),
          alternativeOf('change-evidence-standard', '放宽什么算证据（例如把二手转述也算证据）', { steps: 1, humanDecisions: 1, writes: 0, mayLoseWork: true, estimatedMinutes: 20 }),
        ],
      })
    }
  }

  // (3) Ineffective repetition: consecutive live-history records whose sections are identical.
  const sections = ['questions', 'constraints', 'artifactRefs', 'unresolvedIssues', 'decisionRefs']
  // `graph.history` holds summaries (objects), not ids; mapping is required or every lookup misses.
  const order = (facts.graph.history ?? []).map((entry) => entry.stateId)
  const byId = new Map(facts.records.map((record) => [record.stateId, record]))
  const bodyOf = (id) => {
    const record = byId.get(id)
    return record === undefined ? null : stableJson(Object.fromEntries(sections.map((section) => [section, record[section] ?? []])))
  }
  for (let index = 1; index < order.length; index += 1) {
    const previous = byId.get(order[index - 1])
    const current = byId.get(order[index])
    if (!previous || !current) continue
    if (!tips.has(current.stateId)) continue
    if (bodyOf(previous.stateId) !== bodyOf(current.stateId)) continue
    signals.push({
      kind: 'ineffective-repetition',
      severity: 'advisory',
      problem: `state ${current.stateId} repeats ${previous.stateId} with no observable change`,
      observed: [
        { locator: `.research/projects/${facts.projectId}/state/records/${current.stateId}.json`, value: 'identical sections', note: 'a new record was appended, its content did not move' },
      ],
      signatureSeed: `${previous.stateId}|${current.stateId}|repeat`,
      alternatives: [
        alternativeOf('park-issue', '把这一步记为未决并换一种做法，而不是再写一条一模一样的记录', { steps: 1, humanDecisions: 0, writes: 1, mayLoseWork: false, estimatedMinutes: 5 }),
        alternativeOf('retry', '按原样再试一次（如果上一次是失败而不是没变化）', { steps: 1, humanDecisions: 0, writes: 0, mayLoseWork: false, estimatedMinutes: 2 }),
        alternativeOf('change-purpose', '换掉问题本身，因为这一步在当前问题下确实推不动', { steps: 2, humanDecisions: 1, writes: 0, mayLoseWork: true, estimatedMinutes: 30 }),
      ],
    })
  }

  // (4) Scope drift: a live item repeats something the saved intent explicitly excluded.
  const nonGoals = (facts.intent?.current ?? []).flatMap((revision) => revision.fields?.nonGoals ?? [])
  if (nonGoals.length > 0) {
    for (const record of live) {
      for (const section of sections) {
        for (const item of record[section] ?? []) {
          const text = String(item.text ?? '')
          if (text === '') continue
          const hit = nonGoals.find((goal) => {
            const needle = String(goal.text ?? '').trim()
            return needle.length >= 2 && text.includes(needle)
          })
          if (!hit) continue
          signals.push({
            kind: 'scope-drift',
            severity: 'advisory',
            problem: `${section}:${item.id} mentions ${JSON.stringify(hit.text)}, which the saved intent put outside the scope`,
            observed: [
              { locator: `.research/projects/${facts.projectId}/state/records/${record.stateId}.json`, value: { section, itemId: item.id, text }, note: 'present in the live tip' },
              { locator: `.research/projects/${facts.projectId}/intent/records/${hit.intentIdHint ?? ''}`, value: hit.text, note: 'declared as a non-goal in the intent' },
            ],
            signatureSeed: `${record.stateId}|${section}:${item.id}|drift`,
            alternatives: [
              alternativeOf('park-issue', '把它记为未决，回到已经声明的范围', { steps: 1, humanDecisions: 0, writes: 1, mayLoseWork: false, estimatedMinutes: 5 }),
              alternativeOf('change-purpose', `把意图改成包含「${hit.text}」`, { steps: 1, humanDecisions: 1, writes: 1, mayLoseWork: false, estimatedMinutes: 10 }),
            ],
          })
        }
      }
    }
  }
  return signals
}

function budgetFor(options, facts) {
  const maxPerProject = Number.isFinite(options.maxPerProject) ? options.maxPerProject : BUDGET_DEFAULTS.maxPerProject
  const minRecordsBetween = Number.isFinite(options.minRecordsBetween) ? options.minRecordsBetween : BUDGET_DEFAULTS.minRecordsBetween
  const prior = facts.reflections.filter((record) => record.kind === 'reflection' && record.proactive === true)
  const newest = prior.map((record) => record.atRecordCount ?? 0).sort((a, b) => b - a)[0] ?? -1
  const gap = facts.graph.recordCount - newest
  return {
    maxPerProject,
    minRecordsBetween,
    proactiveSoFar: prior.length,
    recordsSinceLastProactive: newest < 0 ? facts.graph.recordCount : gap,
    exhaustedByCount: prior.length >= maxPerProject,
    exhaustedByGap: newest >= 0 && gap < minRecordsBetween,
    note: 'proactive scans are bounded so a check does not become a per-step tax; a blocking signal and an explicit request ignore the budget',
    whyNotPerStep: 'reflecting after every step costs more attention than it saves, and the budget is the observable form of that judgement',
  }
}

/**
 * Scan the project for the four observable triggers, honour the budget, and honour earlier
 * rejections. Read-only: it computes and records nothing unless `record: true` is passed.
 * @param {string} workspace
 * @param {string} projectId
 * @param {{ requested?: boolean, requestText?: string, record?: boolean, maxPerProject?: number, minRecordsBetween?: number, reopen?: string[] }} [options]
 * @param {object} [io]
 */
export async function scanProject(workspace, projectId, options = {}, io = createNodeIO()) {
  assertProjectId(projectId)
  await assertProjectExists(workspace, projectId, io)
  const { records, problems: stateProblems } = await readStateRecords(workspace, projectId, io)
  const graph = deriveGraph(projectId, records, { includeHistory: true, problems: stateProblems })
  const artifacts = await listArtifactsDetailed(workspace, projectId, io)
  const reviewList = await listReviewsDetailed(workspace, projectId, io)
  const reviews = reviewList.reviews ?? []
  const intent = await readIntent(workspace, projectId, { includeRevisions: false }, io)
  const { records: reflectionRecords, problems: reflectionProblems } = await loadReflectionRecords(workspace, projectId, io)

  const facts = { projectId, records, graph, artifacts, reviews, intent, reflections: reflectionRecords }
  const budget = budgetFor(options, facts)
  const decisions = reflectionRecords.filter((record) => record.kind === 'decision')
  const rejected = new Set(decisions.filter((record) => record.decision === 'reject').map((record) => record.signature))
  const accepted = new Map(decisions.filter((record) => record.decision === 'accept').map((record) => [record.signature, record]))
  const reopen = new Set(options.reopen ?? [])

  const raw = detectSignals(facts)
  if (options.requested === true) {
    const text = String(options.requestText ?? '')
    const tier = classifyProposedAction(text)
    raw.unshift({
      kind: 'user-requested',
      severity: 'requested',
      problem: text === '' ? 'the user asked for a process reflection' : `the user asked: ${text}`,
      observed: [{ locator: 'this tool call', value: 'requested: true', note: 'the trigger is the request itself, so no trouble signal is needed' }],
      signatureSeed: `requested|${sha256Hex(text).slice(0, 12)}`,
      alternatives: [
        alternativeOf('describe-first', '先把当前依据与备选摊开，再动手', { steps: 1, humanDecisions: 0, writes: 0, mayLoseWork: false, estimatedMinutes: 2 }),
        alternativeOf('act-in-scope', '按最窄的范围内修复直接执行，并把做了什么写进报告', { steps: 1, humanDecisions: 0, writes: 1, mayLoseWork: false, estimatedMinutes: 10 }),
        alternativeOf('change-direction', '按你的意思改方向/改标准（这类改动必须由你确认）', { steps: 2, humanDecisions: 1, writes: 0, mayLoseWork: true, estimatedMinutes: 30 }),
      ],
      requestedTier: tier,
    })
  }

  const offered = []
  const suppressed = []
  const deferred = []
  // The same basis is attached to a returned signal and to a stored one: a scan that shows a
  // problem without saying how it was derived is an opinion, not a check.
  const basisOf = (signal) => ({
    trigger: 'observable project state',
    rule: signal.kind,
    inputs: signal.observed.map((entry) => entry.locator),
    precision: 'deterministic on file contents; no model judgement is involved',
  })
  for (const signal of raw) {
    const signature = `${signal.kind}:${sha256Hex(signal.signatureSeed).slice(0, 16)}`
    if (rejected.has(signature) && !reopen.has(signature)) {
      const decision = decisions.find((record) => record.signature === signature && record.decision === 'reject')
      suppressed.push({
        signature,
        kind: signal.kind,
        problem: signal.problem,
        suppressedBy: decision?.reflectionId ?? null,
        reason: decision?.reason ?? null,
        note: 'rejected earlier, so it is not raised again; pass reopen:[signature] to look at it again deliberately',
      })
      continue
    }
    const alreadyAccepted = accepted.get(signature)
    // A deliberate re-open is the user asking to look again: the budget must not refuse that,
    // because the budget exists to stop the *run* from taxing attention, not to stop the person.
    const forced = reopen.has(signature)
    const blocking = signal.severity === 'blocking' || signal.severity === 'requested' || forced
    if (!blocking && (budget.exhaustedByCount || budget.exhaustedByGap) && !alreadyAccepted) {
      deferred.push({
        signature,
        kind: signal.kind,
        problem: signal.problem,
        why: budget.exhaustedByCount
          ? `the proactive budget of ${budget.maxPerProject} has been used`
          : `only ${budget.recordsSinceLastProactive} new record(s) since the last proactive reflection (needs ${budget.minRecordsBetween})`,
      })
      continue
    }
    offered.push({
      ...signal,
      // `kind` names the record type when stored; `signalKind` names which of the five triggers
      // fired. Both are kept so a stored record and a returned scan read the same way.
      signalKind: signal.kind,
      basis: basisOf(signal),
      signature,
      alternatives: signal.alternatives.map((alternative) => ({ ...alternative })),
    })
  }

  const recorded = []
  if (options.record === true && offered.length > 0) {
    for (const signal of offered) {
      const body = {
        kind: 'reflection',
        signature: signal.signature,
        signalKind: signal.kind,
        severity: signal.severity,
        problem: signal.problem,
        observed: signal.observed,
        basis: {
          trigger: 'observable project state',
          rule: signal.kind,
          inputs: signal.observed.map((entry) => entry.locator),
          precision: 'deterministic on file contents; no model judgement is involved',
        },
        alternatives: signal.alternatives,
        proactive: options.requested !== true,
        ifNoAnswer: 'nothing changes; the run continues with the current body, and this signal stays visible in every later scan',
        atRecordCount: graph.recordCount,
      }
      const { record, applied } = await appendReflection(workspace, projectId, body, io)
      recorded.push({ reflectionId: record.reflectionId, signature: signal.signature, applied })
    }
  }

  return {
    schema: REFLECTION_SCHEMA,
    frozen: false,
    projectId,
    requested: options.requested === true,
    recorded,
    reflections: options.record === true
      ? offered.map((signal, index) => ({ ...signal, reflectionId: recorded[index]?.reflectionId ?? null }))
      : offered,
    suppressed,
    deferred,
    budget,
    noSignals: offered.length === 0,
    continueWith: {
      mayProceed: true,
      note: 'a reflection is an offer, not a gate: in-scope work may continue while any of these are open',
    },
    integrityProblems: [...(artifacts.problems ?? []).filter((problem) => problem.state !== 'ok'), ...reflectionProblems],
  }
}

/**
 * Record the person's answer to one reflection.
 *
 * Accepting an alternative that changes the core direction, the viewpoint, the evidence standard,
 * permission or the budget is refused unless the caller says a person confirmed it. The module
 * still does not perform the change: it records the decision and reports what may now proceed.
 * @param {string} workspace
 * @param {string} projectId
 * @param {{ reflectionId?: string, signature?: string, decision?: string, alternativeId?: string, reason?: string, confirmedByUser?: boolean, authoredBy?: string }} input
 * @param {object} [io]
 */
export async function decideReflection(workspace, projectId, input = {}, io = createNodeIO()) {
  assertProjectId(projectId)
  await assertProjectExists(workspace, projectId, io)
  const decision = input.decision === 'accept' || input.decision === 'reject' ? input.decision : null
  if (decision === null) throw fail(`decision must be accept or reject, got ${JSON.stringify(input.decision)}`)
  const { records } = await loadReflectionRecords(workspace, projectId, io)
  const byId = new Map(records.filter((record) => record.kind === 'reflection').map((record) => [record.reflectionId, record]))

  let reflection = null
  if (input.reflectionId !== undefined && input.reflectionId !== null && input.reflectionId !== '') {
    const id = String(input.reflectionId).trim()
    if (!REFLECTION_ID.test(id)) throw fail(`not a reflection id: ${JSON.stringify(input.reflectionId)}`)
    reflection = byId.get(id) ?? null
    if (!reflection) throw fail(`no stored reflection ${id}; record the scan first with record:true`, UNKNOWN_REFLECTION)
  } else if (typeof input.signature === 'string' && input.signature !== '') {
    reflection = records.filter((record) => record.kind === 'reflection' && record.signature === input.signature).pop() ?? null
    if (!reflection) throw fail(`no stored reflection with signature ${input.signature}`, UNKNOWN_REFLECTION)
  } else {
    throw fail('deciding needs reflectionId or signature')
  }

  let alternative = null
  if (decision === 'accept') {
    const alternativeId = String(input.alternativeId ?? '').trim()
    if (alternativeId === '') throw fail('an accept must name the alternative that was chosen (alternativeId)')
    alternative = (reflection.alternatives ?? []).find((candidate) => candidate.id === alternativeId) ?? null
    if (!alternative) {
      throw fail(
        `reflection ${reflection.reflectionId} has no alternative ${JSON.stringify(alternativeId)}; offered: ${(reflection.alternatives ?? []).map((entry) => entry.id).join(', ')}`,
      )
    }
    if (alternative.tier === 'core-change' && input.confirmedByUser !== true) {
      throw fail(
        `alternative ${alternative.id} is a core change (${alternative.tierWhy ?? alternative.tierRule}); it cannot be accepted by the run itself. `
        + 'put the choice to the user, and record it with confirmedByUser:true only after they say yes',
        CORE_CHANGE_NEEDS_USER,
      )
    }
  }

  const body = {
    kind: 'decision',
    // Deliberately not `reflectionId`: that key belongs to the reflection record itself, and reusing
    // it here made the decision inherit the reflection's id and collide on disk.
    decidesReflectionId: reflection.reflectionId,
    signature: reflection.signature,
    signalKind: reflection.signalKind,
    decision,
    alternativeId: alternative?.id ?? null,
    alternativeTier: alternative?.tier ?? null,
    reason: typeof input.reason === 'string' && input.reason.trim() !== '' ? input.reason.trim() : null,
    confirmedByUser: input.confirmedByUser === true,
    authoredBy: input.authoredBy ?? 'user (reported)',
  }
  const { record, applied } = await appendReflection(workspace, projectId, body, io)
  const nowOpen = records.filter((entry) => entry.kind === 'reflection' && entry.signature !== reflection.signature)

  return {
    schema: REFLECTION_SCHEMA,
    frozen: false,
    applied,
    retry: !applied,
    decisionId: record.reflectionId,
    reflectionId: reflection.reflectionId,
    signature: reflection.signature,
    decision,
    alternative: alternative === null ? null : { id: alternative.id, change: alternative.change, tier: alternative.tier, cost: alternative.cost },
    // The two lines that make "reject and carry on" literal rather than rhetorical.
    continueWith: {
      mayProceed: true,
      suppression: decision === 'reject'
        ? `signature ${reflection.signature} will not be raised again unless reopen is passed`
        : `signature ${reflection.signature} is settled; later scans keep it as decided`,
      stillOpen: nowOpen.map((entry) => ({ signature: entry.signature, problem: entry.problem })),
      autonomy: alternative === null
        ? 'rejected: nothing changes, and in-scope work may continue'
        : `accepted an ${alternative.tier} change: ${alternative.tier === 'core-change' ? 'confirmed by the user, so the run may now act on it' : 'the run may carry it out itself'}`,
    },
    authority: {
      performsTheChange: false,
      note: 'this records the decision; whoever executes the work (agent or person) still has to do it, and permission is still the host policy\'s',
    },
  }
}

/**
 * Read the stored reflections and decisions, with the suppression and budget view a later session
 * needs.
 * @param {string} workspace @param {string} projectId @param {object} [io]
 */
export async function readReflections(workspace, projectId, io = createNodeIO()) {
  assertProjectId(projectId)
  await assertProjectExists(workspace, projectId, io)
  const { records, stray, problems } = await loadReflectionRecords(workspace, projectId, io)
  const reflections = records.filter((record) => record.kind === 'reflection')
  const decisions = records.filter((record) => record.kind === 'decision')
  const decided = new Map(decisions.map((record) => [record.signature, record]))
  return {
    schema: REFLECTION_SCHEMA,
    frozen: false,
    projectId,
    reflectionCount: reflections.length,
    decisionCount: decisions.length,
    open: reflections.filter((record) => !decided.has(record.signature)).map((record) => ({
      reflectionId: record.reflectionId,
      signature: record.signature,
      signalKind: record.signalKind,
      problem: record.problem,
      alternatives: (record.alternatives ?? []).map((alternative) => ({ id: alternative.id, tier: alternative.tier, change: alternative.change })),
    })),
    decided: decisions.map((record) => ({
      signature: record.signature,
      signalKind: record.signalKind,
      decision: record.decision,
      alternativeId: record.alternativeId,
      alternativeTier: record.alternativeTier,
      reason: record.reason,
    })),
    rejectedSignatures: decisions.filter((record) => record.decision === 'reject').map((record) => record.signature),
    strayRecords: stray,
    integrityProblems: problems,
  }
}

/** The reflection Skill, as text. Installed by `research_reflect op=install-skill`. */
export function reflectionSkillText() {
  return [
    '---',
    'name: research-reflectivity',
    'description: 在研究过程出现证据错配、解释偏薄、无效重复、范围偏离，或研究者主动要求时，做一次可检查的过程反思：给出可观察的问题、依据、备选调整与成本，由研究者接受或拒绝后继续。',
    '---',
    '',
    '# 过程反思（Research Reflection）',
    '',
    '这不是每一步都要做的自检，而是四类可观察的麻烦出现时才做的一次检查。',
    '',
    '## 什么时候做',
    '',
    '1. **证据错配**：某条论证引用的 artifact 不存在、不完整，或最近一次审查是 revise / reject。',
    '2. **解释偏薄**：一个问题带着零条证据；或结论只换了措辞。',
    '3. **无效重复**：连续两条 state 的正文完全相同——记录在增加，内容没动。',
    '4. **范围偏离**：活着的条目里出现了意图里明确排除的东西。',
    '5. 研究者自己要求。',
    '',
    '## 输出什么（四件，缺一不可）',
    '',
    '- **可观察的问题**：一句话，指向能打开的文件或记录。',
    '- **依据**：哪条规则、读了哪些输入。不要写"我觉得"。',
    '- **备选调整**：至少两条，每条标 in-scope 还是 core-change。',
    '- **成本**：步数、要人做几次决定、会不会丢已有工作。',
    '',
    '## 谁来决定',
    '',
    '- 重试、重读、改格式、在已声明范围内收窄、补录已有证据：**自己执行**，但要写进报告。',
    '- 改目的、改观点、改证据标准、改权限、改预算、删证据、对外发布：**交回研究者**，不能自己做。',
    '- 拿不准的：交回。拿不准不是许可。',
    '',
    '## 被拒绝之后',
    '',
    '研究者可以拒绝，然后继续。拒绝会被记下来，同一条提示不会再冒出来；',
    '除非研究者显式要求重新看它。**反思不是闸门**。',
    '',
    '## 不要做的事',
    '',
    '- 不要每一步都反思：那会变成注意力税。',
    '- 不要把反思写成自我批评的表演：没有 locator 的话不是依据。',
    '- 不要替研究者决定方向：那正是核心改动。',
  ].join('\n')
}

// ---------------------------------------------------------------------------------------
// Tool surface.
// ---------------------------------------------------------------------------------------

function reflectionTool(name, description, properties, required, execute, concurrencySafe = false) {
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
 * @param {(exec: object) => Promise<{ workspace: string, io: object }>} resolve
 */
export function reflectionTools(resolve) {
  return [
    reflectionTool(
      'research_reflect',
      'Process reflection for a research run. op=scan looks for the four observable triggers (evidence mismatch, thin explanation, ineffective repetition, scope drift) plus an explicit request, and returns each as a problem with its locator, basis, alternative adjustments and their cost. It is NOT a per-step gate: proactive scans are bounded by a budget, and blocked signals bypass it. op=decide records accept or reject — a rejection suppresses that signature and work continues; accepting a core-change alternative (purpose, viewpoint, evidence standard, permission, budget, deletion, publication) is refused unless confirmedByUser is true. op=list shows open and decided reflections. op=install-skill writes the reflection Skill into the workspace .agents/skills root. op=classify answers whether a proposed change is in-scope or must go back to the user.',
      {
        projectId: { type: 'string', description: 'Project id.' },
        op: { type: 'string', description: 'scan | decide | list | install-skill | classify.' },
        requested: { type: 'boolean', description: 'op=scan: the user asked for a reflection, so the budget is bypassed.' },
        requestText: { type: 'string', description: 'op=scan/classify: what the user asked or proposed, in their words.' },
        record: { type: 'boolean', description: 'op=scan: store the reflections so a decision can refer to them (default false: a scan is read-only).' },
        reopen: { type: 'array', description: 'op=scan: signatures the user deliberately wants to look at again.', items: { type: 'string' } },
        maxPerProject: { type: 'number', description: `op=scan: proactive budget (default ${BUDGET_DEFAULTS.maxPerProject}).` },
        minRecordsBetween: { type: 'number', description: `op=scan: minimum new state records between proactive scans (default ${BUDGET_DEFAULTS.minRecordsBetween}).` },
        reflectionId: { type: 'string', description: 'op=decide: the stored reflection id.' },
        signature: { type: 'string', description: 'op=decide: alternative to reflectionId.' },
        decision: { type: 'string', description: 'op=decide: accept | reject.' },
        alternativeId: { type: 'string', description: 'op=decide: which alternative was accepted.' },
        reason: { type: 'string', description: 'op=decide: why, in the user\'s words. Recorded, not judged.' },
        confirmedByUser: { type: 'boolean', description: 'op=decide: true only when a person has explicitly agreed to a core change.' },
        authoredBy: { type: 'string', description: 'REPORTED author. Not verified.' },
        level: { type: 'string', description: 'op=install-skill: project | user. Default project.' },
      },
      ['projectId', 'op'],
      async (args, exec) => {
        const { workspace, io } = await resolve(exec)
        const op = String(args.op ?? '')
        if (op === 'scan') {
          return asText(await scanProject(workspace, args.projectId, {
            requested: args.requested === true,
            requestText: args.requestText,
            record: args.record === true,
            reopen: args.reopen,
            maxPerProject: args.maxPerProject,
            minRecordsBetween: args.minRecordsBetween,
          }, io))
        }
        if (op === 'decide') return asText(await decideReflection(workspace, args.projectId, args, io))
        if (op === 'list') return asText(await readReflections(workspace, args.projectId, io))
        if (op === 'classify') {
          const text = String(args.requestText ?? args.reason ?? '')
          if (text.trim() === '') throw fail('op=classify needs requestText: the change you are considering')
          const verdict = classifyProposedAction(text)
          return asText({
            proposed: text,
            ...verdict,
            rule: verdict.tier === 'core-change'
              ? 'hand it back to the user before acting'
              : verdict.tier === 'in-scope'
                ? 'the run may do this itself and report it'
                : 'unclassified changes are handed back',
          })
        }
        if (op === 'install-skill') {
          // Lazy: the skill writer lives with Method Emergence, which does not import this module.
          const { writeSkill } = await import('./method.js')
          return asText(await writeSkill(workspace, {
            name: 'research-reflectivity',
            description: '在研究过程出现证据错配、解释偏薄、无效重复、范围偏离，或研究者主动要求时，做一次可检查的过程反思：给出可观察的问题、依据、备选调整与成本，由研究者接受或拒绝后继续。',
            body: reflectionSkillText(),
            // The four outputs the Skill insists on. A skill without a procedure is refused below.
            steps: [
              { op: '找出可观察的问题', target: 'state / artifact / review 上的 locator' },
              { op: '写依据', target: '规则 id + 读过的输入，不写"我觉得"' },
              { op: '给至少两条备选并标 in-scope / core-change', target: null },
              { op: '估成本：步数、要人做几次决定、会不会丢工作', target: null },
            ],
            level: args.level === 'user' ? 'user' : 'project',
            source: { tool: 'research_reflect', managedBy: 'research-host:method-emergence' },
          }, io))
        }
        throw fail(`unknown reflect op: ${JSON.stringify(args.op)}; use scan, decide, list, install-skill or classify`)
      },
    ),
  ]
}
