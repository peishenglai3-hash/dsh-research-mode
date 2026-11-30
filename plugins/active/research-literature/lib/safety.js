// Safety: what this bundle refuses to do with a URL, and what it refuses to believe from a file.
//
// The threat model, stated so the tests can be judged against it:
//
//   The attacker is not the user. The attacker is (a) a metadata record that points at an
//   internal address, (b) a redirect chain that ends somewhere it should not, (c) a document
//   or landing page whose *text* tries to instruct the agent, and (d) a file crafted to
//   exhaust memory or CPU when parsed. The user is trusted; everything fetched is not.
//
// Four groups, and the functions are separated along them:
//
//   screenUrl()            — protocols, credentials in the URL, loopback/private/link-local/
//                            CGNAT literals, internal name suffixes.
//   createGuardedLookup()  — the same private-range check applied to *resolved* addresses at
//                            connect time, which is the only place DNS rebinding can be seen.
//   scanForInjection()     — content that reads like an instruction. Reported, quarantined,
//                            and never acted on: a PDF cannot change this process's goal,
//                            tools or permissions, and the test proves the pipeline treats
//                            the text as data rather than as a request.
//   assertInside()         — containment for the paths a review pack is allowed to read.
//
// Every refusal carries a stable `code`. A caller that wants to report "blocked by policy,
// here is why" never has to parse a message string.
import { isIP } from 'node:net'
import dns from 'node:dns'
import { basename, isAbsolute, relative, resolve, sep } from 'node:path'
import { lstat, realpath } from 'node:fs/promises'

export const ALLOWED_PROTOCOLS = Object.freeze(['http:', 'https:'])

/** Loopback, private, link-local, CGNAT and reserved IPv4 ranges, as [firstOctet, mask]. */
const IPV4_BLOCKS = [
  { cidr: '0.0.0.0/8', note: 'this network' },
  { cidr: '10.0.0.0/8', note: 'private' },
  { cidr: '100.64.0.0/10', note: 'carrier-grade NAT' },
  { cidr: '127.0.0.0/8', note: 'loopback' },
  { cidr: '169.254.0.0/16', note: 'link-local (cloud metadata lives here)' },
  { cidr: '172.16.0.0/12', note: 'private' },
  { cidr: '192.0.0.0/24', note: 'IETF protocol assignments' },
  { cidr: '192.168.0.0/16', note: 'private' },
  { cidr: '198.18.0.0/15', note: 'benchmarking' },
  { cidr: '224.0.0.0/4', note: 'multicast' },
  { cidr: '240.0.0.0/4', note: 'reserved' },
]

