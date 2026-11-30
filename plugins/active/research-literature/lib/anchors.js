// Anchors: where in a document a claim came from — and, more importantly, what cannot be
// known about that from the file alone.
//
// The distinction this module exists to enforce:
//
//   PAGE ORDER      the Nth page of the file. We can often count this. It is a fact about
//                   the file.
//   PRINTED PAGE    the number the journal printed on that page ("p. 214"). It is a fact
//                   about the *edition*. It is frequently absent, frequently restarts per
//                   issue, and in a scanned or CID-font PDF it may be an image we cannot read.
//
// Reporting a page order as a printed page number is how a literature tool invents a page
// number, and an invented page number is indistinguishable from a fabricated citation. So:
// `pageOrder` is reported as `{page: n, kind: 'page_order'}`, a printed label is only ever
// reported as `{value, confidence, verified: false}` until a human confirms it, and every
// refusal names the reason instead of falling back to a guess.
//
// Boundaries stated once, because they are the whole point:
//
//   * DOCX has no pages. OOXML stores characters, paragraphs and section properties;
//     pagination is a renderer's decision (Word, LibreOffice, fonts, margins, printer).
//     A page number for a .docx is not "hard to get" — it does not exist in the file.
//   * A scanned PDF is an image. There is no text layer, so no quote can be anchored at all.
//   * A CID-font PDF stores glyph codes, not Unicode. Text "extracts" as runs of characters
//     that are not the document's words. Absence of a quote there proves nothing.
//   * A two-column layout can interleave lines. Line order is approximate even when the text
//     is readable.
//
// Every one of those produces `reliable: false` plus a `reason`, never a plausible-looking
// number.
import { createHash } from 'node:crypto'
import { inflateRawSync, inflateSync } from 'node:zlib'
import { extractTextRuns, inspectDocument, sniffFormat } from './formats.js'
import { extractDelegated } from './pdfbridge.js'

export const ANCHOR_KINDS = Object.freeze(['page_order', 'printed_page', 'unpaginated', 'unreadable', 'char_offset'])

const CONTENT_SINGLE = /\/Contents\s+(\d+)\s+0\s+R/
const CONTENT_ARRAY = /\/Contents\s*\[([^\]]*)\]/
const KIDS_ARRAY = /\/Kids\s*\[([^\]]*)\]/

function objectBody(buffer, objectNumber) {
  const text = buffer.toString('latin1')
  const needle = new RegExp(`(?:^|[^0-9])${objectNumber}\\s+0\\s+obj`, 'g')
  const found = needle.exec(text)
  if (!found) return null
  const start = found.index + found[0].length
  const endObj = text.indexOf('endobj', start)
  const limit = endObj < 0 ? text.length : endObj
  const streamAt = text.indexOf('stream', start)
  // A stream must belong to *this* object: if the first `stream` is past this object's
  // `endobj`, the object has no stream and the next object's must not be borrowed.
  if (streamAt < 0 || streamAt > limit) return null
  let dataStart = streamAt + 'stream'.length
  if (text[dataStart] === '\r') dataStart += 1
  if (text[dataStart] === '\n') dataStart += 1
  const endAt = text.indexOf('endstream', dataStart)
  if (endAt < 0 || endAt > limit) return null
  return { raw: buffer.subarray(dataStart, endAt), header: text.slice(start, streamAt) }
}

function inflateBest(raw) {
  // Both stream filters a content stream realistically uses. A content stream that inflates
  // to nothing readable is reported as unreadable, never guessed at.
  for (const attempt of [inflateSync, inflateRawSync]) {
    try {
      return attempt(raw, { maxOutputLength: 32 * 1024 * 1024 })
    } catch {
      // try the next filter
    }
  }
  return Buffer.isBuffer(raw) ? raw : null
}

/**
 * Can text be trusted to answer "where is this quote"?
 *
 * The three failure modes are separated because the right response differs: a scan needs OCR
 * or a human, a CID font needs a font-aware parser, and a short document is simply short.
 */
