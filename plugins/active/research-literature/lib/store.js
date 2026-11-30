// On-disk record store: one directory per work, a metadata sidecar, an append-only event
// log and a small index for dedupe.
//
// Layout under the root (default `<workspace>/.research/literature`, or `--root`):
//
//   index.json                 identity keys → record id, status and payload hash
//   events.jsonl               append-only: every attempt, in order, with timestamps
//   records/<recordId>/meta.json        full identity, provenance, checks, hashes
//   records/<recordId>/payload.PDF|.DOCX  the bytes exactly as downloaded
//
// The payload and the sidecar are two files in one directory, so their publication cannot
// be one atomic operation. Rather than claim otherwise, the store commits in a fixed order
// and makes the crash window *visible*: the payload is published first, the sidecar second,
// and any directory holding a payload without a committed sidecar is reported by `status`
// as ORPHAN_PAYLOAD instead of silently counting as ingested.
import { createHash, randomBytes } from 'node:crypto'
import { appendFile, mkdir, readFile, readdir, rename, rm, stat, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { identityKey, normalizeTitle, normalizeYear } from './text.js'

export const STORE_VERSION = 1
export const PAYLOAD_EXTENSIONS = { pdf: 'pdf', docx: 'docx' }

export function recordIdFor(identity) {
  const key = identityKey(identity)
  if (!key) return null
  return createHash('sha256').update(key).digest('hex').slice(0, 16)
}

export async function sha256File(path) {
  const buffer = await readFile(path)
  return createHash('sha256').update(buffer).digest('hex')
}

/**
 * Publish JSON atomically: write a sibling temp file, then rename over the target.
 *
 * Exported because the failure mode is worth a test of its own. A non-string path used to
 * be interpolated into a template string, which produced `[object Object].<hex>.tmp` in the
 * *current working directory* instead of the target directory, and left it there when the
 * rename failed. Now a bad path is rejected before any file is created, and any temp file
 * that does get created is removed on failure — with the temp path named in the error so a
 * leftover would still be identifiable.
 */
export async function atomicWriteJson(path, value) {
  if (typeof path !== 'string' || path.trim() === '') {
    throw new TypeError(`atomicWriteJson requires a string path, received ${Object.prototype.toString.call(path)}`)
  }
  const temporary = `${path}.${randomBytes(4).toString('hex')}.tmp`
  try {
    await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
    await rename(temporary, path)
  } catch (error) {
    try {
      await unlink(temporary)
    } catch {
      throw new Error(`atomic write of ${path} failed (${error?.message ?? error}); temp file ${temporary} could not be removed`)
    }
    throw new Error(`atomic write of ${path} failed: ${error?.message ?? error}`)
  }
}

export function storePaths(root) {
  return {
    root,
    index: join(root, 'index.json'),
    events: join(root, 'events.jsonl'),
    records: join(root, 'records'),
    record: (id) => join(root, 'records', id),
    meta: (id) => join(root, 'records', id, 'meta.json'),
    payload: (id, extension) => join(root, 'records', id, `payload.${extension}`),
  }
}

/** Open (and create if absent) a store root. Never deletes anything. */
export async function openStore(root) {
  const paths = storePaths(root)
  await mkdir(paths.records, { recursive: true })
  let index = null
  try {
    index = JSON.parse(await readFile(paths.index, 'utf8'))
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      throw new Error(`literature store index is unreadable at ${paths.index}: ${error?.message ?? error}. Refusing to overwrite it.`)
    }
  }
  if (!index) {
    index = { version: STORE_VERSION, createdAt: new Date().toISOString(), updatedAt: null, records: {} }
    await atomicWriteJson(paths.index, index)
  }
  if (index.version !== STORE_VERSION) {
    throw new Error(`literature store version ${index.version} is not ${STORE_VERSION}; refusing to migrate automatically`)
  }
  // index is the parsed document; indexPath stays the path on disk. Keeping them
  // separate is what stops a later write from being handed the object by mistake.
  return { ...paths, indexPath: paths.index, index }
}

