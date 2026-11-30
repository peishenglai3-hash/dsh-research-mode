// W07 runtime lane: run one headless DSH turn with a bounded wait, stdout/stderr to files.
// Node is used instead of Start-Process because this session's environment block has case-variant
// duplicates (NO_PROXY / no_proxy) that make PowerShell 5.1 abort while merging the child env.
//
// Usage:
//   node run-headless.mjs --profile w05research --patch <overlay.yml> --prompt "..." --out <dir>
//        [--timeoutMs 240000]
// Prints {"pid":…,"exitCode":…,"timedOut":…,"stdout":…,"stderr":…}
import { spawn } from 'node:child_process'
import { createWriteStream, mkdirSync } from 'node:fs'
import { join } from 'node:path'

const EXE = 'C:\\Users\\35636\\AppData\\Local\\Programs\\DeepSeek Harness\\DeepSeek Harness.exe'
const BIN = 'C:\\Users\\35636\\AppData\\Local\\Programs\\DeepSeek Harness\\resources\\app.asar\\dsh\\node_modules\\@deepseek-ai\\dsh\\lib\\bin.js'

function parse(argv) {
  const out = { patch: [] }
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (!token.startsWith('--')) continue
    const key = token.slice(2)
    if (key === 'patch') { out.patch.push(argv[i + 1]); i += 1; continue }
    out[key] = argv[i + 1]; i += 1
  }
  return out
}

const args = parse(process.argv.slice(2))
const outDir = String(args.out ?? 'D:\\DSH-Projects\\dsh-research-mode-w07-runtime\\.dsh-scratch\\w07\\headless')
mkdirSync(outDir, { recursive: true })
const env = {}
for (const [k, v] of Object.entries(process.env)) env[k.toUpperCase()] = v
env.ELECTRON_RUN_AS_NODE = '1'

const argv = [BIN, '--profile', String(args.profile ?? 'w05research')]
for (const patch of args.patch) argv.push('--patch', patch)
if (args.prompt) argv.push(String(args.prompt))

const stdout = createWriteStream(join(outDir, 'stdout.txt'))
const stderr = createWriteStream(join(outDir, 'stderr.txt'))
const child = spawn(EXE, argv, { stdio: ['ignore', 'pipe', 'pipe'], env, windowsHide: true })
let outText = ''
let errText = ''
child.stdout.pipe(stdout)
child.stderr.pipe(stderr)
child.stdout.on('data', chunk => { outText += String(chunk) })
child.stderr.on('data', chunk => { errText += String(chunk) })

const timeoutMs = Number(args.timeoutMs ?? 240000)
let timedOut = false
const timer = setTimeout(() => {
  timedOut = true
  try { child.kill() } catch {}
}, timeoutMs)

const exitCode = await new Promise(resolve => {
  child.on('exit', code => resolve(code))
  child.on('error', error => { errText += `\nspawn error: ${error.message}`; resolve(-1) })
})
clearTimeout(timer)
process.stdout.write(`${JSON.stringify({
  pid: child.pid,
  profile: args.profile ?? 'w05research',
  patches: args.patch,
  exitCode,
  timedOut,
  stdoutTail: outText.split('\n').slice(-40).join('\n'),
  stderrTail: errText.split('\n').slice(-20).join('\n'),
}, null, 2)}\n`)
