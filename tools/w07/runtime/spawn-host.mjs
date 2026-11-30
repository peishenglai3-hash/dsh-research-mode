// W07 runtime lane: spawn ONE isolated DSH web host, detached, stdout/stderr to files.
//
// Why a Node launcher instead of Start-Process: this session's environment block contains
// case-variant duplicates (NO_PROXY / no_proxy), which makes PowerShell 5.1's Start-Process
// abort while merging the child environment ("已添加项。字典中的关键字"). Node normalises the
// environment block, so the same boot works without touching any profile.
//
// Usage:
//   node spawn-host.mjs --port 5211 [--profile w05test] [--patch a.yml --patch b.yml]
//        [--out <dir>] [--env K=V ...]
// Prints: {"pid":…,"port":…,"out":…,"err":…}
import { spawn } from 'node:child_process'
import { mkdirSync, openSync, closeSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'

const EXE = 'C:\\Users\\35636\\AppData\\Local\\Programs\\DeepSeek Harness\\DeepSeek Harness.exe'
const BIN = 'C:\\Users\\35636\\AppData\\Local\\Programs\\DeepSeek Harness\\resources\\app.asar\\dsh\\node_modules\\@deepseek-ai\\dsh\\lib\\bin.js'

function parse(argv) {
  const out = { _: [], patch: [], env: [] }
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (!token.startsWith('--')) { out._.push(token); continue }
    const key = token.slice(2)
    const next = argv[i + 1]
    if (next === undefined || next.startsWith('--')) { out[key] = true; continue }
    if (key === 'patch' || key === 'env') out[key].push(next)
    else out[key] = next
    i += 1
  }
  return out
}

const args = parse(process.argv.slice(2))
const port = Number(args.port ?? 5211)
const profile = String(args.profile ?? 'w05test')
const outDir = String(args.out ?? 'D:\\DSH-Projects\\dsh-research-mode-w07-runtime\\.dsh-scratch\\w07\\web')
mkdirSync(outDir, { recursive: true })
const outFile = join(outDir, 'stdout.txt')
const errFile = join(outDir, 'stderr.txt')
for (const f of [outFile, errFile, join(outDir, 'pid.txt')]) rmSync(f, { force: true })

// Rebuild the environment with upper-case keys only, so no case-variant duplicate survives.
const env = {}
for (const [k, v] of Object.entries(process.env)) env[k.toUpperCase()] = v
for (const k of ['DSH_PROFILE', 'DSH_PROFILE_DIR', 'DSH_SESSION_ID', 'DSH_WEB_URL', 'DSH_SHELL']) delete env[k]
env.ELECTRON_RUN_AS_NODE = '1'
for (const pair of args.env) {
  const at = pair.indexOf('=')
  if (at <= 0) throw new Error(`--env needs K=V, got ${JSON.stringify(pair)}`)
  env[pair.slice(0, at)] = pair.slice(at + 1)
}

// Launcher flags must precede the app flags: `dsh [launcher options] <profile> [app-args...]`.
// Putting --patch after --host/--port hands it to the web app, which rejects it
// ("error: unknown option '--patch'") and the host never prints its entry URL.
const argv = [BIN, '--profile', profile]
for (const patch of args.patch) argv.push('--patch', patch)
argv.push('--host', '127.0.0.1', '--port', String(port), '--no-open')

const fdOut = openSync(outFile, 'w')
const fdErr = openSync(errFile, 'w')
const child = spawn(EXE, argv, { detached: true, stdio: ['ignore', fdOut, fdErr], env, windowsHide: true })
child.unref()
closeSync(fdOut)
closeSync(fdErr)
writeFileSync(join(outDir, 'pid.txt'), String(child.pid), 'ascii')
process.stdout.write(`${JSON.stringify({ pid: child.pid, port, profile, patches: args.patch, out: outFile, err: errFile })}\n`)
