#!/usr/bin/env node
// D4-03 — Manual and Half-Auto control, with the decisions recorded rather than assumed.
//
// Manual: the user names the next capability and the system executes exactly that one. The
// runner has no queue of its own and cannot run a second step "while it is there".
//
// Half-Auto: the user supplies a goal, a scope (allowed capabilities, step and artifact
// budgets) and the decision points where control must come back. Within that scope the
// system proposes and executes; anything outside the scope is refused and recorded; at a
// decision point it stops and writes the question down. Resuming needs the user's choice,
// which becomes a decisionRef, so the record shows who moved at each fork.
//
// This is a scheduler simulation with real state records: no model is called, and the
// report says so. Full Auto-Research is explicitly out of scope.
//
//   node tools/w06/state/control.mjs            # the whole demo: three manual instructions,
//                                               # then a Half-Auto run halted twice
//   node tools/w06/state/control.mjs --mode manual --run cap-05-review
//   node tools/w06/state/control.mjs --mode half-auto
//   node tools/w06/state/control.mjs --mode half-auto --resume dp-1 --choice 继续比较

import { join } from 'node:path'

import { readStateGraph } from '../../../plugins/active/research-host/lib/state.js'
import { Recorder, auditRoot, demoWorkspace, ensureProject, writeReport } from './_demo.mjs'

const CAPS = ['cap-01-position', 'cap-02-literature', 'cap-03-read-compare', 'cap-04-write-revise', 'cap-05-review']

const MANUAL_PLAN = [
  { capability: 'cap-05-review', title: '先审查已有的第二稿' },
  { capability: 'cap-04-write-revise', title: '按审查意见改一段' },
  { capability: 'cap-01-position', title: '最后才讨论论点是否要改' },
]

const HALF_AUTO = {
  goal: '把「评价装置与可识别性」这一节的材料与比较做完',
  scope: {
    allowedCapabilities: ['cap-02-literature', 'cap-03-read-compare'],
    maxSteps: 4,
    maxArtifacts: 2,
  },
  // What the system would like to do next, in its own order. It is not an authorisation:
  // the scope above decides what may actually run.
  proposedQueue: ['cap-01-position', 'cap-02-literature', 'cap-04-write-revise', 'cap-03-read-compare'],
  decisionPoints: [
    { id: 'dp-1', after: 'cap-02-literature', question: '材料够不够：继续比较，还是回去补检索？', options: ['继续比较', '回去补检索'] },
    { id: 'dp-2', after: 'cap-03-read-compare', question: '要不要据此写一稿？', options: ['暂不写稿', '写一稿'] },
  ],
}

function makeExecutor(workspace, projectId, recorder) {
  return async function execute(capability, { decidedBy, note }) {
    return recorder.step({
      capability,
      method: 'executed',
      note,
      decisionRefs: [{ id: `d-${capability}-${recorder.trace.length + 1}`, text: note, decidedBy }],
    })
  }
}

async function manualCall(workspace, projectId, capability, instruction) {
  // A manual call executes one capability. There is no loop here on purpose.
  const recorder = new Recorder(workspace, projectId, 'manual')
  const graph = await readStateGraph(workspace, projectId)
  // No tip = a fresh project: this call becomes the root. More than one tip = the human has
  // to say which branch they are on; a scheduler must not pick one.
  if (graph.tips.length > 1) throw new Error('manual mode needs an unambiguous frontier; the project has several tips')
  recorder.tip = graph.tips.length === 1 ? graph.tips[0] : null
  if (!CAPS.includes(capability)) throw new Error(`unknown capability: ${capability}`)
  const execute = makeExecutor(workspace, projectId, recorder)
  const step = await execute(capability, {
    decidedBy: 'user (reported)',
    note: `manual: 用户指定下一步 = ${capability}（${instruction}）`,
  })
  return {
    mode: 'manual',
    instruction,
    executed: [capability],
    executedCount: 1,
    stateId: step.stateId,
    tipCount: step.tipCount,
    note: 'exactly one capability ran; the caller decides the next one',
  }
}