export function assessTextReliability(inspection) {
  const text = inspection?.textSample ?? ''
  const chars = text.replace(/\s+/g, '').length
  const printableRatio = text === '' ? 0 : (text.match(/[\p{L}\p{N}\p{P}\s]/gu) ?? []).length / text.length
  const unusualRatio = text === '' ? 1 : 1 - printableRatio
  const reasons = []
  if (inspection?.format === 'docx') {
    return { reliable: true, kind: 'docx_text', chars, reasons: ['DOCX text is extractable; pagination is not (see pagination())'] }
  }
  if (inspection?.format !== 'pdf') {
    return { reliable: false, kind: 'not_a_document', chars, reasons: [`format ${inspection?.format ?? 'unknown'} has no text layer this module can read`] }
  }
  if (chars < 40) {
    return { reliable: false, kind: 'scanned_or_empty', chars, reasons: ['almost no readable text: this is a scan, an image-only export, or a truncated file; no quote can be anchored without OCR'] }
  }
  // A CID-font PDF decodes to glyph codes: lots of characters, but they are not letters.
  const latinLike = (text.match(/[A-Za-z0-9\u4e00-\u9fff]/g) ?? []).length
  const latinRatio = latinLike / Math.max(1, text.length)
  if (latinRatio < 0.2 || unusualRatio > 0.8) {
    return {
      reliable: false,
      kind: 'cid_font_or_garbled',
      chars,
      reasons: [`${Math.round(latinRatio * 100)}% of extracted characters are letter/number/CJK: this PDF most likely uses CID or subset fonts whose glyph codes we cannot map, so extracted 'text' is not the document's words`],
    }
  }
  return { reliable: true, kind: 'pdf_text', chars, reasons: [] }
}

function pageObjects(buffer) {
  const text = buffer.toString('latin1')
  const objects = []
  const HEAD = /(\d+)\s+0\s+obj\s*<</g
  let match
  while ((match = HEAD.exec(text)) !== null) {
    // Inspect *this object's own dictionary only*. Scanning forward for `/Type/Page` across
    // object boundaries made a content-stream object claim the next page object's type, which
    // silently shifted every page number after it.
    const dictStart = match.index + match[0].length
    const dictEnd = text.indexOf('>>', dictStart)
    const dict = text.slice(dictStart, dictEnd < 0 ? dictStart + 2000 : dictEnd)
    if (/\/Type\s*\/Page(?![s\w])/.test(dict)) objects.push({ objectNumber: Number(match[1]), at: match.index })
  }
  // Try the page tree's /Kids order first: object order is a convention, /Kids is the spec.
  const kids = KIDS_ARRAY.exec(text)
  if (kids) {
    const order = [...kids[1].matchAll(/(\d+)\s+0\s+R/g)].map((entry) => Number(entry[1]))
    const byNumber = new Map(objects.map((entry) => [entry.objectNumber, entry]))
    const ordered = order.map((number) => byNumber.get(number)).filter(Boolean)
    if (ordered.length === objects.length && ordered.length > 0) return ordered
  }
  return objects
}

/**
 * Read the per-page text, in page order.
 *
 * Best effort and reported as such. A page whose content stream we cannot find or decode
 * keeps its position with `text: null` rather than being dropped — dropping it would shift
 * every later page number by one, which is worse than not knowing.
 */
export function readPages(buffer) {
  if (sniffFormat(buffer) !== 'pdf') return { pages: [], available: false, reason: `not a PDF (${sniffFormat(buffer)})` }
  const objects = pageObjects(buffer)
  if (objects.length === 0) return { pages: [], available: false, reason: 'no /Type /Page objects found: the page tree is compressed (object streams) or the PDF is damaged' }
  const pages = []
  let encoded = 0
  for (const [index, entry] of objects.entries()) {
    const text = buffer.toString('latin1')
    const from = entry.at
    const to = text.indexOf('endobj', from)
    const slice = text.slice(from, to < 0 ? undefined : to)
    const numbers = []
    const single = CONTENT_SINGLE.exec(slice)
    if (single) numbers.push(Number(single[1]))
    const array = CONTENT_ARRAY.exec(slice)
    if (array) for (const reference of array[1].matchAll(/(\d+)\s+0\s+R/g)) numbers.push(Number(reference[1]))
    const runs = []
    for (const number of numbers) {
      const body = objectBody(buffer, number)
      if (!body) continue
      if (/\/Encrypt|\/Filter\s*\/Crypt/.test(body.header)) {
        encoded += 1
        continue
      }
      const inflated = inflateBest(body.raw)
      if (!inflated) continue
      runs.push(...extractTextRuns(inflated))
    }
    pages.push({ pageOrder: index + 1, objectNumber: entry.objectNumber, text: runs.length ? runs.join(' ') : null, contentStreams: numbers.length })
  }
  const withText = pages.filter((page) => page.text !== null).length
  return {
    pages,
    available: withText > 0,
    pagesWithText: withText,
    encodedStreamsSkipped: encoded,
    reason: withText === 0 ? 'no page content stream could be decoded' : withText < pages.length ? `${pages.length - withText} of ${pages.length} page(s) have no decodable text` : null,
  }
}

