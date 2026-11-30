// Transport policy: how many times a call is attempted, what counts as retryable, and
// what the returned attempt ledger says. All offline — the point under test is the policy,
// not the socket.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { HttpError, classifyNetworkError, withRetry } from '../lib/http.js'

function networkError(code, message = 'socket failed') {
  const error = new Error(message)
  error.code = code
  return error
}

test('classifyNetworkError: a name that does not exist is not retried', () => {
  assert.deepEqual(classifyNetworkError(networkError('ENOTFOUND')), { kind: 'dns', retryable: false })
})

test('classifyNetworkError: transient resolver and connection faults are retried', () => {
  for (const code of ['EAI_AGAIN', 'ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED', 'EPIPE']) {
    assert.equal(classifyNetworkError(networkError(code)).retryable, true, code)
  }
})

test('classifyNetworkError: a certificate failure is a fact, not a blip', () => {
  assert.deepEqual(classifyNetworkError(networkError('CERT_HAS_EXPIRED')), { kind: 'tls', retryable: false })
  assert.equal(classifyNetworkError(networkError('UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'unable to verify the first certificate')).retryable, false)
})

test('withRetry succeeds on the second attempt and reports both attempts', async () => {
  let calls = 0
  const result = await withRetry(async () => {
    calls += 1
    if (calls === 1) throw new HttpError('HTTP 503', { kind: 'http', status: 503, retryable: true })
    return 'ok'
  }, { backoffMs: [1], sleep: async () => {} })
  assert.equal(result.ok, true)
  assert.equal(result.value, 'ok')
  assert.equal(result.attempts.length, 2)
  assert.equal(result.attempts[0].ok, false)
  assert.equal(result.attempts[0].error.status, 503)
  assert.equal(result.attempts[1].ok, true)
})

test('withRetry stops immediately on a non-retryable error', async () => {
  let calls = 0
  const result = await withRetry(async () => {
    calls += 1
    throw new HttpError('HTTP 404', { kind: 'http', status: 404, retryable: false })
  }, { backoffMs: [1], sleep: async () => {} })
  assert.equal(calls, 1)
  assert.equal(result.ok, false)
  assert.equal(result.attempts.length, 1)
})

test('withRetry never exceeds maxAttempts and waits between attempts', async () => {
  const waits = []
  let calls = 0
  const result = await withRetry(async () => {
    calls += 1
    throw new HttpError('timeout', { kind: 'timeout', retryable: true })
  }, { maxAttempts: 3, backoffMs: [7, 70], sleep: async (ms) => { waits.push(ms) } })
  assert.equal(calls, 3)
  assert.equal(result.attempts.length, 3)
  assert.deepEqual(waits, [7, 70])
  assert.equal(result.ok, false)
  assert.equal(result.error.kind, 'timeout')
})

test('withRetry reports the exact attempts for a mixed failure history', async () => {
  const script = [
    new HttpError('reset', { kind: 'network', retryable: true }),
    new HttpError('HTTP 429', { kind: 'http', status: 429, retryable: true }),
    'third time lucky',
  ]
  let index = 0
  const result = await withRetry(async () => {
    const next = script[index]
    index += 1
    if (next instanceof Error) throw next
    return next
  }, { maxAttempts: 3, backoffMs: [0, 0], sleep: async () => {} })
  assert.equal(result.ok, true)
  assert.deepEqual(result.attempts.map((entry) => entry.ok), [false, false, true])
  assert.deepEqual(result.attempts.map((entry) => entry.error?.status ?? null), [null, 429, null])
})

test('withRetry with maxAttempts 1 does not retry at all', async () => {
  let calls = 0
  const result = await withRetry(async () => {
    calls += 1
    throw new HttpError('boom', { kind: 'network', retryable: true })
  }, { maxAttempts: 1, sleep: async () => {} })
  assert.equal(calls, 1)
  assert.equal(result.ok, false)
})

test('HttpError serialises the fields a report needs', () => {
  const error = new HttpError('HTTP 403 from https://example.org/x', { kind: 'http', status: 403, url: 'https://example.org/x', retryable: false })
  assert.deepEqual(error.toJSON(), {
    kind: 'http',
    status: 403,
    url: 'https://example.org/x',
    retryable: false,
    message: 'HTTP 403 from https://example.org/x',
  })
})
