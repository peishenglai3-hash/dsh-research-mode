// W07 (V2.1) tests: known-item routing, criteria arithmetic, the four named S2 fixes, and the
// identity/version distinctions that editions and translations introduce.
//
// Written the same way as the rest of this suite: each test states the wrong answer it is
// preventing. Where a number is asserted it is a *relation* (A above B) rather than a magic
// constant, because a constant copied from the implementation tests nothing.
import assert from 'node:assert/strict'
import test from 'node:test'
import { detectQueryIntent, knownItemVerdict, titleMatchOf, TITLE_THRESHOLD } from '../lib/titlemode.js'
import { applyPolicy, describePolicy, emptyPolicy, parseCriteriaChange } from '../lib/criteria.js'
import { parseQuery, publicationComponent, rankForQuery } from '../lib/relevance.js'
import { classifyRelation, editionOf, normalizeIsbn, verifyPayloadIntegrity, versionIdFor, workIdFor } from '../lib/identity.js'
import { extractDelegated, probeExtractors } from '../lib/pdfbridge.js'
import { syntheticPdf } from './fixtures.mjs'

// --- known item vs subject search ---------------------------------------------------

test('a long Chinese article title is a known-item search, a keyword string is not', () => {
  const title = detectQueryIntent('数字鸿沟、乡土文化与自然保护地评价体系重构')
  assert.equal(title.kind, 'whole_title')
  const keywords = detectQueryIntent('中国教育追踪调查 CEPS 城乡 教育')
  assert.equal(keywords.kind, 'keyword_query')
})

test('explicit delimiters beat length: 《…》 or title: is always a known item', () => {
  assert.equal(detectQueryIntent('《社会学方法的准则》').kind, 'whole_title')
  assert.equal(detectQueryIntent('title: Digital Divide in China').kind, 'whole_title')
})

test('a short Chinese phrase is never promoted to a known item, because a false promotion turns a subject search into a one-answer search', () => {
  assert.equal(detectQueryIntent('城乡 教育 差距').kind, 'keyword_query')
})

test('a title match is exact at 1.0 and the bands are the declared thresholds, not a new scale', () => {
  const intent = detectQueryIntent('乡村教育振兴中的数字鸿沟与媒介赋能')
  const same = titleMatchOf(intent, { title: '乡村教育振兴中的数字鸿沟与媒介赋能' })
  assert.equal(same.similarity, 1)
  assert.equal(same.band, 'match')
  const different = titleMatchOf(intent, { title: '数字赋能乡村文化振兴的逻辑理路与实践路径' })
  assert.ok(different.similarity < TITLE_THRESHOLD.resolved)
})

test('a known item that is not in the pool is reported as missing, with the closest near-miss and an instruction not to dress the ranking up as the answer', () => {
  const intent = detectQueryIntent('数字鸿沟、乡土文化与自然保护地评价体系重构')
  const verdict = knownItemVerdict(intent, [
    { rank: 1, candidate: { title: '自然保护地建设与管理专业实践教学体系的构建研究' } },
    { rank: 2, candidate: { title: '自然保护区森林生态系统服务功能评价研究' } },
  ])
  assert.equal(verdict.verdict, 'known_item_not_found')
  assert.equal(verdict.resolved, false)
  assert.ok(verdict.closest.similarity < TITLE_THRESHOLD.nearMiss)
  assert.match(verdict.instruction, /Do not present/)
})

test('a subject search has no known-item verdict at all, rather than a vacuous "found"', () => {
  const verdict = knownItemVerdict(detectQueryIntent('digital divide education'), [])
  assert.equal(verdict.applicable, false)
  assert.equal(verdict.resolved, null)
})

// --- the four named W06 failures ----------------------------------------------------

