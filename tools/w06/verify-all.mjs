// W06-D0-03 unified verification entry.
//
// One command that binds together: commit + tree, artifact hashes, host version,
// profile + preset, the exposed tool set, every check's real output, and the
// explicit list of things this run did NOT verify. A green check from an older
// artifact must never be able to stand in for a newer one, so the artifact
// digests are recorded next to the checks in the same document.
//
// Usage:
//   node tools/w06/verify-all.mjs [--out FILE] [--artifacts DIR] [--probe FILE]
//                                 [--dsh-version V] [--profile P] [--preset S]
//                                 [--not-verified FILE] [--skip-heavy]
import { execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`)
  return i === -1 ? fallback : process.argv[i + 1]
}
const has = (name) => process.argv.includes(`--${name}`)

const cwd = process.cwd()
const outFile = path.resolve(arg('out', 'docs/w06/verification-report.json'))
const artifactsDir = arg('artifacts', path.resolve(cwd, '..', '_audit', 'w05-d1', 'artifacts'))
const probeFile = arg('probe', path.resolve(cwd, '..', '_audit', 'w05-d1', 'evidence', 'w05test-tools-v2.json'))
const dshVersion = arg('dsh-version', 'unknown')
const profile = arg('profile', 'unknown')
const preset = arg('preset', 'unknown')
const notVerifiedFile = arg('not-verified', null)

function run(id, command, args, timeoutMs = 300000, cwdOverride = cwd) {
  const started = Date.now()
  let exit = 0
  let stdout = ''
  let stderr = ''
  try {
    stdout = execFileSync(command, args, { cwd: cwdOverride, timeout: timeoutMs, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  } catch (error) {
    exit = typeof error.status === 'number' ? error.status : 1
    stdout = error.stdout ?? ''
    stderr = error.stderr ?? String(error.message ?? error)
  }
  return { id, command: [command, ...args].join(' '), exit, ms: Date.now() - started, stdout, stderr }
}

const checks = []
function summarize(id, command, args, pick) {
  const r = run(id, command, args)
  const lines = `${r.stdout}\n${r.stderr}`.split(/\r?\n/)
  const summary = pick(lines) ?? lines.filter(Boolean).slice(-1)[0] ?? ''
  checks.push({ id, command: r.command, exit: r.exit, ms: r.ms, summary, stdoutTail: r.stdout.split(/\r?\n/).filter(Boolean).slice(-8) })
  return r
}

summarize('tests', 'node', ['tools/w03/run-tests.mjs'], (lines) => {
  const pick = (k) => lines.find((l) => l.startsWith(`ℹ ${k} `))?.trim()
  return [pick('tests'), pick('pass'), pick('fail')].filter(Boolean).join(' · ')
})
summarize('containment', 'node', ['tools/w01/probe-containment.mjs'], (lines) => lines.find((l) => l.includes('PROBE RESULT'))?.trim())
summarize('exec-containment', 'node', ['tools/w01/probe-exec-containment.mjs'], (lines) => lines.find((l) => l.includes('PROBE RESULT'))?.trim())
summarize('preflight', 'node', ['tools/release/npm-preflight.mjs'], (lines) => lines.find((l) => l.includes('NPM PREFLIGHT'))?.trim())
summarize('packaging', 'node', ['tools/w05/check-packaging.mjs', 'plugins', 'skills', 'tools'], (lines) => lines.filter((l) => l.startsWith('ok:')).slice(-1)[0]?.trim())

if (!has('skip-heavy')) {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'w06-idem-'))
  summarize('review-idempotency', 'node', ['tools/w05/evidence/probe-review-idempotency.mjs', cwd, scratch], (lines) => lines.find((l) => l.includes('"verdict"'))?.trim())
}

const git = (args) => {
  try { return execFileSync('git', ['-c', 'http.version=HTTP/1.1', ...args], { cwd, encoding: 'utf8' }).trim() } catch { return null }
}

const artifacts = []
if (fs.existsSync(artifactsDir)) {
  for (const name of fs.readdirSync(artifactsDir).filter((n) => n.endsWith('.tgz')).sort()) {
    const full = path.join(artifactsDir, name)
    const bytes = fs.readFileSync(full)
    artifacts.push({ name, bytes: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex') })
  }
}

let tools = null
if (fs.existsSync(probeFile)) {
  try {
    const probe = JSON.parse(fs.readFileSync(probeFile, 'utf8'))
    tools = { total: probe.totalTools ?? null, researchCount: (probe.researchTools ?? []).length, research: probe.researchTools ?? [] }
  } catch { tools = null }
}

let notVerified = []
if (notVerifiedFile && fs.existsSync(notVerifiedFile)) {
  try { notVerified = JSON.parse(fs.readFileSync(notVerifiedFile, 'utf8')) } catch { notVerified = [] }
}

// A verification report cannot contain the hash of the commit that contains it: writing the
// report changes the tree. Record the code identity separately, excluding docs/, so "did the code
// change?" is answerable without the self-reference.
const lsTree = git(['ls-tree', '-r', 'HEAD']) ?? ''
const codeLines = lsTree.split('\n').filter((line) => line && !line.includes('\tdocs/')).join('\n')
const codeDigest = crypto.createHash('sha256').update(codeLines).digest('hex')

const report = {
  schema: 'research/verification-report/0',
  generatedAt: new Date().toISOString(),
  commit: {
    sha: git(['rev-parse', 'HEAD']),
    tree: git(['rev-parse', 'HEAD^{tree}']),
    branch: git(['rev-parse', '--abbrev-ref', 'HEAD']),
    dirty: (git(['status', '--porcelain']) ?? '') !== '',
    // Stable identity for the source tree, independent of this report file.
    codeDigest,
    codeDigestScope: 'git ls-tree -r HEAD, excluding docs/',
    reportSelfReference: 'commit.sha is HEAD when this ran; committing the report creates a child commit with the same codeDigest',
  },
  host: { dshVersion, profile, preset },
  artifacts,
  tools,
  checks,
  allPassed: checks.every((c) => c.exit === 0),
  notVerified,
}

fs.mkdirSync(path.dirname(outFile), { recursive: true })
fs.writeFileSync(outFile, JSON.stringify(report, null, 2) + '\n')

console.log(`wrote ${outFile}`)
console.log(`commit ${report.commit.sha?.slice(0, 12)} tree ${report.commit.tree?.slice(0, 12)} branch ${report.commit.branch}${report.commit.dirty ? ' (dirty)' : ''}`)
console.log(`host ${dshVersion} profile ${profile} preset "${preset}"`)
console.log(`artifacts ${artifacts.length}, tools ${tools ? tools.researchCount : 'n/a'} research_*`)
for (const c of checks) console.log(`${c.exit === 0 ? 'PASS' : 'FAIL'}  ${c.id.padEnd(20)} ${c.summary}`)
console.log(report.allPassed ? 'ALL CHECKS PASSED' : 'SOME CHECKS FAILED')
process.exit(report.allPassed ? 0 : 1)