const ROMAN = /^[ivxlcdm]{1,7}$/i
const DIGITS = /^\d{1,4}$/

/**
 * Candidate printed page labels, per page.
 *
 * A printed label is only *suggested* when a bare number or roman numeral appears as the
 * first or last token of that page's text — which is where journals put folios — and it is
 * strengthened when the sequence increments across pages. It is never reported as a fact:
 * `verified` stays false until a human passes the label back through `confirmAnchor()`.
 */
export function inferPrintedLabels(pages) {
  const candidates = []
  for (const page of pages) {
    if (!page.text) continue
    const tokens = page.text.trim().split(/\s+/).filter(Boolean)
    const head = tokens.slice(0, 3)
    const tail = tokens.slice(-3)
    const pick = (list) => list.find((token) => DIGITS.test(token) || ROMAN.test(token)) ?? null
    const headHit = pick(head)
    const tailHit = pick(tail)
    if (!headHit && !tailHit) continue
    candidates.push({
      pageOrder: page.pageOrder,
      value: (headHit ?? tailHit).replace(/\s+/g, ''),
      position: headHit ? 'head' : 'tail',
      confidence: 'sequence_hint',
      verified: false,
      note: 'a bare number at the head or tail of the page text is where a folio usually sits; it may also be a figure, a footnote marker or an equation number',
    })
  }
  // Sequence check: a folio increments by one. Anything else is downgraded to a guess.
  let increments = 0
  for (let i = 1; i < candidates.length; i += 1) {
    const previous = Number.parseInt(candidates[i - 1].value, 10)
    const current = Number.parseInt(candidates[i].value, 10)
    if (Number.isFinite(previous) && Number.isFinite(current) && current === previous + 1) increments += 1
  }
  const sequenced = candidates.length >= 3 && increments >= candidates.length - 2
  for (const candidate of candidates) candidate.confidence = sequenced ? 'increments_across_pages' : 'single_page_guess'
  return { candidates, sequenced, increments }
}

/**
 * Pagination facts for one document, including the ones that are refusals.
 *
 * `pageCount` is a count of page objects and is stated with how it was obtained. `kind` is
 * one of: 'paged' (PDF with readable page text), 'paged_unreadable_text' (PDF, pages counted,
 * text not usable), 'unpaginated' (DOCX), 'unknown'.
 */
export function pagination(buffer) {
  // inspectDocument() is the single place that decides "what format is this", so the anchor
  // layer never disagrees with the ingest layer about a file.
  const inspection = inspectDocument(buffer)
  const format = inspection.format
  if (format === 'docx') {
    return {
      kind: 'unpaginated',
      pageCount: null,
      pageCountBasis: 'none',
      pageOrderAvailable: false,
      printedLabelsAvailable: false,
      reliable: false,
      reason: 'a .docx has no page boundaries: pagination is produced by a renderer (Word, LibreOffice, fonts, margins) and is not stored in OOXML. A page citation to this file cannot be resolved from the file.',
      boundaries: ['docx_pagination_is_renderer_owned'],
      text: assessTextReliability(inspection),
    }
  }
  if (format !== 'pdf') {
    return {
      kind: 'unknown',
      pageCount: null,
      pageCountBasis: 'none',
      pageOrderAvailable: false,
      printedLabelsAvailable: false,
      reliable: false,
      reason: `format ${format} is not a paged document`,
      boundaries: ['unsupported_format'],
      text: assessTextReliability(inspection),
    }
  }
  const pages = readPages(buffer)
  // Reliability is judged on the text we can actually attribute to *pages*, not on
  // inspectDocument's `textSample`. That sample deliberately includes raw printable bytes
  // from the file (dicts, object numbers, trailer) as a cheap last-resort identity signal —
  // which makes a scanned PDF look "texty" if it is reused here. It is not page text.
  const pageText = pages.pages.map((page) => page.text ?? '').join('\n')
  const text = assessTextReliability({ format: 'pdf', textSample: pageText })
  const labels = pages.available ? inferPrintedLabels(pages.pages) : { candidates: [], sequenced: false }
  return {
    kind: text.reliable || pages.available ? 'paged' : 'paged_unreadable_text',
    pageCount: pages.pages.length || null,
    pageCountBasis: pages.pages.length ? 'counted /Type/Page objects (compressed page trees would defeat this)' : 'none',
    pageOrderAvailable: pages.available,
    printedLabelsAvailable: labels.candidates.length > 0,
    reliable: text.reliable && pages.available,
    reason: pages.reason ?? (text.reliable ? null : text.reasons[0]),
    boundaries: [
      ...(pages.encodedStreamsSkipped ? ['encrypted_streams_skipped'] : []),
      ...(text.kind === 'cid_font_or_garbled' ? ['cid_font_glyph_codes'] : []),
      ...(text.kind === 'scanned_or_empty' ? ['scanned_no_text_layer'] : []),
      'column_order_not_detected',
      'page_order_is_not_printed_page_number',
    ],
    text,
    printedLabelCandidates: labels.candidates.slice(0, 40),
    printedLabelSequenceConsistent: labels.sequenced === true,
  }
}

