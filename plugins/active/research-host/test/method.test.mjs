// W07 D4-③ — Method Emergence: mined from real activity, adopted by a person, and disabled in a
// way that changes the next run.
//
// What these tests refuse to accept:
//   * a candidate list that comes from a built-in catalogue rather than from the trace;
//   * an install that happens without an explicit decision, or one that writes a persona;
//   * a "disable" that only changes a manifest while the run behaves identically;
//   * a project-level skill written into somebody's home directory.
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { createProject } from '../lib/store.js'
import {
  ACTIVITY_SCHEMA, METHOD_SCHEMA, activityRecordsDir, appendActivity, agentsRoot, decideMethod,
  extractCandidates, resolveMethods, routeStep, writeSkill,
} from '../lib/method.js'
import { apply } from '../index.js'

async function freshProject() {
  const workspace = await mkdtemp(join(tmpdir(), 'research-method-'))
  const created = await createProject(workspace, { name: '方法', template: 'literature-review' })
  return { workspace, projectId: created.project.id }
}

/** The trace the brief names: original text → later commentary → present use → limits. */
const DISCERNMENT = [
  { op: 'read', target: '马克思原著' },
  { op: 'read', target: '后来的解释' },
  { op: 'read', target: '当前的中国运用' },
  { op: 'write', target: '适用边界' },
]

