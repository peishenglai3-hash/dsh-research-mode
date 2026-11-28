#!/usr/bin/env node
// One session of the D4-05 handoff. Each phase runs in its own OS process, so "a different
// session" is a fact rather than a narrative: nothing is shared except the files on disk.
//
// A session reads only what the store contains — the tips, the graph, the record bodies —
// and continues from the tip it found. It never regenerates an earlier state, and the only
// way it can name a parent is to read its id back from disk.
//
//   node tools/w06/state/_session.mjs --phase session1 --workspace <dir> --project <id>
//   node tools/w06/state/_session.mjs --phase session2 --workspace <dir> --project <id>
//   node tools/w06/state/_session.mjs --phase branch    --workspace <dir> --project <id>
//   node tools/w06/state/_session.mjs --phase merge     --workspace <dir> --project <id>
//
// Writes one JSON observation to stdout.

import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

import {
  listDrafts, mergeStates, readStateGraph, recordState, recordsDir, saveDraft,
} from '../../../plugins/active/research-host/lib/state.js'

function args(argv) {
  const out = {}
  for (let index = 0; index < argv.length; index += 1) {
    if (!argv[index].startsWith('--')) continue
    out[argv[index].slice(2)] = argv[index + 1]
    index += 1
  }
  return out
}

const options = args(process.argv.slice(2))
const phase = options.phase
const workspace = options.workspace
const projectId = options.project

/** Read one record body straight off disk: state is plain, inspectable JSON. */
async function loadRecord(stateId) {
  return JSON.parse(await readFile(join(recordsDir(workspace, projectId), `${stateId}.json`), 'utf8'))
}

async function observe(label) {
  const graph = await readStateGraph(workspace, projectId, { includeHistory: true })
  return {
    session: label,
    tips: graph.tips,
    tipCount: graph.tipCount,
    ambiguous: graph.ambiguous,
    recordCount: graph.recordCount,
    forks: graph.forks,
    openConflicts: graph.openConflicts,
    historyIds: graph.history.map((entry) => entry.stateId),
  }
}

async function session1() {
  const graph = await readStateGraph(workspace, projectId)
  if (graph.recordCount !== 0) throw new Error('session1 expects a fresh project')
  const root = await recordState(workspace, projectId, {
    questions: [
      { id: 'q-main', text: '评价装置怎样生产可识别性？', status: 'open' },
      { id: 'q-sub', text: '哪些人是被排序出来的？', status: 'open' },
    ],
    constraints: [{ id: 'c-scope', text: '只讨论高校内部评价', kind: 'scope', source: 'human' }],
    decisionRefs: [{ id: 'd-frame', text: '先按「装置—可辨认」的框架推进', decidedBy: 'user (reported)' }],
    authoredBy: 'session 1 (reported)',
    notes: 'session 1: 立框架后暂停',
  })
  const draft = await saveDraft(workspace, projectId, {
    draftId: 'wip-1',
    note: '还没想清楚的一段，不该成为状态',
    body: { thought: '可识别性也许是被算法排序出来的残余，而不是被给予的' },
  })
  return {
    phase: 'session1',
    rootStateId: root.state.stateId,
    draftId: draft.draftId,
    draftEvidenceLayer: draft.evidenceLayer,
    observation: await observe('session1'),
    note: 'session 1 结束：只有一条记录 + 一个草稿',
  }
}

async function session2() {
  const before = await observe('session2-start')
  if (before.tipCount !== 1) throw new Error(`session2 expects one tip to continue from, found ${before.tipCount}`)
  const previous = await loadRecord(before.tips[0])
  const drafts = await listDrafts(workspace, projectId)

  // Continue, do not regenerate: same question ids carried forward, one added, and the
  // parent is the tip that session 1 left behind.
  const continued = await recordState(workspace, projectId, {
    parentStateIds: [previous.stateId],
    questions: [...previous.questions, { id: 'q-new', text: '排序的残余怎样被重新识别？', status: 'open' }],
    constraints: previous.constraints,
    unresolvedIssues: [{
      id: 'u-1',
      text: '「残余」这个说法还没有经验对应物',
      raisedAt: new Date().toISOString(),
      disposition: 'open',
    }],
    authoredBy: 'session 2 (reported)',
    notes: 'session 2: 从 session 1 的末端继续，不重生成',
  })
  const carried = continued.state.stateId !== previous.stateId
    && continued.state.parentStateIds.join(',') === previous.stateId

  // The user changes direction. The old主线 is parked, not deleted, and the decision says why.
  const turnedBody = {
    questions: [
      { id: 'q-main', text: '评价装置怎样生产可识别性？', status: 'parked' },
      { id: 'q-sub', text: '哪些人是被排序出来的？', status: 'open' },
      { id: 'q-new', text: '排序的残余怎样被重新识别？', status: 'open' },
      { id: 'q-main-v2', text: '谁有权要求被重新识别？', status: 'open' },
    ],
    constraints: previous.constraints,
    unresolvedIssues: [{
      id: 'u-1',
      text: '「残余」这个说法还没有经验对应物',
      raisedAt: new Date().toISOString(),
      disposition: 'open',
    }],
    decisionRefs: [
      { id: 'd-frame', text: '先按「装置—可辨认」的框架推进', decidedBy: 'user (reported)' },
      { id: 'd-turn', text: '用户改方向：从「怎样生产」转向「谁有权要求被重新识别」', decidedBy: 'user (reported)' },
    ],
  }
  const turned = await recordState(workspace, projectId, {
    parentStateIds: [continued.state.stateId],
    ...turnedBody,
    authoredBy: 'session 2 (reported)',
    notes: 'session 2: 用户中途改方向',
  })

  const handoff = await recordState(workspace, projectId, {
    parentStateIds: [turned.state.stateId],
    ...turnedBody,
    authoredBy: 'session 2 (reported)',
    notes: 'HANDOFF: 下个会话从这里开始；未解决项 u-1 仍在，主线问题已标记 parked',
  })
  return {
    phase: 'session2',
    before,
    readTip: previous.stateId,
    carriedForward: carried,
    sawDraftFromSession1: drafts.drafts.map((entry) => entry.draftId),
    continuedStateId: continued.state.stateId,
    turnedStateId: turned.state.stateId,
    handoffStateId: handoff.state.stateId,
    handoffParent: handoff.state.parentStateIds,
    observation: await observe('session2-end'),
    note: 'session 2 结束：交接记录写在末端，未解决项仍在',
  }
}

