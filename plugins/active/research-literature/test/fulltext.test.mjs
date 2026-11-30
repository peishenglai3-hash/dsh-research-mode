// The degradation chain and local-material ingest.
//
// Two claims under test:
//   1. the chain is an ordered, inspectable list, and the rungs it does not implement are
//      reported as not configured rather than silently absent;
//   2. a file the caller already has is validated exactly like a downloaded one, and its
//      rights stay unknown.
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FULLTEXT_TIERS, buildFulltextTargets, describeChain } from '../lib/fulltext.js'
import { runOne } from '../lib/pipeline.js'
import { decidePackMode } from '../lib/reviewpack.js'
import { syntheticPdf } from './fixtures.mjs'

test('the chain is ordered and every rung says whether it is automatic', () => {
  assert.deepEqual(FULLTEXT_TIERS.map((tier) => tier.id), ['T0', 'T1', 'T2', 'T3', 'T4', 'T5'])
  const manual = FULLTEXT_TIERS.filter((tier) => !tier.automatic).map((tier) => tier.id)
  assert.deepEqual(manual, ['T5'], 'institutional access is the one rung this bundle must never automate')
})

test('targets are tagged with a tier and sorted by it', () => {
  const targets = buildFulltextTargets({
    arxivId: '2403.14702',
    pdfUrl: 'https://publisher.example/paper.pdf',
    versionType: 'published',
    landingUrl: 'https://publisher.example/paper.pdf?x=1',
  })
  // The publisher's own open file (T0) is tried before the arXiv copy (T1): the version of
  // record outranks a preprint when both are open. The tier is recorded either way, so a
  // reader can see which one was used and disagree with the preference.
  assert.equal(targets[0].tier, 'T0')
  assert.equal(targets[0].url, 'https://publisher.example/paper.pdf')
  assert.ok(targets.some((target) => target.tier === 'T1' && target.url.includes('arxiv.org')))
  assert.ok(targets.every((target) => typeof target.tier === 'string'))
  const ranks = targets.map((target) => FULLTEXT_TIERS.findIndex((tier) => tier.id === target.tier))
  assert.deepEqual(ranks, [...ranks].sort((left, right) => left - right), 'the array order must follow tier order')
})

test('an accepted manuscript lands on T3, a published one on T0', () => {
  const accepted = buildFulltextTargets({ pdfUrl: 'https://repo.example/accepted.pdf', versionType: 'accepted' })
  assert.equal(accepted[0].tier, 'T3')
  const published = buildFulltextTargets({ pdfUrl: 'https://pub.example/vor.pdf', versionType: 'published' })
  assert.equal(published[0].tier, 'T0')
})

test('the chain report names the rungs it did not use and the one it never will', () => {
  const chain = describeChain([{ tier: 'T1' }], { attempted: ['T1'], outcome: 'download' })
  assert.deepEqual(chain.order, ['T0', 'T1', 'T2', 'T3', 'T4', 'T5'])
  assert.deepEqual(chain.reached, ['T1'])
  assert.equal(chain.notConfigured.length, 1)
  assert.equal(chain.notConfigured[0].id, 'T5')
})

test('local material is ingested through the same validation, at tier T4', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'w06-local-'))
  const storeRoot = join(dir, 'store')
  try {
    const file = join(dir, 'my-paper.pdf')
    await writeFile(file, syntheticPdf('How Black Are Lakisha and Jamal? 10.15195/v4.a19'))
    const result = await runOne(
      { localFile: file, title: 'How Black Are Lakisha and Jamal', doi: '10.15195/v4.a19', year: 2004 },
      { storeRoot },
    )
    assert.equal(result.status, 'INGESTED', `${result.status}: ${result.detail}`)
    assert.equal(result.fulltext.tier, 'T4')
    assert.equal(result.download.source, 'user_local_material')
    assert.equal(result.download.attempted, 0, 'nothing was fetched')
    assert.match(result.record.payloadPath, /payload\.pdf$/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('local material that is not the paper is refused, not trusted for being local', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'w06-local-'))
  try {
    const file = join(dir, 'not-a-paper.pdf')
    await writeFile(file, Buffer.from('<html><body>Please sign in to continue</body></html>'))
    const result = await runOne({ localFile: file, title: 'anything' }, { storeRoot: null })
    assert.notEqual(result.status, 'INGESTED')
    assert.equal(result.status, 'FAILED')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a missing local file fails with a named reason, not an exception', async () => {
  const result = await runOne({ localFile: join(tmpdir(), 'w06-definitely-absent', 'x.pdf'), title: 'x' }, { storeRoot: null })
  assert.equal(result.status, 'FAILED')
  assert.equal(result.reason, 'local_file_unreadable')
})

test('local material can never become a portable review pack', () => {
  const decision = decidePackMode({ record: { license: 'cc-by-4.0', download: { source: 'user_local_material' } }, explicitRedistributionConsent: true, authorSupplied: true })
  assert.equal(decision.mode, 'reference_only')
  assert.ok(decision.reasons.some((reason) => /locally supplied|no verifiable licence/.test(reason)))
})
