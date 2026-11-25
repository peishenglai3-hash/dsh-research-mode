// D5-A IO adapter for research-host.
//
// Two backends, one contract:
//
//   readText(path), readBytes(path)
//   readTextVersioned(path) -> { present, text, version }
//   writeText(path, content, intent) -> { operation, version }
//   writeBytes(path, bytes)          (atomic: temp file + rename)
//   mkdir, readdir, stat, chmod
//
// The guard contract is the host's, not this file's invention (see @deepseek-ai/dsh-fs):
//   { kind: 'createIfAbsent' }                 -> FS_NOT_OBSERVED when the target exists
//   { kind: 'replaceIfVersion', version }      -> FS_STALE_VERSION when absent or different
//   intent omitted                             -> unconditional create-or-overwrite
//
// Honesty about the two backends:
//   * The host backend hands the intent to `ctx.fs.writeText`, which applies it atomically and
//     returns the version it produced. That is the authoritative path.
//   * The node backend (tests, and tools that call the store directly) has no host service, so it
//     derives the version from a content hash and serialises the check-then-write section with a
//     per-target lock file. That makes cross-process appends safe on a plain filesystem, but the
//     guard is a content comparison under a lock, not the host's atomic swap.
//   * Neither backend guesses: an intent this module does not understand is an error, never a
//     silent unconditional write.
//
// Binary publication (`writeBytes`) has no `ctx.fs` equivalent — the public service exposes no
// writeBytes/mkdir — so payload bytes go through node:fs after `ctx.fs.resolve` + `ctx.fs.contains`
// have confined the target. They are published by temp file + rename, and a per-call
// `sandboxPolicy` cannot be attached to that call because the API does not take one. That limit is
// recorded in the D1b report rather than claimed away.
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, readdir, readFile, rename, rm, stat, unlink } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

const MAX_BYTES = 64 * 1024 * 1024
const LOCK_WAIT_MS = 6000
const LOCK_STALE_MS = 15_000
const RENAME_ATTEMPTS = 10

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