/**
 * Find an exact quote and say where it is — in page ORDER, with the printed page explicitly
 * unknown. A quote that is absent from readable text is a refusal with causes, not a failure.
 */
export function locateQuote(buffer, quote, { page = null } = {}) {
  const needle = String(quote ?? '').trim()
  if (needle === '') return { found: false, kind: null, reason: 'empty_quote', printable: null }
  const pages = readPages(buffer)
  const pageText = pages.pages.map((entry) => entry.text ?? '').join('\n')
  const text = assessTextReliability({ format: 'pdf', textSample: pageText })
  const normalizedNeedle = needle.replace(/\s+/g, ' ').trim()

  if (pages.available) {
    const scoped = page ? pages.pages.filter((entry) => entry.pageOrder === page) : pages.pages
    for (const entry of scoped) {
      if (!entry.text) continue
      const haystack = entry.text.replace(/\s+/g, ' ')
      const at = haystack.indexOf(normalizedNeedle)
      if (at >= 0) {
        return {
          found: true,
          kind: 'page_order',
          pageOrder: entry.pageOrder,
          pageOrderRange: [entry.pageOrder, entry.pageOrder],
          printedPage: null,
          printedPageStatus: 'not_derivable_from_file',
          charOffsetInPage: at,
          quoteChars: normalizedNeedle.length,
          reliable: true,
          evidence: `exact match in page-order ${entry.pageOrder} at offset ${at}; this is the ${ordinal(entry.pageOrder)} page of the file, NOT necessarily the journal's page ${entry.pageOrder}`,
          caveats: text.reasons.length ? text.reasons : ['two-column layouts can interleave line order within a page'],
        }
      }
    }
  }

  // Not found. Say why it might be missing instead of reporting "the source does not say this".
  const causes = []
  if (!pages.available) causes.push(pages.reason ?? 'page text unavailable')
  if (text.kind === 'scanned_or_empty') causes.push('no text layer: this is a scan, so no quote can be found without OCR')
  if (text.kind === 'cid_font_or_garbled') causes.push('CID/subset fonts: extracted characters are glyph codes, not words')
  if (text.kind === 'pdf_text') causes.push('the quote may be in an image, a table, a footnote stream or a hyphenated/line-broken form this extractor does not rejoin')
  return {
    found: false,
    kind: null,
    reason: 'quote_not_found_in_extracted_text',
    searchedPages: pages.pages.length,
    reliable: text.reliable,
    causes,
    note: 'absence of a quote in extracted text is NOT evidence that the document does not contain it; it is evidence that this extractor could not see it',
  }
}

function ordinal(number) {
  const suffix = number % 100 >= 11 && number % 100 <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][number % 10] ?? 'th'
  return `${number}${suffix}`
}

/**
 * Record a human's confirmation of an anchor.
 *
 * The only path by which a printed page number becomes `verified: true`. It records who
 * confirmed it and what they looked at, because "a person checked" is a different kind of
 * evidence from "the file says so" and must remain distinguishable forever.
 */