test('S2/a: a nested research object earns partial credit, and 乡村 is not 城乡 but is not zero either', () => {
  const model = parseQuery('中国城乡数字鸿沟 教育')
  const ruralOnly = { title: '乡村教育振兴中的数字鸿沟与媒介赋能', type: 'journal-article', year: 2023 }
  const scored = rankForQuery([ruralOnly], model, {})
  const object = scored.ranked[0].dimensions.object
  assert.ok(object.score > 0, 'a paper on the rural half of an urban-rural question is partial evidence, not none')
  assert.ok(object.score < 1, 'and it is not the same as a paper that studies both')
  assert.match(object.evidence.join(' '), /partially present/)
})

test('S2/a: strictObject turns the same partial credit back to zero — a reader choice, not a defect', () => {
  const model = parseQuery('中国城乡数字鸿沟 教育')
  const candidate = { title: '乡村教育振兴中的数字鸿沟与媒介赋能', type: 'journal-article', year: 2023 }
  const scored = rankForQuery([candidate], model, { policy: { ...emptyPolicy(), strictObject: true } })
  assert.equal(scored.ranked[0].dimensions.object.score, 0)
})

test('S2/b: a peer-review component is classified from the DOI suffix when the title is uninformative', () => {
  const decision = publicationComponent({ title: 'Untitled record', doi: '10.1162/qss_a_00232/v2/decision1' })
  assert.equal(decision.kind, 'peer_review_component')
  assert.equal(decision.isPublicationOfSubject, false)
  assert.ok(decision.signals.some((signal) => signal.signal === 'doi_suffix'))
  const article = publicationComponent({ title: 'A paper', doi: '10.1162/qss_a_00232', type: 'journal-article' })
  assert.equal(article.kind, 'article')
  assert.equal(article.isPublicationOfSubject, true)
})

test('S2/b: three decision letters never occupy the top three when a real paper is in the pool', () => {
  const candidates = [
    { title: 'Decision letter for "Field, Capital, and Habitus"', doi: '10.1162/qss_a_00232/v2/decision1', year: 2022 },
    { title: 'Decision letter for "Field, Capital, and Habitus"', doi: '10.1162/qss_a_00232/v1/decision1', year: 2022 },
    { title: 'Review for "Field, Capital, and Habitus"', doi: '10.1162/qss_a_00232/v1/review1', year: 2022 },
    { title: 'Field, Capital, and Habitus: The Impact of Pierre Bourdieu on Bibliometrics', doi: '10.1162/qss_a_00232', year: 2022 },
  ]
  const ranking = rankForQuery(candidates, parseQuery('Bourdieu habitus field capital reproduction'), {})
  const applied = applyPolicy(ranking.ranked, emptyPolicy())
  const top3 = applied.ranked.slice(0, 3).map((entry) => publicationComponent(entry.candidate).kind)
  assert.deepEqual(top3.filter((kind) => kind !== 'article'), [])
  assert.equal(applied.setAside.length, 3)
  assert.ok(applied.setAside.every((row) => row.restorableBy))
})

test('S2/c: a named dataset is a dimension, and a paper that does not mention it is demoted below one that does', () => {
  const model = parseQuery('中国教育追踪调查 CEPS 城乡 教育')
  const candidates = [
    { title: '基于中国教育追踪调查（CEPS）数据的城乡教育差异实证分析', year: 2023, type: 'journal-article' },
    { title: '体育社团活动中礼仪教育养成的调查研究', year: 2025, type: 'journal-article' },
  ]
  const ranking = rankForQuery(candidates, model, {})
  assert.equal(ranking.ranked[0].dimensions.dataset.score, 1)
  assert.equal(ranking.ranked[1].dimensions.dataset.score, 0)
  assert.ok(ranking.ranked[0].relevance - ranking.ranked[1].relevance >= 0.3, 'the gap must be large enough to survive at the top of a list')
})

test('S2/d: one shared word out of five is not most of an answer, and the cap says so instead of hiding in the number', () => {
  const model = parseQuery('Bourdieu habitus field capital reproduction')
  const physics = { title: 'Radiation outer boundary conditions and near-to-far field signal transformations', year: 2026 }
  const scored = rankForQuery([physics], model, {})
  const topic = scored.ranked[0].dimensions.topic
  assert.equal(topic.cappedForSingleTerm, true)
  assert.ok(topic.score <= 0.3)
  assert.ok(scored.ranked[0].uncertainty.causes.some((cause) => /1 of 5 query terms/.test(cause)))
})

