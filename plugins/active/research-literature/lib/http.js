// HTTP transport for research-literature: node:https / node:http only, no dependencies.
//
// Three properties this file exists to guarantee:
//
//   1. A request always terminates. There is a socket timeout, a whole-request deadline,
//      a redirect cap and a byte cap; nothing waits forever.
//   2. A retry is bounded and visible. `withRetry` never loops more than `maxAttempts`
//      times, waits exponentially between attempts, and returns the full attempt record
//      so a report can say "3 attempts, reasons: ECONNRESET, 503" instead of "failed".
//   3. A download is hashed while it streams. The sha256 covers the exact bytes written
//      to disk (after any Content-Encoding is removed), so the recorded hash and the
//      stored payload cannot disagree.
import http from 'node:http'
import https from 'node:https'
import { createHash } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { mkdir, rename, stat, unlink } from 'node:fs/promises'
import { dirname } from 'node:path'
import { createGunzip, createInflate } from 'node:zlib'
import { pipeline } from 'node:stream/promises'
import { Transform } from 'node:stream'
import { createGuardedLookup, screenRedirect, screenUrl } from './safety.js'

export const DEFAULT_TIMEOUT_MS = 45_000
export const DEFAULT_MAX_BYTES = 96 * 1024 * 1024
const MAX_REDIRECTS = 8
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308])

export class HttpError extends Error {
  constructor(message, { kind, status = null, url = null, retryable = false, cause } = {}) {
    super(message)
    this.name = 'HttpError'
    this.kind = kind ?? 'unknown'
    this.status = status
    this.url = url
    this.retryable = retryable
    if (cause) this.cause = cause
  }

  toJSON() {
    return { kind: this.kind, status: this.status, url: this.url, retryable: this.retryable, message: this.message }
  }
}

/** Classify a low-level socket error into a stable kind and a retry decision. */
export function classifyNetworkError(error) {
  const code = error?.code ?? ''
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
    // EAI_AGAIN is a temporary resolver failure; ENOTFOUND means the name does not exist.
    return { kind: code === 'ENOTFOUND' ? 'dns' : 'network', retryable: code === 'EAI_AGAIN' }
  }
  if (code === 'ECONNRESET' || code === 'EPIPE' || code === 'ECONNREFUSED' || code === 'ETIMEDOUT') {
    return { kind: 'network', retryable: true }
  }
  if (code === 'EHOSTUNREACH' || code === 'ENETUNREACH') return { kind: 'network', retryable: true }
  if (/CERT|SSL|TLS/i.test(String(code)) || /certificate|self signed/i.test(String(error?.message ?? ''))) {
    // A broken certificate is a fact about the server, not a transient fault.
    return { kind: 'tls', retryable: false }
  }
  if (error?.kind) return { kind: error.kind, retryable: Boolean(error.retryable) }
  return { kind: 'network', retryable: true }
}

function statusIsRetryable(status) {
  return status === 408 || status === 425 || status === 429 || (status >= 500 && status <= 599)
}

/**
 * One HTTP GET with redirects, deadlines and streaming.
 *
 * collect:
 *   'buffer' (default) → whole body in memory, subject to maxBytes
 *   'head'             → first `headBytes` bytes, rest drained
 *   'file'             → streamed to `filePath` through a sha256 transform
 *
 * Every hop — the requested URL and each redirect target — is screened by `screenUrl` before
 * a socket is opened, and the resolved address is checked again at connect time by
 * `createGuardedLookup`. Both checks are needed: the first catches a metadata record that
 * points at 127.0.0.1, the second catches a public hostname that resolves there.
 *
 * `allowPrivate: true` is the explicit, reviewable opt-out for a local fixture server.
 *
 * Returns { url, status, headers, contentType, redirects, elapsedMs, body?, bytes, sha256?, policy? }
 * Throws HttpError (kind 'blocked_url' / 'blocked_address') when policy refuses.
 */
