// Delegated extraction: use a mature parser when one is present, and say so when it is not.
//
// The W06 parser was hand-written: it walks the page tree, inflating content streams and
// reading text operators. It handled the documents in the retained set, and it refused,
// by name, the six cases it could not handle — CID/subset fonts, encrypted streams, scanned
// pages, two-column order, table and footnote structure, and vertical or right-to-left
// layout (W06 §12.3). Refusing by name is honest, but a refusal is not a fix: a reader with a
// Chinese PDF set in a subset font got no text at all.
//
// PyMuPDF and pypdf are installed on this machine and are mature where ours is not: font
// encoding, object streams, encrypted files (with an empty password, which is the common
// "publisher added a permission password" case), and CID → Unicode mapping. Reimplementing
// that is the wrong trade. So this module *delegates* when a real extractor is available and
// *degrades explicitly* when it is not:
//
//   engine = 'pymupdf' | 'pypdf'   delegated, and named in the result
//   engine = 'builtin'             neither available; the hand-written parser ran, and the
//                                  result says so and repeats its known refusals
//
// Two rules the rest of the system can rely on:
//   1. This function never throws. It returns `{ ok: false, reason }` with the reason named.
//   2. It never claims text we did not extract. A page with no text layer comes back with
//      `text: ''` and the count of empty pages is reported, not filled in.
//
// Deliberately NOT done here: OCR. A scanned page is reported as a scanned page. Running
// tesseract on a 400-page book and calling the output "the text" would be a different
// project with a different error model, and tesseract is not installed anyway.
import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** The python program. Kept as one array of lines: no shell, no interpolation into code. */
const PY = [
  'import sys, json',
  'path = sys.argv[1]',
  'engine = sys.argv[2]',
  'out = {"engine": engine, "pages": []}',
  'try:',
  '    if engine == "pymupdf":',
  '        import fitz',
  '        doc = fitz.open(path)',
  '        out["encrypted"] = bool(doc.is_encrypted)',
  '        out["pageCount"] = int(doc.page_count)',
  '        for i, page in enumerate(doc):',
  '            out["pages"].append({"pageOrder": i + 1, "text": page.get_text("text") or ""})',
  '        doc.close()',
  '    elif engine == "pypdf":',
  '        from pypdf import PdfReader',
  '        reader = PdfReader(path)',
  '        out["encrypted"] = bool(reader.is_encrypted)',
  '        if not reader.is_encrypted:',
  '            out["pageCount"] = len(reader.pages)',
  '            for i, page in enumerate(reader.pages):',
  '                try:',
  '                    text = page.extract_text() or ""',
  '                except Exception as exc:',
  '                    text = ""',
  '                    out.setdefault("pageErrors", []).append({"pageOrder": i + 1, "error": type(exc).__name__})',
  '                out["pages"].append({"pageOrder": i + 1, "text": text})',
  '        else:',
  '            out["pageCount"] = 0',
  '    else:',
  '        raise SystemExit("unknown engine")',
  '    out["ok"] = True',
  'except Exception as exc:',
  '    out["ok"] = False',
  '    out["error"] = type(exc).__name__ + ": " + str(exc)[:300]',
  // Bytes, not text: a Windows console defaults to a legacy code page, and writing Chinese
  // through it raises UnicodeEncodeError *inside the extractor*, which then looks like a
  // parsing failure rather than an output-encoding one. That happened on this machine.
  'sys.stdout.buffer.write(json.dumps(out, ensure_ascii=False).encode("utf-8"))',
].join('\n')

let availabilityCache = null

function pythonCandidates() {
  // Order matters only for reproducibility; the first that can import fitz wins the probe.
  const configured = process.env?.RESEARCH_LITERATURE_PYTHON
  return configured ? [configured] : ['python', 'py']
}

function pythonRuns(command, code) {
  const result = spawnSync(command, ['-c', code], { encoding: 'utf8', timeout: 20_000, windowsHide: true })
  if (result.error) return { ok: false, detail: result.error.code ?? result.error.message }
  if (result.status !== 0) return { ok: false, detail: String(result.stderr ?? '').trim().slice(0, 200) || `exit ${result.status}` }
  return { ok: true, detail: String(result.stdout ?? '').trim() }
}

