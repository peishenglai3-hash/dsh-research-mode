// W07-D6: turn the integration branch into a publishable slice.
//
// Run this INSIDE a dedicated public worktree (branch w07-public). It removes the
// internal development artefacts that carry machine-specific paths, then rewrites
// the remaining absolute personal paths to placeholders. It prints every change so
// the resulting diff can be reviewed before a push.
//
// Usage: node tools/w07/make-public.mjs [--dry-run]
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const dry = process.argv.includes('--dry-run')
const cwd = process.cwd()

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`)
  return i === -1 ? fallback : process.argv[i + 1]
}

// Derived at run time so this file never has to contain a real user name or workspace path.
const HOME = arg('home', os.homedir())
const WORKSPACE = arg('workspace', path.dirname(cwd))

const EXCLUDE = [
  'tools/w06/runtime',             // dev harness hardcoded to one machine's asar/profile
  'tools/w07/runtime',             // CDP/race/kill9 harness: machine-specific asar and profile paths
  'docs/w05',                      // capability snapshot with file: D:/... entries
  'docs/w06/verification-report.json',
  'docs/w07/release-check.json',
]

// Captured red/green logs carry temp paths. The probe scripts beside them are portable and are
// what verify-all.mjs runs, so keep the scripts and drop only the logs.
const DENY_GLOBS = [/^tools\/w05\/evidence\/.*\.txt$/]

// Literal replacements: this machine's home and workspace become placeholders. The prefixes
// themselves are read from the environment, never written into the file.
const REWRITES = [
  [HOME, '<USER_HOME>'],
  [HOME.replace(/\\/g, '/'), '<USER_HOME>'],
  [WORKSPACE, '<WORKSPACE>'],
  [WORKSPACE.replace(/\\/g, '/'), '<WORKSPACE>'],
].filter(([from]) => typeof from === 'string' && from.length > 3)

const TEXT_EXT = new Set(['.md', '.js', '.mjs', '.cjs', '.ts', '.json', '.yml', '.yaml', '.txt', '.svg', '.html', '.css'])

const git = (args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
const tracked = () => git(['ls-files']).split('\n').filter(Boolean)

const removed = tracked().filter((file) => EXCLUDE.some((prefix) => file === prefix || file.startsWith(`${prefix}/`))
  || DENY_GLOBS.some((re) => re.test(file)))
if (removed.length > 0 && !dry) {
  execFileSync('git', ['rm', '--cached', '--quiet', '--', ...removed], { cwd })
  for (const file of removed) fs.rmSync(path.join(cwd, file), { force: true })
}

const changed = []
for (const file of tracked()) {
  if (removed.includes(file)) continue
  if (!TEXT_EXT.has(path.extname(file).toLowerCase())) continue
  const full = path.join(cwd, file)
  if (!fs.existsSync(full)) continue
  const before = fs.readFileSync(full, 'utf8')
  let after = before
  for (const [from, to] of REWRITES) after = after.split(from).join(to)
  if (after === before) continue
  changed.push(file)
  if (!dry) fs.writeFileSync(full, after)
}

console.log(`excluded ${removed.length} development file(s)`)
for (const f of removed.slice(0, 60)) console.log(`  - ${f}`)
console.log(`rewrote absolute paths in ${changed.length} file(s)`)
for (const f of changed.slice(0, 80)) console.log(`  ~ ${f}`)
if (dry) console.log('dry run: nothing written')
