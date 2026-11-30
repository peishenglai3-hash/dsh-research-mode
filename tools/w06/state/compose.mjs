#!/usr/bin/env node
// D4-02 — three non-linear research processes over the same five capabilities.
//
// The claim under test is negative and therefore checkable: the five capabilities do not
// form a fixed linear state machine. Three real processes are run and recorded, then the
// script proves the claim by enumerating **every** ordering of the five capabilities (120)
// and showing that no single ordering contains all three traces as subsequences. If such an
// ordering existed, a fixed pipeline could have produced all three; none exists.
//
// A — position first, then literature, then re-position the question.
// B — start from an imported bibliography; only read and compare; end by handing to a human.
// C — take an existing manuscript; only review it and revise it locally.
//
// Nothing here is a simulated model call: every step appends a real state record, and every
// artifact is real bytes recorded through the existing evidence layer. The artifact contents
// are marked synthetic in their own text, so no fabricated source can later be mistaken for
// a real one.
//
//   node tools/w06/state/compose.mjs

import { join } from 'node:path'

import { readStateGraph } from '../../../plugins/active/research-host/lib/state.js'
import { recordReview } from '../../../plugins/active/research-host/lib/store.js'
import {
  Recorder, auditRoot, demoWorkspace, ensureProject, isSubsequence, permutations,
  sequenceOf, writeReport,
} from './_demo.mjs'

const CAPS = [
  'cap-01-position',      // state a position / rewrite the question
  'cap-02-literature',    // find or import literature
  'cap-03-read-compare',  // read closely and compare sources
  'cap-04-write-revise',  // write, or revise a passage
  'cap-05-review',        // independent review of an existing text
]

const synthetic = (label, body) => [
  `SYNTHETIC FIXTURE — ${label}`,
  'This is not a real source. It exists so the pipeline has real bytes to carry.',
  '',
  body,
  '',
].join('\n')

async function processA(workspace, projectId) {
  const recorder = new Recorder(workspace, projectId, 'A')
  const thesis = await recorder.step({
    capability: 'cap-01-position',
    method: 'position-first',
    note: '从论点进入：先有判断，再找材料',
    questions: [{ id: 'q-main', text: '评价装置如何改变可识别性？', status: 'open' }],
    decisionRefs: [{ id: 'd-thesis-1', text: '可识别性是被排序出来的，不是被发现的', decidedBy: 'person (reported)' }],
  })
  const firstSweep = await recorder.artifact({
    title: '检索日志（合成夹具）',
    kind: 'search-log',
    content: synthetic('search log 1', 'query: 评价装置 AND 可识别性\nhits: 3 synthetic records'),
  })
  await recorder.step({
    capability: 'cap-02-literature',
    method: 'keyword-search',
    artifactRefs: [{ id: 'a-search-1', artifactId: firstSweep.artifactId, kind: 'search-log', note: 'first keyword sweep' }],
    questions: [
      { id: 'q-main', text: '评价装置如何改变可识别性？', status: 'open' },
      { id: 'q-sub-1', text: '既有研究如何处理「可被识别」？', status: 'open' },
    ],
  })
  // Same capability, different method, on a second sub-question: replacing the method is a
  // step, not a restart, and it leaves two search logs behind.
  const chase = await recorder.artifact({
    title: '引文追踪日志（合成夹具）',
    kind: 'search-log',
    content: synthetic('citation chase', 'forward citation chase from one synthetic seed, depth 2'),
  })
  await recorder.step({
    capability: 'cap-02-literature',
    method: 'citation-chase',
    artifactRefs: [{ id: 'a-search-2', artifactId: chase.artifactId, kind: 'search-log', note: 'method replaced: citation chase' }],
  })
  const reading = await recorder.artifact({
    title: '阅读比对笔记（合成夹具）',
    kind: 'reading-note',
    content: synthetic('reading note', 'three synthetic sources; two agree on mechanism, one contests it'),
  })
  await recorder.step({
    capability: 'cap-03-read-compare',
    method: 'close-reading',
    artifactRefs: [{ id: 'a-read-1', artifactId: reading.artifactId, kind: 'reading-note' }],
    unresolvedIssues: [{ id: 'u-1', text: '合成材料里有一条反例无法被当前论点吸收', raisedAt: new Date().toISOString(), disposition: 'open' }],
  })
  // Re-positioning the question: new question ids, the old one parked, and the divergence
  // is recorded as a decision rather than hidden in a rewrite.
  await recorder.step({
    capability: 'cap-01-position',
    method: 're-position-after-reading',
    note: '读完材料后重新破题：不是「如何改变」，而是「谁获得可识别性」',
    questions: [
      { id: 'q-main', text: '评价装置如何改变可识别性？', status: 'parked' },
      { id: 'q-main-v2', text: '谁在这一装置中获得可识别性？', status: 'open' },
    ],
    decisionRefs: [{ id: 'd-pivot-1', text: '论点从「如何改变」改为「谁被识别」，因反例', decidedBy: 'person (reported)' }],
  })
  // Going back is a step too: a new record whose parent is the current tip and whose
  // rollbackOf points at the first thesis state. The pivot decision stays in the history.
  await recorder.step({
    capability: 'cap-01-position',
    method: 'rollback-to-earlier-framing',
    rollbackOf: thesis.stateId,
    note: '退回到第一版问题框架：反例没有解决，先不采用新破题',
    questions: [{ id: 'q-main', text: '评价装置如何改变可识别性？', status: 'open' }],
  })
  return recorder
}

