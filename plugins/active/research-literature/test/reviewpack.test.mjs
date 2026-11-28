// Review-pack tests. The claim under test is narrow and checkable:
// "publicly accessible" must never become "redistributable", and a pack must never alter the
// `.science` export it accompanies.
import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  PACK_MODES,
  RIGHTS,
  attachSidecar,
  buildPackManifest,
  decidePackMode,
  referenceEntryFor,
  rightsFromLicense,
  writePack,
} from '../lib/reviewpack.js'

const RECORD = {
  recordId: 'abc123',
  identity: {
    title: 'How Black Are Lakisha and Jamal',
    authors: ['Sendhil Mullainathan', 'Marianne Bertrand'],
    year: 2004,
    venue: 'American Economic Review',
    versionType: 'published',
    doi: '10.1257/0002828041464498',
    stableId: 'doi:10.1257/0002828041464498',
    landingUrl: 'https://pubs.aeaweb.org/doi/10.1257/0002828041464498',
  },
  identityKinds: { workId: 'work:doi:10.1257/0002828041464498', versionId: 'version:published@work:doi:x#10.1257/0002828041464498', contentSha256: 'a'.repeat(64), knowledgeStatus: 'current' },
  payload: { extension: 'pdf', bytes: 4096, sha256: 'a'.repeat(64) },
  download: { url: 'https://pubs.aeaweb.org/x.pdf', fetchedAt: '2026-11-28T00:00:00.000Z' },
  verification: { status: 'FILE_VERIFIED', identityLocator: { verdict: 'strong evidence: doi_in_text@front_matter', strong: [{ kind: 'doi_in_text', zone: 'front_matter' }], weak: [] }, reviewRequired: false },
}

test('an open-access flag is not a licence', () => {
  const verdict = rightsFromLicense('publisher-specific-oa')
  assert.equal(verdict.rights, RIGHTS.PERSONAL_USE)
  const unknown = rightsFromLicense(null)
  assert.equal(unknown.rights, RIGHTS.UNKNOWN)
  const ccBy = rightsFromLicense('https://creativecommons.org/licenses/by/4.0/')
  assert.equal(ccBy.rights, RIGHTS.REDISTRIBUTABLE)
  const ccByNc = rightsFromLicense('cc-by-nc-4.0')
  assert.equal(ccByNc.rights, RIGHTS.REDISTRIBUTABLE_NONCOMMERCIAL)
  assert.notEqual(ccByNc.rights, ccBy.rights, 'non-commercial is a different permission, not a synonym')
})

test('a portable pack needs both a permissive licence and a recorded decision', () => {
  const noConsent = decidePackMode({ record: { ...RECORD, license: 'cc-by-4.0' } })
  assert.equal(noConsent.mode, 'reference_only')
  assert.ok(noConsent.reasons.some((reason) => /explicit redistribution/.test(reason)))

  const consentButNoLicence = decidePackMode({ record: { ...RECORD, license: null }, explicitRedistributionConsent: true })
  assert.equal(consentButNoLicence.mode, 'reference_only')
  assert.ok(consentButNoLicence.reasons.some((reason) => /rights unknown/.test(reason)))

  const both = decidePackMode({ record: { ...RECORD, license: 'cc-by-4.0' }, explicitRedistributionConsent: true })
  assert.equal(both.mode, 'portable')

  const authorFile = decidePackMode({ record: { ...RECORD, license: 'cc-by-4.0' }, explicitRedistributionConsent: true, authorSupplied: true })
  assert.equal(authorFile.mode, 'reference_only', 'a locally supplied file cannot prove its own licence')
})

test('a reference-only entry carries no payload bytes and says so', () => {
  const entry = referenceEntryFor(RECORD)
  assert.equal(entry.restrictions.payloadIncluded, false)
  assert.equal(entry.restrictions.redistribution, 'not granted: this is a reference-only entry')
  assert.ok(!('payload' in entry), 'no payload path may appear in a reference-only entry')
  // What it does carry is enough to go and look: identifiers, entry point, locator.
  assert.equal(entry.identifiers.doi, '10.1257/0002828041464498')
  assert.equal(entry.entryPoint, 'https://pubs.aeaweb.org/x.pdf')
  assert.equal(entry.contentHash, 'a'.repeat(64))
})

