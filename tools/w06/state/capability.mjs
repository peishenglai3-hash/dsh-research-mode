#!/usr/bin/env node
// D4-01 — a user-authored research capability, compiled from a sentence into a real skill.
//
// The pipeline is deliberately four visible states, because the failure mode this guards
// against is a system that quietly turns "I want to check citations first" into a skill
// with tools attached:
//
//   draft   → a candidate JSON under <workspace>/.agents/capabilities/candidates/
//   show    → the SKILL.md that *would* be written, printed and never installed
//   confirm → <workspace>/.agents/skills/<name>/SKILL.md  (or the profile-level root)
//   manage  → list / disable / enable / delete
//
// What confirmation does NOT do: grant the skill any network, filesystem-write, credential
// or execution ability. A SKILL.md is instructions; the manifest records the permissions
// the author asked for and states, in the file itself, that the host's tool policy is what
// actually enforces anything. A draft with `--grant` is still only a request.
//
// Usage (all paths are real; nothing is written outside --workspace / --home):
//   node tools/w06/state/capability.mjs draft   --workspace <dir> --name cite-first \
//        --request "每次读文献先查三处引用，再给一句批评" [--level project|user]
//   node tools/w06/state/capability.mjs show    --workspace <dir> --name cite-first
//   node tools/w06/state/capability.mjs modify  --workspace <dir> --name cite-first \
//        [--description "..."] [--add-step "..."] [--drop-step 2]
//   node tools/w06/state/capability.mjs confirm --workspace <dir> --name cite-first \
//        [--level project|user] [--agents-home <dir>|--dsh-home <dir>] [--user-root agents|dsh] [--force]
//   node tools/w06/state/capability.mjs list    --workspace <dir> [--agents-home <dir>]
//
// Discovery roots are not invented here. They come from the installed host provider
// (dsh-skill-filesystem 0.2.3-alpha.2, roots()): <projectRoot>/.dsh/skills (rank 100),
// <projectRoot>/.agents/skills (rank 200), <dshHome>/skills (rank 400), <agentsHome>/skills
// (rank 500). The frontmatter is `name` + `description`, which is what that provider parses.
//   node tools/w06/state/capability.mjs disable|enable --workspace <dir> --name cite-first
//   node tools/w06/state/capability.mjs delete  --workspace <dir> --name cite-first
//
// Every subcommand prints JSON to stdout; `--json` is therefore always on.

import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

const NAME = /^[a-z0-9][a-z0-9-]{1,62}$/
const MARKER = 'managed-by: research-state-capability/1'

function args(argv) {
  const out = { _: [] }
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (!token.startsWith('--')) { out._.push(token); continue }
    const key = token.slice(2)
    const next = argv[index + 1]
    if (next === undefined || next.startsWith('--')) { out[key] = true; continue }
    out[key] = next
    index += 1
  }
  return out
}

function need(options, key) {
  const value = options[key]
  if (typeof value !== 'string' || value === '') throw new Error(`missing --${key}`)
  return value
}

function skillName(options, request) {
  if (typeof options.name === 'string') {
    if (!NAME.test(options.name)) throw new Error(`--name must match ${NAME}`)
    return options.name
  }
  const slug = String(request)
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24)
  if (slug === '') throw new Error('cannot derive a name from --request; pass --name')
  return `cap-${slug}`.slice(0, 63)
}

/** Split a natural-language request into ordered steps. Deliberately dumb and inspectable. */
function stepsOf(request) {
  const parts = String(request)
    .split(/[；;。\n]+|然后|接着|再(?=[^见])/u)
    .map((part) => part.trim().replace(/[，,、：:；;\s]+$/u, ''))
    .filter((part) => part.length > 0)
  return parts.length > 0 ? parts : [String(request).trim()]
}

function descriptionOf(request) {
  const text = String(request).trim().replace(/\s+/g, ' ')
  const short = text.length > 160 ? `${text.slice(0, 157)}...` : text
  return `${short} 由用户用一句自然语言定义（候选技能，需人工确认后才写入技能目录）。`
}

const draftDir = (workspace) => join(workspace, '.agents', 'capabilities', 'candidates')
const installedDir = (workspace) => join(workspace, '.agents', 'capabilities', 'installed')

