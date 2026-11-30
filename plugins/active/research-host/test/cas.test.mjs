// D1b evidence layer: compare-and-swap and concurrent writers.
//
// The rules under test (AUTH-002 §04, second-round review C-3):
//   1. `lib/io.js` must forward an FsWriteIntent to the host `ctx.fs.writeText` and return the
//      resulting FsWriteVersion. Omitting the intent means "overwrite unconditionally" — so a
//      store that forgets it silently loses updates.
//   2. A review append is a read-modify-write. The guard must be the version from the *first*
//      read of the state that document was built from.
//   3. A conflict is an explicit, retryable error. A retry must never duplicate a round.
//   4. There is no `cas: false` / "fall back to unconditional overwrite" path.
//
// The host service is faked from its published type contract (see test/_fixtures/host-fs.mjs);
// the node backend is the real one.
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'

import {
  createProject, listProjects, recordArtifact, recordReview, sha256, verifyReview,
} from '../lib/store.js'
import { createHostIO, createNodeIO } from '../lib/io.js'
import { createFakeHostFs, fakeCtx } from './_fixtures/host-fs.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const exec = () => ({ agent: {}, signal: AbortSignal.timeout(20_000) })

async function setup() {
  const workspace = await mkdtemp(join(tmpdir(), 'research-cas-'))
  const fake = createFakeHostFs(workspace)
  const io = await createHostIO(fakeCtx(fake, workspace), exec(), workspace)
  const nodeIO = createNodeIO()
  const created = await createProject(workspace, { name: 'cas project' }, io)
  const recorded = await recordArtifact(workspace, created.project.id, {
    title: 'note', kind: 'note', content: 'evidence body\n',
  }, io)
  const projectId = created.project.id
  const artifactId = recorded.artifact.id
  const reviewPath = join(workspace, '.research', 'projects', projectId, 'reviews', `${artifactId}.json`)
  return { workspace, fake, io, nodeIO, projectId, artifactId, reviewPath }
}

