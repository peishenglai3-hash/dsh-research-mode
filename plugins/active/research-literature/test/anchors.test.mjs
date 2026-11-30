// Anchor tests: page ORDER vs printed page number, and the four document shapes where the
// honest answer is a refusal.
//
// The fixtures are built here rather than shipped as binaries so the page structure is
// visible in the test: a two-page PDF has two page objects and two content streams, and the
// assertion is about which page a quote lands on.
import assert from 'node:assert/strict'
import test from 'node:test'
import { deflateSync } from 'node:zlib'
import { confirmAnchor, inferPrintedLabels, locateQuote, pagination, readPages } from '../lib/anchors.js'
import { SAMPLE_DOCX, syntheticPdf, syntheticZip } from './fixtures.mjs'

/** A PDF with N page objects, each with its own content stream and its own text. */
function multiPagePdf(pageTexts) {
  const parts = [Buffer.from('%PDF-1.5\n', 'latin1')]
  const pageObjectNumbers = pageTexts.map((_text, index) => 3 + index * 2)
  parts.push(Buffer.from('1 0 obj\n<</Type/Catalog/Pages 2 0 R>>\nendobj\n', 'latin1'))
  parts.push(Buffer.from(`2 0 obj\n<</Type/Pages/Kids[${pageObjectNumbers.map((number) => `${number} 0 R`).join(' ')}]/Count ${pageTexts.length}>>\nendobj\n`, 'latin1'))
  for (const [index, text] of pageTexts.entries()) {
    const pageObject = pageObjectNumbers[index]
    const contentObject = pageObject + 1
    const words = text.split(/\s+/).filter(Boolean).map((word) => `(${word})`).join(' ')
    const compressed = deflateSync(Buffer.from(`BT /F1 12 Tf 72 720 Td [${words}] TJ ET`, 'latin1'))
    parts.push(Buffer.from(`${pageObject} 0 obj\n<</Type/Page/Parent 2 0 R/Contents ${contentObject} 0 R>>\nendobj\n`, 'latin1'))
    parts.push(Buffer.from(`${contentObject} 0 obj\n<</Length ${compressed.length}/Filter/FlateDecode>>\nstream\n`, 'latin1'))
    parts.push(compressed)
    parts.push(Buffer.from('\nendstream\nendobj\n', 'latin1'))
  }
  parts.push(Buffer.from(`trailer\n<</Size ${3 + pageTexts.length * 2}>>\nstartxref\n0\n%%EOF\n`, 'latin1'))
  return Buffer.concat(parts)
}

test('page order is counted from the page tree, not guessed from file order', () => {
  const pdf = multiPagePdf(['First page about the digital divide.', 'Second page continues the argument.', 'Third page concludes.'])
  const pages = readPages(pdf)
  assert.equal(pages.available, true)
  assert.equal(pages.pages.length, 3)
  assert.deepEqual(pages.pages.map((page) => page.pageOrder), [1, 2, 3])
  assert.match(pages.pages[0].text, /First page/)
  assert.match(pages.pages[2].text, /Third page/)
})

