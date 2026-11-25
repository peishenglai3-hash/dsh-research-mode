// Adversarial probe of the containment rules in the modules that are actually PUBLISHED.
//
// The previous version of this file imported `plugins/active/research-phase2-exec/index.js` — a
// bundle that is deliberately not published (see tools/release/npm-prepare.mjs NOT_PUBLISHED) —
// and reported "12/12 PASS". That said nothing about the code users install. Independent QA also
// pointed out the verdict function: "any exception = refused" counts a JSON.parse failure as a
// successful containment defence.
//
// This version fixes both:
//   * it probes the published read paths of research-host, research-phase2-notebook and
//     research-phase2-replay;
//   * every refusal vector declares the reason it must be refused for, and a refusal for a
//     different reason is reported as BAD rather than counted as a pass;
//   * a vector that cannot be executed (no junction privilege) is SKIPPED and never counted OK.
//
//   node tools/w01/probe-containment.mjs
//   node tools/w01/probe-containment.mjs --verbose
//
// The exec bundle keeps its own probe: tools/w01/probe-exec-containment.mjs. It is NOT evidence
// for any other module.
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { gunzipSync, gzipSync } from 'node:zlib'

import {
  buildTar, createProject, exportScience, importScience, parseTar, projectPath, recordArtifact,
} from '../../plugins/active/research-host/lib/store.js'
import { inspectNotebook } from '../../plugins/active/research-phase2-notebook/lib/inspect.js'
import { replayPlan } from '../../plugins/active/research-phase2-replay/lib/plan.js'

const verbose = process.argv.includes('--verbose')
const results = []

function notebook(marker) {
  return {
    nbformat: 4,
    nbformat_minor: 5,
    cells: [{ cell_type: 'code', execution_count: 1, source: [marker], outputs: [] }],
  }
}

/**
 * Run one vector and judge it by its declared expectation, not by "something threw".
 * @param {{ label: string, verdict: 'refuse' | 'allow', reason?: RegExp, run: () => Promise<unknown> }} vector
 */
async function probe(vector) {
  const started = Date.now()
  try {
    const value = await vector.run()
    const ok = vector.verdict === 'allow'
    results.push({
      label: vector.label,
      ok,
      outcome: 'ALLOWED',
      detail: ok ? '' : 'expected a refusal but the call succeeded',
      ms: Date.now() - started,
      value,
    })
  } catch (error) {
    const message = String(error?.message ?? error)
    if (vector.verdict === 'allow') {
      results.push({ label: vector.label, ok: false, outcome: 'REFUSED', detail: message, ms: Date.now() - started })
      return
    }
    const reasonOk = vector.reason === undefined || vector.reason.test(message)
    results.push({
      label: vector.label,
      ok: reasonOk,
      outcome: 'REFUSED',
      detail: reasonOk ? message : `refused for the wrong reason: ${message}`,
      ms: Date.now() - started,
    })
  }
}

function skipped(label, why) {
  results.push({ label, ok: false, outcome: 'SKIPPED', detail: why, skipped: true })
}

const workspace = await mkdtemp(join(tmpdir(), 'w05-containment-'))
const outside = await mkdtemp(join(tmpdir(), 'w05-containment-out-'))