/**
 * Which delegated extractors exist on this machine.
 *
 * Probed by import, not by file existence: a module that cannot import is not available, and
 * reporting it as available would send every later call down a path that fails.
 */
export function probeExtractors() {
  if (availabilityCache) return availabilityCache
  const engines = []
  let python = null
  for (const command of pythonCandidates()) {
    const result = pythonRuns(command, 'import sys; print(sys.version.split()[0])')
    if (result.ok) { python = { command, version: result.detail }; break }
  }
  if (python) {
    const fitz = pythonRuns(python.command, 'import fitz; print(getattr(fitz, "__version__", getattr(fitz, "VersionBind", "unknown")))')
    if (fitz.ok) engines.push({ name: 'pymupdf', available: true, version: fitz.detail, python: python.command })
    else engines.push({ name: 'pymupdf', available: false, detail: fitz.detail, python: python.command })
    const pypdf = pythonRuns(python.command, 'import pypdf; print(getattr(pypdf, "__version__", "unknown"))')
    if (pypdf.ok) engines.push({ name: 'pypdf', available: true, version: pypdf.detail, python: python.command })
    else engines.push({ name: 'pypdf', available: false, detail: pypdf.detail, python: python.command })
  } else {
    engines.push({ name: 'pymupdf', available: false, detail: 'no python interpreter answered' })
    engines.push({ name: 'pypdf', available: false, detail: 'no python interpreter answered' })
  }
  const chosen = engines.find((engine) => engine.available)?.name ?? 'builtin'
  availabilityCache = { python, engines, chosen, degraded: chosen === 'builtin' }
  return availabilityCache
}

/** Private-use and replacement characters: the fingerprint of a CID font that did not decode. */
function garbleStats(pages) {
  let chars = 0
  let privateUse = 0
  let replacement = 0
  let cjk = 0
  for (const page of pages) {
    for (const char of String(page.text ?? '')) {
      const code = char.codePointAt(0)
      chars += 1
      if (code >= 0xe000 && code <= 0xf8ff) privateUse += 1
      else if (code === 0xfffd) replacement += 1
      else if (code >= 0x3400 && code <= 0x9fff) cjk += 1
    }
  }
  const ratio = chars === 0 ? 0 : (privateUse + replacement) / chars
  return { chars, privateUse, replacement, cjk, suspiciousRatio: Math.round(ratio * 1000) / 1000 }
}

/**
 * Extract page text through a mature parser, or report why we could not.
 *
 * `engine` forces one; by default every available engine may be tried, and the winner is
 * chosen by a measurable property of its output rather than by preference: the engine whose
 * extracted text contains the fewest private-use/replacement characters wins, because those
 * characters are what a mis-decoded font looks like. Trying only the first engine would report
 * "CID font, unreadable" on a file the second engine decodes correctly.
 */
