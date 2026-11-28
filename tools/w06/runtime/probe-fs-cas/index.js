/**
 * W06 D1-03 probe: exercise the REAL host `ctx.fs` compare-and-swap contract.
 *
 * W05 verified the CAS contract against a fixture that imitated `@deepseek-ai/dsh-fs`.
 * This probe runs inside a live host process (Desktop 0.2.3-alpha.2, profile `w05test`)
 * and asks the real service, so "FS_STALE_VERSION" here is produced by the shipped
 * fs backend, not by a stand-in.
 *
 * Modes (env W06_PROBE_MODE):
 *   matrix - every case in one process: createIfAbsent, stale create, stat version,
 *            successful replaceIfVersion, stale replaceIfVersion, replace on absent.
 *   race   - cross-process race: waits until W06_PROBE_AT (epoch ms), then every
 *            process holding the same observed version tries replaceIfVersion.
 *            Exactly one winner is the pass condition.
 *
 * Results: <W06_PROBE_DIR>/probe-<mode>-<pid>.json, plus the data files it writes.
 * Exit state is not implied: a host boots regardless, so the JSON is the verdict.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'

export const name = 'w06-fs-cas-probe'

/** The probe cannot run without the real filesystem service. */
export const inject = ['fs']

const MODE = process.env.W06_PROBE_MODE ?? 'matrix'
const OUT_DIR = resolve(process.env.W06_PROBE_DIR ?? join(process.cwd(), '.dsh-scratch', 'fs-cas'))
const RACE_AT = Number(process.env.W06_PROBE_AT ?? 0)

function codeOf(error) {
  if (error === null || typeof error !== 'object') return `non-error:${String(error)}`
  return String(error.code ?? error.name ?? 'unknown')
}

function messageOf(error) {
  if (error === null || typeof error !== 'object') return String(error)
  return String(error.message ?? error)
}

async function sleepUntil(epochMs) {
  const wait = epochMs - Date.now()
  if (wait > 0) await new Promise(done => setTimeout(done, wait))
}

