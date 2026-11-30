// Structural validation of downloaded full texts, with text extraction, using only
// node:zlib and Buffer. No PDF or OOXML library is involved.
//
// The point is not to render a document. The point is to answer four questions that a
// bare "HTTP 200, 300 KB" answer cannot:
//
//   1. Is this really the format it claims to be?   (%PDF- magic, PK\x03\x04 + word/document.xml)
//   2. Is the file complete enough not to be a truncated transfer?   (%%EOF, central directory)
//   3. Is it an HTML login/paywall interstitial wearing a .pdf name?   (sniffed as html)
//   4. Is the identity in the file the identity we asked for?   (DOI/title found in real text)
//
// A file that fails (1) or (3) is FAILED, never DOWNLOADED. A file that passes (1) but
// whose text cannot be read keeps the weaker evidence grade `format_only` — the record
// then says so instead of asserting an identity match it did not observe.
import { inflateRawSync, inflateSync } from 'node:zlib'

const PDF_MAGIC = Buffer.from('%PDF-')
const ZIP_MAGIC = Buffer.from([0x50, 0x4b, 0x03, 0x04])
const MAX_INFLATE_TOTAL = 64 * 1024 * 1024
const MAX_STREAMS = 600

export function sniffFormat(buffer) {
  if (!buffer || buffer.length === 0) return 'empty'
  if (buffer.length >= 5 && buffer.subarray(0, 5).equals(PDF_MAGIC)) return 'pdf'
  if (buffer.length >= 4 && buffer.subarray(0, 4).equals(ZIP_MAGIC)) return 'zip-ooxml'
  const head = buffer.subarray(0, 512).toString('latin1').trimStart().toLowerCase()
  if (head.startsWith('<!doctype html') || head.startsWith('<html') || head.startsWith('<?xml') && head.includes('<html')) return 'html'
  if (head.startsWith('{') || head.startsWith('[')) return 'json'
  return 'unknown'
}

function printableRuns(buffer, min = 4) {
  const out = []
  let start = -1
  for (let i = 0; i < buffer.length; i += 1) {
    const byte = buffer[i]
    const printable = (byte >= 0x20 && byte <= 0x7e) || byte === 0x09 || byte === 0x0a || byte === 0x0d
    if (printable) {
      if (start < 0) start = i
    } else if (start >= 0) {
      if (i - start >= min) out.push(buffer.subarray(start, i).toString('latin1'))
      start = -1
    }
  }
  if (start >= 0 && buffer.length - start >= min) out.push(buffer.subarray(start).toString('latin1'))
  return out
}

/**
 * PDF string-literal decoder: backslash escapes and octal codes, per the spec's literal
 * string syntax. Only what a text operator can legally contain.
 */
export function decodePdfString(literal) {
  let out = ''
  for (let i = 0; i < literal.length; i += 1) {
    const char = literal[i]
    if (char !== '\\') {
      out += char
      continue
    }
    const next = literal[i + 1]
    if (next === undefined) break
    i += 1
    if (next === 'n') out += '\n'
    else if (next === 'r') out += '\r'
    else if (next === 't') out += '\t'
    else if (next === 'b') out += '\b'
    else if (next === 'f') out += '\f'
    else if (next === '(' || next === ')' || next === '\\') out += next
    else if (/[0-7]/.test(next)) {
      let octal = next
      while (octal.length < 3 && /[0-7]/.test(literal[i + 1] ?? '')) {
        octal += literal[i + 1]
        i += 1
      }
      out += String.fromCharCode(Number.parseInt(octal, 8))
    } else if (next === '\n') {
      // Line continuation: nothing is emitted.
    } else out += next
  }
  return out
}

const LITERAL_STRING = /\(((?:\\.|[^\\()])*)\)/g

/**
 * Text content from one content stream.
 *
 * Word-processor PDFs (and most LaTeX ones) split words inside a single TJ array with
 * kerning numbers — `[(Chatbot Tec)5(h)-3(n)…] TJ`. Concatenating the string literals inside
 * one array therefore *reconstructs* the word, while separate text operators get a space.
 * That is enough for identity matching, and it is the reason a naive "printable runs" scan
 * fails on exactly the PDFs a reader is most likely to download.
 */
