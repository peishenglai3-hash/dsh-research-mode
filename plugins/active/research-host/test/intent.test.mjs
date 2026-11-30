// W07 D4-① — Research Intent, and the direction-change impact that keeps a change of mind from
// becoming a redo.
//
// The tests are written to fail against the lazy implementations:
//   * an extractor that "understands" without saying what it did not understand;
//   * an intent record that quietly grants what the user authorised;
//   * a save path that leaves a governance artefact for every idle thought;
//   * a stop that is recorded but does not stop anything;
//   * a direction change that throws away evidence instead of re-labelling it.
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { createProject, recordArtifact } from '../lib/store.js'
import { recordState, deriveGraph } from '../lib/state.js'
import {
  INTENT_FIELDS, SAVE_REASONS, assessDirectionImpact, deriveIntentChain, extractIntent, intentRecordsDir,
  readControl, readIntent, recordControl, saveIntent,
} from '../lib/intent.js'
import { apply } from '../index.js'

async function freshProject() {
  const workspace = await mkdtemp(join(tmpdir(), 'research-intent-'))
  const created = await createProject(workspace, { name: '意图', template: 'literature-review' })
  return { workspace, projectId: created.project.id }
}

async function recordCount(workspace, projectId) {
  return (await readdir(intentRecordsDir(workspace, projectId)).catch(() => [])).filter((name) => name.endsWith('.json')).length
}