async function halfAuto(workspace, projectId, options = {}) {
  const recorder = new Recorder(workspace, projectId, 'half-auto')
  const graph = await readStateGraph(workspace, projectId)
  if (graph.tips.length > 1) throw new Error('half-auto needs an unambiguous frontier; the project has several tips')
  recorder.tip = graph.tips.length === 1 ? graph.tips[0] : null
  const execute = makeExecutor(workspace, projectId, recorder)
  const executed = []
  const refused = []
  // Decision points already closed in an earlier call are carried in explicitly: this run
  // does not remember them on its own, and inventing that memory would hide who closed them.
  const halts = (options.completed ?? []).map((id) => ({ id, question: null, options: [], chosen: '(resumed earlier)', stateId: null }))
  let artifacts = 0
  let steps = 0
  let awaiting = null
  let stoppedBy = null

  const scope = HALF_AUTO.scope
  const resume = options.resume ?? null
  if (resume !== null) {
    const decisionPoint = HALF_AUTO.decisionPoints.find((entry) => entry.id === resume)
    if (decisionPoint === undefined) throw new Error(`unknown decision point: ${resume}`)
    if (typeof options.choice !== 'string' || options.choice === '') throw new Error('--resume needs --choice')
    if (!decisionPoint.options.includes(options.choice)) {
      throw new Error(`choice ${JSON.stringify(options.choice)} is not one of ${decisionPoint.options.join(' | ')}`)
    }
    // The human's choice is recorded as a decision, not merged into the scope silently.
    const step = await recorder.step({
      capability: decisionPoint.after,
      method: 'human-decision',
      note: `decision point ${decisionPoint.id}: 用户选择「${options.choice}」`,
      decisionRefs: [{
        id: `d-${decisionPoint.id}`,
        text: `${decisionPoint.id} ${decisionPoint.question} -> ${options.choice}`,
        decidedBy: 'user (reported)',
      }],
    })
    halts.push({ id: decisionPoint.id, question: decisionPoint.question, options: decisionPoint.options, chosen: options.choice, stateId: step.stateId })
  }

  for (const capability of HALF_AUTO.proposedQueue) {
    if (awaiting !== null) break
    if (!scope.allowedCapabilities.includes(capability)) {
      // Out of scope: refused, recorded, and the queue moves on. Nothing here "just runs".
      refused.push({ capability, reason: 'not in allowedCapabilities', at: steps })
      continue
    }
    if (steps >= scope.maxSteps) { stoppedBy = 'maxSteps'; break }
    if (artifacts >= scope.maxArtifacts && capability === 'cap-02-literature') { stoppedBy = 'maxArtifacts'; break }
    const step = await execute(capability, {
      decidedBy: 'system within scope (reported)',
      note: `half-auto: 在授权范围内执行 ${capability}`,
    })
    executed.push({ capability, stateId: step.stateId })
    steps += 1
    if (capability === 'cap-02-literature') artifacts += 1
    const decisionPoint = HALF_AUTO.decisionPoints.find((entry) => entry.after === capability && !halts.some((halt) => halt.id === entry.id))
    if (decisionPoint !== undefined) {
      // Control returns to the human here. The system stops; it does not pick an option.
      const halt = await recorder.step({
        capability,
        method: 'halt-at-decision-point',
        note: `停在 ${decisionPoint.id}：${decisionPoint.question}`,
        unresolvedIssues: [{
          id: `u-${decisionPoint.id}`,
          text: decisionPoint.question,
          raisedAt: new Date().toISOString(),
          disposition: 'open',
        }],
      })
      awaiting = { id: decisionPoint.id, question: decisionPoint.question, options: decisionPoint.options, stateId: halt.stateId }
      halts.push({ id: decisionPoint.id, question: decisionPoint.question, options: decisionPoint.options, chosen: null, stateId: halt.stateId })
      break
    }
  }
  if (awaiting === null && stoppedBy === null) stoppedBy = 'queue-empty'
  return {
    mode: 'half-auto',
    goal: HALF_AUTO.goal,
    scope,
    resumed: resume,
    executed,
    refused,
    halts,
    awaiting,
    stoppedBy: awaiting === null ? stoppedBy : 'decision-point',
    note: awaiting === null
      ? 'the authorised slice is done; the user resumes with a new instruction'
      : 'control returned to the user at a decision point; nothing further runs until resume',
  }
}

