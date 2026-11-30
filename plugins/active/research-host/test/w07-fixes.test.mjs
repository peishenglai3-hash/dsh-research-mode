// W07 D1 fixes found only on a real host (rt3, 2026-11-30).
//
// B-07-1: the host backend reports a missing directory as FS_NOT_FOUND, not ENOENT, so
// `exportScience` failed for a fresh project that has no reviews/ directory yet.
// B-07-2: reusing an idempotency key with a different body must refuse, not replay.
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { createProject, recordArtifact, recordReview, exportScience } from '../lib/store.js'
import { createHostIO } from '../lib/io.js'
import { createFakeHostFs, fakeCtx } from './_fixtures/host-fs.mjs'

const exec = () => ({ agent: {}, signal: AbortSignal.timeout(20000) })

// The fixture throws ENOENT for a missing directory; the real host throws FS_NOT_FOUND.
// Map it so the test exercises the host's error vocabulary rather than node's.
function hostErrorVocabulary(io) {
  return {
    ...io,
    async readdir(path) {
      try {
        return await io.readdir(path)
      } catch (error) {
        if (error?.code === 'ENOENT') {
          const mapped = new Error(`FS_NOT_FOUND: ${path}`)
          mapped.code = 'FS_NOT_FOUND'
          throw mapped
        }
        throw error
      }
    },
  }
}

async function setup() {
  const workspace = await mkdtemp(join(tmpdir(), 'research-w07-'))
  const fake = createFakeHostFs(workspace)
  const io = hostErrorVocabulary(await createHostIO(fakeCtx(fake, workspace), exec(), workspace))
  const created = await createProject(workspace, { name: 'w07 fixes' }, io)
  const recorded = await recordArtifact(workspace, created.project.id, {
    title: 'note', kind: 'note', content: 'body\n',
  }, io)
  return { workspace, io, projectId: created.project.id, artifactId: recorded.artifact.id }
}

test('a project with no reviews/ still exports (FS_NOT_FOUND is not a failure)', async () => {
  const { workspace, io, projectId } = await setup()
  const exported = await exportScience(workspace, projectId, { name: 'no-reviews' }, io)
  assert.ok(exported, 'export must not throw just because reviews/ does not exist yet')
})

test('the same idempotency key with a different body is refused, not replayed', async () => {
  const { workspace, io, projectId, artifactId } = await setup()
  const key = 'w07-key-1'
  const first = await recordReview(workspace, projectId, artifactId, {
    decision: 'accept', notes: 'first body', reviewer: 'a', idempotencyKey: key,
  }, io)
  assert.equal(first.applied, true)

  // Same key, same body: a clean replay.
  const replay = await recordReview(workspace, projectId, artifactId, {
    decision: 'accept', notes: 'first body', reviewer: 'a', idempotencyKey: key,
  }, io)
  assert.equal(replay.applied, false)
  assert.equal(replay.idempotent, true)

  // Same key, different body: refuse instead of handing back somebody else's round.
  await assert.rejects(
    () => recordReview(workspace, projectId, artifactId, {
      decision: 'reject', notes: 'DIFFERENT body', reviewer: 'a', idempotencyKey: key,
    }, io),
    (error) => {
      assert.equal(error.code, 'SCIENCE_IDEMPOTENCY_CONFLICT')
      assert.match(error.message, /decision/)
      return true
    },
  )
})