test('S2/d: the cap must not touch an exact whole-title match, which is also a single matched segment', () => {
  const title = '乡村教育振兴中的数字鸿沟与媒介赋能'
  const scoring = rankForQuery([{ title, year: 2026 }], parseQuery(title), {})
  const entry = scoring.ranked[0]
  assert.equal(entry.dimensions.topic.cappedForSingleTerm, false)
  assert.equal(entry.relevance, 1)
})

test('a Latin query no longer borrows the CJK path: arbitrary two-character substrings cannot score', () => {
  // "Bourdieu habitus field capital" contains "rd", "ie", "it" as substrings; a physics title
  // containing those letters used to score 0.78 on "topic" because cjkCover ran anyway.
  const model = parseQuery('Bourdieu habitus field capital reproduction')
  assert.deepEqual(model.scripts, ['latin'])
  const scored = rankForQuery([{ title: 'Retarded electric and magnetic fields of a moving charge', year: 2007 }], model, {})
  assert.ok(scored.ranked[0].relevance <= 0.35)
})

// --- uncertainty is a column, not a modifier ----------------------------------------

test('uncertainty reports causes and never changes the relevance score', () => {
  const model = parseQuery('中国城乡数字鸿沟 教育')
  const candidate = { title: '乡村教育振兴中的数字鸿沟与媒介赋能', year: 2023 }
  const scored = rankForQuery([candidate], model, {})
  const entry = scored.ranked[0]
  assert.ok(Array.isArray(entry.uncertainty.causes))
  assert.equal(entry.uncertainty.affectsRelevance, false)
  const withoutUncertainty = { ...candidate }
  const again = rankForQuery([withoutUncertainty], model, {})
  assert.equal(again.ranked[0].relevance, entry.relevance)
})

// --- criteria: a sentence, a policy, and a diff --------------------------------------

test('a sentence about access becomes a named policy field, with the reader\'s own words preserved', () => {
  const parsed = parseCriteriaChange('我只要开放获取的，评审文书也别给我')
  assert.equal(parsed.policy.availabilityPreference, 'open_only')
  assert.equal(parsed.policy.sectionComponents, true)
  assert.ok(parsed.changes.every((change) => change.phrase.length > 0))
  assert.ok(parsed.rationale.includes(parsed.changes[0].phrase))
})

test('a sentence the table does not know is reported as not acted on, never silently obeyed', () => {
  const parsed = parseCriteriaChange('把这篇给我翻译成德文')
  assert.equal(parsed.changes.length, 0)
  assert.ok(parsed.unmatched.length > 0)
  assert.match(parsed.unmatched[0].why, /no rule/)
})

test('named exception: saying "保留《…》" keeps that one component instead of filtering it', () => {
  const parsed = parseCriteriaChange('保留《Field, Capital, and Habitus》')
  assert.equal(parsed.policy.keepTitles.length, 1)
  const candidates = [
    { title: 'Decision letter for "Field, Capital, and Habitus"', doi: '10.1162/qss_a_00232/v2/decision1', year: 2022 },
    { title: 'Review for "Another paper"', doi: '10.1/x/v1/review1', year: 2022 },
  ]
  const ranking = rankForQuery(candidates, parseQuery('Bourdieu habitus field'), {})
  const applied = applyPolicy(ranking.ranked, parsed.policy)
  assert.equal(applied.counts.ranked, 1)
  assert.equal(applied.counts.setAside, 1)
})

test('applyPolicy never deletes: ranked + setAside equals the pool, and every set-aside carries a reason', () => {
  const candidates = [
    { title: 'Decision letter for "X"', doi: '10.1/x/v1/decision1', year: 2020 },
    { title: 'A real paper about X', doi: '10.1/y', year: 2020 },
  ]
  const ranking = rankForQuery(candidates, parseQuery('X'), {})
  const applied = applyPolicy(ranking.ranked, emptyPolicy())
  assert.equal(applied.counts.ranked + applied.counts.setAside, applied.counts.considered)
  assert.ok(applied.setAside.every((row) => typeof row.reason === 'string' && row.reason.length > 0))
})