export async function appendEvent(store, event) {
  const line = JSON.stringify({ at: new Date().toISOString(), ...event })
  await appendFile(store.events, `${line}\n`, 'utf8')
}

/**
 * Find an existing record for the same work.
 *
 * DOI equality is authoritative. Without DOIs, normalized title plus year is used, and a
 * title match with a different year is reported separately as `nearDuplicate` — that is
 * usually a preprint/published pair or a correction, and merging it automatically would
 * destroy the distinction.
 */
export function findDuplicate(index, candidate, identity = null) {
  const doi = identity?.doi ?? candidate?.doi ?? null
  if (doi) {
    for (const [id, record] of Object.entries(index.records ?? {})) {
      if (record.doi && record.doi === doi) return { id, record, match: 'doi', nearDuplicate: null }
    }
  }
  const osf = candidate?.osfId ?? null
  if (osf) {
    const normalizedOsf = String(osf).replace(/_v\d+$/, '').toLowerCase()
    for (const [id, record] of Object.entries(index.records ?? {})) {
      const existing = record.osfId ? String(record.osfId).replace(/_v\d+$/, '').toLowerCase() : null
      if (existing && existing === normalizedOsf) return { id, record, match: 'osf_id', nearDuplicate: null }
    }
  }
  const arxiv = candidate?.arxivId ? String(candidate.arxivId).replace(/v\d+$/, '').toLowerCase() : null
  if (arxiv) {
    for (const [id, record] of Object.entries(index.records ?? {})) {
      const existing = record.arxivId ? String(record.arxivId).replace(/v\d+$/, '').toLowerCase() : null
      if (existing && existing === arxiv) return { id, record, match: 'arxiv_id', nearDuplicate: null }
    }
  }
  const title = normalizeTitle(identity?.title ?? candidate?.title ?? '')
  const year = normalizeYear(identity?.year ?? candidate?.year)
  if (title) {
    let near = null
    for (const [id, record] of Object.entries(index.records ?? {})) {
      if (normalizeTitle(record.title ?? '') !== title) continue
      if (normalizeYear(record.year) === year) return { id, record, match: 'title_year', nearDuplicate: null }
      near = near ?? { id, record, match: 'title_only', yearMismatch: [normalizeYear(record.year), year] }
    }
    if (near) return { id: near.id, record: near.record, match: 'none', nearDuplicate: near }
  }
  return null
}

/**
 * Publish a payload and its sidecar.
 *
 * Order: payload first, sidecar second. A crash between them leaves an ORPHAN_PAYLOAD that
 * `status` reports, instead of a sidecar describing bytes that are not there.
 */
export async function commitRecord(store, { meta, payloadBuffer, payloadExtension }) {
  const id = meta.recordId
  if (!id) throw new Error('commitRecord requires meta.recordId')
  const extension = PAYLOAD_EXTENSIONS[payloadExtension] ? payloadExtension : 'pdf'
  const directory = store.record(id)
  await mkdir(directory, { recursive: true })
  const payloadPath = store.payload(id, extension)
  const temporary = `${payloadPath}.partial`
  await writeFile(temporary, payloadBuffer)
  await rename(temporary, payloadPath)

  const sha256 = createHash('sha256').update(payloadBuffer).digest('hex')
  const info = await stat(payloadPath)
  const committed = {
    ...meta,
    payload: {
      path: payloadPath,
      extension,
      bytes: info.size,
      sha256,
      publishedAt: new Date().toISOString(),
    },
    commitState: 'committed',
    committedAt: new Date().toISOString(),
  }
  await atomicWriteJson(store.meta(id), committed)
  await indexUpsert(store, committed)
  await appendEvent(store, { event: 'record_committed', recordId: id, sha256, bytes: info.size, extension })
  return committed
}