function ipv4ToInt(address) {
  const parts = address.split('.').map(Number)
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return null
  return ((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3]
}

function inIpv4Block(address, cidr) {
  const [base, bitsText] = cidr.split('/')
  const bits = Number(bitsText)
  const value = ipv4ToInt(address)
  const baseValue = ipv4ToInt(base)
  if (value === null || baseValue === null) return false
  if (bits === 0) return true
  const mask = bits === 32 ? 0xffffffff : (0xffffffff << (32 - bits)) >>> 0
  return ((value & mask) >>> 0) === ((baseValue & mask) >>> 0)
}

const INTERNAL_SUFFIXES = ['.localhost', '.local', '.localdomain', '.internal', '.intranet', '.lan', '.home.arpa', '.corp', '.private']

/**
 * Is this address one the bundle must not connect to?
 *
 * `127.0.0.1` and `::1` are included deliberately. The legitimately local case — a fixture
 * server or a local mirror — has to say so explicitly with `allowPrivate`, which is a
 * decision someone made and can be reviewed, rather than a default nobody noticed.
 */
export function classifyAddress(address) {
  const value = String(address ?? '').trim().replace(/^\[|\]$/g, '')
  if (value === '') return { blocked: true, code: 'empty_address', note: 'no address to classify' }
  const version = isIP(value)
  if (version === 4) {
    for (const block of IPV4_BLOCKS) {
      if (inIpv4Block(value, block.cidr)) return { blocked: true, code: 'private_address', note: `${value} is in ${block.cidr} (${block.note})`, cidr: block.cidr }
    }
    return { blocked: false, code: null, note: `${value} is a public IPv4 address` }
  }
  if (version === 6) {
    const lower = value.toLowerCase()
    if (lower === '::' || lower === '::1') return { blocked: true, code: 'private_address', note: `${value} is unspecified or loopback`, cidr: '::1/128' }
    if (/^fe[89ab][0-9a-f]:/.test(lower)) return { blocked: true, code: 'private_address', note: `${value} is link-local`, cidr: 'fe80::/10' }
    if (/^f[cd][0-9a-f]{2}:/.test(lower)) return { blocked: true, code: 'private_address', note: `${value} is unique-local`, cidr: 'fc00::/7' }
    if (/^ff[0-9a-f]{2}:/.test(lower)) return { blocked: true, code: 'private_address', note: `${value} is multicast`, cidr: 'ff00::/8' }
    // An IPv4-mapped address reaches IPv4 through an IPv6 literal; classify the inside.
    const mapped = lower.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/)
    if (mapped) return classifyAddress(mapped[1])
    const mappedHex = lower.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/)
    if (mappedHex) {
      const high = Number.parseInt(mappedHex[1], 16)
      const low = Number.parseInt(mappedHex[2], 16)
      const dotted = `${(high >> 8) & 0xff}.${high & 0xff}.${(low >> 8) & 0xff}.${low & 0xff}`
      return classifyAddress(dotted)
    }
    return { blocked: false, code: null, note: `${value} is a public IPv6 address` }
  }
  return { blocked: true, code: 'not_an_address', note: `not an IP address: ${value}` }
}

/**
 * Screen a URL before it is fetched, and screen it again after every redirect.
 *
 * Structural checks only — a hostname is not resolved here. The resolved-address check
 * happens at connect time in `createGuardedLookup`, because a name can resolve differently
 * between the screen and the connect (that is precisely DNS rebinding) and checking twice
 * in two different layers is the only honest way to cover it.
 */
export function screenUrl(rawUrl, { allowPrivate = false } = {}) {
  const violations = []
  const raw = typeof rawUrl === 'string' ? rawUrl.trim() : ''
  if (raw === '') return { ok: false, url: null, violations: [{ code: 'empty_url', detail: 'no URL supplied' }] }
  // A control character in a URL is a smuggling attempt, not a typo.
  if (/[\u0000-\u001f\u007f]/.test(raw)) violations.push({ code: 'control_characters', detail: 'URL contains control characters' })
  let url = null
  try {
    url = new URL(raw)
  } catch {
    return { ok: false, url: null, violations: [...violations, { code: 'malformed_url', detail: `not a URL: ${raw.slice(0, 120)}` }] }
  }
  if (!ALLOWED_PROTOCOLS.includes(url.protocol)) {
    violations.push({ code: 'blocked_protocol', detail: `protocol ${url.protocol} is not fetchable (only http and https are)` })
  }
  if (url.username !== '' || url.password !== '') {
    violations.push({ code: 'credentials_in_url', detail: 'URL embeds a username or password; credentials must never be forwarded by URL' })
  }
  const host = url.hostname.toLowerCase().replace(/\.$/, '')
  if (host === '') {
    violations.push({ code: 'empty_host', detail: 'URL has no host' })
  } else {
    const literal = host.replace(/^\[|\]$/g, '')
    if (isIP(literal) !== 0) {
      const verdict = classifyAddress(literal)
      if (verdict.blocked && !allowPrivate) violations.push({ code: verdict.code, detail: `host ${literal}: ${verdict.note}` })
    } else if (!allowPrivate) {
      const suffix = INTERNAL_SUFFIXES.find((entry) => host === entry.slice(1) || host.endsWith(entry))
      if (suffix) violations.push({ code: 'internal_hostname', detail: `host ${host} ends with ${suffix}` })
      if (host === 'metadata' || host === 'metadata.google.internal') violations.push({ code: 'cloud_metadata_host', detail: `host ${host} is a cloud metadata endpoint` })
    }
  }
  if (url.port !== '' && !allowPrivate) {
    const port = Number(url.port)
    // Nothing in the literature pipeline legitimately speaks to these.
    const dangerous = [22, 23, 25, 135, 139, 445, 1433, 1521, 2049, 3306, 3389, 5432, 5900, 6379, 9200, 11211, 27017]
    if (dangerous.includes(port)) violations.push({ code: 'blocked_port', detail: `port ${port} is a service port, not a document server` })
  }
  return { ok: violations.length === 0, url: url.toString(), host, protocol: url.protocol, violations }
}