async function branch() {
  const before = await observe('branch-start')
  if (before.tipCount !== 1) throw new Error(`branch expects one tip, found ${before.tipCount}`)
  const handoff = await loadRecord(before.tips[0])
  // A *real* fork: the second line starts from the same parent as the handoff record, not
  // from the handoff record itself. Sharing a parent is what makes the next read see two tips.
  const branchPoint = handoff.parentStateIds[0]
  if (branchPoint === undefined) throw new Error('the handoff record has no parent to branch from')
  const forked = await recordState(workspace, projectId, {
    parentStateIds: [branchPoint],
    // Body copied from the record on disk, then changed where this line differs.
    questions: handoff.questions.map((question) => (
      question.id === 'q-main' ? { ...question, status: 'open' }
        : question.id === 'q-main-v2' ? { ...question, status: 'parked' }
          : question
    )),
    constraints: [...handoff.constraints, { id: 'c-time', text: '本轮只做概念澄清，不收数据', kind: 'scope', source: 'human' }],
    unresolvedIssues: handoff.unresolvedIssues,
    decisionRefs: [...handoff.decisionRefs, { id: 'd-branch-b', text: '另一条线：回到主线问题，先做概念澄清', decidedBy: 'user (reported)' }],
    authoredBy: 'branch session (reported)',
    notes: 'branch B: 与交接记录并列的另一条线',
  })
  return {
    phase: 'branch',
    branchPoint,
    branchStateId: forked.state.stateId,
    forkReported: forked.divergence,
    observation: await observe('branch-end'),
    note: 'fork 已发生：交接记录与 branch B 并列，两个末端同时合法',
  }
}

async function merge() {
  const before = await observe('merge-start')
  if (before.tipCount !== 2) throw new Error(`merge expects two tips, found ${before.tipCount}`)
  const records = await Promise.all(before.tips.map((stateId) => loadRecord(stateId)))
  const handoffSide = records.find((record) => (record.notes ?? '').startsWith('HANDOFF'))
  const branchSide = records.find((record) => (record.notes ?? '').startsWith('branch B'))
  if (handoffSide === undefined || branchSide === undefined) throw new Error('could not tell the two tips apart by their own notes')
  const merged = await mergeStates(workspace, projectId, {
    parentStateIds: [handoffSide.stateId, branchSide.stateId],
    // Every detected conflict is declared here. The substantive one — who may demand to be
    // re-recognised — is deliberately left OPEN, so the report shows a live conflict instead
    // of a tidy merge that pretends the disagreement was settled.
    resolutions: [
      { id: 'questions:q-main', disposition: 'resolved', kept: handoffSide.stateId, note: '主线仍按 parked 处理' },
      { id: 'constraints:c-time', disposition: 'resolved', kept: branchSide.stateId, note: '保留「只做概念澄清」的约束' },
      { id: 'decisionRefs:d-branch-b', disposition: 'resolved', kept: branchSide.stateId, note: '两条线的分叉本身就是决策，保留' },
      { id: 'questions:q-main-v2', disposition: 'open', note: '谁有权要求被重新识别：两边给的答案不同，留给下一轮' },
    ],
    authoredBy: 'merge session (reported)',
    notes: 'merge: 显式合并分叉，一个实质冲突保持 open',
  })
  const mergeTip = merged.state.stateId
  const backTo = before.historyIds[0]
  // Returning to an earlier state is a new record, not a deletion.
  const rollback = await recordState(workspace, projectId, {
    parentStateIds: [mergeTip],
    rollbackOf: backTo,
    authoredBy: 'merge session (reported)',
    notes: '回退到 session 1 的框架，保留全部历史',
  })
  const after = await observe('merge-end')
  const mergeFile = JSON.parse(await readFile(join(recordsDir(workspace, projectId), `${mergeTip}.json`), 'utf8'))
  return {
    phase: 'merge',
    parents: [handoffSide.stateId, branchSide.stateId],
    mergeStateId: mergeTip,
    mergeResult: merged.state.mergeResult,
    mergeOpenConflicts: mergeFile.merge.unresolvedConflicts.length,
    openConflictIds: mergeFile.merge.unresolvedConflicts.map((conflict) => conflict.id),
    rollbackStateId: rollback.state.stateId,
    rollbackOf: backTo,
    rollbackKind: rollback.state.kind,
    historyIntact: after.historyIds.length === before.historyIds.length + 2,
    observation: after,
    note: '显式合并（1 个冲突保持 open）+ 回退；历史只增不减',
  }
}

const phases = { session1, session2, branch, merge }
if (phases[phase] === undefined) throw new Error(`unknown phase: ${phase}`)
process.stdout.write(`${JSON.stringify(await phases[phase](), null, 2)}\n`)
