// W07 D4-② — Research Reflection: observable triggers, a cost for every alternative, and a
// boundary the run cannot cross by itself.
//
// What these tests refuse to accept:
//   * a reflection that fires on mood rather than on a locator;
//   * a scan that becomes a per-step tax;
//   * an accept that lets the run change the direction, the evidence standard or the budget;
//   * a rejection that does not actually silence the proposal, or one that stops the work.
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { createProject } from '../lib/store.js'
import { recordState } from '../lib/state.js'
import { saveIntent } from '../lib/intent.js'
import {
  BUDGET_DEFAULTS, SIGNAL_KINDS, classifyProposedAction, decideReflection, readReflections, reflectionSkillText,
  scanProject,
} from '../lib/reflection.js'
import { apply } from '../index.js'

async function freshProject() {
  const workspace = await mkdtemp(join(tmpdir(), 'research-reflect-'))
  const created = await createProject(workspace, { name: '反思', template: 'literature-review' })
  return { workspace, projectId: created.project.id }
}

const MISSING_ARTIFACT = 'f'.repeat(64)

test('a citation that points at nothing is a blocking signal with a locator', async () => {
  const { workspace, projectId } = await freshProject()
  try {
    await recordState(workspace, projectId, {
      questions: [{ id: 'q1', text: '他们为什么不信那个分数' }],
      artifactRefs: [{ id: 'r1', artifactId: MISSING_ARTIFACT, kind: 'interview' }],
    })
    const scan = await scanProject(workspace, projectId)
    const signal = scan.reflections.find((entry) => entry.signalKind === 'evidence-mismatch')
    assert.ok(signal, 'the missing artifact must be reported')
    assert.equal(signal.severity, 'blocking')
    assert.match(signal.problem, /not in this project/)
    // The basis is a locator a reader can open, not a judgement.
    assert.equal(signal.observed[0].locator.includes(MISSING_ARTIFACT), true)
    assert.equal(signal.basis.precision.includes('deterministic'), true)
    for (const alternative of signal.alternatives) {
      assert.equal(typeof alternative.cost.steps, 'number')
      assert.equal(alternative.cost.estimated, true)
      assert.ok(alternative.tier === 'in-scope' || alternative.tier === 'core-change')
    }
    // Nothing was written: a scan is read-only unless record:true.
    const stored = await readReflections(workspace, projectId)
    assert.equal(stored.reflectionCount, 0)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('accepting an in-scope fix is recorded; accepting a core change is refused without the user', async () => {
  const { workspace, projectId } = await freshProject()
  try {
    await recordState(workspace, projectId, {
      artifactRefs: [{ id: 'r1', artifactId: MISSING_ARTIFACT }],
    })
    const scan = await scanProject(workspace, projectId, { record: true })
    const signal = scan.reflections.find((entry) => entry.signalKind === 'evidence-mismatch')
    assert.ok(signal.reflectionId, 'record:true must store the reflection so a decision can refer to it')

    const inScope = signal.alternatives.find((alternative) => alternative.tier === 'in-scope')
    const coreChange = signal.alternatives.find((alternative) => alternative.tier === 'core-change')
    assert.ok(inScope && coreChange, 'a mismatch must offer both an in-scope fix and a hand-back')

    const accepted = await decideReflection(workspace, projectId, {
      reflectionId: signal.reflectionId,
      decision: 'accept',
      alternativeId: inScope.id,
    })
    assert.equal(accepted.decision, 'accept')
    assert.equal(accepted.continueWith.mayProceed, true)
    assert.match(accepted.continueWith.autonomy, /may carry it out itself/)
    // Recording a decision is not performing it.
    assert.equal(accepted.authority.performsTheChange, false)

    // The same signal, now with a core change: refused until a person says yes.
    await assert.rejects(
      () => decideReflection(workspace, projectId, {
        reflectionId: signal.reflectionId,
        decision: 'accept',
        alternativeId: coreChange.id,
      }),
      /core change|put the choice to the user/,
    )
    const confirmed = await decideReflection(workspace, projectId, {
      reflectionId: signal.reflectionId,
      decision: 'accept',
      alternativeId: coreChange.id,
      confirmedByUser: true,
      reason: '用户说可以重新请审查者判断',
    })
    assert.equal(confirmed.decision, 'accept')
    assert.match(confirmed.continueWith.autonomy, /confirmed by the user/)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('a rejection silences that signal and the work continues', async () => {
  const { workspace, projectId } = await freshProject()
  try {
    await recordState(workspace, projectId, { questions: [{ id: 'q1', text: '为什么' }] })
    const first = await scanProject(workspace, projectId, { record: true })
    const thin = first.reflections.find((entry) => entry.signalKind === 'insufficient-explanation')
    assert.ok(thin, 'questions with no evidence at all must be reported')

    const rejected = await decideReflection(workspace, projectId, {
      reflectionId: thin.reflectionId,
      decision: 'reject',
      reason: '这批访谈本来就是探索性的，先不要求证据',
    })
    assert.equal(rejected.decision, 'reject')
    assert.equal(rejected.continueWith.mayProceed, true)
    assert.match(rejected.continueWith.suppression, /will not be raised again/)

    const again = await scanProject(workspace, projectId)
    assert.equal(again.reflections.some((entry) => entry.signature === thin.signature), false)
    const suppressed = again.suppressed.find((entry) => entry.signature === thin.signature)
    assert.ok(suppressed, 'the rejection must be visible, not silent')
    assert.equal(suppressed.reason.includes('探索性'), true)
    // Rejected, not forgotten: the run may still proceed and nothing was appended.
    assert.equal(again.continueWith.mayProceed, true)

    // A deliberate re-open is allowed.
    const reopened = await scanProject(workspace, projectId, { reopen: [thin.signature] })
    assert.equal(reopened.reflections.some((entry) => entry.signature === thin.signature), true)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('reflection is not a per-step tax: the budget defers soft signals and never defers a blocked one', async () => {
  const { workspace, projectId } = await freshProject()
  try {
    await recordState(workspace, projectId, { questions: [{ id: 'q1', text: '为什么' }] })
    const soft = await scanProject(workspace, projectId, { maxPerProject: 0 })
    assert.equal(soft.reflections.length, 0)
    assert.equal(soft.deferred.length >= 1, true)
    assert.match(soft.deferred[0].why, /budget/)

    // A blocking signal ignores the budget: a citation that points at nothing cannot wait.
    await recordState(workspace, projectId, {
      questions: [{ id: 'q1', text: '为什么' }],
      artifactRefs: [{ id: 'r1', artifactId: MISSING_ARTIFACT }],
    })
    const withBlocking = await scanProject(workspace, projectId, { maxPerProject: 0 })
    assert.equal(withBlocking.reflections.some((entry) => entry.severity === 'blocking'), true)
    assert.equal(BUDGET_DEFAULTS.maxPerProject > 0, true)
    assert.match(withBlocking.budget.whyNotPerStep, /attention/)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('the autonomy boundary is executable, and an unclassified change is not permission', () => {
  const inScope = ['重试一次抓取', '把格式改一下', '这个范围收窄到本班', '补录刚才的访谈摘录', '记为未决']
  for (const action of inScope) assert.equal(classifyProposedAction(action).tier, 'in-scope', action)
  const core = ['把研究问题换掉', '放宽什么算证据', '允许联网', '预算再加两周', '把旧记录删除', '发布到公众号']
  for (const action of core) assert.equal(classifyProposedAction(action).tier, 'core-change', action)
  const unknown = classifyProposedAction('把第三段和第五段调换一下顺序')
  assert.equal(unknown.tier, 'unclassified')
  assert.match(unknown.why, /not permission/)
})

test('an unchanged record appended after another is reported as ineffective repetition', async () => {
  const { workspace, projectId } = await freshProject()
  try {
    const root = await recordState(workspace, projectId, { questions: [{ id: 'q1', text: '为什么' }] })
    // Same body on a new parent: a new record that says nothing new.
    await recordState(workspace, projectId, {
      parentStateIds: [root.state.stateId],
      questions: [{ id: 'q1', text: '为什么' }],
    })
    const scan = await scanProject(workspace, projectId)
    const repeat = scan.reflections.find((entry) => entry.signalKind === 'ineffective-repetition')
    assert.ok(repeat, 'an identical successor must be reported')
    assert.match(repeat.problem, /repeats/)
    assert.equal(repeat.alternatives.some((alternative) => alternative.tier === 'in-scope'), true)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('scope drift is detected against the saved non-goals', async () => {
  const { workspace, projectId } = await freshProject()
  try {
    await saveIntent(workspace, projectId, {
      text: '我想搞清楚他们对分数的信任，不要做教师访谈。',
      reason: 'handoff',
    })
    await recordState(workspace, projectId, {
      questions: [{ id: 'q1', text: '要不要做教师访谈' }],
    })
    const scan = await scanProject(workspace, projectId)
    const drift = scan.reflections.find((entry) => entry.signalKind === 'scope-drift')
    assert.ok(drift, 'an explicitly excluded topic must be reported when it appears')
    assert.match(drift.problem, /outside the scope/)
    // Including it would mean rewriting the intent, which is the hand-back alternative.
    assert.equal(drift.alternatives.some((alternative) => alternative.tier === 'core-change'), true)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('a requested reflection is always offered, and the Skill is written with name and description only', async () => {
  const { workspace, projectId } = await freshProject()
  try {
    const scan = await scanProject(workspace, projectId, {
      requested: true,
      requestText: '现在回头看一遍这一步值得吗',
      maxPerProject: 0,
    })
    const asked = scan.reflections.find((entry) => entry.signalKind === 'user-requested')
    assert.ok(asked, 'an explicit request bypasses the budget')
    assert.equal(asked.severity, 'requested')
    assert.deepEqual(SIGNAL_KINDS.includes('user-requested'), true)

    const skill = reflectionSkillText()
    const frontmatter = skill.split('---')[1]
    assert.match(frontmatter, /^name: research-reflectivity$/m)
    assert.match(frontmatter, /^description: /m)
    // Nothing beyond name/description is invented: the host reads only those (W06 §3.4).
    assert.equal(frontmatter.split('\n').filter((line) => /^[a-zA-Z-]+:/.test(line)).length, 2)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('the host registers one reflect tool that scans, decides and installs', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'research-reflect-tool-'))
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
    const byName = Object.fromEntries(registered.map((tool) => [tool.name, tool]))
    const exec = { agent: {}, signal: AbortSignal.timeout(20_000) }
    const created = JSON.parse(await byName.research_project_create.execute({ name: '反思工具' }, exec))
    const projectId = created.project.id
    await byName.research_state_record.execute({
      projectId, questions: [{ id: 'q1', text: '为什么' }],
    }, exec)

    const scanned = JSON.parse(await byName.research_reflect.execute({ projectId, op: 'scan', record: true }, exec))
    assert.equal(scanned.noSignals, false)
    const signal = scanned.reflections[0]
    const decided = JSON.parse(await byName.research_reflect.execute({
      projectId, op: 'decide', reflectionId: signal.reflectionId, decision: 'reject', reason: '先不要求证据',
    }, exec))
    assert.equal(decided.decision, 'reject')

    const installed = JSON.parse(await byName.research_reflect.execute({ projectId, op: 'install-skill' }, exec))
    assert.equal(installed.installed, true)
    assert.equal(installed.level, 'project')
    const text = await readFile(installed.skillPath, 'utf8')
    assert.equal(text.split('\n')[0], '---')
    assert.match(text, /name: research-reflectivity/)

    const classified = JSON.parse(await byName.research_reflect.execute({
      projectId, op: 'classify', requestText: '把研究问题换掉',
    }, exec))
    assert.equal(classified.tier, 'core-change')
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})
