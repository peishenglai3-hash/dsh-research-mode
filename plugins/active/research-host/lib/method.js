// Method Emergence — a method that was actually used, offered back as a candidate.
//
// Why this file exists
// -------------------
// AUTH-001 §07-③: extract candidate methods from what the run actually did (for example the
// repeated "original text → later commentary → present-day application → limits" passes), show the
// candidate with its basis, and let the person choose: use it once, edit it, save it as a Skill,
// reject it, or disable it. Two prohibitions are load-bearing:
//
//   * nothing is personified or frozen into a global rule by the run itself, and
//   * disabling must actually change what happens next.
//
// The decisions that follow from those:
//
//   1. The candidate is mined from an append-only activity ledger, never from a preset catalogue.
//      This module has no list of "good research methods"; if the ledger does not contain the
//      sequence twice, there is no candidate. Support counts are printed with every candidate.
//   2. Installation is one candidate at a time, chosen by the person (`action: save-skill`), and
//      the written file is instructions only. `writeSkill` refuses a persona ("你是…"), refuses a
//      single-step slogan, and refuses to write anywhere but the workspace's own `.agents` root
//      unless an explicit agentsHome is supplied. There is no `autoInstall` flag to forget.
//   3. `resolveMethods` reads the manifest *and* checks the file on disk. A manifest that says
//      "enabled" while `SKILL.md` is absent is reported as inconsistent rather than trusted — the
//      same lesson as the state layer's contentMismatch. `routeStep` therefore returns a different
//      answer after a disable, which is what "disabling changes the next run" means operationally.
//
// The SKILL.md shape and the `<name>@<level>.json` manifest follow the layout W06 established in
// tools/w06/state/capability.mjs, so the host sees one kind of skill, not two.

