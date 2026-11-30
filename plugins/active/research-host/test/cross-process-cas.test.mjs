// D1b: the CAS has to hold across processes, not just across awaits in one test file.
//
// Four separate Node processes append a review round to the same artifact at the same time. If the
// read-modify-write is unguarded, rounds are lost silently; if the guard is "check then write"
// without a critical section, the same thing happens one layer lower. The assertion is the count
// and the unicity of rounds, not that no one ever retries.
import assert from 'node:assert/strict'
import test from 'node:test'
import { execFile } from 'node:child_process'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { tmpdir } from 'node:os'
import { promisify } from 'node:util'

import { createProject, recordArtifact, recordReview, verifyReview } from '../lib/store.js'

const run = promisify(execFile)
const here = dirname(fileURLToPath(import.meta.url))
const storeUrl = pathToFileURL(join(here, '..', 'lib', 'store.js')).href

const CONTENDERS = 4

test(`${CONTENDERS} processes appending at once lose no round and duplicate none`, async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'research-xproc-'))
  try {
    const project = await createProject(workspace, { name: 'cross process' })
    const projectId = project.project.id
    const artifact = await recordArtifact(workspace, projectId, { title: 'x', content: 'body\n' })
    const artifactId = artifact.artifact.id
    await recordReview(workspace, projectId, artifactId, { decision: 'accept', notes: 'parent round', reviewer: 'parent' })

    const childScript = join(workspace, 'append-round.mjs')
    await writeFile(childScript, [
      `import { recordReview } from ${JSON.stringify(storeUrl)}`,
      'const [workspace, projectId, artifactId, notes] = process.argv.slice(2)',
      "const result = await recordReview(workspace, projectId, artifactId,",
      "  { decision: 'revise', notes, reviewer: `proc-${process.pid}` },",
      '  undefined, { maxAttempts: 40 })',
      'console.log(JSON.stringify({ applied: result.applied, round: result.review.round }))',
    ].join('\n'), 'utf8')

    const results = await Promise.all(Array.from({ length: CONTENDERS }, (_, index) => run(
      process.execPath,
      [childScript, workspace, projectId, artifactId, `child-${index}`],
      { cwd: workspace, timeout: 60_000, windowsHide: true },
    )))

    const reported = results.map((result) => JSON.parse(result.stdout.trim()))
    assert.equal(reported.filter((row) => row.applied).length, CONTENDERS, 'every contender must report that its round was applied')

    const reviewPath = join(workspace, '.research', 'projects', projectId, 'reviews', `${artifactId}.json`)
    const stored = JSON.parse(await readFile(reviewPath, 'utf8'))
    assert.equal(stored.history.length, 1 + CONTENDERS, `every round must survive, saw ${stored.history.length}`)
    const signatures = stored.history.map((round) => round.signature)
    assert.equal(new Set(signatures).size, stored.history.length, 'no round may be duplicated')
    const notes = stored.history.map((round) => round.notes)
    for (let index = 0; index < CONTENDERS; index += 1) {
      assert.ok(notes.includes(`child-${index}`), `lost round from child-${index}`)
    }

    const verified = await verifyReview(workspace, projectId, artifactId)
    assert.equal(verified.valid, true)
    assert.equal(verified.roundCount, 1 + CONTENDERS)

    // A lock is only an implementation detail; it must not survive as debris.
    const leftovers = (await readdir(dirname(reviewPath))).filter((name) => name.endsWith('.lock'))
    assert.deepEqual(leftovers, [], `no lock file may outlive the operation, found ${leftovers.join(', ')}`)
  } finally {
    // Windows can keep a handle briefly after the children exit (indexer, AV), and a bare
    // recursive rm surfaces that as EBUSY.
    await rm(workspace, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
  }
})