test('a candidate method appears only when the recorded activity actually contains it', async () => {
  const { workspace, projectId } = await freshProject()
  try {
    const empty = await extractCandidates(workspace, projectId)
    assert.equal(empty.candidates.length, 0)
    assert.equal(empty.noCandidates, true)

    const appended = await appendActivity(workspace, projectId, {
      steps: DISCERNMENT,
      source: '本轮真实阅读记录',
      authoredBy: 'person (reported)',
    })
    assert.equal(appended.applied, true)
    assert.equal(appended.stepCount, 4)

    const mined = await extractCandidates(workspace, projectId)
    const repeated = mined.candidates.filter((candidate) => candidate.kind === 'repeated-step-over-targets')
    assert.equal(repeated.length, 1, 'read applied to three targets must be offered')
    assert.equal(repeated[0].basis.distinctTargets, 3)
    assert.equal(repeated[0].steps.length, 3)
    // Nothing came from a catalogue.
    for (const candidate of mined.candidates) assert.equal(candidate.provenance.fromPresetCatalogue, false)
    // The ordered window is also offered, and the basis names which trace produced it.
    const window = mined.candidates.find((candidate) => candidate.kind === 'ordered-window-4')
    assert.ok(window)
    assert.deepEqual(window.supportActivities, [appended.activityId])

    // Re-sending the same trace is a retry, not a second observation that doubles the support.
    const again = await appendActivity(workspace, projectId, { steps: DISCERNMENT, source: '本轮真实阅读记录' })
    assert.equal(again.retry, true)
    const afterRetry = await extractCandidates(workspace, projectId)
    assert.equal(afterRetry.candidates.find((candidate) => candidate.kind === 'repeated-step-over-targets').support, 1)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('support is counted per trace, so one trace is reported as thin rather than promoted', async () => {
  const { workspace, projectId } = await freshProject()
  try {
    await appendActivity(workspace, projectId, { steps: DISCERNMENT })
    await appendActivity(workspace, projectId, { steps: DISCERNMENT, source: '第二次' })
    const mined = await extractCandidates(workspace, projectId)
    const repeated = mined.candidates.find((candidate) => candidate.kind === 'repeated-step-over-targets')
    assert.equal(repeated.support, 2)
    assert.equal(repeated.thin, false)
    assert.match(repeated.basis.supportCounts, /2 trace/)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('one-shot use installs nothing, and an edit is recorded without installing', async () => {
  const { workspace, projectId } = await freshProject()
  try {
    await appendActivity(workspace, projectId, { steps: DISCERNMENT })
    const mined = await extractCandidates(workspace, projectId)
    const candidate = mined.candidates.find((entry) => entry.kind === 'repeated-step-over-targets')

    const once = await decideMethod(workspace, projectId, { candidateId: candidate.candidateId, action: 'one-shot' })
    assert.equal(once.installed, false)
    assert.equal(once.scope, 'one-run')
    assert.equal(once.steps.length, 3)
    const afterOneShot = await resolveMethods(workspace)
    assert.deepEqual(afterOneShot.active, [])

    const edited = await decideMethod(workspace, projectId, {
      candidateId: candidate.candidateId,
      action: 'edit',
      steps: [
        { op: 'read', target: '原著' },
        { op: 'read', target: '二手解释' },
        { op: 'compare', target: '两处差异' },
        { op: 'write', target: '适用边界' },
      ],
    })
    assert.equal(edited.installed, false)
    assert.equal(edited.steps.length, 4)
    assert.equal(edited.steps[2].op, 'compare')
    assert.deepEqual((await resolveMethods(workspace)).active, [])
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('saving as a Skill writes instructions only, and disabling it changes what the next run does', async () => {
  const { workspace, projectId } = await freshProject()
  try {
    const appended = await appendActivity(workspace, projectId, { steps: DISCERNMENT })
    const mined = await extractCandidates(workspace, projectId)
    const candidate = mined.candidates.find((entry) => entry.kind === 'repeated-step-over-targets')

    const installed = await decideMethod(workspace, projectId, {
      candidateId: candidate.candidateId,
      action: 'save-skill',
      name: 'discern-in-three-passes',
      description: '读一个概念时先读原著、再读后人解释、最后看当前运用，然后写清适用边界。',
    })
    assert.equal(installed.installed, true)
    assert.equal(installed.level, 'project')
    assert.equal(installed.steps, 3)
    const text = await readFile(installed.skillPath, 'utf8')
    assert.equal(text.startsWith('---\nname: discern-in-three-passes\n'), true)
    assert.match(text, /Permissions|Boundaries/)
    // Instructions only: the manifest says who enforces, and nothing claims a permission.
    const manifest = JSON.parse(await readFile(installed.manifestPath, 'utf8'))
    assert.equal(manifest.schema, 'research/capability-manifest/0-candidate')
    assert.equal(manifest.state, 'enabled')
    assert.equal(manifest.permissions.network, false)
    assert.match(manifest.enforcement, /host tool policy/)
    assert.equal(manifest.source.candidateId, candidate.candidateId)
    assert.equal(manifest.source.projectId, projectId)

    // The method is now part of what the next run does.
    const before = await routeStep(workspace, { name: 'discern-in-three-passes', position: 1 })
    assert.equal(before.used, 'discern-in-three-passes')
    assert.equal(before.step.op, 'read')
    assert.equal(before.step.target, '后来的解释')

    const disabled = await decideMethod(workspace, projectId, { action: 'disable', name: 'discern-in-three-passes' })
    assert.equal(disabled.enabledAfter, false)
    // The same question now answers differently: that is what "disabled" has to mean.
    assert.equal(disabled.nextRun.used, null)
    assert.equal(disabled.nextRun.step, null)
    assert.match(disabled.nextRun.fallback, /ordinary procedure/)
    const afterDisable = await routeStep(workspace, { name: 'discern-in-three-passes', position: 1 })
    assert.equal(afterDisable.step, null)
    assert.equal(afterDisable.disabled.name, 'discern-in-three-passes')
    // The file was renamed, so a reader of the directory sees the state too.
    await assert.rejects(() => stat(join(agentsRoot(workspace), 'skills', 'discern-in-three-passes', 'SKILL.md')))
    await stat(join(agentsRoot(workspace), 'skills', 'discern-in-three-passes', 'SKILL.disabled.md'))

    const enabled = await decideMethod(workspace, projectId, { action: 'enable', name: 'discern-in-three-passes' })
    assert.equal(enabled.enabledAfter, true)
    const restored = await routeStep(workspace, { name: 'discern-in-three-passes', position: 1 })
    assert.equal(restored.step.target, '后来的解释')
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('the installer refuses a persona, a one-step slogan, a global scope and an unmanaged file', async () => {
  const { workspace } = await freshProject()
  try {
    await assert.rejects(
      () => writeSkill(workspace, { name: 'x1', description: '你是一位严厉的社会学审稿人，负责挑错。', steps: [{ op: 'a' }, { op: 'b' }] }),
      /persona/,
    )
    await assert.rejects(
      () => writeSkill(workspace, { name: 'x2', description: '只做一件事', steps: [{ op: 'a' }] }),
      /at least two steps/,
    )
    await assert.rejects(
      () => writeSkill(workspace, { name: 'x3', description: '合法描述', steps: [{ op: 'a' }, { op: 'b' }], scope: 'user' }),
      /belongs to the person's home/,
    )
    await assert.rejects(
      () => writeSkill(workspace, { name: 'Bad Name', description: '合法描述', steps: [{ op: 'a' }, { op: 'b' }] }),
      /not a skill name/,
    )
    assert.equal(METHOD_SCHEMA.includes('method'), true)
    assert.equal(ACTIVITY_SCHEMA.includes('activity'), true)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('a rejected candidate is not offered again', async () => {
  const { workspace, projectId } = await freshProject()
  try {
    await appendActivity(workspace, projectId, { steps: DISCERNMENT })
    const first = await extractCandidates(workspace, projectId)
    const candidate = first.candidates[0]
    const rejected = await decideMethod(workspace, projectId, {
      candidateId: candidate.candidateId, action: 'reject', reason: '这一次不想要这个方法',
    })
    assert.equal(rejected.continueWith.mayProceed, true)
    const again = await extractCandidates(workspace, projectId)
    assert.equal(again.candidates.some((entry) => entry.candidateId === candidate.candidateId), false)
    assert.equal(again.rejectedCandidates.includes(candidate.candidateId), true)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('a manifest that says enabled while the file is gone is inconsistent, not active', async () => {
  const { workspace, projectId } = await freshProject()
  try {
    await appendActivity(workspace, projectId, { steps: DISCERNMENT })
    const candidate = (await extractCandidates(workspace, projectId)).candidates
      .find((entry) => entry.kind === 'repeated-step-over-targets')
    await decideMethod(workspace, projectId, {
      candidateId: candidate.candidateId,
      action: 'save-skill',
      name: 'gone-missing',
      description: '描述',
    })
    // Delete the skill file behind the manifest's back.
    const { rm: remove } = await import('node:fs/promises')
    await remove(join(agentsRoot(workspace), 'skills', 'gone-missing', 'SKILL.md'))
    const resolved = await resolveMethods(workspace)
    assert.deepEqual(resolved.active, [])
    assert.equal(resolved.disabled[0].inconsistent, true)
    const routed = await routeStep(workspace, { name: 'gone-missing' })
    assert.equal(routed.step, null)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('the host registers one method tool that runs the whole lifecycle', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'research-method-tool-'))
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
    const created = JSON.parse(await byName.research_project_create.execute({ name: '方法工具' }, exec))
    const projectId = created.project.id

    const activity = JSON.parse(await byName.research_method.execute({
      projectId, op: 'activity', steps: DISCERNMENT, source: '会话记录',
    }, exec))
    assert.equal(activity.applied, true)
    const extracted = JSON.parse(await byName.research_method.execute({ projectId, op: 'extract' }, exec))
    assert.equal(extracted.candidates.length > 0, true)
    const candidateId = extracted.candidates.find((entry) => entry.kind === 'repeated-step-over-targets').candidateId

    const installed = JSON.parse(await byName.research_method.execute({
      projectId, op: 'decide', action: 'save-skill', candidateId,
      name: 'three-pass', description: '三次辨析：原著、解释、运用，再写边界。',
    }, exec))
    assert.equal(installed.installed, true)
    const routed = JSON.parse(await byName.research_method.execute({
      projectId, op: 'route', name: 'three-pass', position: 0,
    }, exec))
    assert.equal(routed.used, 'three-pass')
    const off = JSON.parse(await byName.research_method.execute({
      projectId, op: 'decide', action: 'disable', name: 'three-pass',
    }, exec))
    assert.equal(off.enabledAfter, false)
    const routedAfter = JSON.parse(await byName.research_method.execute({
      projectId, op: 'route', name: 'three-pass', position: 0,
    }, exec))
    assert.equal(routedAfter.used, null)
    const listed = JSON.parse(await byName.research_method.execute({ projectId, op: 'list' }, exec))
    assert.equal(listed.installed.disabled.length, 1)
    assert.equal(listed.decisions.length >= 2, true)
    assert.equal((await stat(activityRecordsDir(workspace, projectId))).isDirectory(), true)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})