import { rename, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { ScienceError, isMissing } from './errors.js'
import { createNodeIO } from './io.js'
import { assertProjectId, resolveProjectDir } from './paths.js'
import { assertProjectExists, readJsonOrAbsent, sha256Hex, stableJson } from './intent.js'
import { assertNotStopped } from './state.js'

/** Candidate schema label. Not frozen (CONTEXT-W07 §6). */
export const METHOD_SCHEMA = 'research/method/0-candidate'
export const ACTIVITY_SCHEMA = 'research/activity/0-candidate'
export const MANIFEST_SCHEMA = 'research/capability-manifest/0-candidate'

const BAD_REQUEST = 'METHOD_BAD_REQUEST'
const UNKNOWN_CANDIDATE = 'METHOD_UNKNOWN_CANDIDATE'
const PERSONA_REFUSED = 'METHOD_PERSONA_REFUSED'
const GLOBAL_REFUSED = 'METHOD_GLOBAL_REFUSED'
const NAME_SHAPE = /^[a-z0-9][a-z0-9._-]{0,63}$/
const PERSONA = /^(?:你是|您是一位|你是一名|你扮演|扮演|作为一位专家|act as|you are|assume the role|pretend to be)/i
const MARKER = 'research-host:method-emergence'

const fail = (message, code = BAD_REQUEST) => new ScienceError(message, { code, retryable: false })

// ---------------------------------------------------------------------------------------
// Activity ledger.
// ---------------------------------------------------------------------------------------

/** @param {string} workspace @param {string} projectId */
export function activityDir(workspace, projectId) {
  assertProjectId(projectId)
  return join(resolveProjectDir(workspace, projectId), 'activity')
}

/** @param {string} workspace @param {string} projectId */
export function activityRecordsDir(workspace, projectId) {
  return join(activityDir(workspace, projectId), 'records')
}

/** @param {string} workspace @param {string} projectId */
export function methodDecisionDir(workspace, projectId) {
  assertProjectId(projectId)
  return join(resolveProjectDir(workspace, projectId), 'methods', 'decisions')
}

/** `<workspace>/.agents` — the workspace-level home of user-made skills (W06 §3.4). */
export function agentsRoot(workspace) {
  return join(workspace, '.agents')
}

function normalizeSteps(value) {
  const list = Array.isArray(value) ? value : typeof value === 'string' ? value.split(/\n+/) : []
  const steps = []
  for (const raw of list) {
    if (raw === null || raw === undefined) continue
    if (typeof raw === 'string') {
      const op = raw.trim()
      if (op === '') continue
      steps.push({ op, target: null })
      continue
    }
    if (typeof raw !== 'object' || Array.isArray(raw)) throw fail('a step must be a string or an object with op')
    const op = typeof raw.op === 'string' ? raw.op.trim() : ''
    if (op === '') throw fail(`step is missing a non-empty op: ${JSON.stringify(raw)}`)
    steps.push({ op, target: typeof raw.target === 'string' && raw.target.trim() !== '' ? raw.target.trim() : null, ...(typeof raw.note === 'string' ? { note: raw.note } : {}) })
  }
  return steps
}

/**
 * Append one activity trace. Content-addressed, so re-sending the same trace is a retry.
 * @param {string} workspace
 * @param {string} projectId
 * @param {{ steps?: (string | object)[], source?: string, authoredBy?: string }} input
 * @param {object} [io]
 */
export async function appendActivity(workspace, projectId, input = {}, io = createNodeIO()) {
  assertProjectId(projectId)
  await assertProjectExists(workspace, projectId, io)
  // Recording a fresh trace is expansion: it is what a later extract would mine into a candidate.
  await assertNotStopped(workspace, projectId, io, 'research_method op=activity')
  const steps = normalizeSteps(input.steps)
  if (steps.length === 0) throw fail('an activity trace needs at least one step')
  const body = { steps, source: typeof input.source === 'string' ? input.source : null }
  const record = {
    schema: ACTIVITY_SCHEMA,
    identity: 'content',
    activityId: `a_${sha256Hex(stableJson(body)).slice(0, 32)}`,
    ...body,
    authoredBy: input.authoredBy ?? 'unattributed (reported)',
    createdAt: new Date().toISOString(),
  }
  const dir = activityRecordsDir(workspace, projectId)
  await io.mkdir(dir)
  const path = join(dir, `${record.activityId}.json`)
  const existing = await readJsonOrAbsent(io, path)
  let applied = false
  if (!existing.present) {
    try {
      await io.writeText(path, `${JSON.stringify(record, null, 2)}\n`, { kind: 'createIfAbsent' })
      applied = true
    } catch (error) {
      if (!(error?.code === 'FS_STALE_VERSION' || error?.code === 'FS_NOT_OBSERVED')) throw error
    }
  }
  return {
    schema: ACTIVITY_SCHEMA,
    frozen: false,
    applied,
    retry: !applied,
    activityId: record.activityId,
    stepCount: steps.length,
    steps: steps.map((step) => step.op),
  }
}

async function loadActivities(workspace, projectId, io) {
  const dir = activityRecordsDir(workspace, projectId)
  let entries
  try {
    entries = await io.readdir(dir)
  } catch (error) {
    if (isMissing(error)) return { activities: [], stray: [], problems: [] }
    throw error
  }
  const files = []
  const stray = []
  for (const entry of entries) {
    if (!entry.isFile()) continue
    if (/^a_[0-9a-f]{32}\.json$/.test(entry.name)) files.push(entry.name)
    else stray.push(entry.name)
  }
  const activities = []
  const problems = []
  for (const name of files.sort()) {
    const doc = await readJsonOrAbsent(io, join(dir, name)).catch(() => ({ present: false }))
    if (!doc.present) {
      problems.push({ file: name, problem: 'vanished-between-listing-and-read' })
      continue
    }
    try {
      const parsed = JSON.parse(doc.text)
      if (!Array.isArray(parsed.steps) || parsed.steps.length === 0) {
        problems.push({ file: name, problem: 'no steps' })
        continue
      }
      activities.push(parsed)
    } catch {
      problems.push({ file: name, problem: 'unreadable-json' })
    }
  }
  return { activities, stray, problems }
}

// ---------------------------------------------------------------------------------------
// Mining. Deterministic, and it says how thin the evidence is.
// ---------------------------------------------------------------------------------------

function stepKey(step) {
  return step.target === null || step.target === undefined ? step.op.toLowerCase() : `${step.op.toLowerCase()}@${step.target.toLowerCase()}`
}

function candidateIdOf(steps) {
  return `m_${sha256Hex(stableJson(steps.map((step) => stepKey(step)))).slice(0, 32)}`
}

function slugOf(steps) {
  const ops = [...new Set(steps.map((step) => step.op.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'step'))]
  return ops.slice(0, 6).join('-')
}

/**
 * Mine candidate methods from the activity ledger.
 *
 * Two shapes are looked for, both *inside one recorded trace* so nothing depends on ordering
 * between traces:
 *   - a step repeated on three or more different targets ("read" on original, commentary, application),
 *   - a short ordered n-gram (2..4) that appears in more than one trace.
 * Support is the number of traces a pattern appears in. A single-trace pattern is offered with
 * `support: 1` and `thin: true` rather than being hidden or promoted.
 * @param {string} workspace
 * @param {string} projectId
 * @param {{ minSupport?: number, decisions?: object[] }} [options]
 * @param {object} [io]
 */
export async function extractCandidates(workspace, projectId, options = {}, io = createNodeIO()) {
  assertProjectId(projectId)
  await assertProjectExists(workspace, projectId, io)
  const { activities, stray, problems } = await loadActivities(workspace, projectId, io)
  const decisions = options.decisions ?? await readMethodDecisions(workspace, projectId, io)
  const rejected = new Set(decisions.filter((entry) => entry.action === 'reject').map((entry) => entry.candidateId))
  const installedNames = new Set((await listInstalled(workspace, io)).filter((entry) => entry.managedBy === MARKER).map((entry) => entry.name))

  const found = new Map()
  const record = (steps, supportActivities, kind, extra) => {
    const candidateId = candidateIdOf(steps)
    const entry = found.get(candidateId)
    if (entry) {
      for (const id of supportActivities) entry.supports.add(id)
      return
    }
    found.set(candidateId, { candidateId, steps, supports: new Set(supportActivities), kind, ...extra })
  }

  for (const activity of activities) {
    const steps = activity.steps.map((step) => ({ op: String(step.op), target: step.target ?? null }))
    // (a) one step, several distinct targets
    const byOp = new Map()
    for (const step of steps) {
      const list = byOp.get(step.op.toLowerCase()) ?? []
      list.push(step)
      byOp.set(step.op.toLowerCase(), list)
    }
    for (const [, list] of byOp) {
      const targets = new Set(list.map((step) => step.target).filter((target) => target !== null && target !== undefined))
      if (targets.size < 3) continue
      record(list, [activity.activityId], 'repeated-step-over-targets', {
        basis: {
          rule: 'one step applied to three or more distinct targets inside one trace',
          op: list[0].op,
          distinctTargets: targets.size,
          occurrences: list.length,
        },
      })
    }
    // (b) ordered n-grams
    for (let order = 2; order <= 4; order += 1) {
      for (let start = 0; start + order <= steps.length; start += 1) {
        const window = steps.slice(start, start + order)
        if (new Set(window.map(stepKey)).size < order) continue
        record(window, [activity.activityId], `ordered-window-${order}`, {
          basis: {
            rule: `an ordered ${order}-step window inside one trace`,
            order,
            windowStart: start,
          },
        })
      }
    }
  }

  const candidates = [...found.values()]
    .map((entry) => {
      const support = entry.supports.size
      const steps = entry.steps
      const suggestedName = slugOf(steps)
      return {
        candidateId: entry.candidateId,
        kind: entry.kind,
        steps,
        stepCount: steps.length,
        support,
        thin: support < 2,
        supportActivities: [...entry.supports].sort(),
        basis: { ...entry.basis, supportCounts: `${support} trace(s)`, activities: [...entry.supports].sort() },
        suggestedName,
        description: `从实际活动提取：${steps.map((step) => step.op).join(' → ')}`,
        provenance: {
          mined: true,
          fromPresetCatalogue: false,
          note: 'this sequence came out of the recorded activity; this module ships no catalogue of research methods',
        },
        rejected: rejected.has(entry.candidateId),
        installedAs: [...installedNames].find((name) => name === suggestedName) ?? null,
      }
    })
    .filter((candidate) => candidate.support >= (Number.isFinite(options.minSupport) ? options.minSupport : 1))
    .filter((candidate) => !candidate.rejected)
    .sort((a, b) => (b.support - a.support) || (a.candidateId < b.candidateId ? -1 : a.candidateId > b.candidateId ? 1 : 0))

  return {
    schema: METHOD_SCHEMA,
    frozen: false,
    projectId,
    activityCount: activities.length,
    candidates,
    rejectedCandidates: [...rejected].sort(),
    noCandidates: candidates.length === 0,
    note: candidates.length === 0
      ? 'nothing is offered: a method appears only when the recorded activity actually contains it'
      : 'these are candidates, not rules: none of them is installed, and none of them is global',
    strayRecords: stray,
    integrityProblems: problems,
  }
}

// ---------------------------------------------------------------------------------------
// Decisions and the installed set.
// ---------------------------------------------------------------------------------------

async function readMethodDecisions(workspace, projectId, io = createNodeIO()) {
  const dir = methodDecisionDir(workspace, projectId)
  let entries
  try {
    entries = await io.readdir(dir)
  } catch (error) {
    if (isMissing(error)) return []
    throw error
  }
  const out = []
  for (const entry of entries) {
    if (!entry.isFile() || !/^d_[0-9a-f]{32}\.json$/.test(entry.name)) continue
    const doc = await readJsonOrAbsent(io, join(dir, entry.name)).catch(() => ({ present: false }))
    if (!doc.present) continue
    try {
      out.push(JSON.parse(doc.text))
    } catch {
      out.push({ decisionId: entry.name.replace(/\.json$/, ''), action: 'unreadable', candidateId: null })
    }
  }
  return out.sort((a, b) => (a.decisionId < b.decisionId ? -1 : a.decisionId > b.decisionId ? 1 : 0))
}

/**
 * Every installed skill manifest this package manages, with the file checked on disk.
 *
 * The check is the point: a manifest is a claim, `SKILL.md` is the fact. A disagreement is reported
 * as `inconsistent` and the method counts as **not enabled**, so a stale manifest can never make a
 * disabled method look active.
 * @param {string} workspace
 * @param {object} [io]
 */
export async function listInstalled(workspace, io = createNodeIO()) {
  const dir = join(agentsRoot(workspace), 'capabilities', 'installed')
  let entries
  try {
    entries = await io.readdir(dir)
  } catch (error) {
    if (isMissing(error)) return []
    throw error
  }
  const out = []
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue
    const doc = await readJsonOrAbsent(io, join(dir, entry.name)).catch(() => ({ present: false }))
    if (!doc.present) continue
    let manifest
    try {
      manifest = JSON.parse(doc.text)
    } catch {
      out.push({ name: entry.name, level: null, enabled: false, inconsistent: true, problem: 'unreadable manifest' })
      continue
    }
    const skillPath = manifest.skillPath
    let presentFile = 'absent'
    try {
      const info = await stat(skillPath)
      presentFile = info.isFile() ? 'present' : 'not-a-file'
    } catch {
      presentFile = 'absent'
    }
    let disabledPresent = false
    try {
      disabledPresent = (await stat(join(dirname(skillPath), 'SKILL.disabled.md'))).isFile()
    } catch {
      disabledPresent = false
    }
    const declaredEnabled = manifest.state === 'enabled'
    const enabled = declaredEnabled && presentFile === 'present'
    out.push({
      name: manifest.name,
      level: manifest.level,
      managedBy: manifest.source?.managedBy ?? null,
      projectId: manifest.source?.projectId ?? null,
      candidateId: manifest.source?.candidateId ?? null,
      declaredState: manifest.state ?? null,
      enabled,
      inconsistent: declaredEnabled !== (presentFile === 'present') || (manifest.state === 'disabled' && !disabledPresent && presentFile !== 'present'),
      skillPath,
      steps: Array.isArray(manifest.steps) ? manifest.steps : [],
      description: manifest.description ?? null,
    })
  }
  return out.sort((a, b) => String(a.name).localeCompare(String(b.name)))
}

