// A fixture that implements the DOCUMENTED `ctx.fs` contract over a real temp directory.
//
// Why a fixture instead of the real host: the host service only exists inside a running DSH
// process. The contract it publishes (see @deepseek-ai/dsh-fs `lib/types/types.d.ts`) is small
// and explicit, so it can be implemented faithfully here and the plugin's *use* of it can be
// tested for real — which is the part this repository owns.
//
// Contract reproduced here, verbatim from the host types:
//   FsWriteIntent = { kind: 'createIfAbsent' } | { kind: 'replaceIfVersion', version: FsVersion }
//   - createIfAbsent   rejects an existing target with FS_NOT_OBSERVED
//   - replaceIfVersion rejects absence or mismatch with FS_STALE_VERSION
//   - omitting the intent from writeText means unconditional create-or-overwrite
//   FsWriteOutcome = { operation: 'create' | 'update', version: FsVersion }
//
// The version token is the sha256 of the current bytes. A remote backend may use a revision id
// instead; that is explicitly allowed, and a content hash is the strictest local choice because
// any byte change (including a same-size, same-mtime rewrite) changes it.
import { createHash } from 'node:crypto'
import { lstat, open, readFile, readdir, rename, stat as statPath, unlink } from 'node:fs/promises'
import { dirname, resolve, sep } from 'node:path'

const sha256 = (value) => createHash('sha256').update(value).digest('hex')

function coded(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

/**
 * Create a fake `ctx.fs` rooted at `root`.
 * @param {{ hooks?: { beforeWrite?: Function } }} options
 * @returns the fake service plus its call log and helpers.
 */
export function createFakeHostFs(root, options = {}) {
  const calls = []
  const hooks = options.hooks ?? {}
  // The real backend observes the target and publishes the write inside one atomic operation.
  // Without this gate the fixture would expose a check-then-write window that the host does not
  // have, and a "concurrent create" test would measure the fixture instead of the store.
  let gate = Promise.resolve()
  const serialize = (fn) => {
    const run = gate.then(fn, fn)
    gate = run.then(() => undefined, () => undefined)
    return run
  }

  const target = (path) => ({ targetKey: path })
  const processPath = (value) => value.targetKey

  async function readIfPresent(path) {
    try {
      return await readFile(path)
    } catch (error) {
      if (error?.code === 'ENOENT') return undefined
      throw error
    }
  }

  async function versionOf(path) {
    const bytes = await readIfPresent(path)
    return bytes === undefined ? null : sha256(bytes)
  }

  const fs = {
    async resolve(path, opts = {}) {
      return target(resolve(opts.cwd ?? root, path))
    },
    processPath,
    contains(parent, child) {
      const base = parent.targetKey
      const candidate = child.targetKey
      const windows = process.platform === 'win32'
      const a = windows ? base.toLowerCase() : base
      const b = windows ? candidate.toLowerCase() : candidate
      return b === a || b.startsWith(a.endsWith(sep) ? a : a + sep)
    },
    async stat(value) {
      const path = processPath(value)
      let info
      try {
        info = await statPath(path)
      } catch (error) {
        if (error?.code === 'ENOENT') return undefined
        throw error
      }
      const bytes = info.isFile() ? await readIfPresent(path) : undefined
      return {
        version: info.isFile() ? sha256(bytes) : `dir:${info.mtimeMs}`,
        type: info.isFile() ? 'file' : info.isDirectory() ? 'directory' : 'other',
        size: info.size,
      }
    },
    async lstat(path) {
      try {
        const info = await lstat(path)
        return { type: info.isSymbolicLink() ? 'symlink' : info.isFile() ? 'file' : info.isDirectory() ? 'directory' : 'other' }
      } catch (error) {
        if (error?.code === 'ENOENT') return undefined
        throw error
      }
    },
    async readText(value) {
      const bytes = await readFile(processPath(value))
      return bytes.toString('utf8')
    },
    async readBytes(value, signal, maxBytes) {
      const bytes = await readFile(processPath(value))
      if (typeof maxBytes === 'number' && bytes.byteLength > maxBytes) {
        throw coded('FS_TOO_LARGE', 'too large')
      }
      return bytes
    },
    async listDir(value) {
      const path = processPath(value)
      const entries = await readdir(path, { withFileTypes: true })
      return entries.map((entry) => ({
        name: entry.name,
        type: entry.isFile() ? 'file' : entry.isDirectory() ? 'directory' : 'other',
      }))
    },
    async writeText(value, content, expected, _signal, policy) {
      const path = processPath(value)
      calls.push({ op: 'writeText', path, expected, policy })
      return serialize(async () => {
        if (typeof hooks.beforeWrite === 'function') await hooks.beforeWrite(path, expected)
        const present = (await readIfPresent(path)) !== undefined
        if (expected?.kind === 'createIfAbsent' && present) {
          throw coded('FS_NOT_OBSERVED', `FS_NOT_OBSERVED: target already exists: ${path}`)
        }
        if (expected?.kind === 'replaceIfVersion') {
          if (!present) throw coded('FS_STALE_VERSION', `FS_STALE_VERSION: target is absent: ${path}`)
          const current = await versionOf(path)
          if (current !== expected.version) {
            throw coded('FS_STALE_VERSION', `FS_STALE_VERSION: expected ${expected.version}, found ${current}: ${path}`)
          }
        } else if (expected !== undefined && expected !== null && expected?.kind !== 'createIfAbsent') {
          throw coded('FS_IO_ERROR', `unknown write intent: ${JSON.stringify(expected)}`)
        }
        const handle = await open(path, 'w')
        try {
          await handle.writeFile(content)
        } finally {
          await handle.close()
        }
        return {
          operation: present ? 'update' : 'create',
          version: sha256(Buffer.from(content, 'utf8')),
        }
      })
    },
    // Atomic publication used by tests that need a competing writer with version semantics.
    async publishUnchecked(path, content) {
      const handle = await open(path, 'w')
      try {
        await handle.writeFile(content)
      } finally {
        await handle.close()
      }
    },
  }

  return {
    fs,
    calls,
    hooks,
    versionOf,
    readIfPresent,
    writes(predicate) {
      return calls.filter((call) => call.op === 'writeText' && (!predicate || predicate(call.path)))
    },
  }
}

/** Build the `ctx` shape research-host consumes. */
export function fakeCtx(fake, workspace) {
  return {
    fs: fake.fs,
    sandboxPolicy: {
      resolve: () => ({ mode: 'workspace-write', workspaceRoot: workspace }),
    },
  }
}

/**
 * Remove a file if present. Test helper kept here so every negative test cleans up the same way.
 * @param {string} path
 */
export async function removeIfPresent(path) {
  await unlink(path).catch((error) => {
    if (error?.code !== 'ENOENT') throw error
  })
}

/** Ensure a directory exists (the fixture's fake fs deliberately has no mkdir — the host has none). */
export async function ensureDir(path) {
  const { mkdir } = await import('node:fs/promises')
  await mkdir(path, { recursive: true })
  return dirname(path)
}

/** Deterministic rename helper used to assert no temp residue survives. */
export { rename }