export function apply(ctx) {
  const cases = []
  const record = (name, status, detail) => {
    cases.push({ name, status, ...detail })
  }

  const run = async () => {
    const fs = ctx.fs
    if (fs === undefined) throw new Error('ctx.fs is unavailable; the probe cannot test the real service')
    const policy = ctx.get?.('sandboxPolicy')?.resolve?.({})
    const outRoot = await fs.resolve(OUT_DIR)
    await mkdir(OUT_DIR, { recursive: true })

    const target = async name => {
      const resolved = await fs.resolve(join(OUT_DIR, name))
      if (typeof fs.contains === 'function' && !fs.contains(outRoot, resolved)) {
        throw new Error(`probe target escapes its root: ${name}`)
      }
      return resolved
    }

    if (MODE === 'matrix') {
      const file = 'cas-matrix.txt'
      const absolute = join(OUT_DIR, file)
      const created = await target(file)

      // 1. createIfAbsent on an absent target publishes and reports a version.
      try {
        const outcome = await fs.writeText(created, 'v1', { kind: 'createIfAbsent' }, undefined, policy)
        record('createIfAbsent-on-absent', 'ok', {
          operation: outcome?.operation ?? null,
          hasVersion: typeof outcome?.version === 'string' && outcome.version !== '',
        })
      } catch (error) {
        record('createIfAbsent-on-absent', 'unexpected-error', { code: codeOf(error), message: messageOf(error) })
      }

      // 2. A second createIfAbsent must refuse, not overwrite.
      try {
        await fs.writeText(await target(file), 'clobber', { kind: 'createIfAbsent' }, undefined, policy)
        record('createIfAbsent-on-existing', 'FAIL', { note: 'the second create was allowed to overwrite' })
      } catch (error) {
        record('createIfAbsent-on-existing', 'ok', { code: codeOf(error), message: messageOf(error) })
      }

      // 3. stat reports the version a caller can guard with.
      const observed = await fs.stat(await target(file))
      record('stat-reports-version', typeof observed?.version === 'string' && observed.version !== '' ? 'ok' : 'FAIL', {
        version: observed?.version ?? null,
        type: observed?.type ?? null,
        size: observed?.size ?? null,
      })

      const firstVersion = observed?.version

      // 4. replaceIfVersion with the observed version succeeds and advances it.
      let secondVersion = null
      try {
        const outcome = await fs.writeText(await target(file), 'v2', { kind: 'replaceIfVersion', version: firstVersion }, undefined, policy)
        secondVersion = outcome?.version ?? null
        record('replaceIfVersion-fresh-version', secondVersion !== null && secondVersion !== firstVersion ? 'ok' : 'PARTIAL', {
          operation: outcome?.operation ?? null,
          before: firstVersion ?? null,
          after: secondVersion,
        })
      } catch (error) {
        record('replaceIfVersion-fresh-version', 'FAIL', { code: codeOf(error), message: messageOf(error) })
      }

      // 5. The same (now stale) version must be refused -- this is the CAS guarantee.
      try {
        await fs.writeText(await target(file), 'v3-must-not-land', { kind: 'replaceIfVersion', version: firstVersion }, undefined, policy)
        record('replaceIfVersion-stale-version', 'FAIL', { note: 'a stale guard was allowed to write' })
      } catch (error) {
        record('replaceIfVersion-stale-version', codeOf(error) === 'FS_STALE_VERSION' ? 'ok' : 'unexpected-code', {
          code: codeOf(error),
          message: messageOf(error),
        })
      }

      // 6. Guarding a target that does not exist must also fail closed.
      try {
        await fs.writeText(await target('cas-absent.txt'), 'v1', { kind: 'replaceIfVersion', version: firstVersion }, undefined, policy)
        record('replaceIfVersion-on-absent', 'FAIL', { note: 'a guard on an absent target was allowed to create it' })
      } catch (error) {
        record('replaceIfVersion-on-absent', codeOf(error) === 'FS_STALE_VERSION' ? 'ok' : 'unexpected-code', {
          code: codeOf(error),
          message: messageOf(error),
        })
      }

      // 7. What actually landed is v2, not the rejected v3.
      try {
        const text = await readFile(absolute, 'utf8')
        record('content-after-rejected-write', text === 'v2' ? 'ok' : 'FAIL', { text })
      } catch (error) {
        record('content-after-rejected-write', 'FAIL', { code: codeOf(error), message: messageOf(error) })
      }
    } else if (MODE === 'race') {
      const file = 'cas-race.txt'
      const absolute = join(OUT_DIR, file)
      const payload = `writer-${process.pid}`

      // Phase 1: cross-process createIfAbsent. Exactly one process may create.
      let created = false
      try {
        await fs.writeText(await target(file), payload, { kind: 'createIfAbsent' }, undefined, policy)
        created = true
        record('race-createIfAbsent', 'ok', { pid: process.pid, won: true })
      } catch (error) {
        record('race-createIfAbsent', codeOf(error) === 'FS_NOT_OBSERVED' ? 'ok' : 'unexpected-code', {
          pid: process.pid,
          won: false,
          code: codeOf(error),
        })
      }

      const observed = await fs.stat(await target(file))
      const shared = observed?.version ?? null
      record('race-observed-version', shared === null ? 'FAIL' : 'ok', { pid: process.pid, version: shared })

      // Phase 2: both processes hold the same version; both attempt the guarded write
      // at the same wall-clock instant. One wins, the other must see FS_STALE_VERSION.
      await sleepUntil(RACE_AT)
      try {
        const outcome = await fs.writeText(await target(file), payload, { kind: 'replaceIfVersion', version: shared }, undefined, policy)
        record('race-replaceIfVersion', 'ok', { pid: process.pid, won: true, after: outcome?.version ?? null })
      } catch (error) {
        record('race-replaceIfVersion', codeOf(error) === 'FS_STALE_VERSION' ? 'ok' : 'unexpected-code', {
          pid: process.pid,
          won: false,
          code: codeOf(error),
          message: messageOf(error),
        })
      }
      record('race-content', 'ok', { text: await readFile(absolute, 'utf8'), created })
    } else {
      throw new Error(`unknown W06_PROBE_MODE ${JSON.stringify(MODE)}`)
    }
  }

  const finish = async error => {
    const verdict = error === undefined
      ? (cases.every(entry => entry.status === 'ok') ? 'PASS' : (cases.some(entry => entry.status !== 'ok') ? 'FAIL' : 'EMPTY'))
      : 'PROBE-ERROR'
    const payload = {
      probe: 'w06-fs-cas-probe',
      mode: MODE,
      verdict,
      pid: process.pid,
      host: { dshVersion: process.env.DSH_CLIENT_VERSION ?? null, node: process.version, execPath: process.execPath },
      startedAt: new Date().toISOString(),
      outDir: OUT_DIR,
      cases,
      ...(error === undefined ? {} : { error: { message: messageOf(error), code: codeOf(error) } }),
    }
    const destination = join(OUT_DIR, `probe-${MODE}-${process.pid}.json`)
    await mkdir(dirname(destination), { recursive: true })
    await writeFile(destination, JSON.stringify(payload, null, 2), 'utf8')
    // The host startup audit prints this, so a boot log alone shows the probe ran.
    console.log(`[w06-fs-cas-probe] mode=${MODE} verdict=${verdict} result=${destination}`)
    for (const entry of cases) console.log(`[w06-fs-cas-probe] ${entry.status.padEnd(15)} ${entry.name} ${JSON.stringify(entry.code ?? entry.version ?? entry.text ?? '')}`)
  }

  void run().then(() => finish(), error => finish(error))
}