export function extractTextRuns(content) {
  const text = content.toString('latin1')
  const runs = []
  let cursor = 0
  const arrayPattern = /\[((?:[^[\]\\]|\\.)*)\]\s*TJ/g
  const inferPatterns = [
    { pattern: arrayPattern, kind: 'array' },
    { pattern: /\((?:\\.|[^\\()])*\)\s*Tj/g, kind: 'single' },
    { pattern: /<([0-9A-Fa-f\s]+)>\s*Tj/g, kind: 'hex' },
  ]
  // Simplest correct-enough strategy: walk the stream left to right, taking whichever
  // operator starts next, so the order of text on the page is preserved.
  while (cursor < text.length) {
    let next = null
    for (const candidate of inferPatterns) {
      candidate.pattern.lastIndex = cursor
      const match = candidate.pattern.exec(text)
      if (!match) continue
      if (!next || match.index < next.match.index) next = { match, kind: candidate.kind }
      candidate.pattern.lastIndex = 0
    }
    if (!next) break
    const { match, kind } = next
    cursor = match.index + match[0].length
    if (kind === 'array') {
      let tight = ''
      const literals = []
      LITERAL_STRING.lastIndex = 0
      let literal
      while ((literal = LITERAL_STRING.exec(match[1])) !== null) {
        const decoded = decodePdfString(literal[1])
        tight += decoded
        literals.push(decoded)
      }
      if (tight.trim() !== '') {
        // Two readings of the same array, but only when they disagree in a way that
        // matters: producers either keep the word spaces inside the literals (tight
        // concatenation is then already correct) or emit one bare literal per word (tight
        // concatenation glues the words and the spaced reading is needed). Adding the
        // spaced copy only when the tight one has no whitespace keeps one reading per run.
        runs.push(tight)
        if (!/\s/.test(tight) && literals.length > 1) {
          const spaced = literals.join(' ').replace(/\s+/g, ' ').trim()
          if (spaced !== tight) runs.push(spaced)
        }
      }
    } else if (kind === 'single') {
      const literal = match[0].replace(/\s*Tj$/, '')
      LITERAL_STRING.lastIndex = 0
      const first = LITERAL_STRING.exec(literal)
      if (first) {
        const decoded = decodePdfString(first[1])
        if (decoded.trim() !== '') runs.push(decoded)
      }
    } else {
      const hex = match[1].replace(/\s+/g, '')
      let decoded = ''
      for (let i = 0; i + 1 < hex.length; i += 2) decoded += String.fromCharCode(Number.parseInt(hex.slice(i, i + 2), 16))
      if (decoded.trim() !== '') runs.push(decoded)
    }
  }
  return runs
}

/** Every `stream ... endstream` payload, inflated when it compresses. */
function extractStreams(buffer) {
  const pieces = []
  let cursor = 0
  let seen = 0
  let inflated = 0
  while (seen < MAX_STREAMS && inflated < MAX_INFLATE_TOTAL) {
    const streamAt = buffer.indexOf('stream', cursor, 'latin1')
    if (streamAt < 0) break
    seen += 1
    let dataStart = streamAt + 'stream'.length
    if (buffer[dataStart] === 0x0d) dataStart += 1
    if (buffer[dataStart] === 0x0a) dataStart += 1
    const endAt = buffer.indexOf('endstream', dataStart, 'latin1')
    if (endAt < 0) break
    const raw = buffer.subarray(dataStart, endAt)
    cursor = endAt + 'endstream'.length
    if (raw.length === 0) continue
    let text = null
    for (const attempt of [inflateSync, inflateRawSync]) {
      try {
        const out = attempt(raw, { maxOutputLength: MAX_INFLATE_TOTAL - inflated })
        inflated += out.length
        text = out
        break
      } catch {
        // Not a zlib stream: a plain-text content stream or a non-content stream.
      }
    }
    if (text) pieces.push(text)
  }
  return { pieces, streamsSeen: seen, inflatedBytes: inflated }
}

/** XMP metadata title, when the producer left it uncompressed (very common). */
export function pdfXmpTitle(buffer) {
  const haystack = buffer.toString('latin1')
  const patterns = [
    /<dc:title>[\s\S]{0,400}?<rdf:li[^>]*>([\s\S]{0,300}?)<\/rdf:li>/i,
    /<dc:title>[\s\S]{0,200}?<rdf:Alt>[\s\S]{0,200}?<rdf:li[^>]*>([\s\S]{0,300}?)<\/rdf:li>/i,
  ]
  for (const pattern of patterns) {
    const match = haystack.match(pattern)
    if (match) {
      const value = match[1].replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim()
      if (value) return decodeXmlEntities(value)
    }
  }
  return null
}