test('host writeText forwards an FsWriteIntent and returns the resulting version', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'research-intent-'))
  const fake = createFakeHostFs(workspace)
  try {
    const io = await createHostIO(fakeCtx(fake, workspace), exec(), workspace)
    const content = '{"a":1}\n'
    const outcome = await io.writeText('created.json', content, { kind: 'createIfAbsent' })

    const write = fake.writes().at(-1)
    assert.deepEqual(write.expected, { kind: 'createIfAbsent' }, 'the intent must reach the host, not be dropped')
    assert.ok(write.policy && typeof write.policy === 'object', 'a sandboxPolicy must accompany every host write')
    assert.equal(write.policy.mode, 'workspace-write')
    assert.equal(outcome?.operation, 'create', 'the FsWriteOutcome must be returned to the caller')
    assert.equal(outcome?.version, sha256(content), 'the outcome must carry the version the write produced')

    // A guarded create must be refused by the host, and the refusal must not be swallowed.
    await assert.rejects(
      () => io.writeText('created.json', 'second\n', { kind: 'createIfAbsent' }),
      (error) => {
        assert.equal(error.code, 'FS_NOT_OBSERVED')
        return true
      },
    )
    assert.equal(await readFile(join(workspace, 'created.json'), 'utf8'), content, 'a refused create must not touch the file')

    // A stale guarded replace must be refused as well.
    const stale = await io.writeText('replaced.json', 'v1\n', undefined)
    await assert.rejects(
      () => io.writeText('replaced.json', 'v2\n', { kind: 'replaceIfVersion', version: `${stale.version}-stale` }),
      (error) => {
        assert.equal(error.code, 'FS_STALE_VERSION')
        return true
      },
    )
    assert.equal(await readFile(join(workspace, 'replaced.json'), 'utf8'), 'v1\n', 'a stale replace must not overwrite')

    // Omitting the intent stays unconditional on purpose: that is the host contract, and the
    // store must therefore always pass one where it needs a guard.
    await io.writeText('replaced.json', 'v3\n', undefined)
    assert.equal(fake.writes((path) => path.endsWith('replaced.json')).at(-1).expected, undefined)
    assert.equal(await readFile(join(workspace, 'replaced.json'), 'utf8'), 'v3\n')
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('project creation reserves its id with createIfAbsent, so same-name races cannot merge', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'research-create-race-'))
  const fake = createFakeHostFs(workspace)
  try {
    const io = await createHostIO(fakeCtx(fake, workspace), exec(), workspace)
    const [first, second] = await Promise.all([
      createProject(workspace, { name: 'same name' }, io),
      createProject(workspace, { name: 'same name' }, io),
    ])
    assert.notEqual(first.project.id, second.project.id, 'two concurrent creates must not share one project directory')
    assert.equal((await listProjects(workspace, io)).length, 2)

    for (const created of [first, second]) {
      const json = JSON.parse(await readFile(join(workspace, '.research', 'projects', created.project.id, 'project.json'), 'utf8'))
      assert.equal(json.id, created.project.id, 'each project.json must describe the id it lives under')
    }

    const guards = fake.writes((path) => path.endsWith('project.json')).map((call) => call.expected?.kind)
    assert.ok(guards.length >= 2)
    assert.ok(guards.every((kind) => kind === 'createIfAbsent'), `every project.json reservation must be guarded, saw ${guards.join(',')}`)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('a review append is guarded by the version from its initial read', async () => {
  const { workspace, fake, io, nodeIO, projectId, artifactId, reviewPath } = await setup()
  try {
    await recordReview(workspace, projectId, artifactId, { decision: 'accept', notes: 'round 1', reviewer: 'auditor' }, io)
    const versionAtRead = await fake.versionOf(reviewPath)
    const writesBefore = fake.writes((path) => path === reviewPath).length

    // A second writer lands between our read and our guarded write. This is exactly the window
    // the old code lost updates in.
    let interleaved = false
    fake.hooks.beforeWrite = async (path) => {
      if (interleaved || path !== reviewPath) return
      interleaved = true
      await recordReview(workspace, projectId, artifactId, { decision: 'revise', notes: 'concurrent writer', reviewer: 'other' }, nodeIO)
    }

    const result = await recordReview(
      workspace, projectId, artifactId,
      { decision: 'accept', notes: 'round 3', reviewer: 'auditor' },
      io,
      { maxAttempts: 4 },
    )
    assert.equal(interleaved, true, 'the fixture must actually have interleaved a competing write')

    const reviewWrites = fake.writes((path) => path === reviewPath).slice(writesBefore)
    assert.ok(reviewWrites.length >= 1, 'the append must reach the guarded write path')
    assert.equal(reviewWrites[0].expected?.kind, 'replaceIfVersion', 'the append must be a guarded replace')
    assert.equal(reviewWrites[0].expected.version, versionAtRead, 'the guard must be the version from the initial read')

    const stored = JSON.parse(await readFile(reviewPath, 'utf8'))
    assert.equal(stored.history.length, 3, 'the competing round must survive: a retry rebuilds from a re-read, never from a stale copy')
    const signatures = stored.history.map((round) => round.signature)
    assert.equal(new Set(signatures).size, 3, 'no round may be duplicated by the retry')
    assert.deepEqual(stored.history.map((round) => round.decision), ['accept', 'revise', 'accept'])
    assert.equal(result.review.round, 3)

    const verified = await verifyReview(workspace, projectId, artifactId, io)
    assert.equal(verified.valid, true, 'every recorded round must still verify after a conflicted append')
    assert.equal(verified.roundCount, 3)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('a persistent conflict is an explicit retryable error and never an unconditional overwrite', async () => {
  const { workspace, fake, io, nodeIO, projectId, artifactId, reviewPath } = await setup()
  try {
    await recordReview(workspace, projectId, artifactId, { decision: 'accept', notes: 'round 1', reviewer: 'auditor' }, io)
    let competing = 0
    fake.hooks.beforeWrite = async (path) => {
      if (path !== reviewPath) return
      competing += 1
      await recordReview(
        workspace, projectId, artifactId,
        { decision: 'revise', notes: `competitor ${competing}`, reviewer: 'other' },
        nodeIO,
      )
    }

    await assert.rejects(
      () => recordReview(workspace, projectId, artifactId, { decision: 'reject', notes: 'MUST-NOT-LAND', reviewer: 'auditor' }, io, { maxAttempts: 2 }),
      (error) => {
        assert.equal(error.name, 'ScienceError')
        assert.equal(error.code, 'SCIENCE_CAS_CONFLICT')
        assert.equal(error.retryable, true, 'the error must say a retry is the intended response')
        assert.match(error.message, /conflict/i)
        return true
      },
    )

    const storedText = await readFile(reviewPath, 'utf8')
    assert.equal(storedText.includes('MUST-NOT-LAND'), false, 'a conflicted write must not be force-applied')
    const stored = JSON.parse(storedText)
    assert.equal(stored.history.every((round) => round.notes !== 'MUST-NOT-LAND'), true)
    const verified = await verifyReview(workspace, projectId, artifactId, io)
    assert.equal(verified.valid, true, 'the concurrent rounds still verify')
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('retrying with the same idempotency key re-reads instead of appending a duplicate round', async () => {
  const { workspace, projectId, artifactId, reviewPath } = await setup()
  try {
    const first = await recordReview(
      workspace, projectId, artifactId,
      { decision: 'accept', notes: 'once', reviewer: 'auditor', idempotencyKey: 'request-7' },
    )
    assert.equal(first.applied, true)
    const second = await recordReview(
      workspace, projectId, artifactId,
      { decision: 'accept', notes: 'once', reviewer: 'auditor', idempotencyKey: 'request-7' },
    )
    assert.equal(second.applied, false, 'a replayed request must not append a second round')
    assert.equal(second.idempotent, true)
    const stored = JSON.parse(await readFile(reviewPath, 'utf8'))
    assert.equal(stored.history.length, 1)
    assert.equal(stored.history[0].key, 'request-7', 'the key must be recorded so the replay is checkable')
    assert.equal((await verifyReview(workspace, projectId, artifactId)).roundCount, 1)

    // A different key is a different request and does append.
    await recordReview(workspace, projectId, artifactId, { decision: 'revise', notes: 'second', reviewer: 'auditor', idempotencyKey: 'request-8' })
    assert.equal(JSON.parse(await readFile(reviewPath, 'utf8')).history.length, 2)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('the node backend honours the same guard contract, so tests exercise the real rules', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'research-node-guard-'))
  try {
    const io = createNodeIO()
    const first = await io.writeText(join(workspace, 'a.json'), '{"v":1}\n', { kind: 'createIfAbsent' })
    assert.equal(first.operation, 'create')
    await assert.rejects(
      () => io.writeText(join(workspace, 'a.json'), '{"v":2}\n', { kind: 'createIfAbsent' }),
      (error) => {
        assert.equal(error.code, 'FS_NOT_OBSERVED')
        return true
      },
    )
    const current = await io.readTextVersioned(join(workspace, 'a.json'))
    assert.equal(current.present, true)
    assert.equal(current.version, first.version, 'the version read back must be the version the write reported')
    await assert.rejects(
      () => io.writeText(join(workspace, 'a.json'), '{"v":3}\n', { kind: 'replaceIfVersion', version: 'not-the-version' }),
      (error) => {
        assert.equal(error.code, 'FS_STALE_VERSION')
        return true
      },
    )
    const updated = await io.writeText(join(workspace, 'a.json'), '{"v":4}\n', { kind: 'replaceIfVersion', version: current.version })
    assert.equal(updated.operation, 'update')
    assert.equal(await readFile(join(workspace, 'a.json'), 'utf8'), '{"v":4}\n')
    const absent = await io.readTextVersioned(join(workspace, 'missing.json'))
    assert.deepEqual(absent, { present: false, text: null, version: null })
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('no "cas: false" escape hatch exists in the evidence layer', async () => {
  for (const file of ['store.js', 'io.js', 'paths.js']) {
    const text = readFileSync(join(here, '..', 'lib', file), 'utf8')
    assert.doesNotMatch(text, /cas\s*[:=]\s*false/i, `${file} must not carry a disable-CAS switch`)
    assert.doesNotMatch(text, /disableGuard|skipGuard|forceOverwrite/i, `${file} must not carry a guard bypass`)
  }
})
