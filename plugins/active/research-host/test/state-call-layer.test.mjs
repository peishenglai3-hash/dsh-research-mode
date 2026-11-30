// W07 D4-④ — the state repairs: a conflict is refused at the call layer, a frontier never
// consults a clock, and a user stop stops expansion.
//
// W06 reported `contentMismatch: true` and still handed the caller the winner's body. These tests
// exist because a report nobody is forced to read is not a guard: the tool call must fail.
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { createProject } from '../lib/store.js'
import {
  IDEMPOTENCY_CONFLICT, STOPPED, assertNoSilentReuse, mergeStates, readStateGraph, recordState, recordsDir,
} from '../lib/state.js'
import { saveIntent, recordControl } from '../lib/intent.js'
import { apply } from '../index.js'

async function freshProject() {
  const workspace = await mkdtemp(join(tmpdir(), 'research-state-layer-'))
  const created = await createProject(workspace, { name: '冲突', template: 'literature-review' })
  return { workspace, projectId: created.project.id }
}

async function toolHarness() {
  const workspace = await mkdtemp(join(tmpdir(), 'research-state-tools-'))
  const projectCwd = join(workspace, '.research', 'projects', 'p1')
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
  apply(ctx)
  const byName = Object.fromEntries(registered.map((tool) => [tool.name, tool]))
  const exec = { agent: {}, signal: AbortSignal.timeout(20_000) }
  const created = JSON.parse(await byName.research_project_create.execute({ name: '冲突工具' }, exec))
  return { workspace, byName, exec, projectId: created.project.id }
}