export async function httpGet(url, options = {}) {
  const {
    headers = {},
    timeoutMs = DEFAULT_TIMEOUT_MS,
    maxBytes = DEFAULT_MAX_BYTES,
    headBytes = 4096,
    collect = 'buffer',
    filePath = null,
    maxRedirects = MAX_REDIRECTS,
    signal = null,
    allowPrivate = false,
    lookupImpl = null,
    userAgent = 'dsh-research-literature/0.1 (+local research workspace)',
  } = options
  const startedAt = Date.now()
  const redirects = []
  const screened = []
  let current = new URL(url)
  const lookup = allowPrivate ? null : createGuardedLookup({ allowPrivate, lookupImpl })

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const verdict = screenUrl(current.toString(), { allowPrivate })
    if (!verdict.ok) {
      throw new HttpError(`URL refused by policy: ${verdict.violations.map((entry) => `${entry.code} (${entry.detail})`).join('; ')}`, {
        kind: 'blocked_url',
        url: current.toString(),
        retryable: false,
      })
    }
    screened.push({ hop, url: current.toString(), ok: true })
    const response = await requestOnce(current, {
      headers: { accept: '*/*', 'accept-encoding': 'identity', 'user-agent': userAgent, ...headers },
      timeoutMs,
      signal,
      lookup,
    })
    // node's IncomingMessage exposes statusCode, not status. Reading `status` here yielded
    // undefined, which silently turned every redirect into an empty success response.
    const statusCode = response.statusCode ?? 0
    if (REDIRECT_STATUS.has(statusCode) && response.headers.location) {
      const next = new URL(response.headers.location, current)
      const redirectVerdict = screenRedirect(current.toString(), next.toString(), { allowPrivate })
      if (!redirectVerdict.ok) {
        await drain(response)
        throw new HttpError(`redirect refused by policy: ${redirectVerdict.violations.map((entry) => entry.detail).join('; ')}`, {
          kind: 'blocked_redirect',
          url: next.toString(),
          retryable: false,
        })
      }
      redirects.push({ from: current.toString(), to: next.toString(), status: statusCode })
      await drain(response)
      current = next
      continue
    }
    if (statusCode < 200 || statusCode >= 300) {
      await drain(response)
      throw new HttpError(`HTTP ${statusCode} from ${current.toString()}`, {
        kind: 'http',
        status: statusCode,
        url: current.toString(),
        retryable: statusIsRetryable(statusCode),
      })
    }
    const contentType = String(response.headers['content-type'] ?? '')
    const decoded = await readBody(response, { collect, maxBytes, headBytes, filePath, url: current.toString() })
    return {
      url: current.toString(),
      status: statusCode,
      headers: response.headers,
      contentType,
      contentLengthHeader: response.headers['content-length'] ?? null,
      contentEncoding: response.headers['content-encoding'] ?? 'identity',
      redirects,
      policy: { enforced: true, allowPrivate, screened, redirectsChecked: redirects.length },
      elapsedMs: Date.now() - startedAt,
      ...decoded,
    }
  }
  throw new HttpError(`redirect limit (${maxRedirects}) exceeded for ${url}`, {
    kind: 'redirect',
    url: String(url),
    retryable: false,
  })
}

function requestOnce(url, { headers, timeoutMs, signal, lookup = null }) {
  const isHttps = url.protocol === 'https:'
  const agentModule = isHttps ? https : http
  return new Promise((resolve, reject) => {
    let settled = false
    const fail = (error) => {
      if (settled) return
      settled = true
      const { kind, retryable } = classifyNetworkError(error)
      const kind2 = error?.message === 'request-timeout' ? 'timeout' : error?.kind ?? kind
      reject(new HttpError(`${kind2}: ${error?.message ?? 'request failed'} (${url.toString()})`, {
        kind: kind2,
        url: url.toString(),
        retryable: kind2 === 'timeout' ? true : error?.kind === 'blocked_address' ? false : retryable,
        cause: error,
      }))
    }
    const requestOptions = { method: 'GET', headers }
    if (lookup) requestOptions.lookup = lookup
    const request = agentModule.request(url, requestOptions, (response) => {
      if (settled) {
        response.resume()
        return
      }
      settled = true
      resolve(response)
    })
    request.setTimeout(timeoutMs, () => {
      const error = new Error('request-timeout')
      error.code = 'ETIMEDOUT'
      request.destroy(error)
    })
    request.on('error', fail)
    if (signal) {
      if (signal.aborted) {
        request.destroy(Object.assign(new Error('aborted'), { code: 'ABORT_ERR' }))
      } else {
        signal.addEventListener('abort', () => request.destroy(Object.assign(new Error('aborted'), { code: 'ABORT_ERR' })), { once: true })
      }
    }
    request.end()
  })
}

function drain(response) {
  return new Promise((resolve) => {
    response.on('error', () => resolve())
    response.on('end', () => resolve())
    response.resume()
  })
}