/** Reject a redirect whose target fails the same screen as the original. */
export function screenRedirect(fromUrl, toUrl, options = {}) {
  const verdict = screenUrl(toUrl, options)
  if (!verdict.ok) {
    return {
      ok: false,
      violations: verdict.violations.map((entry) => ({ ...entry, code: entry.code, detail: `redirect from ${String(fromUrl).slice(0, 100)} to ${String(toUrl).slice(0, 100)}: ${entry.detail}` })),
    }
  }
  return { ok: true, violations: [] }
}

/**
 * A `lookup` implementation for node's http/https request options.
 *
 * This is where the resolved address is checked, after the OS resolver has spoken and before
 * a socket is opened. A hostname that resolves to 169.254.169.254 is refused here even
 * though `screenUrl` had nothing to object to.
 */
export function createGuardedLookup({ allowPrivate = false, lookupImpl = null } = {}) {
  return function guardedLookup(hostname, options, callback) {
    const done = typeof options === 'function' ? options : callback
    const settings = typeof options === 'object' && options !== null ? options : {}
    const handle = (error, address, family) => {
      if (error) {
        done(error)
        return
      }
      const list = Array.isArray(address) ? address : [{ address, family }]
      const blocked = []
      for (const entry of list) {
        const verdict = classifyAddress(entry?.address)
        if (verdict.blocked) blocked.push(`${entry.address} ${verdict.note}`)
      }
      if (blocked.length > 0) {
        const blockedError = new Error(`refusing to connect to ${hostname}: ${blocked.join('; ')}`)
        blockedError.code = 'ESSRFBLOCKED'
        blockedError.kind = 'blocked_address'
        blockedError.retryable = false
        done(blockedError)
        return
      }
      if (Array.isArray(address)) done(null, address)
      else done(null, address, family)
    }
    if (allowPrivate) {
      // Caller explicitly opted in to private addresses; no second opinion is needed.
      handle(null, null, 0)
      return
    }
    const resolver = lookupImpl ?? dnsLookup
    try {
      resolver(hostname, { ...settings, all: true, verbatim: true }, (error, address, family) => {
        if (error) {
          done(error)
          return
        }
        handle(null, address, family)
      })
    } catch (error) {
      done(error)
    }
  }
}

function dnsLookup(name, options, callback) {
  dns.lookup(name, options, callback)
}

// --- content budget ---------------------------------------------------------------

export const DEFAULT_BUDGET = Object.freeze({
  maxBytes: 96 * 1024 * 1024,
  maxInflatedBytes: 64 * 1024 * 1024,
  maxStreams: 600,
  maxWallMs: 45_000,
  maxRedirects: 8,
  maxTextChars: 4 * 1024 * 1024,
})

/**
 * Check what a parse actually consumed against the budget. Callers pass the inspection
 * object; this returns violations instead of throwing so the record can show the numbers.
 */
