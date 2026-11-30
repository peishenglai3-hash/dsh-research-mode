// One place that answers "which workspace?" and "is this a project id?".
//
// Before this module the same two answers were written out six times (host/litdb/notebook/replay/
// exec/hub) with small differences, so a harden applied to one copy left the others open. Inside
// this package every caller now goes through here. The phase2 bundles are published separately and
// cannot import another package, so their copies stay where they are and are held to the same
// vector table by test/paths.test.mjs instead of by a comment.
import { realpathSync } from 'node:fs'
import { basename, join, resolve, sep } from 'node:path'

import { INVALID_PROJECT_ID, ScienceError } from './errors.js'

/** Longest project id this package will mint or accept. */
export const PROJECT_ID_MAX = 64

// A project id is a single directory name. Letters and numbers (any script), plus `. _ -`.
const ID_SHAPE = /^[\p{Letter}\p{Number}._-]+$/u
// Windows device names are not directory names. `CON`, `nul.txt`, `com1` all resolve to a device,
// so a project called "con" would silently stop being a directory at all.
const RESERVED_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i

function invalid(id, why) {
  return new ScienceError(`invalid project id: ${JSON.stringify(id)} (${why})`, { code: INVALID_PROJECT_ID })
}

/**
 * Assert that `value` is a project id and return it unchanged.
 *
 * It is never normalized: a caller that passes `a/b` gets an error, not a project named `ab`.
 * @param {unknown} value candidate id
 * @returns {string} the same id
 */
export function assertProjectId(value) {
  const id = typeof value === 'string' ? value : String(value ?? '')
  if (id === '') throw invalid(id, 'empty')
  if (id.length > PROJECT_ID_MAX) throw invalid(id, `longer than ${PROJECT_ID_MAX} characters`)
  if (id === '.' || id === '..') throw invalid(id, 'directory navigation is not a name')
  if (id.startsWith('..')) throw invalid(id, 'a leading ".." is ambiguous with traversal')
  if (!ID_SHAPE.test(id)) throw invalid(id, 'only letters, numbers, dot, underscore and hyphen are allowed')
  if (id.endsWith('.')) throw invalid(id, 'a trailing dot aliases another name on Windows')
  if (RESERVED_NAME.test(id)) throw invalid(id, 'a reserved device name is not a directory')
  return id
}

/**
 * @param {string} workspace absolute or relative workspace root
 * @returns {string} absolute `<workspace>/.research`
 */
export function researchRoot(workspace) {
  return join(resolve(workspace), '.research')
}

/**
 * @param {string} workspace workspace root
 * @returns {string} absolute `<workspace>/.research/projects`
 */
export function projectsRoot(workspace) {
  return join(researchRoot(workspace), 'projects')
}

function canonical(path) {
  // realpath resolves junctions and symlinks; when the path does not exist (the normal case for a
  // project that is about to be created) the spelled path is already the answer.
  try {
    return realpathSync.native(path)
  } catch {
    return resolve(path)
  }
}

function sameOrInside(base, candidate) {
  const windows = process.platform === 'win32'
  const a = windows ? base.toLowerCase() : base
  const b = windows ? candidate.toLowerCase() : candidate
  return b === a || b.startsWith(a.endsWith(sep) ? a : a + sep)
}

/**
 * Assert `candidate` is `base` or inside it, and return it resolved.
 * @param {string} base directory that must contain the candidate
 * @param {string} candidate path to check
 * @param {string} [label] what the candidate is, for the error message
 * @returns {string} resolved candidate
 */
export function assertInside(base, candidate, label = 'path') {
  const root = resolve(base)
  const path = resolve(candidate)
  if (!sameOrInside(root, path)) {
    throw new ScienceError(`${label} escapes ${root}: ${candidate}`)
  }
  return path
}

/**
 * Resolve `<workspace>/.research/projects/<id>` and prove it is really there.
 *
 * Containment is anchored at the projects directory *after realpath*, because a junction planted
 * at the project directory would otherwise make the trust anchor something the caller chose. The
 * id must also be the directory's real name, so one project cannot have two identities through
 * case folding.
 * @param {string} workspace workspace root
 * @param {string} id project id
 * @returns {string} absolute project directory
 */
export function resolveProjectDir(workspace, id) {
  const safe = assertProjectId(id)
  const anchor = canonical(projectsRoot(workspace))
  const candidate = join(anchor, safe)
  const real = canonical(candidate)
  if (!sameOrInside(anchor, real)) {
    throw new ScienceError('project path is outside the workspace research root')
  }
  const actual = basename(real)
  if (actual !== safe) {
    throw new ScienceError(`non-canonical projectId: ${safe} (directory is ${actual})`)
  }
  return candidate
}

const PROJECT_IN_CWD = /^(.*)[/\\]\.research[/\\]projects[/\\]([^/\\]+)(?:[/\\].*)?$/i

/**
 * Derive the workspace root from a session cwd.
 *
 * A research session is started either in the workspace, in `<workspace>/.research`, or in
 * `<workspace>/.research/projects/<id>` (and sometimes deeper). Every one of those must map back
 * to the single workspace, otherwise a nested `.research` tree appears next to the real one.
 * Nothing is guessed: a cwd that is not inside a research tree is its own workspace.
 * @param {string} cwd session working directory
 * @returns {{ workspace: string, projectId: string | null }} the owning workspace and, when known,
 *   the project the cwd belonged to
 */
export function resolveWorkspaceRoot(cwd) {
  const text = String(cwd ?? '')
  if (text === '') throw new ScienceError('workspace root: cwd is required')
  const trimmed = text.replace(/[/\\]+$/, '')
  const normalized = trimmed === '' || /^[A-Za-z]:$/.test(trimmed) ? resolve(text) : trimmed

  const match = normalized.match(PROJECT_IN_CWD)
  if (match) {
    const workspace = match[1] === '' ? sep : match[1]
    let projectId = null
    try {
      projectId = assertProjectId(match[2])
    } catch {
      // A path shaped like a project directory whose last segment is not a legal id is not a
      // project. Report the workspace and no id rather than inventing one.
      projectId = null
    }
    return { workspace, projectId }
  }

  if (basename(normalized) === '.research') {
    return { workspace: resolve(normalized, '..'), projectId: null }
  }
  return { workspace: normalized, projectId: null }
}