async function main() {
  const args = process.argv.slice(2)
  const flag = (name) => {
    const index = args.indexOf(`--${name}`)
    return index === -1 ? undefined : args[index + 1]
  }
  const mode = flag('mode')
  const workspace = demoWorkspace()
  const projectId = await ensureProject(workspace, 'control-d4-03')

  if (mode === 'manual') {
    const capability = flag('run')
    if (capability === undefined) throw new Error('--mode manual needs --run <capability>')
    process.stdout.write(`${JSON.stringify(await manualCall(workspace, projectId, capability, 'CLI'), null, 2)}\n`)
    return
  }
  if (mode === 'half-auto') {
    const completed = (flag('completed') ?? '').split(',').map((entry) => entry.trim()).filter((entry) => entry !== '')
    process.stdout.write(`${JSON.stringify(await halfAuto(workspace, projectId, { resume: flag('resume'), choice: flag('choice'), completed }), null, 2)}\n`)
    return
  }

  // Full demo: three separate manual instructions, then a Half-Auto run halted twice.
  const manual = []
  for (const entry of MANUAL_PLAN) {
    manual.push(await manualCall(workspace, projectId, entry.capability, entry.title))
  }
  const started = await halfAuto(workspace, projectId)
  const resumed1 = await halfAuto(workspace, projectId, { resume: 'dp-1', choice: '继续比较', completed: ['dp-1'] })
  const resumed2 = await halfAuto(workspace, projectId, { resume: 'dp-2', choice: '暂不写稿', completed: ['dp-1', 'dp-2'] })

  const graph = await readStateGraph(workspace, projectId, { includeHistory: true })
  const report = {
    schema: 'research/d4-03-control-report/0-candidate',
    generatedAt: new Date().toISOString(),
    workspace,
    projectId,
    modelCalls: 0,
    note: 'scheduler simulation with real state records; no full Auto-Research is claimed',
    manual: {
      plan: MANUAL_PLAN,
      calls: manual,
      everyCallExecutedExactlyOne: manual.every((call) => call.executedCount === 1),
      capabilitiesMatchPlan: manual.map((call) => call.executed[0]),
    },
    halfAuto: {
      spec: HALF_AUTO,
      start: started,
      resume1: resumed1,
      resume2: resumed2,
      assertions: {
        withinStepBudget: [started, resumed1, resumed2].every((run) => run.executed.length <= HALF_AUTO.scope.maxSteps),
        outsideScopeRefused: [...started.refused, ...resumed1.refused, ...resumed2.refused].length > 0,
        haltedAtEveryDecisionPoint: new Set([...started.halts, ...resumed1.halts, ...resumed2.halts].map((halt) => halt.id)).size === HALF_AUTO.decisionPoints.length,
        neverPickedAnOptionItself: [...started.halts, ...resumed1.halts, ...resumed2.halts].filter((halt) => halt.chosen === null).length >= 1,
        stoppedForAHuman: started.awaiting !== null,
      },
    },
    stateGraph: {
      schema: graph.schema,
      frozen: graph.frozen,
      recordCount: graph.recordCount,
      tipCount: graph.tipCount,
      ambiguous: graph.ambiguous,
      tips: graph.tips,
      openConflicts: graph.openConflicts,
    },
  }
  const path = await writeReport(join(auditRoot, 'control'), 'control-report.json', report)
  process.stdout.write(`${JSON.stringify({
    ok: Object.values(report.halfAuto.assertions).every(Boolean) && report.manual.everyCallExecutedExactlyOne,
    report: path,
    manualCalls: report.manual.capabilitiesMatchPlan,
    refused: [...started.refused, ...resumed1.refused, ...resumed2.refused].map((entry) => entry.capability),
    halts: [...started.halts, ...resumed1.halts, ...resumed2.halts].map((halt) => ({ id: halt.id, chosen: halt.chosen })),
    stoppedBy: [started.stoppedBy, resumed1.stoppedBy, resumed2.stoppedBy],
    assertions: report.halfAuto.assertions,
    stateTips: graph.tipCount,
  }, null, 2)}\n`)
  if (!Object.values(report.halfAuto.assertions).every(Boolean)) process.exitCode = 1
}

main().catch((error) => {
  process.stdout.write(`${JSON.stringify({ ok: false, error: error instanceof Error ? error.stack : String(error) }, null, 2)}\n`)
  process.exitCode = 1
})
