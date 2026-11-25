// D1b path and permission rules for the evidence layer.
//
// Three separate questions, tested separately:
//   1. What may a projectId be? A single directory name — never a path, never "."/"..", never a
//      Windows reserved device, never a name that only exists after silent normalization.
//   2. Does the resolved directory stay inside <workspace>/.research/projects (junction and
//      non-canonical casing included)?
//   3. Does the same rule hold in the sibling published packages, so six copies cannot drift?
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import { tmpdir } from 'node:os'

import {
  assertProjectId, researchRoot, resolveProjectDir, resolveWorkspaceRoot,
} from '../lib/paths.js'
import { createProject, getProvenance, projectPath, recordArtifact } from '../lib/store.js'
import { inspectNotebook } from '../../research-phase2-notebook/lib/inspect.js'
import { replayPlan } from '../../research-phase2-replay/lib/plan.js'

// Vectors every implementation must refuse. These are the dangerous class: a path, a navigation
// name, a separator, or control bytes.
const SHARED_INVALID = [
  ['', 'empty'],
  ['.', 'dot'],
  ['..', 'dot-dot'],
  ['../other', 'traversal'],
  ['a/b', 'forward slash'],
  ['a\\b', 'backslash'],
  ['a:b', 'drive separator'],
  ['C:\\Windows', 'absolute win32'],
  ['/etc/passwd', 'absolute posix'],
  ['p1 ', 'trailing space'],
  ['a\u0000b', 'nul byte'],
]

// research-host is stricter than the phase2 siblings on purpose: these names resolve to something
// other than themselves on Windows (device names, trailing-dot aliases) or are simply out of the
// shape this package mints. Siblings cannot be changed from this lane (their guard lives in
// index.js), so the divergence is recorded in the D1b report rather than papered over.
const HOST_ONLY_INVALID = [
  ['p1.', 'trailing dot'],
  ['CON', 'reserved con'],
  ['nul', 'reserved nul (case-insensitive)'],
  ['com1', 'reserved com1'],
  ['lpt9', 'reserved lpt9'],
  ['x'.repeat(200), 'over-long'],
]

test('projectId is a single directory name, and nothing is silently normalized into one', async () => {
  for (const [id, label] of [...SHARED_INVALID, ...HOST_ONLY_INVALID]) {
    assert.throws(() => assertProjectId(id), /invalid project id/i, `${label}: ${JSON.stringify(id)} must be refused`)
  }

  // Silent mangling was the pre-fix behaviour: "a/b" lost its slash and became "ab", so a caller
  // that passed a path quietly wrote into a different project. Refuse, never rewrite.
  await assert.rejects(
    async () => projectPath(join(tmpdir(), 'research-paths-never-created'), 'a/b'),
    /invalid project id/i,
  )

  for (const id of ['p1', 'p1.2', 'p-1_2', '社会原子化', 'A', 'x'.repeat(64)]) {
    assert.equal(assertProjectId(id), id, `${id} must stay a legal project id`)
  }
})

test('projectPath stays under .research/projects and refuses a junction that leaves the workspace', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'research-paths-'))
  const outside = await mkdtemp(join(tmpdir(), 'research-paths-out-'))
  try {
    const inside = await createProject(workspace, { name: 'inside' })
    const expected = join(researchRoot(workspace), 'projects', inside.project.id)
    assert.equal(projectPath(workspace, inside.project.id), expected)
    assert.equal(resolveProjectDir(workspace, inside.project.id), expected)

    // A junction planted at the project directory must not move the anchor outside the workspace.
    await mkdir(join(workspace, '.research', 'projects'), { recursive: true })
    await writeFile(join(outside, 'SECRET.txt'), 'OUTSIDE_SECRET\n', 'utf8')
    try {
      await symlink(outside, join(workspace, '.research', 'projects', 'planted'), 'junction')
    } catch (error) {
      t.skip(`junction not creatable here: ${error?.code ?? error?.message}`)
      return
    }
    assert.throws(
      () => projectPath(workspace, 'planted'),
      /outside the workspace research root/,
      'a junction must not resolve a project root outside the workspace',
    )
    await assert.rejects(
      () => recordArtifact(workspace, 'planted', { title: 'x', content: 'y\n' }),
      /outside the workspace research root/,
    )
  } finally {
    await rm(workspace, { recursive: true, force: true })
    await rm(outside, { recursive: true, force: true })
  }
})