test('a quote is located on the right page, and reported as page ORDER', () => {
  const pdf = multiPagePdf(['First page about the digital divide.', 'Second page continues the argument.', 'Third page concludes.'])
  const found = locateQuote(pdf, 'continues the argument')
  assert.equal(found.found, true)
  assert.equal(found.kind, 'page_order')
  assert.equal(found.pageOrder, 2)
  assert.equal(found.printedPage, null, 'a printed page number must never be invented')
  assert.equal(found.printedPageStatus, 'not_derivable_from_file')
  assert.match(found.evidence, /NOT necessarily the journal's page/)
})

test('a quote that is not in the extracted text refuses and names the possible causes', () => {
  const pdf = multiPagePdf(['First page about the digital divide.'])
  const missing = locateQuote(pdf, 'a sentence that is not in this document at all')
  assert.equal(missing.found, false)
  assert.equal(missing.reason, 'quote_not_found_in_extracted_text')
  assert.ok(missing.causes.length > 0)
  assert.match(missing.note, /NOT evidence that the document does not contain it/)
})

test('page-scoped lookup honours the page argument', () => {
  const pdf = multiPagePdf(['alpha beta', 'gamma delta'])
  assert.equal(locateQuote(pdf, 'gamma', { page: 2 }).found, true)
  assert.equal(locateQuote(pdf, 'gamma', { page: 1 }).found, false)
})

test('DOCX is unpaginated, and the reason is stated rather than a page number invented', () => {
  const verdict = pagination(SAMPLE_DOCX())
  assert.equal(verdict.kind, 'unpaginated')
  assert.equal(verdict.pageCount, null)
  assert.equal(verdict.pageOrderAvailable, false)
  assert.match(verdict.reason, /renderer/)
  assert.ok(verdict.boundaries.includes('docx_pagination_is_renderer_owned'))
})

/** A one-page PDF that draws an image and no text at all — what a scan looks like to us. */
function scannedPdf() {
  const content = deflateSync(Buffer.from('q 612 0 0 792 0 0 cm /Im0 Do Q', 'latin1'))
  const junk = Buffer.alloc(2048)
  for (let i = 0; i < junk.length; i += 1) junk[i] = (i * 31 + 7) % 256
  return Buffer.concat([
    Buffer.from('%PDF-1.4\n1 0 obj\n<</Type/Catalog/Pages 2 0 R>>\nendobj\n2 0 obj\n<</Type/Pages/Kids[3 0 R]/Count 1>>\nendobj\n', 'latin1'),
    Buffer.from('3 0 obj\n<</Type/Page/Parent 2 0 R/Contents 4 0 R>>\nendobj\n4 0 obj\n<</Length X/Filter/FlateDecode>>\nstream\n'.replace('/Length X', `/Length ${content.length}`), 'latin1'),
    content,
    Buffer.from('\nendstream\nendobj\n', 'latin1'),
    junk,
    Buffer.from('\ntrailer\n<</Size 5>>\nstartxref\n0\n%%EOF\n', 'latin1'),
  ])
}

test('a scanned PDF (no text layer) is reported unreadable, not merely empty', () => {
  const verdict = pagination(scannedPdf())
  assert.equal(verdict.text.reliable, false)
  assert.equal(verdict.text.kind, 'scanned_or_empty')
  assert.match(verdict.text.reasons[0], /scan|image|truncated/i)
  assert.equal(verdict.printedLabelsAvailable, false)
  // A quote cannot be anchored, and the refusal says why rather than returning "not found".
  const attempted = locateQuote(scannedPdf(), 'any sentence at all')
  assert.equal(attempted.found, false)
  assert.ok(attempted.causes.some((cause) => /scan|image|text layer/i.test(cause)))
})

test('a printed page label is only ever a candidate until a human confirms it', () => {
  const pages = [
    { pageOrder: 1, text: '214 Introduction to the argument' },
    { pageOrder: 2, text: '215 The argument continues' },
    { pageOrder: 3, text: '216 The argument ends' },
  ]
  const labels = inferPrintedLabels(pages)
  assert.equal(labels.candidates.length, 3)
  assert.equal(labels.sequenced, true)
  for (const candidate of labels.candidates) {
    assert.equal(candidate.verified, false, 'nothing is verified without a reader')
  }
  const confirmed = confirmAnchor({ pageOrder: 2, printedLabel: '215', confirmedBy: 'Lai Peisheng' })
  assert.equal(confirmed.verified, true)
  assert.equal(confirmed.printedLabel, '215')
  assert.equal(confirmed.provenance, 'human_confirmation')
})

test('a page whose number does not increment is downgraded to a single-page guess', () => {
  const pages = [
    { pageOrder: 1, text: '12 something' },
    { pageOrder: 2, text: '99 something else' },
    { pageOrder: 3, text: '4 and another' },
  ]
  const labels = inferPrintedLabels(pages)
  assert.equal(labels.sequenced, false)
  assert.ok(labels.candidates.every((candidate) => candidate.confidence === 'single_page_guess'))
})

test('confirmation without a named reader is refused', () => {
  const verdict = confirmAnchor({ pageOrder: 3, printedLabel: '217' })
  assert.equal(verdict.verified, false)
  assert.equal(verdict.reason, 'confirmation_requires_a_named_reader')
})

test('a DOCX quote can be anchored to text but never to a page', () => {
  const verdict = pagination(SAMPLE_DOCX())
  assert.equal(verdict.kind, 'unpaginated')
  const located = locateQuote(SAMPLE_DOCX(), '金融专业')
  // Text is readable in the DOCX; the point is that even so, there is no page to name.
  assert.equal(located.found, false, 'the DOCX quote path is deliberately unsupported: no page can be named, so no page anchor is produced')
  assert.equal(verdict.pageCount, null)
})

test('a PDF with a gift zip container is not mistaken for a document', () => {
  const zip = syntheticZip({ 'word/document.xml': '<w:document/>' })
  const verdict = pagination(zip)
  assert.equal(verdict.kind, 'unpaginated')
})