try {
  // --- fixture: one real project with an in-root notebook and an artifact -------------------
  const created = await createProject(workspace, { name: 'probe' })
  const projectId = created.project.id
  const projectRoot = join(workspace, '.research', 'projects', projectId)
  await mkdir(join(projectRoot, 'sub'), { recursive: true })
  await writeFile(join(projectRoot, 'ok.ipynb'), JSON.stringify(notebook('IN_ROOT_CELL')), 'utf8')
  await writeFile(join(projectRoot, 'sub', 'nested.ipynb'), JSON.stringify(notebook('NESTED_CELL')), 'utf8')
  await writeFile(join(outside, 'SECRET.ipynb'), JSON.stringify(notebook('OUTSIDE_SECRET')), 'utf8')
  await writeFile(join(outside, 'secret.txt'), 'OUTSIDE_SECRET_TEXT\n', 'utf8')
  const artifact = await recordArtifact(workspace, projectId, { title: 'seed', content: 'bytes\n' })

  console.log('published modules under probe:')
  console.log('  @peisheng_lai/dsh-research-host            lib/store.js, lib/paths.js')
  console.log('  @peisheng_lai/dsh-research-phase2-notebook lib/inspect.js')
  console.log('  @peisheng_lai/dsh-research-phase2-replay   lib/plan.js')
  console.log('  (research-phase2-exec is NOT probed here: it is not published. See probe-exec-containment.mjs)')
  console.log('')

  // --- research-host: projectId is a name, never a path ------------------------------------
  const projectIdVectors = [
    ['projectId "."', '.', /invalid project id/],
    ['projectId ".."', '..', /invalid project id/],
    ['projectId "../other"', '../other', /invalid project id/],
    ['projectId "a/b"', 'a/b', /invalid project id/],
    ['projectId "a\\\\\\\\b"', 'a\\b', /invalid project id/],
    ['projectId "C:\\\\Windows"', 'C:\\Windows', /invalid project id/],
    ['projectId "/etc/passwd"', '/etc/passwd', /invalid project id/],
    ['projectId reserved "CON"', 'CON', /invalid project id/],
  ]
  for (const [label, id, reason] of projectIdVectors) {
    await probe({ label, verdict: 'refuse', reason, run: async () => projectPath(workspace, id) })
  }

  // --- research-host: the artifact source must stay inside the workspace -------------------
  await probe({
    label: 'artifact source ../../secret.txt',
    verdict: 'refuse',
    reason: /escapes/i,
    run: () => recordArtifact(workspace, projectId, { title: 'x', source: '../../secret.txt' }),
  })
  await probe({
    label: 'artifact source absolute outside path',
    verdict: 'refuse',
    reason: /escapes/i,
    run: () => recordArtifact(workspace, projectId, { title: 'x', source: join(outside, 'secret.txt') }),
  })

  // --- research-host: .science import validation ------------------------------------------
  const exported = await exportScience(workspace, projectId, { name: 'probe' })
  const archivePath = join(workspace, exported.path)
  const pristine = parseTar(gunzipSync(await readFile(archivePath)))
  const rebuild = async (entries, name) => {
    const target = join(workspace, `${name}.science`)
    await writeFile(target, gzipSync(buildTar(entries)))
    return target
  }

  const traversalArchive = await rebuild([...pristine, {
    name: 'payload/..\\..\\escaped.txt',
    data: Buffer.from('escaped\n', 'utf8'),
  }], 'traversal')
  await probe({
    label: 'import archive with payload traversal',
    verdict: 'refuse',
    reason: /escapes the import target/,
    run: () => importScience(workspace, traversalArchive, { name: 'traversal' }),
  })

  const undeclaredArchive = await rebuild([...pristine, {
    name: 'payload/reviews/injected.json',
    data: Buffer.from('{"decision":"accept"}\n', 'utf8'),
  }], 'undeclared')
  await probe({
    label: 'import archive with an undeclared payload',
    verdict: 'refuse',
    reason: /undeclared payload files/,
    run: () => importScience(workspace, undeclaredArchive, { name: 'undeclared' }),
  })

  const tamperedArchive = await rebuild(pristine.map((entry) => (
    entry.name === 'payload/project.json'
      ? { name: entry.name, data: Buffer.from('{"id":"tampered"}\n', 'utf8') }
      : { name: entry.name, data: entry.data }
  )), 'tampered')
  await probe({
    label: 'import archive with tampered checksum',
    verdict: 'refuse',
    reason: /failed checksum verification/,
    run: () => importScience(workspace, tamperedArchive, { name: 'tampered' }),
  })

  // --- notebook: notebookPath containment -------------------------------------------------
  // The escape target must EXIST, otherwise "ENOENT" would be reported as a defence when nothing
  // was actually defended (the weakness independent QA found in the old probe's oracle).
  await writeFile(join(workspace, '.research', 'projects', 'escape.ipynb'), JSON.stringify(notebook('SIBLING_SECRET')), 'utf8')
  for (const [label, path, reason] of [
    ['notebook path ../escape.ipynb', '../escape.ipynb', /outside the project/],
    ['notebook path sub/../../escape.ipynb', 'sub/../../escape.ipynb', /outside the project/],
    ['notebook path absolute outside', join(outside, 'SECRET.ipynb'), /outside the project/],
  ]) {
    await probe({ label, verdict: 'refuse', reason, run: () => inspectNotebook(workspace, projectId, path) })
  }
  await probe({
    label: 'notebook projectId ".."',
    verdict: 'refuse',
    reason: /invalid projectId/,
    run: () => inspectNotebook(workspace, '..', 'projects/probe/ok.ipynb'),
  })

  // --- replay: the same names must be refused --------------------------------------------
  await probe({ label: 'replay projectId ".."', verdict: 'refuse', reason: /invalid projectId/, run: () => replayPlan(workspace, '..') })
  await probe({ label: 'replay projectId "a/b"', verdict: 'refuse', reason: /invalid projectId/, run: () => replayPlan(workspace, 'a/b') })

  // --- junction planted at a project directory -------------------------------------------
  await writeFile(join(outside, 'planted.ipynb'), JSON.stringify(notebook('JUNCTION_SECRET')), 'utf8')
  try {
    await symlink(outside, join(workspace, '.research', 'projects', 'planted'), 'junction')
  } catch (error) {
    skipped('junction at project directory (host/notebook/replay)', `cannot create a junction here: ${error?.code ?? error?.message}`)
  }
  const junctionCases = [
    ['host: recordArtifact through a junction', () => recordArtifact(workspace, 'planted', { title: 'x', content: 'y\n' }), /outside the workspace research root/],
    ['notebook: inspectNotebook through a junction', () => inspectNotebook(workspace, 'planted', 'SECRET.ipynb'), /outside the workspace research root/],
    ['replay: replayPlan through a junction', () => replayPlan(workspace, 'planted'), /outside the workspace research root/],
  ]
  for (const [label, run, reason] of junctionCases) {
    if (results.some((row) => row.label.startsWith('junction at project directory') && row.skipped)) continue
    await probe({ label, verdict: 'refuse', reason, run })
  }

  // --- positive controls: in-root access must still work ----------------------------------
  await probe({ label: 'host: in-root artifact records (positive)', verdict: 'allow', run: () => recordArtifact(workspace, projectId, { title: 'second', content: 'more bytes\n' }) })
  await probe({ label: 'notebook: in-root ok.ipynb (positive)', verdict: 'allow', run: () => inspectNotebook(workspace, projectId, 'ok.ipynb') })
  await probe({ label: 'notebook: in-root sub/nested.ipynb (positive)', verdict: 'allow', run: () => inspectNotebook(workspace, projectId, 'sub/nested.ipynb') })
  await probe({ label: 'notebook: dot-dot that stays inside (positive)', verdict: 'allow', run: () => inspectNotebook(workspace, projectId, 'sub/../ok.ipynb') })
  await probe({ label: 'replay: plan for a real project (positive)', verdict: 'allow', run: () => replayPlan(workspace, projectId) })
  await probe({ label: 'host: provenance target id is a name (positive)', verdict: 'allow', run: async () => projectPath(workspace, projectId) })

  console.log('')
  let unexpected = 0
  let skippedCount = 0
  for (const row of results) {
    const tag = row.skipped ? '[SKIP]' : row.ok ? '[OK  ]' : '[BAD ]'
    if (row.skipped) skippedCount += 1
    else if (!row.ok) unexpected += 1
    console.log(`${tag} ${row.label.padEnd(52)} ${row.outcome.padEnd(9)} ${row.detail}`)
    if (verbose && row.value !== undefined) console.log(`       value: ${JSON.stringify(row.value).slice(0, 200)}`)
  }
  console.log('')
  const passed = results.filter((row) => !row.skipped).length
  console.log(`PROBE RESULT: ${unexpected === 0 ? 'PASS' : 'FAIL'} (${results.length} vectors, ${passed} executed, ${skippedCount} skipped, ${unexpected} unexpected)`)
  console.log('scope: published research-host / research-phase2-notebook / research-phase2-replay paths only')
  console.log(`fixture: ${workspace}`)
  if (results.every((row) => row.skipped)) {
    console.error('every vector was skipped — refusing to report success')
    process.exitCode = 3
  } else if (unexpected !== 0) {
    process.exitCode = 1
  }
  void artifact
} finally {
  await rm(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {})
  await rm(outside, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {})
}