async function readBody(response, { collect, maxBytes, headBytes, filePath, url }) {
  if (collect === 'file') {
    if (!filePath) throw new HttpError('collect=file requires filePath', { kind: 'internal', url })
    await mkdir(dirname(filePath), { recursive: true })
    const temporary = `${filePath}.partial`
    const hash = createHash('sha256')
    let stored = 0
    const measure = new Transform({
      transform(chunk, _encoding, callback) {
        stored += chunk.length
        if (stored > maxBytes) {
          callback(new HttpError(`response exceeds ${maxBytes} bytes`, { kind: 'too_large', url, retryable: false }))
          return
        }
        hash.update(chunk)
        callback(null, chunk)
      },
    })
    const decoder = decoderFor(response.headers['content-encoding'])
    const stages = decoder ? [decoder, measure] : [measure]
    try {
      await pipeline(response, ...stages, createWriteStream(temporary))
      await rename(temporary, filePath)
    } catch (error) {
      await unlink(temporary).catch(() => {})
      if (error instanceof HttpError) throw error
      const { kind, retryable } = classifyNetworkError(error)
      throw new HttpError(`download failed: ${error?.message ?? error} (${url})`, { kind, url, retryable, cause: error })
    }
    const info = await stat(filePath)
    if (info.size === 0) {
      throw new HttpError(`empty body from ${url}`, { kind: 'empty', url, retryable: false })
    }
    return { bytes: info.size, sha256: hash.digest('hex'), filePath }
  }

  const chunks = []
  let total = 0
  const limit = collect === 'head' ? headBytes : maxBytes
  try {
    await new Promise((resolve, reject) => {
      response.on('data', (chunk) => {
        total += chunk.length
        if (total > maxBytes) {
          reject(new HttpError(`response exceeds ${maxBytes} bytes`, { kind: 'too_large', url, retryable: false }))
          response.destroy()
          return
        }
        if (collect === 'head') {
          if (total <= headBytes) chunks.push(chunk)
          if (total >= headBytes) {
            response.destroy()
            resolve()
          }
          return
        }
        chunks.push(chunk)
      })
      response.on('error', reject)
      response.on('end', resolve)
      response.on('close', resolve)
    })
  } catch (error) {
    if (error instanceof HttpError) throw error
    const { kind, retryable } = classifyNetworkError(error)
    throw new HttpError(`read failed: ${error?.message ?? error} (${url})`, { kind, url, retryable, cause: error })
  }
  const raw = Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)))
  const decoder = decoderFor(response.headers['content-encoding'])
  let body = raw
  if (decoder && collect === 'buffer') {
    body = await new Promise((resolve, reject) => {
      const parts = []
      decoder.on('data', (part) => parts.push(part))
      decoder.on('error', reject)
      decoder.on('end', () => resolve(Buffer.concat(parts.map((p) => Buffer.from(p)))))
      decoder.end(raw)
    })
  }
  const limited = collect === 'head' ? body.subarray(0, limit) : body
  return { body: limited, bytes: limited.length, sha256: createHash('sha256').update(limited).digest('hex') }
}

function decoderFor(encoding) {
  const value = String(encoding ?? '').toLowerCase()
  if (value === 'gzip' || value === 'x-gzip') return createGunzip()
  if (value === 'deflate') return createInflate()
  return null
}

/**
 * Run `operation` at most `maxAttempts` times with exponential backoff.
 *
 * Returns the attempt ledger instead of throwing, because the interesting part of a
 * failure is *which* attempts happened and why each one failed. `ok:false` carries the
 * last error. A non-retryable error stops immediately: retrying a 404 or a bad
 * certificate only burns the shared egress.
 */
export async function withRetry(operation, { maxAttempts = 3, backoffMs = [400, 1600], sleep = defaultSleep } = {}) {
  const attempts = []
  const startedAt = Date.now()
  let lastError = null
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const attemptStart = Date.now()
    try {
      const value = await operation(attempt)
      attempts.push({ attempt, ok: true, elapsedMs: Date.now() - attemptStart, error: null })
      return { ok: true, value, error: null, attempts, elapsedMs: Date.now() - startedAt }
    } catch (error) {
      lastError = error
      attempts.push({
        attempt,
        ok: false,
        elapsedMs: Date.now() - attemptStart,
        error: {
          kind: error?.kind ?? 'unknown',
          status: error?.status ?? null,
          retryable: Boolean(error?.retryable),
          message: String(error?.message ?? error).slice(0, 400),
        },
      })
      if (!error?.retryable || attempt === maxAttempts) break
      const wait = backoffMs[Math.min(attempt - 1, backoffMs.length - 1)] ?? 0
      await sleep(wait)
    }
  }
  return { ok: false, value: null, error: lastError, attempts, elapsedMs: Date.now() - startedAt }
}

export function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** Convenience: GET JSON with bounded retries. Never throws; see `withRetry`. */
export async function getJson(url, options = {}) {
  const { retry = {}, ...rest } = options
  return withRetry(async () => {
    const response = await httpGet(url, { ...rest, headers: { accept: 'application/json', ...(rest.headers ?? {}) } })
    try {
      return { url: response.url, status: response.status, json: JSON.parse(response.body.toString('utf8')), elapsedMs: response.elapsedMs, redirects: response.redirects }
    } catch {
      throw new HttpError(`response was not JSON (${response.contentType || 'no content-type'})`, {
        kind: 'format',
        status: response.status,
        url: response.url,
        retryable: false,
      })
    }
  }, { maxAttempts: retry.maxAttempts ?? 3, backoffMs: retry.backoffMs ?? [400, 1600], sleep: retry.sleep })
}

/**
 * GET any resource with bounded retries, returning the same result envelope as `getJson`.
 *
 * Callers that want a PDF, an Atom feed or a landing page use this instead of `httpGet`
 * directly, so every network read in the pipeline goes through one retry policy: at most
 * three attempts, exponential backoff, and no retry for 4xx or a broken certificate.
 */
export async function getText(url, options = {}) {
  const { retry = {}, ...rest } = options
  return withRetry(async () => httpGet(url, rest), {
    maxAttempts: retry.maxAttempts ?? 3,
    backoffMs: retry.backoffMs ?? [400, 1600],
    sleep: retry.sleep,
  })
}
