// Offline helpers shared by the research-literature tests.
//
// The production code takes the network as a parameter (`deps.getJson`, `deps.getText`,
// `deps.httpGet`), so every network-shaped behaviour — a 403, a timeout, a retry that
// finally succeeds — can be exercised without a socket. That is the difference between
// "the tests pass" and "the tests pass on this network".
import { deflateSync } from 'node:zlib'

export function okJson(json, extra = {}) {
  return { ok: true, value: { url: extra.url ?? 'https://example.invalid', status: 200, json, contentType: 'application/json', elapsedMs: 1, redirects: [] }, error: null, attempts: [{ attempt: 1, ok: true, elapsedMs: 1, error: null }], elapsedMs: 1 }
}

export function okBuffer(buffer, { url = 'https://example.invalid/file', contentType = 'application/pdf', redirects = [] } = {}) {
  return {
    ok: true,
    value: { url, status: 200, headers: {}, contentType, contentLengthHeader: String(buffer.length), contentEncoding: 'identity', redirects, elapsedMs: 1, body: buffer, bytes: buffer.length },
    error: null,
    attempts: [{ attempt: 1, ok: true, elapsedMs: 1, error: null }],
    elapsedMs: 1,
  }
}

export function fail({ kind = 'network', status = null, retryable = false, message = 'injected failure', attempts = 1 } = {}) {
  return {
    ok: false,
    value: null,
    error: { kind, status, retryable, message },
    attempts: Array.from({ length: attempts }, (_, index) => ({ attempt: index + 1, ok: false, elapsedMs: 1, error: { kind, status, retryable, message } })),
    elapsedMs: attempts,
  }
}

/**
 * Route table → deps. Each route is `{ match: /regex/, reply: (url) => envelope }`.
 * A URL with no route throws, so a test cannot silently pass because a channel was never
 * exercised.
 */
export function makeDeps(routes) {
  const calls = []
  const resolve = (url) => {
    for (const route of routes) {
      if (route.match.test(url)) {
        const reply = route.reply(url)
        return reply
      }
    }
    throw new Error(`no fake route for ${url}`)
  }
  const record = (url) => {
    calls.push(url)
    return resolve(String(url))
  }
  return {
    calls,
    deps: {
      getJson: async (url) => record(url),
      getText: async (url) => record(url),
      httpGet: async (url) => record(url),
      crossrefByDoi: async () => ({ ok: false, candidates: [], error: { kind: 'not-routed' }, attempts: [], elapsedMs: 0 }),
      resolveDoiHandle: async () => ({ channel: 'doi', ok: false, notFound: false, error: { kind: 'not-routed' }, attempts: [], elapsedMs: 0, urls: [] }),
    },
  }
}

/**
 * A PDF with one Flate-compressed content stream carrying `text` as PDF string literals.
 *
 * Padded past 1 KiB with a comment, because the pipeline's `non_empty` check refuses
 * documents smaller than a plausible page — a 300-byte "PDF" is a redirect stub or an error
 * page, not a paper, and the fixture should not be the one exception to that rule.
 */
export function syntheticPdf(text, { padding = 2048 } = {}) {
  const words = text.split(/\s+/).filter(Boolean).map((word) => `(${word})`).join(' ')
  const content = Buffer.from(`BT /F1 12 Tf 72 720 Td [${words}] TJ ET`, 'latin1')
  const compressed = deflateSync(content)
  // A PDF comment line right after the header: legal, ignored by viewers, and enough to
  // push the fixture past the 1 KiB floor the pipeline applies to a "document".
  const comment = `% ${'research-literature fixture padding '.repeat(Math.ceil(padding / 32))}\n`
  const head = Buffer.from(`%PDF-1.4\n${comment}1 0 obj\n<</Type/Catalog/Pages 2 0 R>>\nendobj\n2 0 obj\n<</Type/Page/Parent 1 0 R>>\nendobj\n3 0 obj\n<</Length ${compressed.length}/Filter/FlateDecode>>\nstream\n`, 'latin1')
  const tail = Buffer.from(`\nendstream\nendobj\ntrailer\n<</Size 4>>\nstartxref\n0\n%%EOF\n`, 'latin1')
  return Buffer.concat([head, compressed, tail])
}

/** A minimal stored (uncompressed) ZIP containing the given entries. */
export function syntheticZip(entries) {
  const locals = []
  const centrals = []
  let offset = 0
  for (const [name, content] of Object.entries(entries)) {
    const nameBytes = Buffer.from(name, 'utf8')
    const data = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8')
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0, 6)
    local.writeUInt16LE(0, 8) // method 0 = stored
    local.writeUInt16LE(0, 10)
    local.writeUInt16LE(0, 12)
    local.writeUInt32LE(0, 14)
    local.writeUInt32LE(data.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(nameBytes.length, 26)
    local.writeUInt16LE(0, 28)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0, 8)
    central.writeUInt16LE(0, 10)
    central.writeUInt16LE(0, 12)
    central.writeUInt16LE(0, 14)
    central.writeUInt32LE(0, 16)
    central.writeUInt32LE(data.length, 20)
    central.writeUInt32LE(data.length, 24)
    central.writeUInt16LE(nameBytes.length, 28)
    central.writeUInt32LE(offset, 42)
    locals.push(local, nameBytes, data)
    centrals.push(central, nameBytes)
    offset += local.length + nameBytes.length + data.length
  }
  const centralDirectory = Buffer.concat(centrals)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(Object.keys(entries).length, 8)
  eocd.writeUInt16LE(Object.keys(entries).length, 10)
  eocd.writeUInt32LE(centralDirectory.length, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, centralDirectory, eocd])
}

export const SAMPLE_DOCX = () => syntheticZip({
  'word/document.xml': '<?xml version="1.0"?><w:document><w:body><w:p><w:r><w:t>何种家庭背景的学生进入了金融专业</w:t></w:r></w:p><w:p><w:r><w:t>Financialisation and access to finance majors</w:t></w:r></w:p></w:body></w:document>',
  'docProps/core.xml': '<?xml version="1.0"?><cp:coreProperties><dc:title>何种家庭背景的学生进入了金融专业</dc:title></cp:coreProperties>',
})