test('a same-key-different-body write is refused by the tool, not returned as a body to adopt', async () => {
  const { workspace, byName, exec, projectId } = await toolHarness()
  try {
    const first = JSON.parse(await byName.research_state_record.execute({
      projectId, questions: [{ id: 'q1', text: 'v1' }], idempotencyKey: 'req-42',
    }, exec))
    assert.equal(first.applied, true)

    // Same key, same body: still a clean retry, because there is no conflict to report.
    const retry = JSON.parse(await byName.research_state_record.execute({
      projectId, questions: [{ id: 'q1', text: 'v1' }], idempotencyKey: 'req-42',
    }, exec))
    assert.equal(retry.retry, true)
    assert.equal(retry.contentMismatch, false)
    assert.deepEqual(retry.discarded, [])

    // Same key, different body: this is where W06 returned the winner and called it a report.
    await assert.rejects(
      () => byName.research_state_record.execute({
        projectId, questions: [{ id: 'q1', text: 'v2' }], idempotencyKey: 'req-42',
      }, exec),
      (error) => {
        assert.equal(error.code, IDEMPOTENCY_CONFLICT)
        assert.match(error.message, /already names a different body/)
        assert.match(error.message, /not applied: questions/)
        assert.match(error.message, /use a new idempotencyKey/)
        return true
      },
    )
    // Nothing was appended by the refusal.
    assert.equal((await readdir(recordsDir(workspace, projectId))).filter((name) => name.endsWith('.json')).length, 1)

    // A genuinely new request with a new key lands normally.
    const third = JSON.parse(await byName.research_state_record.execute({
      projectId, parentStateIds: [first.state.stateId], questions: [{ id: 'q1', text: 'v2' }], idempotencyKey: 'req-43',
    }, exec))
    assert.equal(third.applied, true)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('the library still reports the mismatch, and the guard is a separate, callable step', async () => {
  const { workspace, projectId } = await freshProject()
  try {
    const first = await recordState(workspace, projectId, { questions: [{ id: 'q1', text: 'a' }], idempotencyKey: 'k1' })
    const again = await recordState(workspace, projectId, { questions: [{ id: 'q1', text: 'b' }], idempotencyKey: 'k1' })
    // The report is what a direct library caller gets, so the diagnosis is not lost.
    assert.equal(again.contentMismatch, true)
    assert.deepEqual(again.discarded, ['questions'])
    // The guard turns it into a refusal, and only for the conflicting case.
    assert.throws(() => assertNoSilentReuse(again), /already names a different body/)
    assert.doesNotThrow(() => assertNoSilentReuse({ retry: true, contentMismatch: false, discarded: [] }))
    assert.doesNotThrow(() => assertNoSilentReuse({ applied: true }))
    assert.equal(first.applied, true)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('a merge with the same key and a different request is refused too', async () => {
  const { workspace, byName, exec, projectId } = await toolHarness()
  try {
    const root = JSON.parse(await byName.research_state_record.execute({
      projectId, questions: [{ id: 'q1', text: 'root' }],
    }, exec))
    const left = JSON.parse(await byName.research_state_record.execute({
      projectId, parentStateIds: [root.state.stateId], questions: [{ id: 'q1', text: 'left' }],
    }, exec))
    const right = JSON.parse(await byName.research_state_record.execute({
      projectId, parentStateIds: [root.state.stateId], questions: [{ id: 'q1', text: 'right' }],
    }, exec))
    const merged = JSON.parse(await byName.research_state_merge.execute({
      projectId,
      parentStateIds: [left.state.stateId, right.state.stateId],
      idempotencyKey: 'm-1',
    }, exec))
    assert.equal(merged.applied, true)
    await assert.rejects(
      () => byName.research_state_merge.execute({
        projectId,
        parentStateIds: [left.state.stateId, right.state.stateId],
        resolutions: [{ id: 'questions:q1', disposition: 'resolved', kept: right.state.stateId }],
        idempotencyKey: 'm-1',
      }, exec),
      (error) => {
        assert.equal(error.code, IDEMPOTENCY_CONFLICT)
        return true
      },
    )
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('multiple tips stay legal and no clock decides which one is current', async () => {
  const { workspace, byName, exec, projectId } = await toolHarness()
  try {
    // A deliberately inverted clock: the ancestor is dated far in the future.
    const root = JSON.parse(await byName.research_state_record.execute({
      projectId, questions: [{ id: 'q1', text: 'root' }], createdAt: '2099-12-31T23:59:59.000Z',
    }, exec))
    const left = JSON.parse(await byName.research_state_record.execute({
      projectId, parentStateIds: [root.state.stateId], questions: [{ id: 'q1', text: 'left' }],
      createdAt: '1999-01-01T00:00:00.000Z',
    }, exec))
    const right = JSON.parse(await byName.research_state_record.execute({
      projectId, parentStateIds: [root.state.stateId], questions: [{ id: 'q1', text: 'right' }],
      createdAt: '1999-01-01T00:00:00.000Z',
    }, exec))
    const tips = JSON.parse(await byName.research_state_tips.execute({ projectId }, exec))
    assert.deepEqual([...tips.tips].sort(), [left.state.stateId, right.state.stateId].sort())
    assert.equal(tips.tipCount, 2)
    assert.equal(tips.ambiguous, true)
    // Nothing in the payload names a winner, and the ordering is stated to be presentation.
    assert.equal(Object.hasOwn(tips, 'head'), false)
    assert.match(tips.ordering, /presentation, not authority/)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('a stop blocks state writes at the tool layer, and a resume releases them', async () => {
  const { workspace, byName, exec, projectId } = await toolHarness()
  try {
    const root = JSON.parse(await byName.research_state_record.execute({
      projectId, questions: [{ id: 'q1', text: 'root' }],
    }, exec))
    await byName.research_intent.execute({ projectId, op: 'save', text: '目的是把这件事做完', reason: 'handoff' }, exec)
    await byName.research_intent.execute({ projectId, op: 'stop', text: '先停一下' }, exec)

    await assert.rejects(
      () => byName.research_state_record.execute({
        projectId, parentStateIds: [root.state.stateId], questions: [{ id: 'q2', text: 'more' }],
      }, exec),
      (error) => {
        assert.equal(error.code, STOPPED)
        assert.match(error.message, /would expand a stopped task/)
        return true
      },
    )
    // Reading is not expansion.
    const stillReadable = JSON.parse(await byName.research_state_tips.execute({ projectId }, exec))
    assert.equal(stillReadable.recordCount, 1)

    await byName.research_intent.execute({ projectId, op: 'resume' }, exec)
    const allowed = JSON.parse(await byName.research_state_record.execute({
      projectId, parentStateIds: [root.state.stateId], questions: [{ id: 'q2', text: 'more' }],
    }, exec))
    assert.equal(allowed.applied, true)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('a stop recorded outside the tools is still honoured by the library', async () => {
  const { workspace, projectId } = await freshProject()
  try {
    await saveIntent(workspace, projectId, { text: '目的是 X', reason: 'handoff' })
    const root = await recordState(workspace, projectId, { questions: [{ id: 'q1', text: 'a' }] })
    const left = await recordState(workspace, projectId, { parentStateIds: [root.state.stateId], questions: [{ id: 'q1', text: 'l' }] })
    const right = await recordState(workspace, projectId, { parentStateIds: [root.state.stateId], questions: [{ id: 'q1', text: 'r' }] })
    await recordControl(workspace, projectId, { kind: 'stop' })
    await assert.rejects(
      () => mergeStates(workspace, projectId, { parentStateIds: [left.state.stateId, right.state.stateId] }),
      /would expand a stopped task/,
    )
    const graph = await readStateGraph(workspace, projectId)
    assert.equal(graph.recordCount, 3)
    assert.equal(graph.tipCount, 2)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})