// One manifest per (name, level): the same capability may exist at project level and at
// profile level at the same time, and a single slot would make one of them unmanageable.
const manifestPath = (workspace, name, level) => join(installedDir(workspace), `${name}@${level}.json`)

async function existingManifests(workspace, name) {
  const found = []
  for (const level of ['project', 'user']) {
    try {
      found.push({ level, manifest: await readJson(manifestPath(workspace, name, level)) })
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
  }
  return found
}

/** Which level an install/disable/delete refers to. Ambiguity is an error, never a guess. */
async function resolveLevel(options, name) {
  if (options.level === 'project' || options.level === 'user') return options.level
  const found = await existingManifests(need(options, 'workspace'), name)
  if (found.length === 1) return found[0].level
  if (found.length > 1) throw new Error(`${name} is installed at more than one level; pass --level project|user`)
  return 'project'
}

function skillsRoot(options) {
  const level = options.level === 'user' ? 'user' : 'project'
  if (level === 'project') {
    // Host source (dsh-skill-filesystem 0.2.3-alpha.2, roots()): <projectRoot>/.dsh/skills
    // has rank 100 and <projectRoot>/.agents/skills has rank 200. This writes the one that
    // is described as project-agent configuration.
    return { level, root: join(need(options, 'workspace'), '.agents', 'skills') }
  }
  // User level has two real roots in the same provider: <dshHome>/skills (rank 400) and
  // <agentsHome>/skills (rank 500). On this machine only the latter exists, with nine
  // skills the host demonstrably loads, so it is the default.
  const kind = options['user-root'] === 'dsh' ? 'dsh' : 'agents'
  if (kind === 'dsh') {
    const home = typeof options['dsh-home'] === 'string' && options['dsh-home'] !== ''
      ? resolve(options['dsh-home'])
      : process.env.DSH_HOME || join(homedir(), '.dsh')
    return { level, root: join(home, 'skills'), kind }
  }
  const agentsHome = typeof options['agents-home'] === 'string' && options['agents-home'] !== ''
    ? resolve(options['agents-home'])
    : process.env.DSH_AGENTS_HOME || join(homedir(), '.agents')
  return { level, root: join(agentsHome, 'skills'), kind }
}

async function readJson(path) {
  return JSON.parse(await readFile(path, 'utf8'))
}

async function writeJson(path, value) {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`)
}

function sha256(text) {
  return createHash('sha256').update(text).digest('hex')
}

/**
 * Render SKILL.md in exactly the shape the host already loads on this machine: a YAML
 * frontmatter block with `name` and `description`, then Markdown. No invented keys.
 */
function renderSkill(candidate) {
  const steps = candidate.steps.map((step, index) => `${index + 1}. ${step}`).join('\n')
  return [
    '---',
    `name: ${candidate.name}`,
    `description: ${candidate.description.replace(/\n/g, ' ')}`,
    '---',
    '',
    `# ${candidate.title}`,
    '',
    `<!-- ${MARKER} -->`,
    '',
    '## When to use',
    '',
    candidate.whenToUse,
    '',
    '## Procedure',
    '',
    steps,
    '',
    '## Boundaries',
    '',
    ...Object.entries(candidate.permissions).map(([key, value]) => (
      value === true
        ? `- ${key}: the author asked for it. This file cannot grant it; the host tool policy decides.`
        : `- ${key}: not available to this capability. Ask the user before using it.`
    )),
    '',
    '## Declaration',
    '',
    `Created by ${candidate.author} on ${candidate.createdAt} from: "${candidate.source.request}"`,
    'This file is instructions only. Editing or reading it does not expand tool permissions.',
    '',
    `permissions declared: ${JSON.stringify(Object.keys(candidate.permissions).map((key) => [key, candidate.permissions[key]]))}`,
    '',
  ].join('\n')
}

function candidateOf(request, options, name) {
  return {
    schema: 'research/capability-candidate/0-candidate',
    frozen: false,
    name,
    title: name.replace(/-/g, ' '),
    description: descriptionOf(request),
    whenToUse: `用户要求「${String(request).trim()}」时使用。默认不联网、不写文件、不读凭据、不执行命令。`,
    steps: stepsOf(request),
    permissions: {
      network: options.grant === 'network',
      'filesystem-write': options.grant === 'filesystem-write',
      credentials: false,
      exec: options.grant === 'exec',
    },
    level: options.level === 'user' ? 'user' : 'project',
    author: 'user (reported)',
    createdAt: new Date().toISOString(),
    source: { request: String(request) },
    status: 'candidate',
  }
}