async function processB(workspace, projectId) {
  const recorder = new Recorder(workspace, projectId, 'B')
  const bibliography = await recorder.artifact({
    title: '导入的参考文献表（合成夹具）',
    kind: 'bibliography',
    content: synthetic('bibliography', '4 synthetic entries; no real DOI is claimed'),
  })
  await recorder.step({
    capability: 'cap-02-literature',
    method: 'direct-import',
    note: '从文献进入：用户直接给了参考书目，没有先立论点',
    artifactRefs: [{ id: 'b-bib-1', artifactId: bibliography.artifactId, kind: 'bibliography' }],
  })
  const comparison = await recorder.artifact({
    title: '文献比较表（合成夹具）',
    kind: 'comparison-table',
    content: synthetic('comparison', 'synthetic rows comparing mechanism, unit of analysis, evidence type'),
  })
  await recorder.step({
    capability: 'cap-03-read-compare',
    method: 'side-by-side-table',
    artifactRefs: [{ id: 'b-table-1', artifactId: comparison.artifactId, kind: 'comparison-table' }],
    constraints: [{ id: 'c-narrow', text: '本轮只有比较，不产出论点', kind: 'scope', source: 'human' }],
  })
  // Abort to a human, on purpose: the process stops without producing a claim.
  await recorder.step({
    capability: 'cap-03-read-compare',
    method: 'stop-and-hand-back',
    note: '中止转人工：材料够但判断不该由这一轮做',
    unresolvedIssues: [{ id: 'b-open-1', text: '哪一条比较维度值得作为主线，需要人来定', raisedAt: new Date().toISOString(), disposition: 'open' }],
    decisionRefs: [{ id: 'b-handoff-1', text: 'hand off to human: 主线选择不由 agent 决定', decidedBy: 'agent (reported)' }],
  })
  return recorder
}

async function processC(workspace, projectId) {
  const recorder = new Recorder(workspace, projectId, 'C')
  const manuscript = await recorder.artifact({
    title: '已有文章第三稿（合成夹具）',
    kind: 'manuscript',
    content: synthetic('manuscript', 'a short existing text with two weak transitions'),
  })
  await recorder.step({
    capability: 'cap-05-review',
    method: 'independent-review',
    note: '从既有文章进入：不做新研究，只审查',
    artifactRefs: [{ id: 'c-ms-1', artifactId: manuscript.artifactId, kind: 'manuscript' }],
  })
  const review = await recordReview(workspace, projectId, manuscript.artifactId, {
    decision: 'revise',
    notes: '两处过渡没有交代机制；第二节的因果方向与证据相反。',
    reviewer: 'review lane (reported)',
    template: 'evidence',
    authority: 'reviewer',
    idempotencyKey: `compose-c-review-${projectId}`,
  })
  const revised = await recorder.artifact({
    title: '局部修订稿（合成夹具）',
    kind: 'manuscript',
    content: synthetic('revised manuscript', 'same text with the two transitions rewritten; nothing else touched'),
  })
  await recorder.step({
    capability: 'cap-04-write-revise',
    method: 'local-revision',
    note: '只做局部修订：改两段过渡，不动其余',
    artifactRefs: [
      { id: 'c-ms-1', artifactId: manuscript.artifactId, kind: 'manuscript', note: 'original' },
      { id: 'c-ms-2', artifactId: revised.artifactId, kind: 'manuscript', note: 'revised after review' },
    ],
    decisionRefs: [{ id: 'c-d-review', text: `review round ${review.review?.round ?? '?'} = revise`, decidedBy: 'reviewer (reported)' }],
  })
  return recorder
}