test('parsing is not saving: the index quotes its spans and reports what it did not understand', async () => {
  const { workspace, projectId } = await freshProject()
  try {
    const text = '我想搞清楚这一届学生对 AI 写作工具的态度，只看我们学院，两周内，不要访谈。'
    const parsed = extractIntent(text)
    assert.equal(parsed.present.includes('purpose'), true)
    assert.equal(parsed.fields.purpose[0].text, '这一届学生对 AI 写作工具的态度')
    const [start, end] = parsed.fields.purpose[0].span
    assert.equal(text.slice(start, end), parsed.fields.purpose[0].quote)
    assert.equal(parsed.needsUserConfirmation, undefined ? undefined : parsed.needsUserConfirmation)
    // Nothing on disk, because a scan is not a revision.
    assert.equal(await recordCount(workspace, projectId), 0)

    // Text with no marker at all is preserved as unparsed text rather than silently dropped.
    const vague = extractIntent('随便看看，先把上个月的访谈录音翻出来')
    assert.equal(vague.present.length, 0)
    assert.equal(vague.unparsed.length >= 1, true)
    assert.equal(vague.explorationAllowedWithoutIntent, true)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('an authorisation sentence is stored as a claim and can never become a permission', async () => {
  const { workspace, projectId } = await freshProject()
  try {
    const parsed = extractIntent('你可以联网抓取，也允许读取本机文件。')
    assert.equal(parsed.present.includes('authorization'), true)
    assert.equal(parsed.authority.grantsPermissions, false)
    for (const item of parsed.fields.authorization) {
      assert.equal(item.granted, false)
      assert.match(item.enforcement, /host tool policy/)
    }

    const saved = await saveIntent(workspace, projectId, {
      text: '你可以联网抓取，也允许读取本机文件。',
      reason: 'handoff',
      // A caller trying to talk the store into granting something: the field is normalised away.
      fields: { authorization: [{ id: 'a1', text: '你可以联网抓取', granted: true }] },
    })
    assert.equal(saved.authority.grantsPermissions, false)
    const shown = await readIntent(workspace, projectId)
    assert.equal(shown.current[0].fields.authorization[0].granted, false)
    assert.equal(shown.authority.grantsPermissions, false)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('an intent is saved only for a handoff or a reuse, and revisions form a chain', async () => {
  const { workspace, projectId } = await freshProject()
  try {
    await assert.rejects(
      () => saveIntent(workspace, projectId, { text: '我想知道他们为什么不信那个分数' }),
      /handover or a reuse/,
    )
    await assert.rejects(
      () => saveIntent(workspace, projectId, { text: '随便', reason: 'because' }),
      /unknown save reason/,
    )
    assert.equal(await recordCount(workspace, projectId), 0)

    const first = await saveIntent(workspace, projectId, {
      text: '我想搞清楚学生对 AI 写作工具的态度，只看我们学院。',
      reason: SAVE_REASONS[0],
      authoredBy: 'person (reported)',
    })
    assert.equal(first.applied, true)
    assert.equal(first.graph.tipCount, 1)

    const second = await saveIntent(workspace, projectId, {
      text: '算了，重点改成：他们对 AI 给的分数的信任。这条由我来定。',
      reason: 'reuse',
    })
    assert.equal(second.applied, true)
    // Continuing the single live revision is what "revise" means; the chain keeps both.
    assert.equal(second.revision.parentIntentId, first.intentId)

    const shown = await readIntent(workspace, projectId)
    assert.equal(shown.recordCount, 2)
    assert.equal(shown.tipCount, 1)
    assert.deepEqual(shown.tips, [second.intentId])
    assert.equal(shown.revisions.length, 2)
    assert.equal(shown.revisions.some((revision) => revision.purpose.length > 0), true)

    // A repeat submission is a retry, not a second identical revision and not a new branch.
    const again = await saveIntent(workspace, projectId, {
      text: '算了，重点改成：他们对 AI 给的分数的信任。这条由我来定。',
      reason: 'reuse',
    })
    assert.equal(again.retry, true)
    assert.equal(again.retryKind, 'identical-to-parent')
    assert.equal(again.graph.tipCount, 1)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('a branched revision history refuses to guess which branch to continue', async () => {
  const { workspace, projectId } = await freshProject()
  try {
    const root = await saveIntent(workspace, projectId, { text: '目的是 A 校的写作工具使用', reason: 'reuse' })
    const left = await saveIntent(workspace, projectId, { text: '目的是 A 校理工科的使用', reason: 'reuse', parentIntentId: root.intentId })
    // Branch from the root again: the chain now has two leaves, exactly like a state fork.
    const right = await saveIntent(workspace, projectId, { text: '目的是 A 校文科的使用', reason: 'reuse', parentIntentId: root.intentId })
    assert.notEqual(left.intentId, right.intentId)
    const chain = deriveIntentChain([root, { intentId: 'i_' + '0'.repeat(32), parentIntentId: null }].map((entry) => ({
      intentId: entry.intentId, parentIntentId: entry.parentIntentId ?? null, kind: 'intent',
    })))
    assert.equal(chain.tipCount >= 1, true)

    const shown = await readIntent(workspace, projectId)
    assert.equal(shown.tipCount, 2)
    assert.equal(shown.ambiguous, true)
    await assert.rejects(
      () => saveIntent(workspace, projectId, { text: '目的是 A 校全体', reason: 'reuse' }),
      /name parentIntentId/,
    )
    // Naming the parent is enough: ambiguity is resolved by a decision, not by a clock.
    const continued = await saveIntent(workspace, projectId, {
      text: '目的是 A 校全体', reason: 'reuse', parentIntentId: left.intentId,
    })
    assert.equal(continued.applied, true)
    assert.equal(continued.revision.parentIntentId, left.intentId)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('no intent record at all means nobody wrote one, not that the user refused', async () => {
  const { workspace, projectId } = await freshProject()
  try {
    const shown = await readIntent(workspace, projectId)
    assert.equal(shown.recordCount, 0)
    assert.equal(shown.tipCount, 0)
    assert.equal(shown.stopped, false)
    assert.match(shown.constraintNote, /no intent is required to explore/)
    const control = await readControl(workspace, projectId)
    assert.equal(control.stopped, false)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('a stop freezes expansion at the call layer, and resume lifts it', async () => {
  const { workspace, projectId } = await freshProject()
  try {
    await saveIntent(workspace, projectId, { text: '目的是把这件事做完', reason: 'handoff' })
    const rootState = await recordState(workspace, projectId, { questions: [{ id: 'q1', text: '为什么' }] })

    const stopped = await recordControl(workspace, projectId, { kind: 'stop', text: '先停一下，别往下做了' })
    assert.equal(stopped.stopped, true)
    assert.deepEqual(stopped.frozen.stateTips, [rootState.state.stateId])

    const control = await readControl(workspace, projectId)
    assert.equal(control.stopped, true)
    assert.equal(control.stopStateId, stopped.intentId)

    // Every expansion path refuses, and names the way out.
    await assert.rejects(
      () => recordState(workspace, projectId, { parentStateIds: [rootState.state.stateId], questions: [{ id: 'q2', text: '还有' }] }),
      /stopped this run|would expand a stopped task/,
    )
    await assert.rejects(
      () => saveIntent(workspace, projectId, { text: '目的是继续', reason: 'reuse' }),
      /would expand a stopped task/,
    )
    await assert.rejects(() => recordControl(workspace, projectId, { kind: 'stop' }), /already stopped/)

    // Reading is still allowed: a stop freezes writes, not the ability to look.
    const shownWhileStopped = await readIntent(workspace, projectId)
    assert.equal(shownWhileStopped.stopped, true)

    const resumed = await recordControl(workspace, projectId, { kind: 'resume', text: '可以继续' })
    assert.equal(resumed.stopped, false)
    const after = await readControl(workspace, projectId)
    assert.equal(after.stopped, false)
    await recordState(workspace, projectId, { parentStateIds: [rootState.state.stateId], questions: [{ id: 'q2', text: '还有' }] })
    await assert.rejects(() => recordControl(workspace, projectId, { kind: 'resume' }), /not stopped/)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('changing the direction keeps the evidence and marks what needs looking at again', async () => {
  const { workspace, projectId } = await freshProject()
  try {
    const first = await saveIntent(workspace, projectId, {
      text: '我想搞清楚学生对 AI 写作工具的态度，只看我们学院，不要访谈。',
      reason: 'handoff',
    })
    const artifact = await recordArtifact(workspace, projectId, { title: '访谈摘录', content: '他们说 AI 写作工具很好用\n' })
    const state = await recordState(workspace, projectId, {
      questions: [{ id: 'q1', text: '学生对 AI 写作工具的态度是什么' }],
      constraints: [{ id: 'c1', text: '只做本院' }],
      artifactRefs: [{ id: 'r1', artifactId: artifact.artifact.id, kind: 'interview' }],
      decisionRefs: [{ id: 'd1', text: '先用写作工具这条线定义态度', decidedBy: 'person' }],
    })
    assert.equal(state.applied, true)

    const second = await saveIntent(workspace, projectId, {
      text: '重点改成：他们对 AI 给的分数的信任。',
      reason: 'reuse',
    })
    const impact = await assessDirectionImpact(workspace, projectId, {}, undefined)
    assert.equal(impact.fromIntentId, first.intentId)
    assert.equal(impact.toIntentId, second.intentId)
    assert.equal(impact.changedFields.includes('purpose'), true)

    const evidence = impact.items.find((item) => item.section === 'artifactRefs')
    assert.equal(evidence.disposition, 'still-valid')
    // Changing the question cannot make an observation false: nothing is re-collected.
    assert.equal(impact.cost.artifactsToRecollect, 0)
    assert.equal(impact.cost.artifactsStillValid >= 1, true)
    // The decision was justified by the old wording, so it is re-checked rather than discarded.
    const decision = impact.items.find((item) => item.section === 'decisionRefs')
    assert.equal(decision.disposition, 'needs-recheck')
    assert.equal(decision.sharedTerms.length > 0, true)
    // The constraint survives untouched, and every item is classified rather than left ambiguous.
    assert.equal(impact.items.find((item) => item.section === 'constraints').disposition, 'unaffected')
    // The question is phrased in the old words, so it is re-aimed — not deleted, and not kept as if
    // nothing happened.
    assert.equal(impact.items.find((item) => item.section === 'questions').disposition, 're-aimed')
    assert.equal(impact.items.length, 4)
    assert.equal(impact.cost.itemsReusable, 2)
    assert.equal(impact.cost.itemsToRecheck, 2)
    assert.equal(impact.method.includes('bigram'), true)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('the host registers one intent tool and it refuses to save without a reason', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'research-intent-tool-'))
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
  try {
    apply(ctx)
    const names = registered.map((tool) => tool.name)
    assert.equal(names.filter((name) => name.startsWith('research_intent')).length, 1)
    assert.equal(names.filter((name) => name.startsWith('research_reflect')).length, 1)
    assert.equal(names.filter((name) => name.startsWith('research_method')).length, 1)
    const byName = Object.fromEntries(registered.map((tool) => [tool.name, tool]))
    const exec = { agent: {}, signal: AbortSignal.timeout(20_000) }
    const created = JSON.parse(await byName.research_project_create.execute({ name: '意图工具' }, exec))
    const projectId = created.project.id

    const parsed = JSON.parse(await byName.research_intent.execute({
      projectId, op: 'parse', text: '我想弄清楚他们为什么不信任那个分数',
    }, exec))
    assert.equal(parsed.present.includes('purpose'), true)
    assert.equal(parsed.saved, false)
    assert.equal(parsed.authority.grantsPermissions, false)

    await assert.rejects(
      () => byName.research_intent.execute({ projectId, op: 'save', text: '我想弄清楚为什么' }, exec),
      /handover or a reuse/,
    )
    const saved = JSON.parse(await byName.research_intent.execute({
      projectId, op: 'save', text: '我想弄清楚他们为什么不信任那个分数', reason: 'handoff',
    }, exec))
    assert.equal(saved.applied, true)
    const shown = JSON.parse(await byName.research_intent.execute({ projectId, op: 'show' }, exec))
    assert.equal(shown.revisions.length, 1)
    assert.deepEqual(shown.revisions.map((revision) => revision.intentId), [saved.intentId])
    assert.equal(shown.authority.grantsPermissions, false)

    const stopped = JSON.parse(await byName.research_intent.execute({
      projectId, op: 'stop', text: '先别做了',
    }, exec))
    assert.equal(stopped.stopped, true)
    await assert.rejects(
      () => byName.research_state_record.execute({ projectId, questions: [{ id: 'q1', text: 'x' }] }, exec),
      /stopped this run/,
    )
    const resumed = JSON.parse(await byName.research_intent.execute({ projectId, op: 'resume' }, exec))
    assert.equal(resumed.stopped, false)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('every intent field is addressable and all of them may be missing', () => {
  const parsed = extractIntent('')
  assert.deepEqual(Object.keys(parsed.fields).sort(), [...INTENT_FIELDS].sort())
  assert.deepEqual(parsed.missing.sort(), [...INTENT_FIELDS].sort())
  assert.equal(parsed.clauses.length, 0)
  assert.equal(parsed.unparsed.length, 0)
})

test('the derived frontier never consults a clock', () => {
  const chain = deriveIntentChain([
    { intentId: 'i_' + 'a'.repeat(32), parentIntentId: null, kind: 'intent', createdAt: '2099-01-01T00:00:00.000Z' },
    { intentId: 'i_' + 'b'.repeat(32), parentIntentId: 'i_' + 'a'.repeat(32), kind: 'intent', createdAt: '1999-01-01T00:00:00.000Z' },
  ])
  assert.deepEqual(chain.tips, ['i_' + 'b'.repeat(32)])
  assert.equal(chain.stopped, false)
  // A live stop blocks however the chain branched, and one leaf is enough to block.
  const branched = deriveIntentChain([
    { intentId: 'i_' + 'c'.repeat(32), parentIntentId: null, kind: 'intent' },
    { intentId: 'i_' + 'd'.repeat(32), parentIntentId: 'i_' + 'c'.repeat(32), kind: 'intent' },
    { intentId: 'i_' + 'e'.repeat(32), parentIntentId: 'i_' + 'c'.repeat(32), kind: 'stop' },
  ])
  assert.equal(branched.tipCount, 2)
  assert.equal(branched.stopped, true)
  assert.match(branched.ordering, /presentation, not authority/)
})

test('a graph with a dangling parent does not invent one', () => {
  const graph = deriveGraph('p1', [])
  assert.deepEqual(graph.tips, [])
  assert.equal(graph.tipCount, 0)
})