test('a non-canonical projectId is refused instead of resolving to another project through casing', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'research-paths-case-'))
  try {
    const created = await createProject(workspace, { name: 'Cased' })
    const id = created.project.id
    const upper = id.toUpperCase()
    if (upper === id) return
    assert.throws(() => projectPath(workspace, upper), /non-canonical projectId/, 'one project must not have two identities')
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('cwd resolves to exactly one workspace root, including from a project subdirectory', () => {
  const base = resolve(sep, 'w05', 'ws')
  const table = [
    [base, { workspace: base, projectId: null }],
    [join(base, '.research'), { workspace: base, projectId: null }],
    [join(base, '.research', 'projects', 'p1'), { workspace: base, projectId: 'p1' }],
    [join(base, '.research', 'projects', 'p1') + sep, { workspace: base, projectId: 'p1' }],
    // A session started deeper inside a project used to be read as its own workspace, which
    // created a second, nested .research tree. It must walk up to the owning workspace.
    [join(base, '.research', 'projects', 'p1', 'analysis'), { workspace: base, projectId: 'p1' }],
    // An ordinary workspace is not inside a research project and resolves to itself.
    [join(base, 'subdir'), { workspace: join(base, 'subdir'), projectId: null }],
  ]
  for (const [cwd, expected] of table) {
    assert.deepEqual(resolveWorkspaceRoot(cwd), expected, `cwd ${cwd} must resolve to ${JSON.stringify(expected)}`)
  }
})

test('recordArtifact refuses a source outside the workspace and a credential-like path', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'research-paths-source-'))
  const outside = await mkdtemp(join(tmpdir(), 'research-paths-source-out-'))
  try {
    await writeFile(join(outside, 'secret.txt'), 'OUTSIDE\n', 'utf8')
    const created = await createProject(workspace, { name: 'sources' })
    const projectId = created.project.id

    await assert.rejects(
      () => recordArtifact(workspace, projectId, { title: 'x', source: join(outside, 'secret.txt') }),
      /escapes|outside/i,
      'an absolute source outside the workspace must be refused',
    )
    await assert.rejects(
      () => recordArtifact(workspace, projectId, { title: 'x', source: '../../secret.txt' }),
      /escapes|outside/i,
      'a traversing source must be refused',
    )
    await writeFile(join(workspace, '.env'), 'SECRET=1\n', 'utf8')
    await assert.rejects(
      () => recordArtifact(workspace, projectId, { title: 'x', source: '.env' }),
      /credential-like/,
    )
  } finally {
    await rm(workspace, { recursive: true, force: true })
    await rm(outside, { recursive: true, force: true })
  }
})

test('the published sibling packages refuse the shared projectId vectors too', async () => {
  // The six cwd/workspace resolvers and the projectId guards are duplicated across separately
  // published packages, so they cannot import one module. They must still agree; this pins the
  // agreement to a vector table instead of to a comment.
  const workspace = await mkdtemp(join(tmpdir(), 'research-paths-siblings-'))
  try {
    const created = await createProject(workspace, { name: 'shared' })
    const id = created.project.id
    for (const [candidate, label] of SHARED_INVALID) {
      assert.throws(() => projectPath(workspace, candidate), /invalid project id/i, `host: ${label}`)
      await assert.rejects(() => inspectNotebook(workspace, candidate, 'x.ipynb'), /invalid projectId/, `notebook: ${label}`)
      await assert.rejects(() => replayPlan(workspace, candidate), /invalid projectId/, `replay: ${label}`)
    }

    // Positive controls: a legitimate id must still reach the file layer in every package.
    await assert.rejects(() => inspectNotebook(workspace, id, 'missing.ipynb'), /ENOENT/, 'notebook: a valid id reaches the file read')
    const recorded = await recordArtifact(workspace, id, { title: 'seed', content: 'x\n' })
    const provenance = await getProvenance(workspace, id, recorded.artifact.id)
    assert.equal(provenance.payloadVerified, true)
    const plan = await replayPlan(workspace, id)
    assert.equal(plan.project.id, id)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})
