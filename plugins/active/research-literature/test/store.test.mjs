// Store behaviour: dedupe authority order, the two-file commit, and the crash window that
// `status` is supposed to make visible. Every test uses its own temporary root.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import {
  appendEvent,
  atomicWriteJson,
  commitRecord,
  findDuplicate,
  listRecords,
  openStore,
  recordIdFor,
  removeRecord,
  storeStatus,
} from '../lib/store.js'

async function freshStore() {
  const root = await mkdtemp(join(tmpdir(), 'lit-store-'))
  return { root, store: await openStore(root) }
}

function metaFor(id, identity, extra = {}) {
  return {
    recordId: id,
    identityKey: `doi:${identity.doi}`,
    identity,
    status: 'INGESTED',
    ...extra,
  }
}

const identity = {
  title: 'How Black Are Lakisha and Jamal?',
  authors: ['S. Michael Gaddis'],
  year: 2017,
  venue: 'Sociological Science',
  doi: '10.15195/v4.a19',
  arxivId: null,
  osfId: null,
  stableId: 'doi:10.15195/v4.a19',
  channels: ['openalex', 'crossref'],
  versionType: 'published',
}

test('recordIdFor is deterministic and derived from the identity key', () => {
  const first = recordIdFor(identity)
  const second = recordIdFor({ ...identity, title: 'a different title, same DOI' })
  assert.equal(first, second)
  assert.match(first, /^[0-9a-f]{16}$/)
  assert.equal(recordIdFor({}), null)
  const other = recordIdFor({ title: 'Another Work', year: 2001 })
  assert.notEqual(first, other)
})

test('commitRecord publishes the payload and the sidecar, and the index points at both', async () => {
  const { store } = await freshStore()
  const id = recordIdFor(identity)
  const bytes = Buffer.from('%PDF-1.4 payload bytes')
  const committed = await commitRecord(store, { meta: metaFor(id, identity), payloadBuffer: bytes, payloadExtension: 'pdf' })

  assert.equal(committed.commitState, 'committed')
  assert.equal(committed.payload.bytes, bytes.length)
  assert.equal((await readFile(committed.payload.path)).toString(), bytes.toString())

  const reopened = await openStore(store.root)
  const listed = await listRecords(reopened)
  assert.equal(listed.records.length, 1)
  assert.equal(listed.orphans.length, 0)
  assert.equal(listed.records[0].status, 'INGESTED')
  assert.equal(listed.records[0].sha256, committed.payload.sha256)
})

test('the index survives a reopen with its record entry intact (path/object regression)', async () => {
  const { store } = await freshStore()
  const id = recordIdFor(identity)
  await commitRecord(store, { meta: metaFor(id, identity), payloadBuffer: Buffer.from('%PDF-1.4 x'), payloadExtension: 'pdf' })
  const reopened = await openStore(store.root)
  assert.ok(reopened.index.records[id], 'index entry missing after reopen')
  assert.equal(reopened.index.records[id].doi, identity.doi)
  // indexPath must stay a string: the parsed document lives on `.index`.
  assert.equal(typeof reopened.indexPath, 'string')
  assert.equal(typeof reopened.index, 'object')
})

test('findDuplicate: a DOI match wins over everything else', async () => {
  const { store } = await freshStore()
  const id = recordIdFor(identity)
  await commitRecord(store, { meta: metaFor(id, identity), payloadBuffer: Buffer.from('%PDF-1.4 a'), payloadExtension: 'pdf' })
  const reopened = await openStore(store.root)
  const match = findDuplicate(reopened.index, { doi: 'https://doi.org/10.15195/V4.A19', title: 'ignored' }, { doi: '10.15195/v4.a19' })
  assert.equal(match.id, id)
  assert.equal(match.match, 'doi')
})

test('findDuplicate: without identifiers, normalized title plus year is the fallback', async () => {
  const { store } = await freshStore()
  const osfIdentity = { ...identity, doi: null, stableId: 'OSF:e824j_v2', osfId: 'e824j_v2', title: 'Measuring the Digital Divide among students', year: 2026 }
  const id = recordIdFor(osfIdentity)
  await commitRecord(store, { meta: metaFor(id, osfIdentity), payloadBuffer: Buffer.from('%PDF-1.4 b'), payloadExtension: 'pdf' })
  const reopened = await openStore(store.root)
  const match = findDuplicate(reopened.index, { title: 'Measuring the  Digital Divide among students!', year: 2026 }, { title: 'Measuring the Digital Divide among students', year: 2026 })
  assert.equal(match.id, id)
  assert.equal(match.match, 'title_year')
})

test('findDuplicate: same title, different year is reported as near-duplicate, not merged', async () => {
  const { store } = await freshStore()
  const base = { ...identity, doi: null, year: 2019, title: 'Digital inequality in schools' }
  const id = recordIdFor(base)
  await commitRecord(store, { meta: metaFor(id, base), payloadBuffer: Buffer.from('%PDF-1.4 c'), payloadExtension: 'pdf' })
  const reopened = await openStore(store.root)
  const match = findDuplicate(reopened.index, { title: 'Digital inequality in schools', year: 2021 }, { title: 'Digital inequality in schools', year: 2021 })
  assert.equal(match.match, 'none')
  assert.ok(match.nearDuplicate, 'expected a nearDuplicate report')
  assert.deepEqual(match.nearDuplicate.yearMismatch, [2019, 2021])
})

