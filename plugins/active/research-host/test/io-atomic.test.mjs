// D1b: artifact payload publication.
//
// A payload is content-addressed, so a half-written file is not merely ugly — it is a *lie* about
// its own identity until the next full write. Payload bytes must therefore be published by
// temp-file + rename, never by writing the destination in place, and a failed publication must
// leave neither a partial payload nor a temp file behind.
//
// Atomicity is asserted by construction (the mechanism is visible and checked) plus by product
// behaviour (cleanup, confinement). It is NOT asserted by racing a reader against a writer: that
// observation is timing-dependent and would report failure for unrelated reasons. The D1b report
// records this as a deliberate limit.
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'

import { createHostIO, createNodeIO } from '../lib/io.js'
import { createProject, recordArtifact } from '../lib/store.js'
import { createFakeHostFs, fakeCtx } from './_fixtures/host-fs.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const exec = () => ({ agent: {}, signal: AbortSignal.timeout(20_000) })

test('payload publication is a temp-file + rename, not an in-place write', async () => {
  const source = readFileSync(join(here, '..', 'lib', 'io.js'), 'utf8')
  assert.match(source, /rename\(/, 'byte publication must rename a finished temp file into place')
  assert.doesNotMatch(
    source,
    /writeFile\(\s*hostPath\(/,
    'writing bytes straight to the destination is not atomic and must not come back',
  )
})

test('a published payload is exact, and no temp residue survives', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'research-atomic-'))
  try {
    const io = createNodeIO()
    const directory = join(workspace, 'payloads')
    const destination = join(directory, 'blob')
    const first = Buffer.from('first version\n', 'utf8')
    await io.writeBytes(destination, first)
    assert.deepEqual(await readFile(destination), first)

    const second = Buffer.from('second version, longer\n', 'utf8')
    await io.writeBytes(destination, second)
    assert.deepEqual(await readFile(destination), second, 'the replacement must be complete')

    const leftovers = (await readdir(directory)).filter((name) => name !== 'blob')
    assert.deepEqual(leftovers, [], `no temp file may survive a publish, found ${leftovers.join(', ')}`)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('a failed publication leaves neither a partial payload nor a temp file', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'research-atomic-fail-'))
  try {
    const io = createNodeIO()
    // The destination's parent is a regular file, so publication cannot succeed.
    const blocking = join(workspace, 'blocking-file')
    await writeFile(blocking, 'not a directory\n', 'utf8')
    const destination = join(blocking, 'blob')
    await assert.rejects(() => io.writeBytes(destination, Buffer.from('x\n', 'utf8')))
    const leftovers = (await readdir(workspace)).filter((name) => name !== 'blocking-file')
    assert.deepEqual(leftovers, [], 'nothing may be left behind when publication fails')
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('a host-backed payload write cannot leave the workspace and carries the write policy path', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'research-atomic-host-'))
  try {
    const fake = createFakeHostFs(workspace)
    const io = await createHostIO(fakeCtx(fake, workspace), exec(), workspace)
    await assert.rejects(
      () => io.writeBytes('../../escape.bin', Buffer.from('x', 'utf8')),
      /escapes workspace/,
      'a payload path outside the workspace must be refused before any write',
    )
    const project = await createProject(workspace, { name: 'payload host' }, io)
    const recorded = await recordArtifact(workspace, project.project.id, { title: 'note', content: 'body\n' }, io)
    assert.equal(recorded.created, true)
    const payload = join(workspace, '.research', 'projects', project.project.id, 'artifacts', recorded.artifact.id)
    assert.equal(await readFile(payload, 'utf8'), 'body\n')
    // The payload directory holds exactly the pair: the bytes and their sidecar.
    const files = (await readdir(dirname(payload))).sort()
    assert.deepEqual(files, [recorded.artifact.id, `${recorded.artifact.id}.json`].sort())
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('a payload whose bytes do not match its content address is refused, not overwritten', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'research-atomic-collide-'))
  try {
    const io = createNodeIO()
    const project = await createProject(workspace, { name: 'collide' })
    const recorded = await recordArtifact(workspace, project.project.id, { title: 'x', content: 'real body\n' })
    const payload = join(workspace, '.research', 'projects', project.project.id, 'artifacts', recorded.artifact.id)
    // Someone replaced the payload with different bytes of their own choosing.
    await writeFile(payload, 'forged body\n', 'utf8')
    await assert.rejects(
      () => recordArtifact(workspace, project.project.id, { title: 'x', content: 'real body\n' }, io),
      /payload .*does not match|no longer match|tampered/i,
      'a payload that no longer hashes to its name must be reported, not silently rewritten into agreement',
    )
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})