export function extractDelegated(buffer, { engine = null, timeoutMs = 60_000, compareEngines = true } = {}) {
  const probe = probeExtractors()
  if (!Buffer.isBuffer(buffer)) return { ok: false, engine: 'none', reason: 'not_a_buffer', detail: 'delegated extraction needs the file bytes' }
  // Read from the bytes, not from the opened document: a PDF opened with its (empty) user
  // password reports `is_encrypted: false`, which would hide that the file was protected.
  const encryptedOnDisk = buffer.includes(Buffer.from('/Encrypt'))
  if (probe.chosen === 'builtin') {
    return {
      ok: false,
      engine: 'builtin',
      reason: 'no_mature_extractor_available',
      detail: 'neither PyMuPDF nor pypdf could be imported; the built-in parser is the only option and its refusals apply',
      probe,
      encryptedOnDisk,
      degradation: 'builtin_only',
    }
  }
  const order = engine ? [engine] : probe.engines.filter((entry) => entry.available).map((entry) => entry.name)
  const attempts = []
  const successes = []
  const workdir = mkdtempSync(join(tmpdir(), 'lit-pdf-'))
  const path = join(workdir, 'payload.pdf')
  try {
    writeFileSync(path, buffer)
    for (const name of order) {
      const result = spawnSync(probe.python.command, ['-c', PY, path, name], { encoding: 'utf8', timeout: timeoutMs, windowsHide: true, maxBuffer: 64 * 1024 * 1024 })
      if (result.error || result.status !== 0) {
        attempts.push({ engine: name, ok: false, detail: String(result.error?.message ?? result.stderr ?? '').slice(0, 200) })
        continue
      }
      let parsed
      try {
        parsed = JSON.parse(result.stdout)
      } catch {
        attempts.push({ engine: name, ok: false, detail: 'the extractor printed something that is not JSON' })
        continue
      }
      if (!parsed.ok) {
        attempts.push({ engine: name, ok: false, detail: parsed.error ?? 'extractor reported failure' })
        continue
      }
      const pages = Array.isArray(parsed.pages) ? parsed.pages.map((page) => ({ pageOrder: page.pageOrder, text: String(page.text ?? '') })) : []
      const garbled = garbleStats(pages)
      attempts.push({ engine: name, ok: true, pages: pages.length, garbleRatio: garbled.suspiciousRatio })
      successes.push({ engine: name, parsed, pages, garble: garbled })
      // A clean decode ends the search: there is nothing for a second engine to improve.
      if (!compareEngines || garbled.suspiciousRatio <= 0.2) break
    }

    if (successes.length > 0) {
      // Chosen by how much usable text came out, not by which engine is preferred: a clean
      // empty page must not beat a page with 72% decoded text, and garbled text must not beat
      // clean text. `usable` is characters minus the ones that are provably not text.
      const usableChars = (entry) => entry.garble.chars - entry.garble.privateUse - entry.garble.replacement
      const best = [...successes].sort((left, right) => usableChars(right) - usableChars(left))[0]
      const emptyPages = best.pages.filter((page) => page.text.trim() === '').length
      const notes = []
      if (encryptedOnDisk) notes.push('the file carries an /Encrypt dictionary and was opened with an empty user password: text is available, but the document was protected and the permission claims are not evidence of anything')
      if (best.pages.length > 0 && emptyPages === best.pages.length) notes.push('every page has an empty text layer: this is a scanned document and needs OCR, which this module does not do')
      if (best.garble.suspiciousRatio > 0.2) {
        notes.push(`about ${(best.garble.suspiciousRatio * 100).toFixed(0)}% of extracted characters are private-use or replacement characters: a CID/subset font did not decode, so this text is not reliable and no quote may be anchored to it`)
        if (successes.length > 1) notes.push(`both extractors were tried; their garble ratios were ${successes.map((entry) => `${entry.engine}=${entry.garble.suspiciousRatio}`).join(', ')} — neither decoded the font`)
      }
      if (best.parsed.pageErrors?.length) notes.push(`${best.parsed.pageErrors.length} page(s) could not be read by the extractor and came back empty: ${best.parsed.pageErrors.map((entry) => entry.pageOrder).join(', ')}`)
      if (best.engine !== order[0]) notes.push(`the first engine (${order[0]}) produced worse output than ${best.engine}, so ${best.engine} was used`)
      return {
        ok: true,
        engine: best.engine,
        encrypted: encryptedOnDisk,
        pageCount: Number(best.parsed.pageCount ?? best.pages.length),
        pages: best.pages,
        emptyPages,
        scanning: best.pages.length > 0 && emptyPages === best.pages.length,
        cidSuspect: best.garble.suspiciousRatio > 0.2,
        garble: best.garble,
        pageErrors: best.parsed.pageErrors ?? [],
        notes,
        attempts,
        enginesTried: successes.map((entry) => entry.engine),
        probe,
        degradation: best.engine === (probe.chosen ?? best.engine) ? 'primary_engine' : 'fallback_engine',
        // Page order is what a parser gives; a printed page number is a different question and
        // is answered in anchors.js. Repeating the distinction here stops it being lost.
        pageNumbering: 'page_order (1-based index into the file); NOT the journal printed page number',
      }
    }
  } finally {
    try { rmSync(workdir, { recursive: true, force: true }) } catch { /* temp cleanup is best effort */ }
  }
  return {
    ok: false,
    engine: order[order.length - 1] ?? 'none',
    reason: 'extractor_failed',
    detail: attempts.map((entry) => `${entry.engine}: ${entry.detail ?? 'failed'}`).join(' | '),
    attempts,
    probe,
    encryptedOnDisk,
    degradation: 'no_engine_succeeded',
  }
}