function decodeXmlEntities(text) {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_all, code) => String.fromCodePoint(Number(code)))
    .replace(/&amp;/g, '&')
}

/**
 * Inspect a PDF buffer.
 *
 * `textSample` is the concatenation of everything we could decode. It is *not* a faithful
 * rendering: Chinese PDFs frequently use CID fonts whose glyphs are hex-encoded, so a
 * missing DOI in `textSample` does not mean the DOI is absent from the document. Callers
 * must treat a negative text probe as "no evidence", not as "wrong identity".
 */
export function inspectPdf(buffer) {
  const magicAt = buffer.indexOf(PDF_MAGIC, 0, 'latin1')
  const tail = buffer.subarray(Math.max(0, buffer.length - 4096))
  const eofAt = tail.indexOf('%%EOF', 0, 'latin1')
  const { pieces, streamsSeen, inflatedBytes } = extractStreams(buffer)
  const chunks = []
  let xmpTitle = pdfXmpTitle(buffer)
  for (const piece of pieces) {
    const runs = extractTextRuns(piece)
    if (runs.length) chunks.push(runs.join('\n'))
    if (!xmpTitle) xmpTitle = pdfXmpTitle(piece)
    if (chunks.join('').length > 4 * 1024 * 1024) break
  }
  // Uncompressed parts of the file (XMP, info dictionary, linearisation header) are also
  // evidence and cost nothing to include.
  const rawPiece = buffer.subarray(0, Math.min(buffer.length, 2 * 1024 * 1024))
  const rawRuns = printableRuns(rawPiece)
  if (rawRuns.length) chunks.push(rawRuns.join(' '))
  const textSample = chunks.join('\n').slice(0, 4 * 1024 * 1024)
  return {
    format: 'pdf',
    magicOk: magicAt >= 0 && magicAt <= 1024,
    magicOffset: magicAt,
    eofOk: eofAt >= 0,
    version: magicAt >= 0 ? buffer.subarray(magicAt + 5, magicAt + 8).toString('latin1').trim() : null,
    bytes: buffer.length,
    streamsSeen,
    inflatedBytes,
    xmpTitle,
    textSample,
    textExtracted: textSample.replace(/\s+/g, '').length > 200,
  }
}

// --- OOXML (docx) ----------------------------------------------------------------
//
// A .docx is a ZIP with a central directory. Reading it without a zip library means:
// find the end-of-central-directory record, walk the central directory for the entry we
// want, then inflate that entry's raw deflate stream. Robustness beats completeness here:
// if anything about the archive is unexpected we say so rather than guess.

function findEocd(buffer) {
  const minimum = Math.max(0, buffer.length - 66_000)
  for (let i = buffer.length - 22; i >= minimum; i -= 1) {
    if (buffer[i] === 0x50 && buffer[i + 1] === 0x4b && buffer[i + 2] === 0x05 && buffer[i + 3] === 0x06) return i
  }
  return -1
}

export function readZipEntries(buffer) {
  const eocd = findEocd(buffer)
  if (eocd < 0) return null
  const entryCount = buffer.readUInt16LE(eocd + 10)
  const directoryOffset = buffer.readUInt32LE(eocd + 16)
  if (directoryOffset >= buffer.length) return null
  const entries = []
  let cursor = directoryOffset
  for (let i = 0; i < entryCount; i += 1) {
    if (cursor + 46 > buffer.length) break
    if (!(buffer[cursor] === 0x50 && buffer[cursor + 1] === 0x4b && buffer[cursor + 2] === 0x01 && buffer[cursor + 3] === 0x02)) break
    const method = buffer.readUInt16LE(cursor + 10)
    const compressedSize = buffer.readUInt32LE(cursor + 20)
    const uncompressedSize = buffer.readUInt32LE(cursor + 24)
    const nameLength = buffer.readUInt16LE(cursor + 28)
    const extraLength = buffer.readUInt16LE(cursor + 30)
    const commentLength = buffer.readUInt16LE(cursor + 32)
    const localOffset = buffer.readUInt32LE(cursor + 42)
    const name = buffer.subarray(cursor + 46, cursor + 46 + nameLength).toString('utf8')
    entries.push({ name, method, compressedSize, uncompressedSize, localOffset })
    cursor += 46 + nameLength + extraLength + commentLength
  }
  return entries
}

