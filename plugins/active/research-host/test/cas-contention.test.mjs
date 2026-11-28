// Windows replace contention (W06 D1-03, H-1).
//
// The host fs reports the cross-process `ReplaceFileW EIO (Win32 1175)` race as FS_IO_ERROR, not
// FS_STALE_VERSION. W05 concluded "a conflict surfaces as FS_STALE_VERSION" — true in-process, not
// across processes. The store must retry that specific error *when the write was guarded*, and
// must keep every other FS_IO_ERROR terminal. No silent loss either way.
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { createProject, recordArtifact, recordReview } from '../lib/store.js'
import { createHostIO } from '../lib/io.js'
import { createFakeHostFs, fakeCtx } from './_fixtures/host-fs.mjs'

const REVIEW = { decision: 'revise', notes: 'round', reviewer: 'tester' }

function coded(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

async function setup() {
  const workspace = await mkdtemp(join(tmpdir(), 'research-contention-'))
  const hooks = { beforeWrite: null }
  const fake = createFakeHostFs(workspace, { hooks })
  const io = await createHostIO(fakeCtx(fake, workspace), { agent: {}, signal: AbortSignal.timeout(20000) }, workspace)
  const created = await createProject(workspace, { name: 'contention' }, io)
  const recorded = await recordArtifact(workspace, created.project.id, {
    title: 'note', kind: 'note', content: 'body\n',
  }, io)
  const reviewPath = join(workspace, '.research', 'projects', created.project.id, 'reviews', `${recorded.artifact.id}.json`)
  return { workspace, hooks, io, projectId: created.project.id, artifactId: recorded.artifact.id, reviewPath }
}

const rounds = async (path) => JSON.parse(await readFile(path, 'utf8')).history.length

test('a guarded write retries the Windows replace race and lands exactly one round', async () => {
  const { workspace, hooks, io, projectId, artifactId, reviewPath } = await setup()
  await recordReview(workspace, projectId, artifactId, REVIEW, io)
  assert.equal(await rounds(reviewPath), 1)

  let failedOnce = false
  hooks.beforeWrite = (path, expected) => {
    if (!path.includes('reviews')) return
    if (expected?.kind !== 'replaceIfVersion' || failedOnce) return
    failedOnce = true
    throw coded('FS_IO_ERROR', 'ReplaceFileW: EIO (Win32 1175): the process cannot access the file')
  }

  const second = await recordReview(workspace, projectId, artifactId, REVIEW, io)
  assert.equal(second.applied, true, 'the retry must land the round instead of failing the call')
  assert.equal(await rounds(reviewPath), 2, 'exactly one round is appended, not two')
  assert.equal(failedOnce, true, 'the injected contention must actually have fired')
})

test('a plain FS_IO_ERROR is terminal and is not retried', async () => {
  const { workspace, hooks, io, projectId, artifactId, reviewPath } = await setup()
  await recordReview(workspace, projectId, artifactId, REVIEW, io)
  hooks.beforeWrite = (path, expected) => {
    if (path.includes('reviews') && expected?.kind === 'replaceIfVersion') {
      throw coded('FS_IO_ERROR', 'no space left on device')
    }
  }
  await assert.rejects(
    () => recordReview(workspace, projectId, artifactId, REVIEW, io),
    (error) => {
      assert.equal(error.code, 'FS_IO_ERROR', 'a real IO failure keeps its own code, not CAS_CONFLICT')
      return true
    },
  )
  assert.equal(await rounds(reviewPath), 1, 'nothing is appended when the write genuinely fails')
})

test('persistent contention exhausts the bounded budget and says so', async () => {
  const { workspace, hooks, io, projectId, artifactId, reviewPath } = await setup()
  await recordReview(workspace, projectId, artifactId, REVIEW, io)
  hooks.beforeWrite = (path, expected) => {
    if (path.includes('reviews') && expected?.kind === 'replaceIfVersion') {
      throw coded('FS_IO_ERROR', 'ReplaceFileW: EIO (Win32 1175)')
    }
  }
  await assert.rejects(
    () => recordReview(workspace, projectId, artifactId, REVIEW, io, { maxAttempts: 3 }),
    (error) => {
      assert.equal(error.code, 'SCIENCE_CAS_CONFLICT')
      assert.equal(error.retryable, true)
      return true
    },
  )
  assert.equal(await rounds(reviewPath), 1, 'the failed attempts must not leave a partial round')
})