async function main() {
  const workspace = demoWorkspace()
  const projectId = await ensureProject(workspace, 'compose-d4-02')
  const records = {}
  records.A = await processA(workspace, projectId)
  records.B = await processB(workspace, projectId)
  records.C = await processC(workspace, projectId)

  const traces = Object.fromEntries(Object.entries(records).map(([name, recorder]) => [name, recorder.trace]))
  const sequences = Object.fromEntries(Object.entries(traces).map(([name, trace]) => [name, sequenceOf(trace)]))

  // The proof: does any single fixed ordering of the five capabilities contain all traces?
  const orders = permutations(CAPS)
  const fitting = orders.filter((order) => Object.values(sequences).every((sequence) => isSubsequence(sequence, order)))

  const graph = await readStateGraph(workspace, projectId, { includeHistory: true })
  const usesCapability = (sequence, capability) => sequence.includes(capability)
  const report = {
    schema: 'research/d4-02-compose-report/0-candidate',
    generatedAt: new Date().toISOString(),
    workspace,
    projectId,
    capabilities: CAPS,
    traces,
    sequences,
    observations: {
      entries: { A: sequences.A[0], B: sequences.B[0], C: sequences.C[0] },
      entriesDiffer: new Set([sequences.A[0], sequences.B[0], sequences.C[0]]).size === 3,
      repeats: {
        A: sequences.A.length - new Set(sequences.A).size,
      },
      skipped: {
        B: CAPS.filter((capability) => !usesCapability(sequences.B, capability)),
        C: CAPS.filter((capability) => !usesCapability(sequences.C, capability)),
      },
      methodsReplaced: traces.A.filter((entry) => entry.capability === 'cap-02-literature').map((entry) => entry.method),
      rollbackOrReopen: traces.A.some((entry) => entry.kind === 'rollback'),
      handedToHuman: traces.B.some((entry) => entry.method === 'stop-and-hand-back'),
      reviewOnlyProcess: sequences.C.every((capability) => ['cap-05-review', 'cap-04-write-revise'].includes(capability)),
    },
    fixedOrderSearch: {
      permutationsTested: orders.length,
      orderingsThatExplainAllThree: fitting.length,
      // Empty means: no fixed sequence of the five capabilities can be the workflow.
      conclusion: fitting.length === 0
        ? 'no single linear ordering of the five capabilities contains all three processes as subsequences'
        : `a fixed order would have explained them: ${JSON.stringify(fitting)}`,
    },
    stateGraph: {
      schema: graph.schema,
      frozen: graph.frozen,
      recordCount: graph.recordCount,
      tips: graph.tips,
      tipCount: graph.tipCount,
      ambiguous: graph.ambiguous,
      forks: graph.forks,
      openConflicts: graph.openConflicts,
      history: graph.history.map((entry) => ({ stateId: entry.stateId, kind: entry.kind, createdAt: entry.createdAt })),
      // No phase/step enum exists anywhere in the records: the non-linearity is in the data
      // model, not only in this script.
      phaseFieldsPresent: graph.history.filter((entry) => 'phase' in entry || 'step' in entry).length,
    },
  }
  const path = await writeReport(join(auditRoot, 'compose'), 'compose-report.json', report)
  process.stdout.write(`${JSON.stringify({
    ok: fitting.length === 0,
    report: path,
    projectId,
    sequences,
    entriesDiffer: report.observations.entriesDiffer,
    permutationsTested: orders.length,
    orderingsThatExplainAllThree: fitting.length,
    stateTips: graph.tipCount,
  }, null, 2)}\n`)
  if (fitting.length !== 0) process.exitCode = 1
}

main().catch((error) => {
  process.stdout.write(`${JSON.stringify({ ok: false, error: error instanceof Error ? error.stack : String(error) }, null, 2)}\n`)
  process.exitCode = 1
})