test('a portable manifest records the decision that authorised it and a relative payload path', () => {
  const decision = decidePackMode({ record: { ...RECORD, license: 'cc-by-4.0' }, explicitRedistributionConsent: true })
  const manifest = buildPackManifest({ records: [RECORD], mode: 'portable', decision })
  assert.equal(manifest.entryCount, 1)
  assert.equal(manifest.entries[0].payload.path, 'payloads/abc123.pdf')
  assert.ok(!manifest.entries[0].payload.path.includes(':\\'), 'a pack path must not embed a local absolute path')
})

test('a portable manifest without the authorising decision throws instead of defaulting', () => {
  assert.throws(() => buildPackManifest({ records: [RECORD], mode: 'portable' }), /requires the rights decision/)
})

test('an unknown mode is rejected', () => {
  assert.throws(() => buildPackManifest({ records: [], mode: 'everything' }), /unknown pack mode/)
  assert.deepEqual([...PACK_MODES], ['portable', 'reference_only'])
})

test('reference-only writes only a manifest, even when payloads are offered', async () => {
  const root = await mkdtemp(join(tmpdir(), 'w06-pack-'))
  try {
    const decision = decidePackMode({ record: { ...RECORD, license: null } })
    const manifest = buildPackManifest({ records: [RECORD], mode: 'reference_only', decision })
    const result = await writePack({ root, manifest, records: [RECORD], payloads: new Map([['abc123', Buffer.from('%PDF-1.4 secret')]]) })
    assert.equal(result.mode, 'reference_only')
    const paths = result.written.map((entry) => entry.path)
    assert.equal(paths.length, 1, `only the manifest should be written, got ${paths.join(', ')}`)
    assert.match(paths[0], /manifest\.json$/)
    const text = await readFile(paths[0], 'utf8')
    assert.ok(!text.includes('%PDF-1.4 secret'), 'payload bytes must not be inlined into the manifest')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a pack cannot escape its root: every written path stays inside', async () => {
  const root = await mkdtemp(join(tmpdir(), 'w06-pack-'))
  try {
    const manifest = buildPackManifest({ records: [RECORD], mode: 'reference_only' })
    const result = await writePack({ root, manifest })
    for (const written of result.written) {
      assert.ok(written.path.startsWith(root), `${written.path} is not under ${root}`)
    }
    // And the containment primitive it relies on refuses a parent directory outright.
    const { assertInside } = await import('../lib/safety.js')
    const escaped = await assertInside(root, join(root, '..', 'elsewhere.json'))
    assert.equal(escaped.ok, false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('the sidecar leaves the .science export byte-identical', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'w06-science-'))
  try {
    const sciencePath = join(dir, 'exports', 'run.science')
    await mkdir(join(dir, 'exports'), { recursive: true })
    const original = Buffer.from('083d5b0a pretend gzip tar payload')
    await writeFile(sciencePath, original)
    const before = createHash('sha256').update(await readFile(sciencePath)).digest('hex')

    const manifest = buildPackManifest({ records: [RECORD], mode: 'reference_only' })
    const result = await attachSidecar(sciencePath, manifest)
    assert.equal(result.unchanged, true)
    assert.equal(result.scienceSha256, before)

    const after = createHash('sha256').update(await readFile(sciencePath)).digest('hex')
    assert.equal(after, before, '.science bytes must be untouched')
    const sidecar = JSON.parse(await readFile(`${sciencePath}.review-pack.json`, 'utf8'))
    assert.equal(sidecar.companion.sha256, before)
    assert.equal(sidecar.companion.note.includes('unchanged'), true)
    // The existing export's own format markers were not rewritten.
    assert.equal((await readFile(sciencePath)).toString('utf8'), '083d5b0a pretend gzip tar payload')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
