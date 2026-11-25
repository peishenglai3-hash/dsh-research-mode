// Identity rules: DOI/arXiv normalization, title folding, citation_* meta parsing and the
// dedupe key. These are pure functions, and they decide whether two records are the same
// work — so each rule gets a case that would fail if the rule were loosened.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  collapseWs,
  decodeHtmlEntities,
  findDoi,
  identityKey,
  looksLikeGate,
  normalizeArxivId,
  normalizeDoi,
  normalizeTitle,
  normalizeYear,
  parseCitationMeta,
  titleSimilarity,
  titleTokens,
  tokenCoverage,
} from '../lib/text.js'

test('normalizeDoi strips the resolver prefix, the doi: label and trailing punctuation', () => {
  assert.equal(normalizeDoi('https://doi.org/10.15195/V4.A19'), '10.15195/v4.a19')
  assert.equal(normalizeDoi('doi: 10.1371/journal.pone.0273334'), '10.1371/journal.pone.0273334')
  assert.equal(normalizeDoi('10.15195/v4.a19.'), '10.15195/v4.a19')
  assert.equal(normalizeDoi('(10.15195/v4.a19)'), '10.15195/v4.a19')
})

test('normalizeDoi rejects things that are not DOIs', () => {
  assert.equal(normalizeDoi('10.15195'), null)
  assert.equal(normalizeDoi('https://example.com/article'), null)
  assert.equal(normalizeDoi(''), null)
  assert.equal(normalizeDoi(undefined), null)
})

test('findDoi pulls a DOI out of a citation string', () => {
  assert.equal(findDoi('Granovetter, M. (1973). doi:10.1086/225469. AJS 78(6).'), '10.1086/225469')
  assert.equal(findDoi('no identifier here'), null)
})

test('normalizeArxivId handles modern and legacy identifiers and strips the PDF suffix', () => {
  assert.equal(normalizeArxivId('2403.14702v1'), '2403.14702v1')
  assert.equal(normalizeArxivId('https://arxiv.org/pdf/2403.14702'), '2403.14702')
  assert.equal(normalizeArxivId('arXiv:1901.00001'), '1901.00001')
  assert.equal(normalizeArxivId('cs/0112017v2'), 'cs/0112017v2')
  assert.equal(normalizeArxivId('10.15195/v4.a19'), null)
})

test('normalizeTitle folds accents and keeps CJK, so two spellings collapse to one key', () => {
  assert.equal(normalizeTitle('Bourdieu’s  “Field”  Theory!'), 'bourdieu s field theory')
  assert.equal(normalizeTitle('Bourdieu'), normalizeTitle('Bourdíeu'))
  assert.equal(normalizeTitle('何种家庭背景的学生进入了金融专业？'), '何种家庭背景的学生进入了金融专业')
  // Two genuinely different titles must not collapse.
  assert.notEqual(normalizeTitle('Digital Divide'), normalizeTitle('Digital Dividend'))
})

test('titleSimilarity is tolerant of a missing subtitle and intolerant of a different work', () => {
  const full = 'How Black Are Lakisha and Jamal? Racial Perceptions from Names Used in Correspondence Audit Studies'
  assert.ok(titleSimilarity(full, 'How Black Are Lakisha and Jamal?') > 0.9)
  assert.ok(titleSimilarity('Digital Divide Between Urban and Rural Regions in China', 'Facebook Ads as a Demographic Tool') < 0.3)
  assert.equal(titleSimilarity('', 'anything'), 0)
})

test('tokenCoverage on a Chinese title uses bigrams and finds them in extracted PDF text', () => {
  const title = '何种家庭背景的学生进入了金融专业'
  const text = normalizeTitle('摘要 何种家庭背景的学生进入了金融专业？——金融化对教育的微观影响 关键词')
  assert.equal(tokenCoverage(title, text), 1)
  assert.equal(tokenCoverage(title, normalizeTitle('完全无关的一段文字')), 0)
  assert.ok(titleTokens('何种家庭背景').length > 1)
})

