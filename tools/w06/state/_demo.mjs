// Shared plumbing for the D4 demos. Not a library: it exists so the three demos below keep
// their actual point (arbitrary entry, control hand-back, cross-session handoff) visible
// instead of drowning in project setup.
//
// A `Recorder` is a deliberately thin stand-in for "an agent working in one session": it
// holds the body of the current state in memory, appends a record per step with the previous
// tip as parent, and remembers the trace. It never decides anything a user would decide.
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { recordState } from '../../../plugins/active/research-host/lib/state.js'
import { createProject, listProjects, recordArtifact } from '../../../plugins/active/research-host/lib/store.js'

const here = dirname(fileURLToPath(import.meta.url))

/** Repository root of the worktree this script lives in. */
export const repoRoot = resolve(here, '..', '..', '..')

/** Evidence root. Sibling of the worktree, so the repository stays clean. */
export const auditRoot = resolve(repoRoot, '..', '_audit', 'w06-state')

export const demoWorkspace = () => join(auditRoot, 'workspace')

/**
 * One project per demo, reused across runs. A second run continues the same DAG, which is
 * exactly what a real second session does; the reports record which ids were appended.
 */
export async function ensureProject(workspace, name, template = 'literature-review') {
  await mkdir(workspace, { recursive: true })
  const projects = await listProjects(workspace).catch(() => [])
  const existing = projects.find((project) => project.name === name)
  if (existing) return existing.id
  const created = await createProject(workspace, { name, template })
  return created.project.id
}

export async function writeReport(dir, file, value) {
  await mkdir(dir, { recursive: true })
  const path = join(dir, file)
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`)
  return path
}

export async function readJson(path) {
  return JSON.parse(await readFile(path, 'utf8'))
}

const SECTIONS = ['questions', 'constraints', 'artifactRefs', 'unresolvedIssues', 'decisionRefs']

export class Recorder {
  constructor(workspace, projectId, processName) {
    this.workspace = workspace
    this.projectId = projectId
    this.processName = processName
    this.body = { questions: [], constraints: [], artifactRefs: [], unresolvedIssues: [], decisionRefs: [] }
    this.tip = null
    this.trace = []
  }

  /** Merge arrays by id; a later item with the same id wins. */
  absorb(patch = {}) {
    for (const section of SECTIONS) {
      const incoming = patch[section] ?? []
      if (incoming.length === 0) continue
      const map = new Map(this.body[section].map((item) => [item.id, item]))
      for (const item of incoming) map.set(item.id, item)
      this.body[section] = [...map.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    }
  }

  async artifact(input) {
    const result = await recordArtifact(this.workspace, this.projectId, input)
    return { artifactId: result.artifact.id, kind: input.kind ?? 'deliverable', title: input.title, path: result.path, created: result.created }
  }

  /**
   * Append one step. `capability` is the capability the step used; `method` is how — two
   * steps with the same capability and different methods are how "replace the method"
   * becomes visible instead of being a note in prose.
   */
  async step({ capability, method = null, note = null, rollbackOf, ...patch }) {
    this.absorb(patch)
    const record = await recordState(this.workspace, this.projectId, {
      parentStateIds: this.tip === null ? [] : [this.tip],
      rollbackOf,
      questions: this.body.questions,
      constraints: this.body.constraints,
      artifactRefs: this.body.artifactRefs,
      unresolvedIssues: this.body.unresolvedIssues,
      decisionRefs: this.body.decisionRefs,
      authoredBy: `${this.processName} session (reported)`,
      notes: note,
    })
    if (record.applied !== true) throw new Error(`step not appended: ${JSON.stringify(record)}`)
    this.tip = record.state.stateId
    const entry = {
      capability,
      method,
      stateId: record.state.stateId,
      kind: record.state.kind,
      note,
      tipCount: record.graph.tipCount,
    }
    this.trace.push(entry)
    return entry
  }
}

/** All capability names a trace touched, in order. */
export const sequenceOf = (trace) => trace.map((entry) => entry.capability)

/** True when `order` contains `sequence` as a subsequence (repeats allowed). */
export function isSubsequence(sequence, order) {
  let cursor = 0
  for (const item of order) {
    if (item === sequence[cursor]) cursor += 1
    if (cursor === sequence.length) return true
  }
  return cursor === sequence.length
}

/** Every ordering of `items`. */
export function permutations(items) {
  if (items.length <= 1) return [items]
  const out = []
  for (let index = 0; index < items.length; index += 1) {
    const rest = [...items.slice(0, index), ...items.slice(index + 1)]
    for (const tail of permutations(rest)) out.push([items[index], ...tail])
  }
  return out
}