function coded(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

function isMissing(error) {
  return error?.code === 'ENOENT' || error?.code === 'ENOTDIR'
}

const sha256Of = (bytes) => createHash('sha256').update(bytes).digest('hex')

const sleep = (ms) => new Promise((done) => { setTimeout(done, ms) })

/**
 * Publish `bytes` at `destination` atomically: write a sibling temp file, then rename it into
 * place. A reader sees either the previous file or the complete new one, never a prefix.
 *
 * Windows fails a replace-rename with EPERM/EACCES while another process holds the destination
 * open — a transient sharing violation, not a logic error. It is retried a bounded number of
 * times with backoff and then reported, because "the file is busy" must not silently become "the
 * write did not happen".
 * @param {string} destination absolute path
 * @param {Buffer | Uint8Array | string} bytes content to publish
 */
export async function publishAtomic(destination, bytes) {
  const temp = join(dirname(destination), `.${basename(destination)}.${process.pid}.${randomUUID()}.tmp`)
  let handle
  try {
    handle = await open(temp, 'wx')
    await handle.writeFile(bytes)
    await handle.close()
    handle = undefined
    for (let attempt = 0; ; attempt += 1) {
      try {
        await rename(temp, destination)
        return
      } catch (error) {
        const sharing = error?.code === 'EPERM' || error?.code === 'EACCES' || error?.code === 'EBUSY'
        if (!sharing || attempt >= RENAME_ATTEMPTS - 1) throw error
        await sleep(10 + attempt * 20)
      }
    }
  } catch (error) {
    if (handle !== undefined) await handle.close().catch(() => {})
    await rm(temp, { force: true }).catch(() => {})
    throw error
  }
}

/**
 * Run `fn` while holding an exclusive lock file next to `path`.
 *
 * Used only by the node backend, where the check-then-write section has no host service to make
 * it atomic. The lock is best-effort by nature (a killed process leaves a file behind), so a lock
 * older than LOCK_STALE_MS is reclaimed instead of deadlocking the store forever.
 * @param {string} path target whose check-then-write must be serialised
 * @param {() => Promise<unknown>} fn critical section
 */
async function withPathLock(path, fn) {
  const lockPath = `${path}.lock`
  const deadline = Date.now() + LOCK_WAIT_MS
  let handle
  for (;;) {
    try {
      handle = await open(lockPath, 'wx')
      break
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      const info = await stat(lockPath).catch((problem) => (isMissing(problem) ? undefined : Promise.reject(problem)))
      if (info !== undefined && Date.now() - info.mtimeMs > LOCK_STALE_MS) {
        await unlink(lockPath).catch(() => {})
        continue
      }
      if (Date.now() > deadline) {
        throw coded('FS_LOCK_TIMEOUT', `timed out waiting for the write lock: ${lockPath}`)
      }
      await sleep(4 + Math.floor(Math.random() * 12))
    }
  }
  try {
    return await fn()
  } finally {
    await handle.close().catch(() => {})
    await unlink(lockPath).catch(() => {})
  }
}

/**
 * Apply a write intent to content that has already been observed.
 * @param {{ kind?: string, version?: string } | undefined} intent requested guard
 * @param {{ present: boolean, bytes: Buffer | undefined }} observed current state
 * @param {string} path target, for the error message
 */
function enforceIntent(intent, observed, path) {
  if (intent === undefined || intent === null) return
  if (intent.kind === 'createIfAbsent') {
    if (observed.present) throw coded('FS_NOT_OBSERVED', `FS_NOT_OBSERVED: target already exists: ${path}`)
    return
  }
  if (intent.kind === 'replaceIfVersion') {
    if (!observed.present) throw coded('FS_STALE_VERSION', `FS_STALE_VERSION: target is absent: ${path}`)
    if (typeof intent.version !== 'string' || intent.version === '') {
      throw coded('FS_STALE_VERSION', `FS_STALE_VERSION: the guard carries no version: ${path}`)
    }
    const current = sha256Of(observed.bytes)
    if (current !== intent.version) {
      throw coded('FS_STALE_VERSION', `FS_STALE_VERSION: expected ${intent.version}, found ${current}: ${path}`)
    }
    return
  }
  throw coded('FS_IO_ERROR', `unknown write intent: ${JSON.stringify(intent)}`)
}

/**
 * Host-backed IO: JSON/text through `ctx.fs`, binary publication through node:fs inside the
 * confined target.
 * @param {object} ctx cordis context exposing `fs` (and optionally `sandboxPolicy`)
 * @param {{ agent?: object, signal?: AbortSignal }} [exec] tool execution context
 * @param {string} workspace workspace root
 */
export async function createHostIO(ctx, exec, workspace) {
  const fs = ctx?.fs
  const session = exec?.agent?.session
  const policy = ctx?.sandboxPolicy?.resolve?.({ ...(session === undefined ? {} : { session }) })
  const signal = exec?.signal
  if (!fs || typeof fs.resolve !== 'function') {
    throw new Error('research-host: ctx.fs is unavailable; D5-A requires the fs service')
  }

  const root = await fs.resolve(workspace, { signal })
  const hostPath = (target) => (typeof fs.processPath === 'function' ? fs.processPath(target) : target.targetKey)
  const resolveInside = async (path) => {
    const target = await fs.resolve(path, { cwd: workspace, signal })
    if (typeof fs.contains === 'function' && !fs.contains(root, target)) {
      throw new Error(`research-host: path escapes workspace: ${path}`)
    }
    const absolute = hostPath(target)
    if (typeof fs.lstat === 'function') {
      const info = await fs.lstat(absolute, {}, signal).catch(() => undefined)
      if (info?.type === 'symlink') throw new Error(`research-host: symlink is not allowed: ${path}`)
    }
    return target
  }

  return {
    backend: 'host',
    async readText(path) {
      return fs.readText(await resolveInside(path), signal)
    },
    async readTextVersioned(path) {
      const target = await resolveInside(path)
      // Stat BEFORE the read on purpose: if a writer lands in between, the version we return is
      // older than the content, so a later guarded replace fails with FS_STALE_VERSION instead of
      // overwriting the newer bytes. Failing closed is the whole point of the guard.
      const info = await fs.stat(target, signal)
      if (info === undefined) return { present: false, text: null, version: null }
      const text = await fs.readText(target, signal)
      return { present: true, text, version: String(info.version) }
    },
    async readBytes(path) {
      const bytes = await fs.readBytes(await resolveInside(path), signal, MAX_BYTES)
      return Buffer.from(bytes)
    },
    async writeText(path, content, intent) {
      const target = await resolveInside(path)
      const outcome = await fs.writeText(target, content, intent, signal, policy)
      return {
        operation: outcome?.operation ?? 'update',
        version: outcome?.version === undefined ? null : String(outcome.version),
      }
    },
    async writeBytes(path, bytes) {
      const destination = hostPath(await resolveInside(path))
      await mkdir(dirname(destination), { recursive: true })
      await publishAtomic(destination, bytes)
    },
    async mkdir(path) {
      await mkdir(hostPath(await resolveInside(path)), { recursive: true })
    },
    async readdir(path) {
      const entries = await fs.listDir(await resolveInside(path), signal)
      return entries.map((entry) => ({
        name: entry.name,
        isDirectory: () => entry.type === 'directory',
        isFile: () => entry.type === 'file',
      }))
    },
    async stat(path) {
      return fs.stat(await resolveInside(path), signal)
    },
    async chmod(path, mode) {
      // Best effort; chmod is not a public ctx.fs operation and only marks imports read-only.
      const { chmod } = await import('node:fs/promises')
      await chmod(hostPath(await resolveInside(path)), mode)
    },
  }
}

/**
 * Plain-filesystem IO for tests, tools and the import/export helpers that have no host context.
 * Versions are content hashes and the check-then-write section is serialised by a lock file.
 */
export function createNodeIO() {
  return {
    backend: 'node',
    readText: (path) => readFile(path, 'utf8'),
    readBytes: (path) => readFile(path),
    async readTextVersioned(path) {
      let bytes
      try {
        bytes = await readFile(path)
      } catch (error) {
        if (isMissing(error)) return { present: false, text: null, version: null }
        throw error
      }
      return { present: true, text: bytes.toString('utf8'), version: sha256Of(bytes) }
    },
    async writeText(path, content, intent) {
      const buffer = Buffer.from(content, 'utf8')
      await mkdir(dirname(path), { recursive: true })
      return withPathLock(path, async () => {
        let bytes
        try {
          bytes = await readFile(path)
        } catch (error) {
          if (!isMissing(error)) throw error
          bytes = undefined
        }
        const observed = { present: bytes !== undefined, bytes }
        enforceIntent(intent, observed, path)
        const operation = observed.present ? 'update' : 'create'
        await publishAtomic(path, buffer)
        return { operation, version: sha256Of(buffer) }
      })
    },
    async writeBytes(path, bytes) {
      await mkdir(dirname(path), { recursive: true })
      await publishAtomic(path, bytes)
    },
    mkdir: (path) => mkdir(path, { recursive: true }),
    readdir: (path) => readdir(path, { withFileTypes: true }),
    stat: (path) => stat(path),
    chmod: (path, mode) => import('node:fs/promises').then(({ chmod }) => chmod(path, mode)),
  }
}

/**
 * @param {unknown} error
 * @returns {string} the message of an unknown thrown value
 */
export function errorText(error) {
  return messageOf(error)
}