test('identityKey prefers DOI, then arXiv, then OSF, then title+year', () => {
  assert.equal(identityKey({ doi: 'https://doi.org/10.15195/ABC', title: 'x' }), 'doi:10.15195/abc')
  assert.equal(identityKey({ arxivId: '2403.14702v3', title: 'x' }), 'arxiv:2403.14702')
  assert.equal(identityKey({ osfId: 'e824j_v2', title: 'x' }), 'osf:e824j')
  assert.equal(identityKey({ title: 'A  Title!', year: 2023 }), 'title:a title|2023')
  assert.equal(identityKey({}), null)
})

test('the same paper found through two channels yields one identity key', () => {
  const fromOpenAlex = { doi: '10.15195/v4.a19', title: 'How Black Are Lakisha and Jamal?' }
  const fromCrossref = { doi: 'https://doi.org/10.15195/V4.A19', title: 'How Black Are Lakisha and Jamal? Racial Perceptions' }
  assert.equal(identityKey(fromOpenAlex), identityKey(fromCrossref))
})

test('normalizeYear accepts a number, a date string and rejects nonsense', () => {
  assert.equal(normalizeYear(2023), 2023)
  assert.equal(normalizeYear('2017-06-01'), 2017)
  assert.equal(normalizeYear('no year'), null)
  assert.equal(normalizeYear(99), null)
})

test('parseCitationMeta reads Highwire tags, including Chinese author lists', () => {
  const html = `
    <html><head>
    <meta name="citation_journal_title" content="浙江大学学报(人文社会科学版)" />
    <meta name="citation_title" content="自然种类词语义学探究的第三条路径" />
    <meta name="citation_authors" content="雒自新 薛青青" />
    <meta name="citation_publication_date" content="2026-10-29" />
    <meta name="citation_pdf_url" content="/CN/article/downloadArticleFile.do?attachType=PDF&amp;id=134215" />
    <meta name="citation_doi" content="10.3785/j.issn.1008-942X.CN33-6000/C.2025.08.253" />
    </head></html>`
  const meta = parseCitationMeta(html)
  assert.equal(meta.title, '自然种类词语义学探究的第三条路径')
  assert.deepEqual(meta.authors, ['雒自新', '薛青青'])
  assert.equal(meta.journal, '浙江大学学报(人文社会科学版)')
  assert.equal(meta.doi, '10.3785/j.issn.1008-942x.cn33-6000/c.2025.08.253')
  assert.match(meta.pdfUrl, /attachType=PDF&id=134215$/)
  assert.equal(meta.issued, '2026-10-29')
})

test('parseCitationMeta keeps a single Latin author name intact and decodes entities', () => {
  const meta = parseCitationMeta('<meta name="citation_author" content="Gaddis, S. Michael" /><meta name="citation_title" content="Race &amp; Names" />')
  assert.deepEqual(meta.authors, ['Gaddis, S. Michael'])
  assert.equal(meta.title, 'Race & Names')
})

test('parseCitationMeta returns empty fields for a page with no tags', () => {
  const meta = parseCitationMeta('<html><body>example</body></html>')
  assert.equal(meta.title, null)
  assert.deepEqual(meta.authors, [])
})

test('looksLikeGate recognises login and paywall interstitials', () => {
  assert.equal(looksLikeGate('<html><body>Please log in to continue</body></html>'), true)
  assert.equal(looksLikeGate('<html><body>Purchase this article for $39</body></html>'), true)
  assert.equal(looksLikeGate('%PDF-1.7 a real document'), false)
})

test('decodeHtmlEntities and collapseWs handle numeric and ideographic spaces', () => {
  assert.equal(decodeHtmlEntities('a&#20320;b&amp;c'), 'a你b&c')
  assert.equal(collapseWs('a\u3000\u3000b\n c'), 'a b c')
})