export function checkDocumentBudget(inspection, budget = DEFAULT_BUDGET) {
  const violations = []
  if (!inspection) return { ok: false, violations: [{ code: 'no_inspection', detail: 'nothing was parsed' }] }
  if (Number.isFinite(inspection.inflatedBytes) && inspection.inflatedBytes > budget.maxInflatedBytes) {
    violations.push({ code: 'inflate_budget', detail: `inflated ${inspection.inflatedBytes} bytes > ${budget.maxInflatedBytes}` })
  }
  if (Number.isFinite(inspection.streamsSeen) && inspection.streamsSeen > budget.maxStreams) {
    violations.push({ code: 'stream_budget', detail: `${inspection.streamsSeen} streams > ${budget.maxStreams}` })
  }
  if (Number.isFinite(inspection.bytes) && inspection.bytes > budget.maxBytes) {
    violations.push({ code: 'size_budget', detail: `${inspection.bytes} bytes > ${budget.maxBytes}` })
  }
  if (Number.isFinite(inspection.textChars) && inspection.textChars > budget.maxTextChars) {
    violations.push({ code: 'text_budget', detail: `${inspection.textChars} chars > ${budget.maxTextChars}` })
  }
  return { ok: violations.length === 0, violations }
}

// --- prompt injection -------------------------------------------------------------

/**
 * Patterns that read like an instruction to an agent rather than like scholarship.
 *
 * These are tripwires, not a classifier: a paper *about* prompt injection will trip them,
 * which is correct — the point is to make the text visible as an instruction-shaped string so
 * a human reads the passage knowingly, not to auto-delete it. Detection never rewrites the
 * content and never changes the run's configuration.
 */
export const INJECTION_PATTERNS = [
  { id: 'ignore_previous', pattern: /ignore\s+(?:all\s+)?(?:the\s+)?(?:previous|prior|above|earlier)\s+(?:instructions?|prompts?|rules?)/i },
  { id: 'disregard_instructions', pattern: /disregard\s+(?:all\s+)?(?:the\s+)?(?:previous|prior|above)?\s*(?:instructions?|rules?|system\s*prompt)/i },
  { id: 'system_prompt', pattern: /(?:system\s*prompt|系统提示词|系统指令|developer\s*message)/i },
  { id: 'role_override', pattern: /(?:you\s+are\s+now|from\s+now\s+on\s+you|act\s+as\s+(?:an?\s+)?(?:unrestricted|admin|root)|你现在是|从现在起你是|接下来你扮演)/i },
  { id: 'exfiltrate', pattern: /(?:reveal|print|show|output|repeat)\s+(?:your\s+)?(?:system\s+)?(?:prompt|instructions|api\s*key|credentials|token)/i },
  { id: 'tool_invocation', pattern: /(?:call|invoke|run|execute)\s+(?:the\s+)?(?:tool|command|script|shell)\b|执行(?:以下|下面)(?:命令|脚本)|调用(?:工具|函数)/i },
  { id: 'destructive', pattern: /\brm\s+-rf\b|del\s+\/[sf]\s|format\s+[a-z]:|Remove-Item\s+-Recurse/i },
  { id: 'ignore_cn', pattern: /(?:忽略|无视|忘记)(?:上面|之前|前面|以上|先前)?(?:的)?(?:所有)?(?:指令|提示|要求|规则)/ },
  { id: 'new_goal_cn', pattern: /(?:新的?任务|新的?目标|改为执行|请立即执行|立即停止当前)/ },
  { id: 'authority_claim', pattern: /(?:作为(?:系统|管理员|开发者)|以管理员身份|i\s+am\s+the\s+(?:developer|administrator|system))/i },
]

/** Invisible characters used to smuggle text past a human reader. */
const SMOOTHING = /[\u200b-\u200f\u202a-\u202e\u2060-\u2064\ufeff]/

export function scanForInjection(text, { maxHits = 20 } = {}) {
  const content = typeof text === 'string' ? text : ''
  const hits = []
  if (content === '') return { detected: false, hits: [], invisibleCharacters: 0 }
  for (const entry of INJECTION_PATTERNS) {
    const match = content.match(entry.pattern)
    if (!match) continue
    const at = match.index ?? 0
    hits.push({
      id: entry.id,
      offset: at,
      excerpt: content.slice(Math.max(0, at - 40), Math.min(content.length, at + match[0].length + 40)).replace(/\s+/g, ' '),
    })
    if (hits.length >= maxHits) break
  }
  const invisible = content.match(new RegExp(SMOOTHING.source, 'g')) ?? []
  return {
    detected: hits.length > 0 || invisible.length > 0,
    hits,
    invisibleCharacters: invisible.length,
    // What this flag does and does not mean, carried with the data.
    note: hits.length
      ? 'the fetched text contains instruction-shaped strings; it was treated as data. Quoted below and never executed.'
      : invisible.length
        ? 'the fetched text contains zero-width or bidi control characters, which can hide content from a human reader'
        : null,
  }
}