export function readZipEntry(buffer, entry) {
  const at = entry.localOffset
  // A zip's central directory *declares* the inflated size. Trusting the declaration is how
  // a 20-line archive claims 4 GiB and takes the process down; refusing early costs nothing.
  if (Number.isFinite(entry.uncompressedSize) && entry.uncompressedSize > MAX_INFLATE_TOTAL) {
    throw new Error(`declared uncompressed size ${entry.uncompressedSize} exceeds the ${MAX_INFLATE_TOTAL} byte parse budget`)
  }
  if (at + 30 > buffer.length) throw new Error('zip local header out of range')
  if (!(buffer[at] === 0x50 && buffer[at + 1] === 0x4b && buffer[at + 2] === 0x03 && buffer[at + 3] === 0x04)) {
    throw new Error('zip local header signature mismatch')
  }
  const nameLength = buffer.readUInt16LE(at + 26)
  const extraLength = buffer.readUInt16LE(at + 28)
  const start = at + 30 + nameLength + extraLength
  const data = buffer.subarray(start, start + entry.compressedSize)
  if (entry.method === 0) return Buffer.from(data)
  if (entry.method === 8) return inflateRawSync(data, { maxOutputLength: MAX_INFLATE_TOTAL })
  throw new Error(`unsupported zip compression method ${entry.method}`)
}

export function docxText(buffer) {
  const entries = readZipEntries(buffer)
  if (!entries) throw new Error('no zip central directory found')
  const document = entries.find((entry) => entry.name === 'word/document.xml')
  if (!document) throw new Error('archive has no word/document.xml (not a Word document)')
  const xml = readZipEntry(buffer, document).toString('utf8')
  const text = decodeXmlEntities(
    xml
      .replace(/<w:p\b[^>]*\/>/g, '\n')
      .replace(/<\/w:p>/g, '\n')
      .replace(/<w:tab\b[^>]*\/>/g, '\t')
      .replace(/<w:br\b[^>]*\/>/g, '\n')
      .replace(/<[^>]+>/g, ''),
  )
  const core = entries.find((entry) => entry.name === 'docProps/core.xml')
  let coreTitle = null
  if (core) {
    const coreXml = readZipEntry(buffer, core).toString('utf8')
    const match = coreXml.match(/<dc:title>([\s\S]{0,400}?)<\/dc:title>/i)
    if (match) coreTitle = decodeXmlEntities(match[1].replace(/<[^>]+>/g, '')).trim() || null
  }
  return { textSample: text.slice(0, 4 * 1024 * 1024), coreTitle, entries: entries.map((entry) => entry.name) }
}

/** Inspect a buffer and report which format it is plus everything we could read from it. */
export function inspectDocument(buffer) {
  const sniffed = sniffFormat(buffer)
  if (sniffed === 'pdf') return inspectPdf(buffer)
  if (sniffed === 'zip-ooxml') {
    try {
      const { textSample, coreTitle, entries } = docxText(buffer)
      return {
        format: 'docx',
        magicOk: true,
        eofOk: true,
        bytes: buffer.length,
        coreTitle,
        entries,
        textSample,
        textExtracted: textSample.replace(/\s+/g, '').length > 200,
        streamsSeen: 0,
        inflatedBytes: 0,
        xmpTitle: coreTitle,
      }
    } catch (error) {
      return {
        format: 'zip-other',
        magicOk: true,
        eofOk: true,
        bytes: buffer.length,
        error: String(error?.message ?? error),
        textSample: '',
        textExtracted: false,
        streamsSeen: 0,
        inflatedBytes: 0,
      }
    }
  }
  const sample = buffer.subarray(0, Math.min(buffer.length, 64 * 1024)).toString('utf8')
  return {
    format: sniffed,
    // HTML and JSON are recognised rejections, not a document magic. magicOk stays false so
    // this branch cannot be read downstream as having passed the format check.
    magicOk: false,
    eofOk: false,
    bytes: buffer.length,
    textSample: sample,
    textExtracted: false,
    streamsSeen: 0,
    inflatedBytes: 0,
  }
}