test('findDuplicate returns null for a genuinely different work', async () => {
  const { store } = await freshStore()
  const id = recordIdFor(identity)
  await commitRecord(store, { meta: metaFor(id, identity), payloadBuffer: Buffer.from('%PDF-1.4 d'), payloadExtension: 'pdf' })
  const reopened = await openStore(store.root)
  assert.equal(findDuplicate(reopened.index, { doi: '10.1371/journal.pone.0273334', title: 'Something else' }, null), null)
})

test('a payload without a committed sidecar is reported as ORPHAN_PAYLOAD, not as ingested', async () => {
  const { store } = await freshStore()
  const directory = join(store.root, 'records', 'deadbeefdeadbeef')
  const { mkdir } = await import('node:fs/promises')
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, 'payload.pdf'), '%PDF-1.4 half a commit')
  const status = await storeStatus(await openStore(store.root))
  assert.equal(status.recordCount, 0)
  assert.equal(status.orphanCount, 1)
  assert.equal(status.orphans[0].status, 'ORPHAN_PAYLOAD')
})

test('an unreadable index refuses to be overwritten', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lit-store-bad-'))
  await writeFile(join(root, 'index.json'), '{ this is not json')
  await assert.rejects(() => openStore(root), /unreadable/)
  assert.equal(await readFile(join(root, 'index.json'), 'utf8'), '{ this is not json')
})

test('storeStatus counts by status, sums bytes and hashes the index', async () => {
  const { store } = await freshStore()
  const first = recordIdFor(identity)
  const firstBytes = Buffer.from('%PDF-1.4 one')
  await commitRecord(store, { meta: metaFor(first, identity), payloadBuffer: firstBytes, payloadExtension: 'pdf' })
  const secondIdentity = { ...identity, doi: '10.1371/journal.pone.0273334', title: 'Second work', stableId: 'doi:10.1371/journal.pone.0273334', identityKey: 'doi:10.1371/journal.pone.0273334' }
  const second = recordIdFor(secondIdentity)
  const secondBytes = Buffer.from('%PDF-1.4 two, longer header bytes')
  await commitRecord(store, { meta: metaFor(second, secondIdentity), payloadBuffer: secondBytes, payloadExtension: 'pdf' })
  await appendEvent(store, { event: 'test_event', note: randomBytes(2).toString('hex') })

  const status = await storeStatus(await openStore(store.root))
  assert.equal(status.recordCount, 2)
  assert.equal(status.byStatus.INGESTED, 2)
  assert.equal(status.payloadBytes, firstBytes.length + secondBytes.length)
  assert.match(status.indexSha256, /^[0-9a-f]{64}$/)
  assert.ok(status.events.total >= 3)
})

test('removeRecord deletes the directory and the index entry, and logs it', async () => {
  const { store } = await freshStore()
  const id = recordIdFor(identity)
  await commitRecord(store, { meta: metaFor(id, identity), payloadBuffer: Buffer.from('%PDF-1.4 gone'), payloadExtension: 'pdf' })
  await removeRecord(store, id)
  const reopened = await openStore(store.root)
  assert.equal(reopened.index.records[id], undefined)
  const listed = await listRecords(reopened)
  assert.equal(listed.records.length, 0)
  assert.ok(listed.orphans.length === 0)
})

async function tmpFilesIn(directory) {
  const entries = await readdir(directory)
  return entries.filter((entry) => entry.endsWith('.tmp'))
}

test('a successful atomic write leaves no *.tmp beside the target or in the cwd', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lit-atomic-ok-'))
  const cwdBefore = await tmpFilesIn(process.cwd())
  await atomicWriteJson(join(root, 'index.json'), { version: 1 })
  assert.deepEqual(await tmpFilesIn(root), [])
  assert.deepEqual(await tmpFilesIn(process.cwd()), cwdBefore)
  // The published file is valid JSON, not the temp file renamed mid-write.
  assert.deepEqual(JSON.parse(await readFile(join(root, 'index.json'), 'utf8')), { version: 1 })
})

test('a non-string path is rejected before any file is created (the [object Object].tmp regression)', async () => {
  const cwdBefore = await tmpFilesIn(process.cwd())
  await assert.rejects(() => atomicWriteJson({ not: 'a path' }, { version: 1 }), TypeError)
  assert.deepEqual(await tmpFilesIn(process.cwd()), cwdBefore)
})

test('a failed rename removes its temp file instead of leaving residue', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lit-atomic-fail-'))
  // Renaming a file over a non-empty directory fails; the temp file must not survive.
  const directoryTarget = join(root, 'target')
  await mkdir(directoryTarget, { recursive: true })
  await writeFile(join(directoryTarget, 'child'), 'occupied')
  await assert.rejects(() => atomicWriteJson(directoryTarget, { version: 1 }))
  assert.deepEqual(await tmpFilesIn(root), [])
})

test('openStore never leaves a temp file behind', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lit-open-'))
  await openStore(root)
  await openStore(root)
  assert.deepEqual(await tmpFilesIn(root), [])
})
