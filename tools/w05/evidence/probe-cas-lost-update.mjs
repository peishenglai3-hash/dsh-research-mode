// Independent CAS probe for the evidence layer (D1b).
//
// Runnable before and after the fix, and it prints numbers instead of an opinion:
//   node tools/w05/evidence/probe-cas-lost-update.mjs
//
// What it measures:
//   1. concurrent-append: N processes append one review round each to one artifact; how many
//      rounds actually survive, and how many distinct signatures there are.
//   2. no-retry-duplication: with the same idempotency key replayed, does the round count grow?
//   3. createIfAbsent: two same-name project creations racing — one id or two?
//
// Exit code 0 only when every invariant holds.
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { tmpdir } from 'node:os'
import { promisify } from 'node:util'

import { createProject, listProjects, recordArtifact, recordReview } from '../../../plugins/active/research-host/lib/store.js'
import { createNodeIO } from '../../../plugins/active/research-host/lib/io.js'

const run = promisify(execFile)
const here = dirname(fileURLToPath(import.meta.url))
const storeUrl = pathToFileURL(join(here, '..', '..', '..', 'plugins', 'active', 'research-host', 'lib', 'store.js')).href
const CONTENDERS = 6

const workspace = await mkdtemp(join(tmpdir(), 'w05-cas-probe-'))
const failures = []
function check(label, ok, detail) {
  if (!ok) failures.push(`${label}: ${detail}`)
  console.log(`${ok ? '[OK  ]' : '[BAD ]'} ${label.padEnd(46)} ${detail}`)
}

try {
  const project = await createProject(workspace, { name: 'cas probe' })
  const projectId = project.project.id
  const artifact = await recordArtifact(workspace, projectId, { title: 'x', content: 'body\n' })
  const artifactId = artifact.artifact.id
  const io = createNodeIO()
  console.log(`workspace: ${workspace}`)
  console.log(`project:   ${projectId}`)
  console.log(`artifact:  ${artifactId}`)

  // 1) concurrent append from separate processes
  await recordReview(workspace, projectId, artifactId, { decision: 'accept', notes: 'baseline', reviewer: 'probe' }, io)
  const reviewPath = join(workspace, '.research', 'projects', projectId, 'reviews', `${artifactId}.json`)
  const childPath = join(workspace, 'append.mjs')
  await writeFile(childPath, [
    `import { recordReview } from ${JSON.stringify(storeUrl)}`,
    'const [workspace, projectId, artifactId, notes, key] = process.argv.slice(2)',
    "const result = await recordReview(workspace, projectId, artifactId,",
    "  { decision: 'revise', notes, reviewer: `proc-${process.pid}`, idempotencyKey: key || undefined },",
    '  undefined, { maxAttempts: 40 })',
    'console.log(JSON.stringify({ applied: result.applied ?? null, round: result.review.round }))',
  ].join('\n'), 'utf8')

  const runs = await Promise.all(Array.from({ length: CONTENDERS }, (_, index) => run(
    process.execPath,
    [childPath, workspace, projectId, artifactId, `child-${index}`],
    { cwd: workspace, timeout: 60_000, windowsHide: true },
  ).then((result) => result.stdout.trim()).catch((error) => `ERR ${String(error?.stderr ?? error?.message ?? error).split('\n').at(-2) ?? 'child failed'}`)))
  const bad = runs.filter((line) => line.startsWith('ERR'))
  if (bad.length > 0) console.log(`  child errors: ${bad.join(' | ')}`)

  const stored = JSON.parse(await readFile(reviewPath, 'utf8'))
  const signatures = stored.history.map((round) => round.signature)
  const lost = (1 + CONTENDERS) - stored.history.length
  check('concurrent append keeps every round', lost === 0, `rounds=${stored.history.length} expected=${1 + CONTENDERS} lost=${lost}`)
  check('no duplicated round', new Set(signatures).size === stored.history.length, `distinct_signatures=${new Set(signatures).size}/${stored.history.length}`)
  for (let index = 0; index < CONTENDERS; index += 1) {
    const present = stored.history.some((round) => round.notes === `child-${index}`)
    check(`child-${index} round survived`, present, present ? 'present' : 'MISSING')
  }

  // 2) replay with the same idempotency key must not add a round
  const before = JSON.parse(await readFile(reviewPath, 'utf8')).history.length
  const first = await recordReview(workspace, projectId, artifactId, { decision: 'accept', notes: 'replay', reviewer: 'probe', idempotencyKey: 'key-1' }, io)
  const second = await recordReview(workspace, projectId, artifactId, { decision: 'accept', notes: 'replay', reviewer: 'probe', idempotencyKey: 'key-1' }, io)
  const after = JSON.parse(await readFile(reviewPath, 'utf8')).history.length
  check('same idempotency key adds no round', after === before + 1, `before=${before} after=${after} applied=${String(first.applied)}/${String(second.applied)}`)

  // 3) concurrent same-name project creation
  const raced = await Promise.all([
    createProject(workspace, { name: 'raced' }, io),
    createProject(workspace, { name: 'raced' }, io),
  ])
  const ids = raced.map((row) => row.project.id)
  check('same-name creates get distinct identities', ids[0] !== ids[1], `ids=${ids.join(',')}`)
  check('both projects are listable', (await listProjects(workspace, io)).length >= 3, `projects=${(await listProjects(workspace, io)).length}`)
} finally {
  await rm(workspace, { recursive: true, force: true })
}

console.log('')
console.log(`PROBE RESULT: ${failures.length === 0 ? 'PASS' : `FAIL (${failures.length} invariant(s) broken)`}`)
if (failures.length > 0) {
  for (const failure of failures) console.log(`  - ${failure}`)
  process.exitCode = 1
}