async function draft(options) {
  const request = need(options, 'request')
  const name = skillName(options, request)
  const candidate = candidateOf(request, options, name)
  const path = join(draftDir(need(options, 'workspace')), `${name}.json`)
  await writeJson(path, candidate)
  return {
    ok: true,
    step: 'draft',
    name,
    candidatePath: path,
    installed: false,
    permissions: candidate.permissions,
    skillPreview: renderSkill(candidate),
    note: 'a candidate is not a skill: nothing was written under .agents/skills and no new task can load it yet',
  }
}

async function loadCandidate(options, name) {
  return readJson(join(draftDir(need(options, 'workspace')), `${name}.json`))
}

async function show(options) {
  const name = need(options, 'name')
  const candidate = await loadCandidate(options, name)
  return { ok: true, step: 'show', name, candidatePath: join(draftDir(need(options, 'workspace')), `${name}.json`), candidate, skillPreview: renderSkill(candidate) }
}

async function modify(options) {
  const name = need(options, 'name')
  const candidate = await loadCandidate(options, name)
  const before = JSON.stringify({ description: candidate.description, steps: candidate.steps })
  if (typeof options.description === 'string') candidate.description = options.description
  if (typeof options['add-step'] === 'string') candidate.steps.push(options['add-step'])
  if (options['drop-step'] !== undefined) {
    const index = Number(options['drop-step']) - 1
    if (!Number.isInteger(index) || index < 0 || index >= candidate.steps.length) {
      throw new Error(`--drop-step must be between 1 and ${candidate.steps.length}`)
    }
    candidate.steps.splice(index, 1)
  }
  if (candidate.steps.length === 0) throw new Error('a capability with no steps is not a capability')
  candidate.updatedAt = new Date().toISOString()
  const path = join(draftDir(need(options, 'workspace')), `${name}.json`)
  await writeJson(path, candidate)
  return {
    ok: true,
    step: 'modify',
    name,
    changed: before !== JSON.stringify({ description: candidate.description, steps: candidate.steps }),
    candidate,
    skillPreview: renderSkill(candidate),
  }
}

async function confirm(options) {
  const workspace = need(options, 'workspace')
  const name = need(options, 'name')
  const candidate = await loadCandidate(options, name)
  const { level, root } = skillsRoot({ ...options, workspace })
  const dir = join(root, name)
  const skillPath = join(dir, 'SKILL.md')
  if (existsSync(skillPath) && options.force !== true) {
    const existing = await readFile(skillPath, 'utf8')
    if (!existing.includes(MARKER)) {
      throw new Error(`refusing to overwrite an unmanaged skill at ${skillPath}; pass --force only if you mean it`)
    }
  }
  const text = renderSkill(candidate)
  await mkdir(dir, { recursive: true })
  await writeFile(skillPath, text)
  const manifest = {
    schema: 'research/capability-manifest/0-candidate',
    frozen: false,
    name,
    level,
    root,
    skillPath,
    state: 'enabled',
    sha256: sha256(text),
    permissions: candidate.permissions,
    // The honest split: this file records intent, the host enforces.
    enforcement: 'the host tool policy enforces tools; a SKILL.md cannot grant network, files, credentials or exec',
    source: candidate.source,
    steps: candidate.steps.length,
    confirmedAt: new Date().toISOString(),
  }
  await writeJson(manifestPath(workspace, name, level), manifest)
  return {
    ok: true,
    step: 'confirm',
    name,
    level,
    skillPath,
    bytes: Buffer.byteLength(text),
    state: 'enabled',
    permissions: candidate.permissions,
    note: 'written as instructions only; discovery by a new session is a host behaviour, see the report',
  }
}

async function setState(options, state) {
  const workspace = need(options, 'workspace')
  const name = need(options, 'name')
  const level = await resolveLevel(options, name)
  const path = manifestPath(workspace, name, level)
  const manifest = await readJson(path)
  const skillPath = manifest.skillPath
  const disabledPath = join(dirname(skillPath), 'SKILL.disabled.md')
  if (state === 'disabled') {
    if (!existsSync(skillPath)) throw new Error(`no enabled SKILL.md at ${skillPath}`)
    await rename(skillPath, disabledPath)
  } else {
    if (!existsSync(disabledPath)) throw new Error(`no disabled skill to enable at ${disabledPath}`)
    await rename(disabledPath, skillPath)
  }
  manifest.state = state
  manifest.changedAt = new Date().toISOString()
  await writeJson(path, manifest)
  return { ok: true, step: state, name, level, skillPath, disabledPath, state, note: 'file renamed so the skill directory itself is preserved' }
}

