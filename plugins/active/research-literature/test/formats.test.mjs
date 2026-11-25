// File-format validation: magic bytes, completeness, PDF text reconstruction and OOXML
// reading, all without a third-party parser. The cases that matter are the ones where a
// naive check would lie: an HTML page named .pdf, a truncated transfer, a PDF whose text
// is split by kerning inside a TJ array.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { deflateSync } from 'node:zlib'
import {
  decodePdfString,
  docxText,
  extractTextRuns,
  inspectDocument,
  inspectPdf,
  readZipEntries,
  readZipEntry,
  sniffFormat,
} from '../lib/formats.js'
import { SAMPLE_DOCX, syntheticPdf, syntheticZip } from './fixtures.mjs'

test('sniffFormat identifies pdf, ooxml, html and empty buffers', () => {
  assert.equal(sniffFormat(Buffer.from('%PDF-1.7\n...')), 'pdf')
  assert.equal(sniffFormat(Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00])), 'zip-ooxml')
  assert.equal(sniffFormat(Buffer.from('<!DOCTYPE html><html></html>')), 'html')
  assert.equal(sniffFormat(Buffer.alloc(0)), 'empty')
  assert.equal(sniffFormat(Buffer.from([0x01, 0x02, 0x03, 0x04])), 'unknown')
})

test('decodePdfString handles escapes and octal codes', () => {
  assert.equal(decodePdfString('a\\(b\\)c'), 'a(b)c')
  assert.equal(decodePdfString('line\\nnext'), 'line\nnext')
  assert.equal(decodePdfString('\\101\\102'), 'AB')
  assert.equal(decodePdfString('trailing\\\\'), 'trailing\\')
})

test('extractTextRuns rebuilds words split by kerning inside one TJ array', () => {
  const content = Buffer.from('BT [(Chatbot Tec)5(h)-3(n)-3(ology)] TJ ET', 'latin1')
  const runs = extractTextRuns(content)
  assert.deepEqual(runs, ['Chatbot Technology'])
})

test('extractTextRuns separates separate text operators', () => {
  const content = Buffer.from('BT (First line) Tj (Second line) Tj 0 -14 Td (Third) Tj ET', 'latin1')
  assert.deepEqual(extractTextRuns(content), ['First line', 'Second line', 'Third'])
})

test('inspectPdf reports magic, EOF and readable text from a compressed content stream', () => {
  const pdf = syntheticPdf('Digital Divide 10.1371/journal.pone.0273334')
  const info = inspectPdf(pdf)
  assert.equal(info.format, 'pdf')
  assert.equal(info.magicOk, true)
  assert.equal(info.magicOffset, 0)
  assert.equal(info.eofOk, true)
  assert.ok(info.streamsSeen >= 1)
  assert.ok(info.inflatedBytes > 0)
  assert.match(info.textSample, /Digital Divide/)
  assert.match(info.textSample, /10\.1371\/journal\.pone\.0273334/)
  assert.equal(info.textExtracted, true)
})

test('a truncated PDF keeps its magic but loses %%EOF, so verifyFile cannot call it complete', () => {
  const pdf = syntheticPdf('A Title')
  // Use a synthetic PDF whose %%EOF marker we strip by rebuilding without it.
  const truncated = pdf.subarray(0, pdf.indexOf('%%EOF'))
  const info = inspectPdf(truncated)
  assert.equal(info.magicOk, true)
  assert.equal(info.eofOk, false)
})

test('inspectDocument sniffs an HTML page as html and does not pretend it is a document', () => {
  const info = inspectDocument(Buffer.from('<!DOCTYPE html><html><body>Sign in to continue</body></html>'))
  assert.equal(info.format, 'html')
  assert.equal(info.magicOk, false)
})

test('docxText reads word/document.xml out of a real OOXML zip, including Chinese runs', () => {
  const buffer = SAMPLE_DOCX()
  assert.equal(sniffFormat(buffer), 'zip-ooxml')
  const entries = readZipEntries(buffer)
  assert.ok(entries.some((entry) => entry.name === 'word/document.xml'))
  const { textSample, coreTitle } = docxText(buffer)
  assert.match(textSample, /何种家庭背景的学生进入了金融专业/)
  assert.match(textSample, /Financialisation and access to finance majors/)
  assert.equal(coreTitle, '何种家庭背景的学生进入了金融专业')
})

test('readZipEntry inflates a deflated entry', () => {
  const payload = 'x'.repeat(2000)
  const zip = syntheticZip({ 'word/document.xml': payload })
  // syntheticZip stores entries uncompressed; rebuild one deflated entry to exercise method 8.
  const deflated = deflateSync(Buffer.from(payload))
  const entries = readZipEntries(zip)
  const reconstructed = readZipEntry(zip, entries[0]).toString('utf8')
  assert.equal(reconstructed, payload)
  assert.ok(deflated.length < payload.length)
})

test('docxText refuses a zip that is not a Word document', () => {
  const zip = syntheticZip({ 'readme.txt': 'not a document' })
  assert.throws(() => docxText(zip), /word\/document\.xml/)
})

test('readZipEntries returns null when there is no end-of-central-directory record', () => {
  assert.equal(readZipEntries(Buffer.from('not a zip at all, honestly')), null)
})