test('describePolicy lists the five things a reader can move, in one line each', () => {
  const line = describePolicy(emptyPolicy())
  assert.equal(line.length, 5)
  assert.ok(line.some((entry) => entry.includes('peer-review components')))
})

// --- identity: editions, translations, ISBN, payload integrity -----------------------

test('ISBN normalisation accepts hyphenated ISBN-10/13 and refuses anything else', () => {
  assert.equal(normalizeIsbn('978-3-11-013439-0'), '9783110134390')
  assert.equal(normalizeIsbn('0-8047-1234-X'), '080471234X')
  assert.equal(normalizeIsbn('not-an-isbn'), null)
})

test('two printings of one book are one work and two versions: the year is a version fact for books', () => {
  const first = { title: '1844年经济学哲学手稿', authors: ['马克思'], year: 1975, type: 'book', edition: '1' }
  const second = { title: '1844年经济学哲学手稿', authors: ['马克思'], year: 2000, type: 'book', edition: '2' }
  assert.equal(workIdFor(first).id, workIdFor(second).id)
  assert.notEqual(versionIdFor(first).id, versionIdFor(second).id)
  assert.equal(versionIdFor(first).type, 'edition')
})

test('two translations of one work stay two versions, and neither becomes a second work', () => {
  const a = { title: '资本论 第一卷', authors: ['马克思'], year: 2004, type: 'book', translator: '人民出版社' }
  const b = { title: '资本论 第一卷', authors: ['马克思'], year: 1975, type: 'book', translator: '中央编译局' }
  assert.equal(classifyRelation(a, b).kind, 'same_work_new_version')
  assert.equal(classifyRelation(a, b).merge, false)
  assert.equal(editionOf(a).isTranslation, true)
})

test('payload re-verification distinguishes intact from tampered from missing, because those are three different repairs', async () => {
  const good = Buffer.from('bytes')
  const hash = (await import('node:crypto')).createHash('sha256').update(good).digest('hex')
  const record = { payload: { path: 'p', sha256: hash } }
  assert.equal((await verifyPayloadIntegrity(record, { readFile: async () => good })).status, 'OK')
  assert.equal((await verifyPayloadIntegrity(record, { readFile: async () => Buffer.from('other') })).status, 'TAMPERED')
  assert.equal((await verifyPayloadIntegrity(record, { readFile: async () => { throw Object.assign(new Error('x'), { code: 'ENOENT' }) } })).status, 'MISSING')
  assert.equal((await verifyPayloadIntegrity({ payload: { path: 'p' } }, { readFile: async () => good })).status, 'UNKNOWN')
})

// --- delegated parsing --------------------------------------------------------------

test('delegated extraction refuses a non-buffer instead of pretending to have read a document', () => {
  const result = extractDelegated('not a buffer')
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'not_a_buffer')
})

test('the extractor probe names the engine it will use, and says so when there is none', () => {
  const probe = probeExtractors()
  assert.ok(['pymupdf', 'pypdf', 'builtin'].includes(probe.chosen))
  assert.equal(typeof probe.degraded, 'boolean')
  assert.equal(probe.degraded, probe.chosen === 'builtin')
})

test('a synthetic PDF either extracts or reports the exact refusal — never silent empty text', () => {
  const pdf = syntheticPdf('Digital divide and education in China. '.repeat(8))
  const result = extractDelegated(pdf)
  if (result.ok) {
    assert.ok(result.pageNumbering.includes('NOT'))
    assert.equal(typeof result.encrypted, 'boolean')
    assert.ok(Array.isArray(result.notes))
  } else {
    assert.equal(typeof result.reason, 'string')
    assert.ok(result.reason.length > 0)
  }
})
