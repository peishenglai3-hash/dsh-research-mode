#!/usr/bin/env node
// Re-runs every D4 demo from a clean project and records one log.
//
// The three demos write into the same demo workspace, so "it worked once" is not evidence:
// this script deletes the three demo projects, runs each demo as its own child process, and
// appends everything it printed to <audit>/run-log.txt. A failure in any demo fails the run.
//
//   node tools/w06/state/run-demos.mjs

import { spawn } from 'node:child_process'
import { appendFile, mkdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { auditRoot, demoWorkspace } from './_demo.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const workspace = demoWorkspace()
const logPath = join(auditRoot, 'run-log.txt')

const DEMOS = [
  { name: 'D4-02 compose', script: join(here, 'compose.mjs'), projects: ['compose-d4-02'] },
  { name: 'D4-03 control', script: join(here, 'control.mjs'), projects: ['control-d4-03'] },
  { name: 'D4-05 handoff', script: join(here, 'handoff.mjs'), projects: ['handoff-d4-05'] },
]

function run(script) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [script], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.on('close', (code) => resolve({ code, stdout, stderr }))
  })
}

const lines = []
const summary = []
for (const demo of DEMOS) {
  for (const project of demo.projects) {
    await rm(join(workspace, '.research', 'projects', project), { recursive: true, force: true })
  }
  const result = await run(demo.script)
  lines.push(`$ node ${demo.script.replace(/\\/g, '/')}`)
  lines.push(result.stdout.trim())
  if (result.stderr.trim() !== '') lines.push('--- stderr ---', result.stderr.trim())
  lines.push('')
  summary.push({ demo: demo.name, exit: result.code, ok: result.code === 0 })
}

await mkdir(auditRoot, { recursive: true })
await writeFile(logPath, `${lines.join('\n')}\n`)
process.stdout.write(`${JSON.stringify({ log: logPath, demos: summary, ok: summary.every((entry) => entry.ok) }, null, 2)}\n`)
if (!summary.every((entry) => entry.ok)) process.exitCode = 1
