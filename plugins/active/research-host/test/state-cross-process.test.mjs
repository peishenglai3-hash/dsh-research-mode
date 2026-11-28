// Two OS processes, one state directory: the idempotency guard has to hold across process
// boundaries, otherwise a retried request from a second session becomes a phantom fork.
//
// Each child imports the same module the host imports and appends the same request. The
// claim under test is narrow and falsifiable: exactly one child applies, the other reports
// a retry, and exactly one record file exists afterwards.
import assert from 'node:assert/strict'
import test from 'node:test'
import { spawn } from 'node:child_process'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { createProject } from '../lib/store.js'
import { recordsDir } from '../lib/state.js'

const here = dirname(fileURLToPath(import.meta.url))
const stateModule = pathToFileURL(join(here, '..', 'lib', 'state.js')).href

function runChild(script, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script], {
      cwd: dirname(script),
      env: { ...process.env, ...env },
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.on('error', reject)
    child.on('close', (code) => resolve({ code, stdout, stderr }))
  })
}

const CHILD = [
  "import { recordState } from '__STATE_MODULE__'",
  'const input = JSON.parse(process.env.STATE_INPUT)',
  'const out = await recordState(process.env.STATE_WS, process.env.STATE_PID, input)',
  'process.stdout.write(JSON.stringify({ applied: out.applied, retry: out.retry, retryKind: out.retryKind ?? null, contentMismatch: out.contentMismatch ?? null, stateId: out.state.stateId }))',
].join('\n')

test('concurrent identical requests in two processes produce one record and one retry', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'research-state-xproc-'))
  try {
    const created = await createProject(workspace, { name: '并发' })
    const projectId = created.project.id
    const script = join(workspace, 'child-append.mjs')
    await writeFile(script, CHILD.replace('__STATE_MODULE__', stateModule))
    const input = {
      questions: [{ id: 'q1', text: 'same request from two sessions' }],
      idempotencyKey: 'k-concurrent-1',
    }
    const env = { STATE_WS: workspace, STATE_PID: projectId, STATE_INPUT: JSON.stringify(input) }
    const [a, b] = await Promise.all([runChild(script, env), runChild(script, env)])
    assert.equal(a.code, 0, `child A failed: ${a.stderr}`)
    assert.equal(b.code, 0, `child B failed: ${b.stderr}`)
    const first = JSON.parse(a.stdout)
    const second = JSON.parse(b.stdout)
    assert.deepEqual([first.stateId, second.stateId], [first.stateId, first.stateId])
    assert.deepEqual([first.applied, second.applied].sort(), [false, true])
    assert.deepEqual([first.retry === true, second.retry === true].sort(), [false, true])
    const files = (await readdir(recordsDir(workspace, projectId))).filter((name) => name.endsWith('.json'))
    assert.equal(files.length, 1)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('concurrent identical content without a key is also one record, not a fork', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'research-state-xproc-'))
  try {
    const created = await createProject(workspace, { name: '并发内容' })
    const projectId = created.project.id
    const script = join(workspace, 'child-append.mjs')
    await writeFile(script, CHILD.replace('__STATE_MODULE__', stateModule))
    const input = { questions: [{ id: 'q1', text: 'content-addressed' }] }
    const env = { STATE_WS: workspace, STATE_PID: projectId, STATE_INPUT: JSON.stringify(input) }
    const [a, b] = await Promise.all([runChild(script, env), runChild(script, env)])
    assert.equal(a.code, 0, `child A failed: ${a.stderr}`)
    assert.equal(b.code, 0, `child B failed: ${b.stderr}`)
    const outcomes = [JSON.parse(a.stdout), JSON.parse(b.stdout)]
    assert.equal(outcomes[0].stateId, outcomes[1].stateId)
    assert.equal(outcomes.filter((outcome) => outcome.applied).length, 1)
    assert.equal(outcomes.filter((outcome) => outcome.retry).length, 1)
    assert.equal((await readdir(recordsDir(workspace, projectId))).filter((name) => name.endsWith('.json')).length, 1)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('the same key with different content across processes still yields one record', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'research-state-xproc-'))
  try {
    const created = await createProject(workspace, { name: '同键异体' })
    const projectId = created.project.id
    const script = join(workspace, 'child-append.mjs')
    await writeFile(script, CHILD.replace('__STATE_MODULE__', stateModule))
    const base = { STATE_WS: workspace, STATE_PID: projectId }
    const bodyOf = (text) => JSON.stringify({ questions: [{ id: 'q1', text }], idempotencyKey: 'k-same' })
    const [a, b] = await Promise.all([
      runChild(script, { ...base, STATE_INPUT: bodyOf('v1') }),
      runChild(script, { ...base, STATE_INPUT: bodyOf('v2') }),
    ])
    assert.equal(a.code, 0, `child A failed: ${a.stderr}`)
    assert.equal(b.code, 0, `child B failed: ${b.stderr}`)
    const outcomes = [JSON.parse(a.stdout), JSON.parse(b.stdout)]
    // One key, one identity: the two submissions cannot become two branches.
    assert.equal(outcomes[0].stateId, outcomes[1].stateId)
    assert.equal(outcomes.filter((outcome) => outcome.applied).length, 1)
    const loser = outcomes.find((outcome) => outcome.applied === false)
    assert.equal(loser.retryKind, 'idempotency-key')
    assert.equal(loser.contentMismatch, true)
    assert.equal((await readdir(recordsDir(workspace, projectId))).filter((name) => name.endsWith('.json')).length, 1)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})
