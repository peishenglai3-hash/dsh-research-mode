// D4-04 — minimal multi-parent Research State.
//
// These tests exist to falsify the claims this module makes, not to decorate them:
//   * the live frontier comes from the DAG, so a newer clock cannot win;
//   * a fork is two leaves, not an error and not a timestamp race;
//   * a merge names its real parents and never resolves a conflict on its own;
//   * a retry is reported as a retry (no phantom fork);
//   * a rollback appends and deletes nothing;
//   * drafts are outside the graph and outside the evidence layer.
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { createProject } from '../lib/store.js'
import {
  STATE_SCHEMA, deriveGraph, draftsDir, mergeStates, readStateGraph, recordState, recordsDir,
  discardDraft, listDrafts, loadDraft, saveDraft,
} from '../lib/state.js'
import { apply } from '../index.js'

async function freshProject() {
  const workspace = await mkdtemp(join(tmpdir(), 'research-state-'))
  const created = await createProject(workspace, { name: '可塑性', template: 'literature-review' })
  return { workspace, projectId: created.project.id }
}

/** A syntactically complete record, for the pure graph tests. */
function synthetic(stateId, parentStateIds, createdAt, extra = {}) {
  return {
    schema: STATE_SCHEMA,
    stateId,
    identity: 'content',
    contentHash: 'x'.repeat(64),
    projectId: 'p1',
    kind: 'state',
    parentStateIds,
    createdAt,
    authoredBy: 'test (reported)',
    idempotencyKey: null,
    rollbackOf: null,
    questions: [],
    constraints: [],
    artifactRefs: [],
    unresolvedIssues: [],
    decisionRefs: [],
    notes: null,
    mergeRequest: null,
    merge: null,
    ...extra,
  }
}

const id = (letter) => `s_${letter.repeat(32)}`

test('the live tip is the DAG leaf: a newer createdAt on an ancestor changes nothing', () => {
  const ancestor = synthetic(id('a'), [], '2099-12-31T00:00:00.000Z')
  const leaf = synthetic(id('b'), [ancestor.stateId], '1999-01-01T00:00:00.000Z')
  const graph = deriveGraph('p1', [ancestor, leaf])
  assert.deepEqual(graph.tips, [leaf.stateId])
  assert.equal(graph.tipCount, 1)
  assert.equal(graph.ambiguous, false)
  // The ancestor is still readable and still exists; it is simply not a tip.
  assert.deepEqual(graph.roots, [ancestor.stateId])
})

test('two roots with identical timestamps are both tips, ordered by id bytes and flagged ambiguous', () => {
  const c = synthetic(id('c'), [], '2026-01-01T00:00:00.000Z')
  const d = synthetic(id('d'), [], '2026-01-01T00:00:00.000Z')
  const graph = deriveGraph('p1', [d, c])
  assert.deepEqual(graph.tips, [c.stateId, d.stateId])
  assert.equal(graph.ambiguous, true)
  assert.match(graph.ordering, /presentation, not authority/)
  // Nothing in the output claims a winner, and no field is derived from a clock.
  assert.equal(Object.keys(graph).includes('head'), false)
})

