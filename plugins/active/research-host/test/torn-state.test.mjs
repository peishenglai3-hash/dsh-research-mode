// D1b evidence layer: the artifact pair (payload, sidecar) is a two-file transaction.
//
// The write order is payload first, sidecar second, so the only reachable damaged state after a
// crash is "payload present / sidecar missing". Reads must be able to name that state, exports
// must refuse it, and an I/O failure must never be reported as "there is nothing here".
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import * as store from '../lib/store.js'
import { createProject, exportScience, getProvenance, listArtifacts, listProjects, recordArtifact } from '../lib/store.js'

function coded(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

async function setup() {
  const workspace = await mkdtemp(join(tmpdir(), 'research-torn-'))
  const created = await createProject(workspace, { name: 'torn state' })
  const projectId = created.project.id
  const recorded = await recordArtifact(workspace, projectId, { title: 'note', kind: 'note', content: 'body\n' })
  const id = recorded.artifact.id
  const artifactsDir = join(workspace, '.research', 'projects', projectId, 'artifacts')
  return {
    workspace,
    projectId,
    id,
    artifactsDir,
    payloadPath: join(artifactsDir, id),
    sidecarPath: join(artifactsDir, `${id}.json`),
  }
}

test('a payload with no sidecar is reported as a torn pair, refused by export, and named by getProvenance', async () => {
  const { workspace, projectId, id, sidecarPath } = await setup()
  try {
    await unlink(sidecarPath)

    const detailed = await store.listArtifactsDetailed(workspace, projectId)
    assert.equal(detailed.artifacts.length, 0, 'a payload without a sidecar is not a readable artifact')
    assert.equal(detailed.problems.length, 1)
    assert.equal(detailed.problems[0].artifactId, id)
    assert.equal(detailed.problems[0].state, 'payload-without-sidecar')

    await assert.rejects(
      () => getProvenance(workspace, projectId, id),
      (error) => {
        assert.equal(error.name, 'ScienceError')
        assert.equal(error.code, 'SCIENCE_TORN_ARTIFACT')
        assert.match(error.message, /sidecar/)
        return true
      },
    )

    await assert.rejects(() => exportScience(workspace, projectId, { name: 'torn' }), /payload has no sidecar/)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('a sidecar with no payload is reported, refused by export, and still readable as unverified', async () => {
  const { workspace, projectId, id, payloadPath } = await setup()
  try {
    await unlink(payloadPath)

    const detailed = await store.listArtifactsDetailed(workspace, projectId)
    assert.equal(detailed.artifacts.length, 1, 'the recorded sidecar is still readable evidence')
    assert.equal(detailed.problems.length, 1)
    assert.equal(detailed.problems[0].state, 'sidecar-without-payload')

    // The documented contract stays: a deleted payload is a verifiable "no", not a throw.
    const provenance = await getProvenance(workspace, projectId, id)
    assert.equal(provenance.payloadVerified, false)
    assert.equal(provenance.payloadBytes, null)

    await assert.rejects(() => exportScience(workspace, projectId, { name: 'torn2' }), /sidecar has no payload/)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('a corrupt sidecar is reported as a problem instead of vanishing from the listing', async () => {
  const { workspace, projectId, id, sidecarPath } = await setup()
  try {
    await writeFile(sidecarPath, '{ not json', 'utf8')

    const detailed = await store.listArtifactsDetailed(workspace, projectId)
    assert.equal(detailed.artifacts.length, 0)
    assert.equal(detailed.problems.length, 1)
    assert.equal(detailed.problems[0].artifactId, id)
    assert.equal(detailed.problems[0].state, 'sidecar-unreadable')
    assert.match(String(detailed.problems[0].detail), /JSON|pars/i)

    // The compatibility wrapper still returns records only, but it must not hide the file.
    assert.equal((await listArtifacts(workspace, projectId)).length, 0)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('an interrupted publication is reported as a stray temp file and never packed or read as an artifact', async () => {
  // A temp file next to the payloads means a publication started and did not finish. Two things
  // must be true: it is reported (so the damaged state is visible) and it is never treated as
  // content — not listed as an artifact, not packed into a .science archive.
  const { workspace, projectId, id, artifactsDir } = await setup()
  try {
    const temp = join(artifactsDir, `.${id}.4242.abcd1234.tmp`)
    await writeFile(temp, 'half a payload', 'utf8')

    const detailed = await store.listArtifactsDetailed(workspace, projectId)
    assert.equal(detailed.artifacts.length, 1, 'the intact artifact is still readable')
    assert.equal(detailed.problems.length, 1)
    assert.equal(detailed.problems[0].state, 'stray-temp-file')
    assert.equal(detailed.problems[0].name, `.${id}.4242.abcd1234.tmp`)
    assert.equal(
      detailed.artifacts.some((artifact) => artifact.id === `.${id}`),
      false,
      'a temp file must never be listed as an artifact',
    )

    await assert.rejects(
      () => exportScience(workspace, projectId, { name: 'stray' }),
      /stray temporary file/,
      'packing an unfinished payload into an archive would launder it into a deliverable',
    )
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('an unreadable payload is reported as unreadable, not as absent', async () => {
  const { workspace, projectId, id, payloadPath } = await setup()
  try {
    const { createNodeIO } = await import('../lib/io.js')
    const real = createNodeIO()
    const denied = {
      ...real,
      async readBytes(path) {
        if (String(path) === payloadPath) throw coded('EACCES', `EACCES: permission denied, open '${path}'`)
        return real.readBytes(path)
      },
    }
    const provenance = await getProvenance(workspace, projectId, id, denied)
    // A permission failure is not evidence that the bytes are gone, and it is not an exception
    // that hides the recorded faces either: it is its own answer.
    assert.equal(provenance.payloadVerified, false)
    assert.equal(provenance.payloadState, 'unreadable')
    assert.equal(provenance.payloadBytes, null)
    assert.equal(provenance.checksum.value, id, 'the recorded faces stay readable')
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('a permission failure while reading a sidecar is an error, not an empty listing', async () => {  const { workspace, projectId, sidecarPath } = await setup()
  try {
    const { createNodeIO } = await import('../lib/io.js')
    const real = createNodeIO()
    const denied = {
      ...real,
      async readText(path) {
        if (String(path) === sidecarPath) throw coded('EACCES', `EACCES: permission denied, open '${path}'`)
        return real.readText(path)
      },
    }
    await assert.rejects(
      () => listArtifacts(workspace, projectId, denied),
      (error) => {
        assert.equal(error.code, 'EACCES', 'an unreadable sidecar must surface, not become an empty list')
        return true
      },
    )
    await assert.rejects(() => store.listArtifactsDetailed(workspace, projectId, denied), (error) => {
      assert.equal(error.code, 'EACCES')
      return true
    })
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('an unreadable project.json is an error, while a corrupt one is a reported problem', async () => {
  const { workspace, projectId } = await setup()
  try {
    const { createNodeIO } = await import('../lib/io.js')
    const real = createNodeIO()
    const projectJson = join(workspace, '.research', 'projects', projectId, 'project.json')
    const denied = {
      ...real,
      async readText(path) {
        if (String(path) === projectJson) throw coded('EACCES', `EACCES: permission denied, open '${path}'`)
        return real.readText(path)
      },
    }
    await assert.rejects(() => listProjects(workspace, denied), (error) => {
      assert.equal(error.code, 'EACCES')
      return true
    })

    await writeFile(projectJson, '{ not json', 'utf8')
    const detailed = await store.listProjectsDetailed(workspace)
    assert.equal(detailed.projects.length, 0)
    assert.equal(detailed.problems.length, 1)
    assert.equal(detailed.problems[0].id, projectId)
    assert.equal(detailed.problems[0].state, 'project-json-unreadable')
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('a missing-file heuristic must not swallow an unrelated error whose text says "not found"', async () => {
  const { workspace, projectId } = await setup()
  try {
    const { createNodeIO } = await import('../lib/io.js')
    const real = createNodeIO()
    const sidecarDir = join(workspace, '.research', 'projects', projectId, 'artifacts')
    const denied = {
      ...real,
      async readText(path) {
        if (String(path).startsWith(sidecarDir) && String(path).endsWith('.json')) {
          throw coded(undefined, 'backend policy not found for this target')
        }
        return real.readText(path)
      },
    }
    const [artifact] = await store.listArtifacts(workspace, projectId)
    assert.ok(artifact, 'the fixture must have one readable artifact')
    // Only ENOENT/FS_NOT_FOUND mean "absent". A message that merely contains "not found" does not.
    await assert.rejects(
      () => getProvenance(workspace, projectId, artifact.id, denied),
      /backend policy not found/,
    )
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})