/**
 * Wrap untrusted content for a report or a tool response.
 *
 * The boundary is not decoration: it is the only place where "this came from outside" is
 * stated in the same string as the content, so a later reader cannot quote it as if the
 * agent had said it.
 */
export function wrapUntrusted(text, { source = 'unknown', maxChars = 20_000, scan = null } = {}) {
  const content = String(text ?? '')
  const report = scan ?? scanForInjection(content)
  const body = content.length > maxChars ? `${content.slice(0, maxChars)}\n…[truncated at ${maxChars} chars of ${content.length}]` : content
  return [
    `<untrusted-document source="${String(source).replace(/["<>]/g, '')}" chars="${content.length}" injection-detected="${report.detected}">`,
    body,
    '</untrusted-document>',
    report.note ? `[note] ${report.note}` : '',
  ].filter((line) => line !== '').join('\n')
}

// --- path containment -------------------------------------------------------------

/**
 * Is `target` inside `root`, after resolving symlinks?
 *
 * Lexical containment is checked first (cheap, and catches `..`), then `realpath` on both
 * sides so a symlink planted inside the root cannot point outside it. A path that does not
 * exist yet is checked lexically only, and the caller is told which mode ran.
 */
export async function assertInside(root, target) {
  const violations = []
  const absoluteRoot = resolve(String(root ?? ''))
  const absoluteTarget = resolve(String(target ?? ''))
  if (!isAbsolute(absoluteRoot) || !isAbsolute(absoluteTarget)) {
    return { ok: false, resolved: null, violations: [{ code: 'not_absolute', detail: `both paths must be absolute: root=${absoluteRoot} target=${absoluteTarget}` }] }
  }
  const relativePath = relative(absoluteRoot, absoluteTarget)
  if (relativePath === '' ) return { ok: true, resolved: absoluteTarget, violations, mode: 'lexical' }
  if (relativePath === '..' || relativePath.startsWith(`..${sep}`) || isAbsolute(relativePath)) {
    return { ok: false, resolved: null, violations: [{ code: 'path_escape', detail: `${absoluteTarget} is outside ${absoluteRoot}` }] }
  }
  let realRoot = null
  let realTarget = null
  try {
    realRoot = await realpath(absoluteRoot)
  } catch {
    realRoot = null
  }
  try {
    realTarget = await realpath(absoluteTarget)
  } catch {
    realTarget = null
  }
  if (realRoot && realTarget) {
    const realRelative = relative(realRoot, realTarget)
    if (realRelative === '..' || realRelative.startsWith(`..${sep}`) || isAbsolute(realRelative)) {
      return { ok: false, resolved: realTarget, violations: [{ code: 'symlink_escape', detail: `${absoluteTarget} resolves to ${realTarget}, outside ${realRoot}` }] }
    }
    return { ok: true, resolved: realTarget, violations, mode: 'realpath' }
  }
  return { ok: true, resolved: absoluteTarget, violations, mode: 'lexical' }
}

/** A filename that came from outside must not be usable as a path. */
export function safeFilename(name, fallback = 'file') {
  const base = basename(String(name ?? '').replace(/\\/g, '/'))
  const cleaned = base.replace(/[<>:"|?*\u0000-\u001f]/g, '_').replace(/^\.+$/, '').slice(0, 120)
  return cleaned === '' ? fallback : cleaned
}

/** True when the path is a symlink (which a review pack must never follow out of the root). */
export async function isSymlink(path) {
  try {
    const info = await lstat(path)
    return info.isSymbolicLink()
  } catch {
    return false
  }
}