export function confirmAnchor({ pageOrder = null, printedLabel = null, confirmedBy = null, note = null } = {}) {
  if (printedLabel === null || String(printedLabel).trim() === '') {
    return { verified: false, reason: 'no_printed_label_supplied', pageOrder, printedLabel: null }
  }
  if (!confirmedBy) {
    return { verified: false, reason: 'confirmation_requires_a_named_reader', pageOrder, printedLabel: String(printedLabel).trim() }
  }
  return {
    verified: true,
    kind: 'printed_page',
    pageOrder,
    printedLabel: String(printedLabel).trim(),
    confirmedBy,
    confirmedAt: new Date().toISOString(),
    note,
    provenance: 'human_confirmation',
  }
}

/** A stable fingerprint of the bytes an anchor belongs to. An anchor without it is unusable. */
export function documentFingerprint(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

/**
 * Pagination through a mature extractor first, the built-in parser second.
 *
 * The built-in parser refuses, by name, six classes of document. Refusing is honest, but a
 * refusal is not a fix: a Chinese PDF set in a subset font produced no text at all. This
 * function tries PyMuPDF/pypdf, and falls back to `pagination()` — with the fallback *stated*
 * in `extraction.degradation`, so a reader can tell whether the text came from a mature
 * extractor or from ours.
 *
 * What is deliberately unchanged: page order is still page order. A better extractor reads
 * characters, not the number a journal printed in the margin, so `printedLabelCandidates`
 * stays a candidate list until a human confirms it.
 */
export function paginationDelegated(buffer, { compareEngines = true, engine = null } = {}) {
  const builtin = pagination(buffer)
  const bridge = extractDelegated(buffer, { compareEngines, engine })
  if (!bridge.ok) {
    return {
      ...builtin,
      extraction: {
        delegated: false,
        engine: 'builtin',
        degradation: bridge.degradation ?? 'builtin_only',
        reason: bridge.reason ?? null,
        detail: bridge.detail ?? null,
        probe: bridge.probe ?? null,
        note: 'delegated extraction did not run; the built-in result stands and carries its own refusals',
      },
    }
  }
  const pageText = bridge.pages.map((page) => page.text ?? '').join('\n')
  const text = assessTextReliability({ format: 'pdf', textSample: pageText })
  const labels = inferPrintedLabels(bridge.pages)
  return {
    kind: text.reliable ? 'paged' : bridge.scanning ? 'paged_unreadable_text' : 'paged_unreadable_text',
    pageCount: bridge.pageCount || null,
    pageCountBasis: `counted by ${bridge.engine}`,
    pageOrderAvailable: bridge.pages.length > 0,
    printedLabelsAvailable: labels.candidates.length > 0,
    reliable: text.reliable,
    reason: text.reliable ? null : (bridge.scanning ? 'scanned_no_text_layer' : text.reasons?.[0] ?? null),
    boundaries: [
      ...(bridge.encrypted ? ['encrypted_stream_opened_with_empty_password'] : []),
      ...(bridge.cidSuspect ? ['cid_font_glyph_codes'] : []),
      ...(bridge.scanning ? ['scanned_no_text_layer'] : []),
      'column_order_not_detected',
      'page_order_is_not_printed_page_number',
      ...(bridge.pages.some((page) => page.text.length > 0) ? [] : []),
    ],
    text,
    printedLabelCandidates: labels.candidates.slice(0, 40),
    printedLabelSequenceConsistent: labels.sequenced === true,
    // The upgrade, stated: which extractor ran, what it could not do, and whether this is the
    // primary engine or a fallback.
    extraction: {
      delegated: true,
      engine: bridge.engine,
      enginesTried: bridge.enginesTried,
      degradation: bridge.degradation,
      encrypted: bridge.encrypted,
      scanning: bridge.scanning,
      cidSuspect: bridge.cidSuspect,
      garble: bridge.garble,
      emptyPages: bridge.emptyPages,
      pageErrors: bridge.pageErrors,
      pageNumbering: bridge.pageNumbering,
      notes: bridge.notes,
      builtinComparison: {
        kind: builtin.kind,
        reliable: builtin.reliable,
        reason: builtin.reason ?? null,
      },
    },
  }
}