async function list(options) {
  const workspace = need(options, 'workspace')
  const installed = []
  let files = []
  try {
    files = await readdir(installedDir(workspace))
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
  for (const file of files.filter((entry) => /@(project|user)\.json$/.test(entry)).sort()) {
    const manifest = await readJson(join(installedDir(workspace), file))
    installed.push({ name: manifest.name, level: manifest.level, state: manifest.state, skillPath: manifest.skillPath, permissions: manifest.permissions })
  }
  // Skills present in a skills root that this tool did not create are reported, never touched.
  const unmanaged = []
  for (const level of ['project', 'user']) {
    // The user root is scanned only when one is named: reading the real ~/.agents/skills by
    // default would list the user's own skills as if this tool managed them.
    if (level === 'user' && options['agents-home'] === undefined && options['dsh-home'] === undefined && options['user-root'] === undefined) continue
    let root
    try {
      root = skillsRoot({ ...options, workspace, level }).root
    } catch {
      continue
    }
    let entries = []
    try {
      entries = await readdir(root, { withFileTypes: true })
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
      continue
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const enabled = join(root, entry.name, 'SKILL.md')
      const disabled = join(root, entry.name, 'SKILL.disabled.md')
      const file = existsSync(enabled) ? enabled : existsSync(disabled) ? disabled : null
      if (file === null) continue
      if (!(await readFile(file, 'utf8')).includes(MARKER)) unmanaged.push({ level, name: entry.name, path: dirname(file) })
    }
  }
  const candidates = []
  try {
    const drafted = await readdir(draftDir(workspace))
    for (const file of drafted.filter((entry) => entry.endsWith('.json')).sort()) {
      candidates.push(file.replace(/\.json$/, ''))
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
  return { ok: true, step: 'list', workspace, installed, unmanaged, candidates }
}

async function remove(options) {
  const workspace = need(options, 'workspace')
  const name = need(options, 'name')
  const level = await resolveLevel(options, name)
  // Prefer the manifest's own path: it is the file that was actually written, and it keeps
  // working when the skill lives in a profile home resolved from different flags.
  const found = (await existingManifests(workspace, name)).find((entry) => entry.level === level)
  const dir = found ? dirname(found.manifest.skillPath) : join(skillsRoot({ ...options, workspace, level }).root, name)
  const enabled = join(dir, 'SKILL.md')
  const disabled = join(dir, 'SKILL.disabled.md')
  const present = existsSync(enabled) ? enabled : existsSync(disabled) ? disabled : null
  if (present === null) throw new Error(`no skill named ${name} at level ${level} (looked in ${dir})`)
  if (!(await readFile(present, 'utf8')).includes(MARKER)) {
    throw new Error(`refusing to delete a skill this tool did not create: ${present}`)
  }
  await rm(dir, { recursive: true, force: true })
  const manifest = manifestPath(workspace, name, level)
  const hadManifest = existsSync(manifest)
  if (hadManifest) await rm(manifest, { force: true })
  return { ok: true, step: 'delete', name, level, removed: dir, manifestRemoved: hadManifest ? manifest : null }
}

async function main() {
  const options = args(process.argv.slice(2))
  const command = options._[0]
  const table = {
    draft: () => draft(options),
    show: () => show(options),
    modify: () => modify(options),
    confirm: () => confirm(options),
    disable: () => setState(options, 'disabled'),
    enable: () => setState(options, 'enabled'),
    list: () => list(options),
    delete: () => remove(options),
  }
  if (command === undefined || table[command] === undefined) {
    throw new Error(`unknown command ${JSON.stringify(command)}; use ${Object.keys(table).join(', ')}`)
  }
  process.stdout.write(`${JSON.stringify(await table[command](), null, 2)}\n`)
}

main().catch((error) => {
  process.stdout.write(`${JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }, null, 2)}\n`)
  process.exitCode = 1
})