test('a fork is two legal leaves, reported as a fork and not repaired', async () => {
  const { workspace, projectId } = await freshProject()
  try {
    const root = await recordState(workspace, projectId, { questions: [{ id: 'q1', text: 'why' }] })
    const left = await recordState(workspace, projectId, {
      parentStateIds: [root.state.stateId],
      questions: [{ id: 'q1', text: 'why' }, { id: 'q2', text: 'left branch' }],
    })
    const right = await recordState(workspace, projectId, {
      parentStateIds: [root.state.stateId],
      questions: [{ id: 'q1', text: 'why' }, { id: 'q2', text: 'right branch' }],
    })
    // The second child of the same parent is reported as a fork at write time.
    assert.equal(right.divergence.fork, true)
    assert.deepEqual(right.divergence.siblingStateIds, [left.state.stateId])
    assert.equal(left.divergence.fork, false)

    const graph = await readStateGraph(workspace, projectId)
    assert.deepEqual(graph.tips.sort(), [left.state.stateId, right.state.stateId].sort())
    assert.equal(graph.ambiguous, true)
    assert.equal(graph.forkCount, 1)
    assert.equal(graph.forks[0].parentId, root.state.stateId)
    assert.deepEqual(graph.forks[0].childIds.sort(), [left.state.stateId, right.state.stateId].sort())
    assert.equal(graph.forks[0].open, true)
    assert.equal(graph.forks[0].resolvedBy, null)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('a merge names its real parents and never resolves a conflict by itself', async () => {
  const { workspace, projectId } = await freshProject()
  try {
    const root = await recordState(workspace, projectId, { questions: [{ id: 'q1', text: 'why' }] })
    const left = await recordState(workspace, projectId, {
      parentStateIds: [root.state.stateId],
      questions: [{ id: 'q1', text: 'why' }, { id: 'q2', text: 'left only' }],
    })
    const right = await recordState(workspace, projectId, {
      parentStateIds: [root.state.stateId],
      // q2 is carried by both branches with the same text on purpose: the only conflict
      // here is q1, so the assertions below isolate conflict handling from union handling.
      questions: [{ id: 'q1', text: 'why, reworded on the right' }, { id: 'q2', text: 'left only' }],
    })
    const merged = await mergeStates(workspace, projectId, {
      parentStateIds: [right.state.stateId, left.state.stateId],
      notes: 'merge without a declared resolution',
    })
    assert.equal(merged.applied, true)
    // Real parents, both of them, normalized (deduped + sorted) in the record.
    assert.deepEqual(merged.state.parentStateIds, [left.state.stateId, right.state.stateId].sort())
    assert.equal(merged.state.kind, 'merge')
    assert.equal(merged.state.mergeResult, 'partial')

    const file = JSON.parse(await readFile(
      join(recordsDir(workspace, projectId), `${merged.state.stateId}.json`), 'utf8'))
    const conflict = file.merge.unresolvedConflicts.find((entry) => entry.id === 'questions:q1')
    assert.equal(conflict.disposition, 'undeclared')
    assert.deepEqual(conflict.values.map((entry) => entry.parentId).sort(), [left.state.stateId, right.state.stateId].sort())
    // The conflicted item is omitted from the merged body, not silently picked.
    assert.equal(file.questions.some((question) => question.id === 'q1'), false)
    // Non-conflicting items are unioned.
    assert.ok(file.questions.some((question) => question.id === 'q2'))
    assert.equal(file.merge.autoFilled.questions, 1)

    const graph = await readStateGraph(workspace, projectId)
    assert.deepEqual(graph.tips, [merged.state.stateId])
    assert.equal(graph.openConflicts.length, 1)
    assert.equal(graph.openConflicts[0].id, 'questions:q1')
    assert.equal(graph.forks[0].open, false)
    assert.equal(graph.forks[0].resolvedBy, merged.state.stateId)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('a declared resolution is applied, and a later live merge can close what an earlier one left open', async () => {
  const { workspace, projectId } = await freshProject()
  try {
    const root = await recordState(workspace, projectId, { questions: [{ id: 'q1', text: 'why' }] })
    const left = await recordState(workspace, projectId, {
      parentStateIds: [root.state.stateId],
      questions: [{ id: 'q1', text: 'why' }],
      constraints: [{ id: 'c1', text: 'scope: HUST only' }],
    })
    const right = await recordState(workspace, projectId, {
      parentStateIds: [root.state.stateId],
      questions: [{ id: 'q1', text: 'why does it hold' }],
      constraints: [{ id: 'c1', text: 'scope: HUST only' }],
    })
    const merged = await mergeStates(workspace, projectId, {
      parentStateIds: [left.state.stateId, right.state.stateId],
      resolutions: [{ id: 'questions:q1', disposition: 'resolved', kept: right.state.stateId, note: 'kept the sharper wording' }],
    })
    assert.equal(merged.state.mergeResult, 'complete')
    const file = JSON.parse(await readFile(
      join(recordsDir(workspace, projectId), `${merged.state.stateId}.json`), 'utf8'))
    assert.deepEqual(file.questions, [{ id: 'q1', text: 'why does it hold' }])
    assert.deepEqual(file.constraints, [{ id: 'c1', text: 'scope: HUST only' }])
    assert.equal(file.merge.conflicts[0].resolvedBy, right.state.stateId)

    // Now a conflict that is left open, then closed by a later merge that supplies the value.
    const third = await recordState(workspace, projectId, {
      parentStateIds: [merged.state.stateId],
      questions: [{ id: 'q1', text: 'why does it hold' }],
    })
    const fourth = await recordState(workspace, projectId, {
      parentStateIds: [third.state.stateId],
      questions: [{ id: 'q1', text: 'a third wording' }],
    })
    const reopened = await mergeStates(workspace, projectId, {
      parentStateIds: [third.state.stateId, fourth.state.stateId],
    })
    assert.equal(reopened.state.mergeResult, 'partial')
    const beforeClose = await readStateGraph(workspace, projectId)
    assert.equal(beforeClose.openConflicts.some((entry) => entry.id === 'questions:q1'), true)

    // `reopened` omitted the conflicted q1, so it carries no q1 while `fourth` does: that is
    // a fresh 'removed' conflict on the same id, closed here by supplying the value.
    const closing = await mergeStates(workspace, projectId, {
      parentStateIds: [reopened.state.stateId, fourth.state.stateId],
      resolutions: [{ id: 'questions:q1', disposition: 'resolved', merged: { id: 'q1', text: 'settled wording' } }],
    })
    assert.equal(closing.applied, true)
    const afterClose = await readStateGraph(workspace, projectId)
    assert.deepEqual(afterClose.openConflicts, [])
    const closingFile = JSON.parse(await readFile(
      join(recordsDir(workspace, projectId), `${closing.state.stateId}.json`), 'utf8'))
    assert.deepEqual(closingFile.questions.filter((question) => question.id === 'q1'), [{ id: 'q1', text: 'settled wording' }])
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('a resolution that names no real conflict, or keeps a non-parent, is refused', async () => {
  const { workspace, projectId } = await freshProject()
  try {
    const root = await recordState(workspace, projectId, { questions: [{ id: 'q1', text: 'a' }] })
    const left = await recordState(workspace, projectId, { parentStateIds: [root.state.stateId], questions: [{ id: 'q1', text: 'a' }] })
    const right = await recordState(workspace, projectId, { parentStateIds: [root.state.stateId], questions: [{ id: 'q1', text: 'b' }] })
    await assert.rejects(
      () => mergeStates(workspace, projectId, {
        parentStateIds: [left.state.stateId, right.state.stateId],
        resolutions: [{ id: 'questions:q9', disposition: 'resolved', kept: left.state.stateId }],
      }),
      /neither exists between these parents nor is open/,
    )
    await assert.rejects(
      () => mergeStates(workspace, projectId, {
        parentStateIds: [left.state.stateId, right.state.stateId],
        resolutions: [{ id: 'questions:q1', disposition: 'resolved', kept: id('f') }],
      }),
      /is not one of the merge parents/,
    )
    await assert.rejects(
      () => mergeStates(workspace, projectId, { parentStateIds: [left.state.stateId] }),
      /at least two parents/,
    )
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('the same request twice is a retry, not a fork (content address and idempotency key)', async () => {
  const { workspace, projectId } = await freshProject()
  try {
    const body = { questions: [{ id: 'q1', text: 'why' }], authoredBy: 'person (reported)' }
    const first = await recordState(workspace, projectId, body)
    const again = await recordState(workspace, projectId, { ...body, notes: 'a second submission' })
    assert.equal(first.applied, true)
    assert.equal(again.applied, false)
    assert.equal(again.retry, true)
    assert.equal(again.retryKind, 'content-identical')
    assert.equal(again.state.stateId, first.state.stateId)
    assert.deepEqual(again.discarded, [])
    assert.equal(again.graph.tipCount, 1)
    assert.equal((await readdir(recordsDir(workspace, projectId))).filter((name) => name.endsWith('.json')).length, 1)

    // Same key, different content: still one record, and the response says the request was not applied.
    const keyed = await recordState(workspace, projectId, {
      parentStateIds: [first.state.stateId], questions: [{ id: 'q1', text: 'v1' }], idempotencyKey: 'req-42',
    })
    const retried = await recordState(workspace, projectId, {
      parentStateIds: [first.state.stateId], questions: [{ id: 'q1', text: 'v2' }], idempotencyKey: 'req-42',
    })
    assert.equal(keyed.applied, true)
    assert.equal(retried.retry, true)
    assert.equal(retried.retryKind, 'idempotency-key')
    assert.equal(retried.contentMismatch, true)
    assert.deepEqual(retried.discarded, ['questions'])
    assert.equal(retried.state.stateId, keyed.state.stateId)
    assert.equal(retried.graph.tipCount, 1)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('a rollback appends a record, inherits the old body and deletes nothing', async () => {
  const { workspace, projectId } = await freshProject()
  try {
    const root = await recordState(workspace, projectId, {
      questions: [{ id: 'q1', text: 'original question' }],
      constraints: [{ id: 'c1', text: 'scope: one school' }],
      decisionRefs: [{ id: 'd1', text: 'first framing', decidedBy: 'person' }],
    })
    const child = await recordState(workspace, projectId, {
      parentStateIds: [root.state.stateId],
      questions: [{ id: 'q1', text: 'narrowed question' }],
      constraints: [{ id: 'c1', text: 'scope: one class' }],
    })
    const rollback = await recordState(workspace, projectId, {
      parentStateIds: [child.state.stateId],
      rollbackOf: root.state.stateId,
    })
    assert.equal(rollback.applied, true)
    assert.equal(rollback.state.kind, 'rollback')
    assert.equal(rollback.state.rollbackOf, root.state.stateId)
    assert.deepEqual(rollback.state.parentStateIds, [child.state.stateId])

    const file = JSON.parse(await readFile(
      join(recordsDir(workspace, projectId), `${rollback.state.stateId}.json`), 'utf8'))
    // Omitted sections were inherited from the restored state, and the record says which.
    assert.deepEqual(file.questions, [{ id: 'q1', text: 'original question' }])
    assert.deepEqual(file.constraints, [{ id: 'c1', text: 'scope: one school' }])
    assert.deepEqual(file.inheritedFrom, { stateId: root.state.stateId, sections: ['questions', 'constraints', 'artifactRefs', 'unresolvedIssues', 'decisionRefs'] })

    const graph = await readStateGraph(workspace, projectId, { includeHistory: true })
    assert.deepEqual(graph.tips, [rollback.state.stateId])
    // History is intact: 3 records, the two earlier ones still readable.
    assert.equal(graph.recordCount, 3)
    assert.deepEqual(graph.history.map((entry) => entry.stateId),
      [root.state.stateId, child.state.stateId, rollback.state.stateId])
    assert.equal((await readdir(recordsDir(workspace, projectId))).filter((name) => name.endsWith('.json')).length, 3)

    // A rollback must start from a live tip, and must not be used to invent a parent.
    await assert.rejects(
      () => recordState(workspace, projectId, { parentStateIds: [root.state.stateId], rollbackOf: child.state.stateId }),
      /must start from a current tip/,
    )
    await assert.rejects(
      () => recordState(workspace, projectId, { rollbackOf: root.state.stateId }),
      /exactly one parent/,
    )
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('multi-parent input to the single-parent tool is refused with a pointer to the merge tool', async () => {
  const { workspace, projectId } = await freshProject()
  try {
    const root = await recordState(workspace, projectId, { questions: [{ id: 'q1', text: 'why' }] })
    const left = await recordState(workspace, projectId, { parentStateIds: [root.state.stateId], questions: [{ id: 'q1', text: 'left' }] })
    const right = await recordState(workspace, projectId, { parentStateIds: [root.state.stateId], questions: [{ id: 'q1', text: 'right' }] })
    await assert.rejects(
      () => recordState(workspace, projectId, { parentStateIds: [left.state.stateId, right.state.stateId] }),
      /must go through research_state_merge/,
    )
    await assert.rejects(
      () => recordState(workspace, projectId, { parentStateIds: [id('f')] }),
      /parent does not exist in this project/,
    )
    // Duplicate parents are normalized rather than turned into a second edge.
    const deduped = await mergeStates(workspace, projectId, { parentStateIds: [left.state.stateId, right.state.stateId, left.state.stateId] })
    assert.deepEqual(deduped.state.parentStateIds, [left.state.stateId, right.state.stateId].sort())
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('drafts are mutable, outside the graph and marked as not evidence', async () => {
  const { workspace, projectId } = await freshProject()
  try {
    const root = await recordState(workspace, projectId, { questions: [{ id: 'q1', text: 'why' }] })
    const first = await saveDraft(workspace, projectId, { draftId: 'wip', body: { questions: [{ id: 'q1', text: 'half-formed' }] } })
    assert.equal(first.evidenceLayer, false)
    const second = await saveDraft(workspace, projectId, { draftId: 'wip', body: { questions: [{ id: 'q1', text: 'revised' }] } })
    assert.notEqual(second.revision, first.revision)
    assert.equal((await listDrafts(workspace, projectId)).drafts.length, 1)
    assert.equal((await loadDraft(workspace, projectId, 'wip')).draft.body.questions[0].text, 'revised')
    // The graph did not move: a draft is not a state and does not become a tip.
    const graph = await readStateGraph(workspace, projectId)
    assert.deepEqual(graph.tips, [root.state.stateId])
    assert.equal(graph.recordCount, 1)
    assert.ok(draftsDir(workspace, projectId).includes('drafts'))
    assert.equal(draftsDir(workspace, projectId).includes('records'), false)
    assert.equal((await discardDraft(workspace, projectId, 'wip')).discarded, true)
    assert.deepEqual((await listDrafts(workspace, projectId)).drafts, [])
    // A bad draft id cannot escape the drafts directory.
    await assert.rejects(() => saveDraft(workspace, projectId, { draftId: '../records/x', body: {} }), /not a draft id/)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('a tampered record is reported, not repaired and not silently dropped', async () => {
  const { workspace, projectId } = await freshProject()
  try {
    const root = await recordState(workspace, projectId, { questions: [{ id: 'q1', text: 'why' }] })
    const path = join(recordsDir(workspace, projectId), `${root.state.stateId}.json`)
    const record = JSON.parse(await readFile(path, 'utf8'))
    record.questions[0].text = 'edited on disk'
    await writeFile(path, `${JSON.stringify(record, null, 2)}\n`)
    const graph = await readStateGraph(workspace, projectId)
    // Two independent checks fire on an edit that changes the body: the content hash and the
    // content-derived id. Both are reported; neither is repaired.
    assert.equal(graph.integrityProblems.length, 2)
    assert.ok(graph.integrityProblems.some((problem) => /contentHash does not match/.test(problem.problem)))
    assert.ok(graph.integrityProblems.some((problem) => /stateId does not match/.test(problem.problem)))
    // The record is still readable and still a tip: hiding it would be a silent deletion.
    assert.deepEqual(graph.tips, [root.state.stateId])
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('the four tools run end to end through index.js with the plain-filesystem backend', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'research-state-tools-'))
  const projectCwd = join(workspace, '.research', 'projects', 'phase1')
  const registered = []
  const ctx = {
    get(name) {
      if (name === 'workingDirectory') return { ensure: async () => projectCwd }
      return undefined
    },
    effect(fn) { return fn() },
    tools: { register(definition) { registered.push(definition); return () => {} } },
    logger: { warn() {} },
  }
  try {
    apply(ctx)
    const byName = Object.fromEntries(registered.map((tool) => [tool.name, tool]))
    const exec = { agent: {}, signal: AbortSignal.timeout(20_000) }
    const created = JSON.parse(await byName.research_project_create.execute({ name: '工具链' }, exec))
    const projectId = created.project.id

    const root = JSON.parse(await byName.research_state_record.execute({
      projectId,
      questions: [{ id: 'q1', text: 'why' }],
      authoredBy: 'person (reported)',
    }, exec))
    assert.equal(root.applied, true)

    const left = JSON.parse(await byName.research_state_record.execute({
      projectId, parentStateIds: [root.state.stateId], questions: [{ id: 'q1', text: 'why' }, { id: 'q2', text: 'left' }],
    }, exec))
    const right = JSON.parse(await byName.research_state_record.execute({
      projectId, parentStateIds: [root.state.stateId], questions: [{ id: 'q1', text: 'why, sharper' }],
    }, exec))

    const tips = JSON.parse(await byName.research_state_tips.execute({ projectId, includeHistory: true }, exec))
    assert.equal(tips.tipCount, 2)
    assert.equal(tips.ambiguous, true)
    assert.equal(tips.history.length, 3)
    assert.equal(tips.schema, STATE_SCHEMA)
    assert.equal(tips.frozen, false)

    const merged = JSON.parse(await byName.research_state_merge.execute({
      projectId,
      parentStateIds: [left.state.stateId, right.state.stateId],
      resolutions: [{ id: 'questions:q1', disposition: 'resolved', kept: right.state.stateId }],
    }, exec))
    assert.equal(merged.state.kind, 'merge')

    const afterMerge = JSON.parse(await byName.research_state_tips.execute({ projectId }, exec))
    assert.equal(afterMerge.tipCount, 1)
    assert.equal(afterMerge.ambiguous, false)
    // q1 was resolved explicitly; q2 exists on one branch only, so it stays an undeclared
    // conflict and is reported instead of being assumed settled.
    assert.equal(afterMerge.openConflicts.length, 1)
    assert.equal(afterMerge.openConflicts[0].id, 'questions:q2')
    assert.equal(afterMerge.openConflicts[0].disposition, 'undeclared')

    const draft = JSON.parse(await byName.research_state_draft.execute({
      projectId, op: 'save', draftId: 'wip', body: { questions: [{ id: 'q9', text: 'scratch' }] },
    }, exec))
    assert.equal(draft.evidenceLayer, false)
    const drafts = JSON.parse(await byName.research_state_draft.execute({ projectId, op: 'list' }, exec))
    assert.equal(drafts.drafts.length, 1)
    const drafted = JSON.parse(await byName.research_state_draft.execute({ projectId, op: 'load', draftId: 'wip' }, exec))
    assert.equal(drafted.draft.body.questions[0].id, 'q9')
    const dropped = JSON.parse(await byName.research_state_draft.execute({ projectId, op: 'discard', draftId: 'wip' }, exec))
    assert.equal(dropped.discarded, true)
    await assert.rejects(
      () => byName.research_state_draft.execute({ projectId, op: 'nope' }, exec),
      /unknown draft op/,
    )
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})
