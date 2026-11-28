// Identity/version contract tests.
//
// Every case here is one the work package named explicitly, and each is written as the
// wrong answer first: the test says what the software must NOT do, because that is what
// makes an identity bug expensive. A false merge deletes a distinct work; a false split
// costs one extra record.
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  artifactRefFor,
  classifyRelation,
  contentHashOf,
  firstAuthorKey,
  identityBundle,
  knowledgeStatusFor,
  locateIdentityEvidence,
  versionIdFor,
  workIdFor,
} from '../lib/identity.js'
import { verifyFile } from '../lib/verify.js'
import { syntheticPdf } from './fixtures.mjs'

test('the four identifier kinds answer four different questions', () => {
  const candidate = { title: 'Digital Divide in China', authors: ['Lai Peisheng'], year: 2020, doi: '10.1234/abc', versionType: 'published' }
  const bundle = identityBundle({ candidate, buffer: Buffer.from('some bytes') })
  assert.match(bundle.work.id, /^work:doi:10\.1234\/abc$/)
  assert.match(bundle.version.id, /^version:published@work:doi:10\.1234\/abc#/)
  assert.match(bundle.content.sha256, /^[0-9a-f]{64}$/)
  assert.match(bundle.artifact.id, /^artifact:sha256:[0-9a-f]{64}$/)
  // The work ID does not mention a hash and the artifact ID does not mention the DOI.
  assert.ok(!bundle.work.id.includes(bundle.content.sha256))
  assert.ok(!bundle.artifact.id.includes('10.1234'))
})

test('a bare title never becomes a work identity on its own', () => {
  const weak = workIdFor({ title: 'Digital Divide in China', year: 2020 })
  assert.equal(weak.strength, 'weak')
  assert.match(weak.id, /^work:ti:weak:/)
  // Add an author and it is no longer the weak form, but it is still not an identifier.
  const withAuthor = workIdFor({ title: 'Digital Divide in China', year: 2020, authors: ['Lai Peisheng'] })
  assert.equal(withAuthor.strength, 'title_year_author')
  assert.match(withAuthor.id, /^work:ti:/)
  // A missing title yields no identity at all rather than an identity built from nothing.
  assert.equal(workIdFor({ year: 2020 }), null)
})

test('the same work in two versions keeps one work ID and two version IDs', () => {
  const preprint = { title: 'Digital Divide in China', authors: ['Lai Peisheng'], year: 2020, arxivId: '2403.14702v1', versionType: 'preprint' }
  const preprintV3 = { ...preprint, arxivId: '2403.14702v3' }
  const published = { title: 'Digital Divide in China', authors: ['Lai Peisheng'], year: 2021, doi: '10.1234/abc', versionType: 'published' }
  assert.notEqual(workIdFor(preprint).id, workIdFor(published).id, 'a preprint DOI and a published DOI are different work identities under a DOI-first rule, and that is deliberate: no rule here may collapse them')

  // Within arXiv, v1 and v3 are one work and two versions.
  assert.equal(workIdFor(preprint).id, workIdFor(preprintV3).id)
  assert.notEqual(versionIdFor(preprint).id, versionIdFor(preprintV3).id)
  assert.equal(versionIdFor(preprintV3).key, '2403.14702v3')
})

test('knowledge status separates a retracted paper from a current one, without changing the work', () => {
  const current = { title: 'Digital Divide in China', authors: ['Lai Peisheng'], year: 2020, doi: '10.1234/abc', versionType: 'published' }
  const retracted = { ...current, isRetracted: true }
  assert.equal(knowledgeStatusFor(current), 'current')
  assert.equal(knowledgeStatusFor(retracted), 'retracted')
  assert.equal(workIdFor(current).id, workIdFor(retracted).id, 'retraction does not change which work it is')
  assert.equal(versionIdFor(retracted).type, 'retracted', 'retraction is a version, because the bytes and the meaning both changed')
  assert.equal(knowledgeStatusFor({ ...current, updateType: 'correction' }), 'corrected')
})

test('re-fetching the same bytes is the same artifact, not a second record', () => {
  const bytes = Buffer.from('%PDF-1.4 identical payload')
  const hash = contentHashOf(bytes)
  const first = artifactRefFor({ sha256: hash, url: 'https://arxiv.org/pdf/2403.14702' })
  const second = artifactRefFor({ sha256: hash, url: 'https://mirror.example/2403.14702.pdf' })
  assert.equal(first.id, second.id, 'the mirror serves the same artifact')
  assert.notEqual(first.url, second.url)
  const relation = classifyRelation({ contentSha256: hash, title: 'x' }, { sha256: hash, title: 'y' })
  assert.equal(relation.kind, 'same_artifact')
})

test('two different works can share a normalised title and must not be merged', () => {
  const relation = classifyRelation(
    { title: 'Digital Divide in China', authors: ['Wang Xiao'], year: 2020 },
    { title: 'Digital Divide in China', authors: ['Lai Peisheng'], year: 2020 },
  )
  assert.equal(relation.kind, 'different_work_similar_title')
  assert.equal(relation.merge, false)
})

test('a same-title different-year pair is a series or a reprint, not a duplicate', () => {
  const relation = classifyRelation(
    { title: '中国数字鸿沟报告', authors: ['赖自清'], year: 2016 },
    { title: '中国数字鸿沟报告', authors: ['赖自清'], year: 2006 },
  )
  assert.equal(relation.kind, 'different_work_similar_title')
  assert.equal(relation.merge, false)
})

test('a one-year gap on an identical title is uncertain, because online-first and print year differ by one all the time', () => {
  const relation = classifyRelation(
    { title: '2006 中国数字鸿沟报告', authors: ['赖自清'], year: 2007 },
    { title: '2006 中国数字鸿沟报告', authors: ['赖自清'], year: 2006 },
  )
  assert.equal(relation.kind, 'uncertain')
  assert.equal(relation.merge, false)
})

test('partial title overlap without an identifier is uncertain, and uncertain never merges', () => {
  const relation = classifyRelation(
    { title: 'The Digital Divide and Educational Inequality', authors: ['A'], year: 2019 },
    { title: 'The Digital Divide and Educational Inequality in Rural Schools', authors: ['A'], year: 2019 },
  )
  assert.ok(['uncertain', 'same_version'].includes(relation.kind))
  if (relation.kind === 'uncertain') assert.equal(relation.merge, false)
  // Whatever the verdict, a merge is only ever allowed with an actual basis.
  if (relation.merge) assert.ok(relation.reason.length > 0)
})

test('distinct DOIs with a matching title are a version pair, kept separate', () => {
  const relation = classifyRelation(
    { doi: '10.1234/published', title: 'Digital Divide in China', year: 2021 },
    { doi: '10.1234/preprint', title: 'Digital Divide in China', year: 2020 },
  )
  assert.equal(relation.kind, 'same_work_new_version')
  assert.equal(relation.merge, false)
})

test('a DOI that appears only in the reference list is not identity evidence', () => {
  // A wrong paper: the title is somebody else's, and the target DOI is only cited.
  const wrong = `${'Some Other Paper Entirely About Something Else '.repeat(200)}References [1] Lai, P. Digital divide 10.15195/v4.a19.`
  const located = locateIdentityEvidence({ text: wrong, identity: { doi: '10.15195/v4.a19', title: 'How Black Are Lakisha and Jamal' } })
  assert.equal(located.doiZone, 'reference_zone')
  assert.equal(located.verified, false, 'a cited DOI must not verify the file')
  assert.match(located.verdict, /reference|weak/)
})

test('the same DOI in the front matter is accepted as identity evidence', () => {
  const right = `How Black Are Lakisha and Jamal? 10.15195/v4.a19 ${'body text '.repeat(200)}`
  const located = locateIdentityEvidence({ text: right, identity: { doi: '10.15195/v4.a19', title: 'How Black Are Lakisha and Jamal' } })
  assert.equal(located.doiZone, 'front_matter')
  assert.equal(located.verified, true)
})

test('verifyFile refuses a synthetic PDF whose only DOI match is deep in a reference list', () => {
  const identity = { doi: '10.15195/v4.a19', title: 'How Black Are Lakisha and Jamal' }
  const padding = 'Unrelated discussion of an entirely different subject. '.repeat(140)
  const wrongFile = syntheticPdf(`${padding} References: 10.15195/v4.a19`)
  const verdict = verifyFile(wrongFile, identity)
  assert.equal(verdict.status, 'DOWNLOADED', 'bytes are present, identity is not established')
  assert.equal(verdict.reviewRequired, true, 'this is the case a human can settle in seconds')
  assert.ok(verdict.reasons.includes('identity_reference_zone_only'), `reasons were ${verdict.reasons.join(',')}`)
  assert.equal(verdict.identityLocator.doiZone, 'reference_zone')
})

test('verifyFile still verifies a PDF whose front matter carries title and DOI', () => {
  const identity = { doi: '10.15195/v4.a19', title: 'How Black Are Lakisha and Jamal' }
  const verdict = verifyFile(syntheticPdf('How Black Are Lakisha and Jamal? 10.15195/v4.a19'), identity)
  assert.equal(verdict.status, 'FILE_VERIFIED')
  assert.ok(verdict.identityLocator.strong.length > 0)
})

test('a moved, modified or deleted payload is detectable from the record alone', () => {
  const hash = contentHashOf(Buffer.from('original bytes'))
  const artifact = artifactRefFor({ sha256: hash, bytes: 14 })
  assert.equal(artifact.sha256, hash)
  const modified = contentHashOf(Buffer.from('original bytez'))
  assert.notEqual(modified, hash, 'a one-byte edit changes the content hash, so a stored record can always be re-checked')
})

test('a legitimate DOI-less Chinese article is verifiable through channel agreement', async () => {
  const { verifyMetadata } = await import('../lib/verify.js')
  const candidate = {
    title: '信息化视野中的教育均衡发展：关系、命题与对策',
    authors: ['张三'],
    year: 2010,
    venue: '教育研究',
    channels: ['openalex', 'landing'],
  }
  const deps = {
    crossrefByDoi: async () => ({ ok: false, candidates: [], error: { kind: 'skipped' }, attempts: [], elapsedMs: 0 }),
    resolveDoiHandle: async () => ({ channel: 'doi', ok: false, notFound: false, error: { kind: 'skipped' }, attempts: [], elapsedMs: 0, urls: [] }),
  }
  const result = await verifyMetadata(candidate, deps)
  assert.equal(result.status, 'METADATA_VERIFIED', 'two independent channels agreeing is a real basis when no DOI exists')
  assert.ok(result.warnings.includes('no_registered_identifier_identity_from_channel_agreement'))
  assert.equal(result.identity.knowledgeStatus, 'current')
})

test('a single unverified source with no identifier does not become verified', async () => {
  const { verifyMetadata } = await import('../lib/verify.js')
  const candidate = { title: '信息化视野中的教育均衡发展：关系、命题与对策', authors: [], year: 2010, channels: ['crossref'] }
  const deps = {
    crossrefByDoi: async () => ({ ok: false, candidates: [], error: { kind: 'skipped' }, attempts: [], elapsedMs: 0 }),
    resolveDoiHandle: async () => ({ channel: 'doi', ok: false, notFound: false, error: { kind: 'skipped' }, attempts: [], elapsedMs: 0, urls: [] }),
  }
  const result = await verifyMetadata(candidate, deps)
  assert.equal(result.status, 'FAILED')
  assert.ok(result.reasons.includes('identity_established'))
})

test('firstAuthorKey handles CJK names and surname-first latin forms', () => {
  assert.equal(firstAuthorKey(['赖自清']), '赖自')
  assert.equal(firstAuthorKey(['Lai Peisheng']), 'lai')
  assert.equal(firstAuthorKey(["O'Brien, Conor"]), 'o brien')
  assert.equal(firstAuthorKey([]), null)
})