async function indexUpsert(store, meta) {
  const index = store.index
  index.records[meta.recordId] = {
    recordId: meta.recordId,
    identityKey: meta.identityKey,
    doi: meta.identity?.doi ?? null,
    arxivId: meta.identity?.arxivId ?? null,
    osfId: meta.identity?.osfId ?? null,
    title: meta.identity?.title ?? null,
    year: meta.identity?.year ?? null,
    status: meta.status,
    sha256: meta.payload?.sha256 ?? null,
    bytes: meta.payload?.bytes ?? null,
    payloadPath: meta.payload?.path ?? null,
    channels: meta.identity?.channels ?? [],
    committedAt: meta.committedAt,
  }
  index.updatedAt = new Date().toISOString()
  await atomicWriteJson(store.indexPath, index)
}

/** Read every meta.json, plus payloads that never got one. */
export async function listRecords(store) {
  const entries = await readdir(store.records, { withFileTypes: true }).catch(() => [])
  const records = []
  const orphans = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const metaPath = store.meta(entry.name)
    let meta = null
    try {
      meta = JSON.parse(await readFile(metaPath, 'utf8'))
    } catch {
      meta = null
    }
    if (!meta || meta.commitState !== 'committed') {
      const files = await readdir(store.record(entry.name)).catch(() => [])
      const payload = files.find((name) => /^payload\./.test(name)) ?? null
      orphans.push({ recordId: entry.name, payload, status: 'ORPHAN_PAYLOAD' })
      continue
    }
    records.push({
      recordId: entry.name,
      identityKey: meta.identityKey,
      title: meta.identity?.title ?? null,
      year: meta.identity?.year ?? null,
      doi: meta.identity?.doi ?? null,
      status: meta.status,
      bytes: meta.payload?.bytes ?? null,
      sha256: meta.payload?.sha256 ?? null,
      payloadPath: meta.payload?.path ?? null,
      committedAt: meta.committedAt,
      versionType: meta.identity?.versionType ?? null,
      channels: meta.identity?.channels ?? [],
    })
  }
  records.sort((left, right) => String(left.committedAt).localeCompare(String(right.committedAt)))
  return { records, orphans }
}

export async function readRecord(store, recordId) {
  try {
    return JSON.parse(await readFile(store.meta(recordId), 'utf8'))
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    throw error
  }
}

export async function readEvents(store, limit = 40) {
  let text = ''
  try {
    text = await readFile(store.events, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return { total: 0, tail: [] }
    throw error
  }
  const lines = text.split('\n').filter((line) => line.trim() !== '')
  const tail = []
  for (const line of lines.slice(-limit)) {
    try {
      tail.push(JSON.parse(line))
    } catch {
      tail.push({ at: null, event: 'unparsable_event_line' })
    }
  }
  return { total: lines.length, tail }
}

/** Aggregate state for `status`. Counts are derived, never stored, so they cannot drift. */
export async function storeStatus(store) {
  const { records, orphans } = await listRecords(store)
  const byStatus = {}
  let bytes = 0
  for (const record of records) {
    byStatus[record.status] = (byStatus[record.status] ?? 0) + 1
    bytes += Number(record.bytes ?? 0)
  }
  const events = await readEvents(store, 20)
  let indexSha256 = null
  try {
    indexSha256 = createHash('sha256').update(await readFile(store.indexPath)).digest('hex')
  } catch {
    indexSha256 = null
  }
  return {
    root: store.root,
    recordCount: records.length,
    orphanCount: orphans.length,
    orphans,
    byStatus,
    payloadBytes: bytes,
    indexSha256,
    events,
    records,
  }
}

/** Remove a record directory. Only used by tests and by an explicit `--force` retry. */
export async function removeRecord(store, recordId) {
  await rm(store.record(recordId), { recursive: true, force: true })
  delete store.index.records[recordId]
  store.index.updatedAt = new Date().toISOString()
  await atomicWriteJson(store.indexPath, store.index)
  await appendEvent(store, { event: 'record_removed', recordId })
}