/**
 * Write a SKILL.md plus its manifest under the workspace `.agents` root.
 *
 * Refusals, each one a rule from AUTH-001 §07-③:
 *   - a persona in the description ("你是…", "act as …"),
 *   - fewer than two steps (a method without a procedure is a slogan),
 *   - a scope other than `project` without an explicit agentsHome (`user` touches the person's own
 *     `~/.agents`, and a run must not install anything global behind their back),
 *   - an unmanaged file at the target path (never overwrite somebody else's skill).
 * @param {string} workspace
 * @param {{ name?: string, description?: string, body?: string, steps?: object[], level?: string, scope?: string, agentsHome?: string, source?: object, projectId?: string, candidateId?: string }} input
 * @param {object} [io]
 */
export async function writeSkill(workspace, input = {}, io = createNodeIO()) {
  const name = String(input.name ?? '').trim()
  if (!NAME_SHAPE.test(name)) {
    throw fail(`not a skill name: ${JSON.stringify(input.name)}; use lowercase letters, digits, dot, underscore or hyphen (max 64)`)
  }
  const description = String(input.description ?? '').replace(/\s+/g, ' ').trim()
  if (description === '') throw fail('a saved method needs a one-line description saying when to use it')
  if (PERSONA.test(description)) {
    throw fail(
      'a method is a procedure, not a persona: this description opens by telling the model who to be. '
      + 'Write what to do instead ("先核对三处引文，再写一句批评"), and leave the identity out of it',
      PERSONA_REFUSED,
    )
  }
  const steps = Array.isArray(input.steps) ? input.steps : []
  if (steps.length < 2) {
    throw fail(`a saved method needs at least two steps; got ${steps.length}. One step is a slogan, not a method`)
  }
  const scope = input.scope ?? input.level ?? 'project'
  if (scope !== 'project') {
    // Deliberate refusal rather than a supported-but-unused path: a research run must not write
    // into the person's own ~/.agents/skills. W06's capability CLI is the place for a user-level
    // install, because that one asks for an explicit --agents-home.
    throw fail(
      `refusing to install ${JSON.stringify(name)} at ${scope} level: that root belongs to the person's home (~/.agents/skills). `
      + 'A research run installs into the workspace .agents/skills only; for a user-level skill, ask the person and use the capability CLI',
      GLOBAL_REFUSED,
    )
  }

  const root = join(agentsRoot(workspace), 'skills')
  const dir = join(root, name)
  const skillPath = join(dir, 'SKILL.md')
  const existing = await readJsonOrAbsent(io, skillPath).catch(() => ({ present: false }))
  if (existing.present && !String(existing.text).includes(MARKER)) {
    throw fail(`refusing to overwrite an unmanaged skill at ${skillPath}`)
  }

  const text = [
    '---',
    `name: ${name}`,
    `description: ${description}`,
    '---',
    '',
    `<!-- ${MARKER} -->`,
    '',
    ...(typeof input.body === 'string' && input.body.trim() !== '' && input.body.includes('---')
      ? [input.body.trim(), '']
      : [
        `# ${name}`,
        '',
        '## Procedure',
        '',
        ...steps.map((step, index) => `${index + 1}. ${typeof step === 'string' ? step : step.op}${step && step.target ? `（对象：${step.target}）` : ''}`),
        '',
        '## Boundaries',
        '',
        '- 这是一个具体做法，不是人格设定：没有身份、没有固定的口吻、没有全局生效。',
        '- 停用它是改文件名（SKILL.md → SKILL.disabled.md），下一位读者看到的就是停用状态。',
        '- 权限不由这个文件决定：工具、路径、联网都由宿主的工具策略执行。',
        '',
        '## Declaration',
        '',
        `来源：从实际活动提取（${input.source?.managedBy ?? MARKER}）${input.source?.candidateId ? `，候选 ${input.source.candidateId}` : ''}`,
        '',
      ]),
  ].join('\n')

  await io.mkdir(dir)
  await io.writeText(skillPath, text)
  const manifestPath = join(agentsRoot(workspace), 'capabilities', 'installed', `${name}@project.json`)
  const manifest = {
    schema: MANIFEST_SCHEMA,
    frozen: false,
    name,
    level: 'project',
    root,
    skillPath,
    state: 'enabled',
    sha256: sha256Hex(text),
    description,
    steps: steps.map((step) => (typeof step === 'string' ? { op: step, target: null } : { op: step.op, target: step.target ?? null })),
    permissions: { network: false, 'filesystem-write': false, credentials: false, exec: false },
    // The honest split: this file records intent, the host enforces.
    enforcement: 'the host tool policy enforces tools; a SKILL.md cannot grant network, files, credentials or exec',
    source: {
      managedBy: MARKER,
      tool: input.source?.tool ?? 'research_method',
      projectId: input.projectId ?? null,
      candidateId: input.candidateId ?? null,
      note: input.source?.note ?? null,
    },
    confirmedAt: new Date().toISOString(),
  }
  await io.mkdir(join(agentsRoot(workspace), 'capabilities', 'installed'))
  await io.writeText(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
  return {
    schema: MANIFEST_SCHEMA,
    frozen: false,
    installed: true,
    name,
    level: 'project',
    scope: 'project',
    skillPath,
    manifestPath,
    bytes: Buffer.byteLength(text),
    state: 'enabled',
    steps: manifest.steps.length,
    permissions: manifest.permissions,
    note: 'instructions only; discovery by a new session is a host behaviour, not something this module can claim',
  }
}

/** Disable or enable one installed method by renaming `SKILL.md` and updating the manifest. */
async function setSkillState(workspace, { name, state }, io) {
  const manifests = await listInstalled(workspace, io)
  const entry = manifests.find((candidate) => candidate.name === name)
  if (!entry) throw fail(`no installed method named ${JSON.stringify(name)}`)
  if (entry.managedBy !== MARKER) throw fail(`refusing to change a skill this tool did not create: ${name}`)
  if (entry.level !== 'project') throw fail(`refusing to change a ${entry.level}-level skill: ${name}`)
  const skillPath = join(agentsRoot(workspace), 'skills', name, 'SKILL.md')
  const disabledPath = join(agentsRoot(workspace), 'skills', name, 'SKILL.disabled.md')
  if (state === 'disabled') {
    try {
      await stat(skillPath)
    } catch {
      throw fail(`no enabled SKILL.md at ${skillPath}`)
    }
    await rename(skillPath, disabledPath)
  } else {
    try {
      await stat(disabledPath)
    } catch {
      throw fail(`no disabled skill to enable at ${disabledPath}`)
    }
    await rename(disabledPath, skillPath)
  }
  const manifestPath = join(agentsRoot(workspace), 'capabilities', 'installed', `${name}@project.json`)
  const doc = await readJsonOrAbsent(io, manifestPath)
  if (doc.present) {
    const manifest = JSON.parse(doc.text)
    manifest.state = state
    manifest.changedAt = new Date().toISOString()
    await io.writeText(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
  }
  const after = (await listInstalled(workspace, io)).find((candidate) => candidate.name === name)
  return {
    name,
    state,
    skillPath: state === 'disabled' ? disabledPath : skillPath,
    enabledAfter: after?.enabled === true,
    note: 'the file was renamed, so a reader of the directory sees the state without trusting the manifest',
  }
}

/**
 * Which methods are usable right now. The one function every later run must call.
 * @param {string} workspace
 * @param {object} [io]
 */
export async function resolveMethods(workspace, io = createNodeIO()) {
  const all = await listInstalled(workspace, io)
  const managed = all.filter((entry) => entry.managedBy === MARKER)
  return {
    schema: MANIFEST_SCHEMA,
    frozen: false,
    active: managed.filter((entry) => entry.enabled).map((entry) => ({ name: entry.name, description: entry.description, steps: entry.steps, candidateId: entry.candidateId })),
    disabled: managed.filter((entry) => !entry.enabled).map((entry) => ({ name: entry.name, declaredState: entry.declaredState, inconsistent: entry.inconsistent })),
    unmanaged: all.filter((entry) => entry.managedBy !== MARKER).map((entry) => entry.name),
    note: 'active means the manifest says enabled AND SKILL.md exists; a manifest alone is a claim',
  }
}

/**
 * The step the run should take next, if a method is active.
 *
 * This is where "disabling changes the outcome" becomes checkable: the same call returns a step
 * while the method is enabled and a `fallback` once it is disabled.
 * @param {string} workspace
 * @param {{ name?: string, position?: number }} options
 * @param {object} [io]
 */
export async function routeStep(workspace, options = {}, io = createNodeIO()) {
  const resolved = await resolveMethods(workspace, io)
  const wanted = options.name === undefined || options.name === null ? resolved.active[0]?.name : String(options.name)
  const method = resolved.active.find((entry) => entry.name === wanted) ?? null
  const position = Number.isInteger(options.position) && options.position >= 0 ? options.position : 0
  if (method === null) {
    return {
      used: null,
      position,
      step: null,
      fallback: 'no active method: continue with the ordinary procedure and say so in the report',
      disabled: resolved.disabled.find((entry) => entry.name === wanted) ?? null,
      activeMethods: resolved.active.map((entry) => entry.name),
    }
  }
  const step = method.steps[position] ?? null
  return {
    used: method.name,
    position,
    step,
    exhausted: step === null,
    fallback: step === null ? 'this method has no step at that position' : null,
    activeMethods: resolved.active.map((entry) => entry.name),
  }
}

// ---------------------------------------------------------------------------------------
// The decision surface.
// ---------------------------------------------------------------------------------------

/**
 * Record what the person decided about one candidate: use it once, edit it, save it as a Skill,
 * reject it, or (by name) disable / enable an installed one.
 * @param {string} workspace
 * @param {string} projectId
 * @param {{ candidateId?: string, action?: string, name?: string, description?: string, steps?: object[], reason?: string, authoredBy?: string }} input
 * @param {object} [io]
 */
export async function decideMethod(workspace, projectId, input = {}, io = createNodeIO()) {
  assertProjectId(projectId)
  await assertProjectExists(workspace, projectId, io)
  const action = String(input.action ?? '')
  if (!['one-shot', 'edit', 'save-skill', 'reject', 'disable', 'enable'].includes(action)) {
    throw fail(`unknown method action ${JSON.stringify(action)}; use one-shot, edit, save-skill, reject, disable or enable`)
  }
  // Expansion is blocked while the user's stop is in force. Recording a rejection or disabling a
  // method is not expansion — those reduce work, and a stop is exactly when a person might want to
  // turn things off — so only installing and recording new activity consult the gate.
  if (action === 'save-skill') {
    await assertNotStopped(workspace, projectId, io, 'research_method action=save-skill')
  }

  if (action === 'disable' || action === 'enable') {
    const name = String(input.name ?? '').trim()
    if (name === '') throw fail(`${action} needs the installed method name`)
    const changed = await setSkillState(workspace, { name, state: action === 'disable' ? 'disabled' : 'enabled' }, io)
    const recorded = await appendMethodDecision(workspace, projectId, {
      action,
      candidateId: null,
      name,
      scope: 'project',
      reason: typeof input.reason === 'string' ? input.reason : null,
      authoredBy: input.authoredBy,
      effect: changed,
    }, io)
    return {
      ...changed,
      decisionId: recorded.decisionId,
      // The proof, in the same payload: the next routing call now answers differently.
      nextRun: await routeStep(workspace, { name, position: 0 }, io),
    }
  }

  const candidateId = String(input.candidateId ?? '').trim()
  if (candidateId === '') throw fail(`${action} needs the candidateId it applies to`)
  if (action === 'reject') {
    const recorded = await appendMethodDecision(workspace, projectId, {
      action,
      candidateId,
      name: null,
      scope: 'one-run',
      reason: typeof input.reason === 'string' && input.reason.trim() !== '' ? input.reason.trim() : null,
      authoredBy: input.authoredBy,
    }, io)
    return {
      applied: recorded.applied,
      decisionId: recorded.decisionId,
      action,
      candidateId,
      continueWith: { mayProceed: true, note: 'the candidate will not be offered again; the run continues' },
    }
  }

  const extraction = await extractCandidates(workspace, projectId, {}, io)
  const candidate = extraction.candidates.find((entry) => entry.candidateId === candidateId)
    ?? (await extractCandidates(workspace, projectId, { minSupport: 0 }, io)).candidates.find((entry) => entry.candidateId === candidateId)
  if (!candidate) {
    throw fail(`no candidate ${candidateId} in this project's activity; run op=extract to see what the recorded activity actually contains`, UNKNOWN_CANDIDATE)
  }

  let steps = input.steps !== undefined ? normalizeSteps(input.steps) : candidate.steps
  if (steps.length === 0) steps = candidate.steps
  const name = String(input.name ?? '').trim() === '' ? candidate.suggestedName : String(input.name).trim()
  const description = String(input.description ?? '').trim() === '' ? candidate.description : String(input.description).trim()

  if (action === 'one-shot') {
    const recorded = await appendMethodDecision(workspace, projectId, {
      action, candidateId, name, scope: 'one-run', steps, reason: null, authoredBy: input.authoredBy,
    }, io)
    return {
      applied: recorded.applied,
      decisionId: recorded.decisionId,
      action,
      scope: 'one-run',
      candidateId,
      steps,
      expiresAfter: 'this run',
      note: 'used once and not installed: nothing was written under .agents',
      installed: false,
    }
  }

  if (action === 'edit') {
    if (input.steps === undefined) throw fail('edit needs the replacement steps')
    const recorded = await appendMethodDecision(workspace, projectId, {
      action, candidateId, name, scope: 'one-run', steps, reason: 'edited', authoredBy: input.authoredBy,
    }, io)
    return {
      applied: recorded.applied,
      decisionId: recorded.decisionId,
      action: 'edit',
      candidateId,
      steps,
      edited: true,
      installed: false,
      note: 'the edit is recorded and usable once; nothing is installed until save-skill',
    }
  }

  // save-skill
  const written = await writeSkill(workspace, {
    name,
    description,
    steps,
    scope: 'project',
    projectId,
    candidateId,
    source: { tool: 'research_method', managedBy: MARKER, candidateId },
  }, io)
  const recorded = await appendMethodDecision(workspace, projectId, {
    action, candidateId, name, scope: 'project', steps, reason: null, authoredBy: input.authoredBy,
  }, io)
  return {
    ...written,
    decisionId: recorded.decisionId,
    candidateId,
    support: candidate.support,
    thin: candidate.thin,
    nextRun: await routeStep(workspace, { name, position: 0 }, io),
    note: written.note,
  }
}

async function appendMethodDecision(workspace, projectId, body, io) {
  const record = {
    schema: METHOD_SCHEMA,
    identity: 'content',
    ...body,
    createdAt: new Date().toISOString(),
  }
  record.decisionId = `d_${sha256Hex(stableJson(body)).slice(0, 32)}`
  const dir = methodDecisionDir(workspace, projectId)
  await io.mkdir(dir)
  const path = join(dir, `${record.decisionId}.json`)
  const existing = await readJsonOrAbsent(io, path)
  if (existing.present) return { decisionId: record.decisionId, applied: false }
  await io.writeText(path, `${JSON.stringify(record, null, 2)}\n`, { kind: 'createIfAbsent' })
  return { decisionId: record.decisionId, applied: true }
}

// ---------------------------------------------------------------------------------------
// Tool surface.
// ---------------------------------------------------------------------------------------

function methodTool(name, description, properties, required, execute, concurrencySafe = false) {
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
export function methodTools(resolve) {
  return [
    methodTool(
      'research_method',
      'Method emergence: turn what the run actually did into a candidate method the user can adopt or drop. op=activity appends a recorded step trace (append-only, content-addressed). op=extract mines candidates from those traces (repeated step over several targets, or an ordered window) and prints the support for each; this module ships no catalogue, so a candidate exists only if the activity contains it. op=decide applies one action to one candidate: one-shot (use once, install nothing), edit (record replacement steps once), save-skill (write .agents/skills/<name>/SKILL.md plus its manifest, project scope only), reject (never offered again), disable / enable (rename the file so every later run sees it). op=list shows candidates, installed methods and decisions. op=route asks which step the next run should take, which changes when a method is disabled. Never installs anything by itself, never writes a persona, and never writes outside the workspace.',
      {
        projectId: { type: 'string', description: 'Project id.' },
        op: { type: 'string', description: 'activity | extract | decide | list | route.' },
        steps: {
          type: 'array',
          description: 'op=activity: the steps of one trace, in order. op=decide action=edit: the replacement steps.',
          items: { type: 'object', additionalProperties: true },
        },
        source: { type: 'string', description: 'op=activity: where the trace came from (a reading session, a shell transcript, notes).' },
        candidateId: { type: 'string', description: 'op=decide: which candidate the action applies to.' },
        action: { type: 'string', description: 'op=decide: one-shot | edit | save-skill | reject | disable | enable.' },
        name: { type: 'string', description: 'Skill name ([a-z0-9._-], max 64). Defaults to a slug of the candidate steps.' },
        description: { type: 'string', description: 'One line saying when to use it. A persona ("你是…") is refused: a method is a procedure.' },
        reason: { type: 'string', description: 'Optional, in the user\'s words. Recorded, not judged.' },
        minSupport: { type: 'number', description: 'op=extract: minimum number of traces a pattern must appear in (default 1).' },
        position: { type: 'number', description: 'op=route: which step to ask for (default 0).' },
        authoredBy: { type: 'string', description: 'REPORTED author. Not verified.' },
      },
      ['projectId', 'op'],
      async (args, exec) => {
        const { workspace, io } = await resolve(exec)
        const op = String(args.op ?? '')
        if (op === 'activity') return asText(await appendActivity(workspace, args.projectId, args, io))
        if (op === 'extract') return asText(await extractCandidates(workspace, args.projectId, args, io))
        if (op === 'decide') return asText(await decideMethod(workspace, args.projectId, args, io))
        if (op === 'list') {
          return asText({
            projectId: args.projectId,
            candidates: await extractCandidates(workspace, args.projectId, { minSupport: 0 }, io),
            installed: await resolveMethods(workspace, io),
            decisions: await readMethodDecisions(workspace, args.projectId, io),
          })
        }
        if (op === 'route') return asText(await routeStep(workspace, args, io))
        throw fail(`unknown method op: ${JSON.stringify(args.op)}; use activity, extract, decide, list or route`)
      },
    ),
  ]
}
