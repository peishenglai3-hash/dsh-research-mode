// Shared harness for the W07 D4 acceptance runs.
//
// The point of this file is that nothing below invents a private path into the modules: every step
// calls the same tool definition object that `apply(ctx)` registered, with the same JSON arguments a
// host model would pass. The only thing simulated is *who* decides to call which tool.
import { mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'

import { apply } from '../../../plugins/active/research-host/index.js'

/**
 * Build a tool registry the way the host does, for one workspace.
 *
 * `ctx.fs` is absent on purpose: `workspaceIO` then falls back to the node backend, which is what
 * the package does in tests and CLI tools. That is the *documented* fallback, not a stub of the
 * module under test.
 * @param {string} workspace absolute directory that will hold `.research` and `.agents`
 */
export function hostHarness(workspace) {
  const registered = []
  const logs = []
  const ctx = {
    get(name) {
      if (name === 'workingDirectory') return { ensure: async () => workspace }
      return undefined
    },
    effect(fn) { return fn() },
    tools: { register(definition) { registered.push(definition); return () => {} } },
    logger: { warn(message) { logs.push(String(message)) } },
  }
  apply(ctx)
  const byName = Object.fromEntries(registered.map((tool) => [tool.name, tool]))
  const exec = { agent: {}, signal: AbortSignal.timeout(60_000) }
  const counters = { calls: 0, refusals: 0, confirmationsRequired: 0 }
  return {
    workspace,
    registered,
    names: registered.map((tool) => tool.name),
    counters,
    /** Call one registered tool and return { ok, value } or { ok: false, error }. */
    async call(name, args) {
      const definition = byName[name]
      if (!definition) throw new Error(`no such tool: ${name}`)
      counters.calls += 1
      try {
        const text = await definition.execute(args, exec)
        return { ok: true, value: JSON.parse(text) }
      } catch (error) {
        counters.refusals += 1
        if (error?.code === 'REFLECTION_CORE_CHANGE_NEEDS_USER') counters.confirmationsRequired += 1
        return { ok: false, error: { code: error?.code ?? null, message: error?.message ?? String(error) } }
      }
    },
    /** Call a tool that must succeed; a refusal here fails the acceptance run loudly. */
    async must(name, args) {
      const outcome = await this.call(name, args)
      if (!outcome.ok) throw new Error(`${name} refused unexpectedly: ${outcome.error.code} ${outcome.error.message}`)
      return outcome.value
    },
  }
}

/** Wipe and recreate a scratch workspace so a run is reproducible and leaves no secrets behind. */
export async function freshWorkspace(root) {
  await rm(root, { recursive: true, force: true })
  await mkdir(root, { recursive: true })
  return root
}

/** @param {(status: 'PASS'|'FAILED'|'PARTIAL'|'NOT VERIFIED', name: string, detail: string, evidence?: object) => void} record */
export function checker(record) {
  const checks = []
  return {
    checks,
    ok(name, condition, detail, evidence) {
      const passed = Boolean(condition)
      record(passed ? 'PASS' : 'FAILED', name, detail, evidence)
      checks.push({ name, passed, detail })
      return passed
    },
    line(project, file) {
      return join(project, file)
    },
  }
}
