// W07-D6 release check.
//
// Scans the range that would actually be published (not just the last working
// tree) for the things D6-01 names: secrets, temporary signed URLs, absolute
// personal paths, credential files, and oversized binaries. It reports; it does
// not decide. Every hit must be judged by a person before a push.
//
// Usage: node tools/w07/release-check.mjs [--base fb8550f] [--out FILE]
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`)
  return i === -1 ? fallback : process.argv[i + 1]
}
const base = arg('base', 'fb8550f')
const outFile = path.resolve(arg('out', 'docs/w07/release-check.json'))
// The workspace prefix is supplied at run time, so this file holds no personal path.
const workspacePrefix = arg('workspace-prefix', process.env.W07_WORKSPACE_PREFIX ?? '')

const git = (args, opts = {}) => {
  try {
    return execFileSync('git', ['-c', 'http.version=HTTP/1.1', ...args], { encoding: opts.buffer ? 'buffer' : 'utf8', maxBuffer: 64 * 1024 * 1024 }).trim()
  } catch (error) {
    return opts.buffer ? Buffer.alloc(0) : ''
  }
}

const head = git(['rev-parse', 'HEAD'])
const files = git(['diff', '--name-only', `${base}..HEAD`]).split('\n').filter(Boolean)
const untracked = git(['ls-files', '--others', '--exclude-standard']).split('\n').filter(Boolean)
const all = [...new Set([...files, ...untracked])].sort()

// Patterns are deliberately broad: a hit is a question, not a verdict.
const RULES = [
  { id: 'private-key', re: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/ },
  { id: 'github-token', re: /\bgh[pousr]_[A-Za-z0-9]{30,}/ },
  { id: 'openai-key', re: /\bsk-[A-Za-z0-9_-]{20,}/ },
  { id: 'aws-key', re: /\bAKIA[0-9A-Z]{16}\b/ },
  { id: 'signed-url', re: /X-Amz-Signature=|X-Amz-Credential=|Signature%3D[A-Fa-f0-9]{40,}/ },
  { id: 'openai-static', re: /oaiusercontent\.com|images\.openai\.com/ },
  { id: 'credential-file', re: /\.credentials\.yaml|bili_credential|\.pem\b|id_rsa/ },
  // Generic: any absolute user-profile path. The user name is deliberately not in this file.
  { id: 'absolute-user-path', re: /[A-Za-z]:[\\/]+Users[\\/]+[^\\/\s"']+/ },
  { id: 'bearer-token', re: /Bearer\s+[A-Za-z0-9._-]{20,}/ },
  { id: 'cookie-header', re: /(?:^|\n)\s*Cookie:\s*\S{20,}/ },
  { id: 'private-email', re: /[A-Za-z0-9._%+-]+@(?:qq|163|gmail|outlook)\.com/i },
]

const TEXT_EXT = new Set(['.md', '.js', '.mjs', '.cjs', '.ts', '.json', '.yml', '.yaml', '.txt', '.svg', '.html', '.css'])
const findings = []
const large = []

// This file's own rule table contains the patterns it searches for. Treating those literals as
// findings would make the scanner permanently red for a reason that is not a leak.
const SELF = 'tools/w07/release-check.mjs'

if (workspacePrefix.length > 3) {
  const escaped = workspacePrefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  RULES.push({ id: 'absolute-workspace-path', re: new RegExp(escaped, 'i') })
}

for (const file of all) {
  if (file === SELF) continue
  const full = path.join(process.cwd(), file)
  let stat
  try { stat = fs.statSync(full) } catch { continue }
  if (stat.size > 2 * 1024 * 1024) large.push({ file, bytes: stat.size })
  if (!TEXT_EXT.has(path.extname(file).toLowerCase())) continue
  if (stat.size > 2 * 1024 * 1024) continue
  let text
  try { text = fs.readFileSync(full, 'utf8') } catch { continue }
  const lines = text.split(/\r?\n/)
  for (const rule of RULES) {
    for (let i = 0; i < lines.length; i++) {
      if (!rule.re.test(lines[i])) continue
      findings.push({ rule: rule.id, file, line: i + 1, excerpt: lines[i].trim().slice(0, 160) })
      break // one hit per rule per file is enough to ask the question
    }
  }
}

// Whole history scan for private keys only: cheap and high-value.
const historyKeys = []
for (const commit of git(['rev-list', `${base}..HEAD`]).split('\n').filter(Boolean)) {
  const body = git(['show', '--format=', '--no-ext-diff', commit])
  if (/-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/.test(body)) historyKeys.push(commit)
}

const report = {
  schema: 'research/release-check/0',
  generatedAt: new Date().toISOString(),
  range: `${base}..${head}`,
  filesScanned: all.length,
  findings,
  largeFiles: large,
  privateKeysInHistory: historyKeys,
  verdict: findings.length === 0 && historyKeys.length === 0 ? 'CLEAN-BY-RULES' : 'NEEDS-HUMAN-JUDGEMENT',
  note: 'CLEAN-BY-RULES is not a security proof: these are pattern checks over published text files, not a full audit.',
}

fs.mkdirSync(path.dirname(outFile), { recursive: true })
fs.writeFileSync(outFile, JSON.stringify(report, null, 2) + '\n')
console.log(`range ${report.range}: ${all.length} files`)
console.log(`findings ${findings.length}, large ${large.length}, keys-in-history ${historyKeys.length}`)
for (const f of findings.slice(0, 40)) console.log(`  [${f.rule}] ${f.file}:${f.line}  ${f.excerpt}`)
for (const f of large.slice(0, 10)) console.log(`  [large] ${f.file} ${f.bytes} bytes`)
console.log(`verdict ${report.verdict}`)
process.exit(report.verdict === 'CLEAN-BY-RULES' ? 0 : 1)
