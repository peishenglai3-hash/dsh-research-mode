/**
 * W07 runtime lane probe: business-level concurrency, fault and containment cases, run INSIDE a
 * real isolated DSH host process.
 *
 * Why a plugin and not a fixture: the code under test is the published host package
 * (`@peisheng_lai/dsh-research-host`) and the host's own `ctx.fs` / `sandboxPolicy` services. The
 * probe imports that exact package out of the isolated profile's node_modules, so the functions
 * below are the ones the product ships, not a stand-in.
 *
 * Modes (`W07_MODE`):
 *   h1-raw     two processes hold the same observed version and each attempts ONE guarded
 *              replaceIfVersion at W07_AT. Shows the raw error the loser gets (baseline for H-1).
 *   h1         two processes call the REAL `recordReview` (bounded re-read-and-retry) at W07_AT,
 *              with distinct idempotency keys. Pass = both rounds present exactly once, no error.
 *   idem       same idempotency key with a DIFFERENT body, on both the review append and the state
 *              append. Records what each path does about the body mismatch.
 *   export     export-vs-write concurrency: this process exports while a second process appends.
 *   acl        publish a binary payload under a directory whose ACL denies writes.
 *   junction   write through a directory junction that points outside the workspace.
 *   kill9      write a large artifact payload, then hold before the sidecar write, so an external
 *              kill -9 lands inside the (payload, sidecar) transaction.
 *   read       read a project back with the real listing functions (used to classify a kill state).
 *
 * Results: <W07_OUT>/probe-<mode>-<pid>.json. The JSON is the verdict; the host boot log only
 * proves the probe ran.
 */
import { mkdir, writeFile, readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

export const name = 'w07-runtime-probe'

/** The probe cannot run without the real filesystem service. */
export const inject = ['fs', 'sandboxPolicy']

const MODE = process.env.W07_MODE ?? 'read'
const OUT_DIR = resolve(process.env.W07_OUT ?? join(process.cwd(), '.dsh-scratch', 'w07', 'probe'))
const WORKSPACE = resolve(process.env.W07_WS ?? join(process.cwd(), '.dsh-scratch', 'w07', 'race'))
const HOST_PKG = process.env.W07_HOST_PKG
  ?? 'C:\\Users\\35636\\.dsh\\profiles\\w05test\\node_modules\\@peisheng_lai\\dsh-research-host'
const AT = Number(process.env.W07_AT ?? 0)
const PROJECT = process.env.W07_PROJECT ?? 'w07-race'
const TAG = process.env.W07_TAG ?? String(process.pid)

const cases = []
const record = (name, status, detail = {}) => cases.push({ name, status, ...detail })
const codeOf = error => (error === null || typeof error !== 'object'
  ? `non-error:${String(error)}`
  : String(error.code ?? error.name ?? 'unknown'))
const messageOf = error => (error === null || typeof error !== 'object' ? String(error) : String(error.message ?? error))

async function sleepUntil(epochMs) {
  const wait = epochMs - Date.now()
  if (wait > 0) await new Promise(done => setTimeout(done, wait))
}

async function loadHostPackage() {
  const store = await import(pathToFileURL(join(HOST_PKG, 'lib', 'store.js')).href)
  const ioModule = await import(pathToFileURL(join(HOST_PKG, 'lib', 'io.js')).href)
  const state = await import(pathToFileURL(join(HOST_PKG, 'lib', 'state.js')).href)
  const errors = await import(pathToFileURL(join(HOST_PKG, 'lib', 'errors.js')).href)
  return { store, ioModule, state, errors }
}

async function ensureProject(store, io, name) {
  const listed = await store.listProjectsDetailed(WORKSPACE, io).catch(() => ({ projects: [] }))
  if ((listed.projects ?? []).some(project => project.id === name)) return name
  await store.createProject(WORKSPACE, { name, template: 'literature-review' }, io)
  return name
}

async function ensureArtifact(store, io, projectId, content) {
  const result = await store.recordArtifact(WORKSPACE, projectId, { title: `race artifact ${TAG}`, content }, io)
  return result.artifact.id
}

export function apply(ctx) {
  const run = async () => {
    const { store, ioModule, state, errors } = await loadHostPackage()
    const io = await ioModule.createHostIO(ctx, undefined, WORKSPACE)
    await mkdir(OUT_DIR, { recursive: true })
    record('environment', 'ok', {
      execPath: process.execPath,
      node: process.version,
      dshVersion: process.env.DSH_CLIENT_VERSION ?? null,
      hostPackage: HOST_PKG,
      workspace: WORKSPACE,
      ioBackend: io.backend,
      mode: MODE,
      pid: process.pid,
    })

    if (MODE === 'h1-raw') {
      // A plain scratch file: this isolates the host fs error code, without business semantics.
      const target = join(WORKSPACE, '.dsh-scratch', 'race-raw', 'cas-race.txt')
      await io.mkdir(join(WORKSPACE, '.dsh-scratch', 'race-raw'))
      const payload = `writer-${process.pid}`
      try {
        const created = await io.writeText(target, payload, { kind: 'createIfAbsent' })
        record('raw-create', 'ok', { wonCreate: true, version: created.version })
      } catch (error) {
        record('raw-create', codeOf(error) === 'FS_NOT_OBSERVED' ? 'ok' : 'unexpected-code', { code: codeOf(error), message: messageOf(error) })
      }
      const observed = await io.stat(target)
      record('raw-observed-version', 'ok', { version: observed?.version ?? null })
      await sleepUntil(AT)
      const startedAt = Date.now()
      try {
        const outcome = await io.writeText(target, payload, { kind: 'replaceIfVersion', version: String(observed?.version) })
        record('raw-guarded-write', 'ok', { won: true, version: outcome.version, startedAt, finishedAt: Date.now() })
      } catch (error) {
        record('raw-guarded-write', 'refused-or-failed', {
          won: false,
          code: codeOf(error),
          message: messageOf(error),
          // The classifier under test: does the shipped package consider this retryable?
          isGuardRefusal: errors.isGuardRefusal(error),
          isReplaceContention: errors.isReplaceContention(error),
          isRetryableWriteConflict: errors.isRetryableWriteConflict(error),
          startedAt,
          finishedAt: Date.now(),
        })
      }
      record('raw-content', 'ok', { text: await readFile(target, 'utf8').catch(error => `unreadable:${codeOf(error)}`) })
    }

    if (MODE === 'h1') {
      // Business path: two real hosts append a review round to the same artifact at the same
      // instant, each with its own idempotency key. The shipped retry loop must absorb the
      // Windows replace contention, and both rounds must survive.
      const projectId = await ensureProject(store, io, PROJECT)
      const artifactId = await ensureArtifact(store, io, projectId, 'w07 h1 shared seed v1')
      record('h1-artifact', 'ok', { projectId, artifactId })
      await sleepUntil(AT)
      const startedAt = Date.now()
      try {
        const result = await store.recordReview(WORKSPACE, projectId, artifactId, {
          decision: 'accept',
          notes: `race round from ${TAG}`,
          reviewer: `w07-${TAG}`,
          idempotencyKey: `w07-h1-${TAG}`,
        }, io, { maxAttempts: 8 })
        record('h1-recordReview', 'ok', {
          applied: result.applied === true,
          idempotent: result.idempotent === true,
          round: result.review?.round ?? null,
          rounds: Array.isArray(result.review?.history) ? result.review.history.length : null,
          notes: (result.review?.history ?? []).map(round => round?.notes ?? null),
          startedAt,
          finishedAt: Date.now(),
        })
      } catch (error) {
        record('h1-recordReview', 'error', {
          code: codeOf(error),
          message: messageOf(error),
          retryable: error?.retryable === true,
          isGuardRefusal: errors.isGuardRefusal(error),
          isReplaceContention: errors.isReplaceContention(error),
          startedAt,
          finishedAt: Date.now(),
        })
      }
      // Independent read of what actually landed.
      const listed = await store.listReviewsDetailed(WORKSPACE, projectId, io)
      const reviews = listed.reviews ?? listed
      record('h1-after', 'ok', {
        reviewCount: Array.isArray(reviews) ? reviews.length : null,
        rounds: Array.isArray(reviews) ? reviews.map(entry => ({ notes: (entry.history ?? []).map(r => r?.notes), round: entry.round })) : null,
      })
    }

    if (MODE === 'idem') {
      const projectId = await ensureProject(store, io, PROJECT)
      const artifactId = await ensureArtifact(store, io, projectId, `idem seed content ${TAG}`)
      const key = `w07-idem-${TAG}`
      const first = await store.recordReview(WORKSPACE, projectId, artifactId, {
        decision: 'accept', notes: 'first body', reviewer: `w07-${TAG}`, idempotencyKey: key,
      }, io)
      record('idem-review-first', 'ok', { applied: first.applied, idempotent: first.idempotent === true, rounds: first.review?.history?.length })
      // Same key, DIFFERENT body. 0.2.6 must refuse with SCIENCE_IDEMPOTENCY_CONFLICT; the
      // 0.2.5 behaviour (silent replay of the winner's round) is kept as a recorded branch so the
      // probe reports whichever shipped version is installed instead of assuming one.
      let second = null
      try {
        second = await store.recordReview(WORKSPACE, projectId, artifactId, {
          decision: 'reject', notes: 'DIFFERENT body under the same key', reviewer: `w07-${TAG}`, idempotencyKey: key,
        }, io)
        record('idem-review-different-body', 'SILENT-REPLAY', {
          applied: second.applied,
          idempotent: second.idempotent === true,
          round: second.review?.round ?? null,
          rounds: second.review?.history?.length,
          // What the caller asked for (reject / different notes) vs what the store now holds.
          storedNotes: (second.review?.history ?? []).map(round => round?.notes ?? null),
          storedDecision: (second.review?.history ?? []).map(round => round?.decision ?? null),
          bodyMismatchReported: Object.prototype.hasOwnProperty.call(second, 'contentMismatch')
            || Object.prototype.hasOwnProperty.call(second, 'discarded'),
        })
      } catch (error) {
        record('idem-review-different-body',
          codeOf(error) === 'SCIENCE_IDEMPOTENCY_CONFLICT' ? 'ok' : 'unexpected-code',
          { code: codeOf(error), message: messageOf(error), retryable: error?.retryable === false })
      }
      // The stored review must still hold exactly one round, whatever the refusal looked like.
      const afterConflict = await store.listReviewsDetailed(WORKSPACE, projectId, io)
      const reviewDoc = (afterConflict.reviews ?? []).find(entry => entry.artifactId === artifactId)
      record('idem-review-rounds-unchanged', reviewDoc?.history?.length === 1 ? 'ok' : 'ATTENTION', {
        rounds: reviewDoc?.history?.length ?? null,
        storedNotes: (reviewDoc?.history ?? []).map(round => round?.notes ?? null),
      })

      // Review, same key and same body: must be a replay, not a second round.
      const third = await store.recordReview(WORKSPACE, projectId, artifactId, {
        decision: 'accept', notes: 'first body', reviewer: `w07-${TAG}`, idempotencyKey: key,
      }, io)
      record('idem-review-same-body', third.applied === false && third.idempotent === true ? 'ok' : 'ATTENTION', {
        applied: third.applied, idempotent: third.idempotent === true, rounds: third.review?.history?.length,
      })

      // State append: same key, same body first (a retry), then the same key with a different body.
      try {
        const a = await state.recordState(WORKSPACE, projectId, {
          kind: 'state', parentStateIds: [], notes: 'state body one', idempotencyKey: `w07-state-${TAG}`,
        }, io)
        const aRetry = await state.recordState(WORKSPACE, projectId, {
          kind: 'state', parentStateIds: [], notes: 'state body one', idempotencyKey: `w07-state-${TAG}`,
        }, io)
        record('idem-state-same-body', aRetry.applied === false && aRetry.retry === true ? 'ok' : 'ATTENTION', {
          first: { applied: a.applied, retry: a.retry },
          retry: { applied: aRetry.applied, retry: aRetry.retry, retryKind: aRetry.retryKind, contentMismatch: aRetry.contentMismatch },
        })
        // Same key, body that differs in a compared field (questions), so the conflict is real.
        let b = null
        let refused = null
        try {
          b = await state.recordState(WORKSPACE, projectId, {
            kind: 'state', parentStateIds: [], questions: [{ id: 'q-different', text: 'DIFFERENT QUESTION UNDER THE SAME KEY' }],
            notes: 'STATE BODY TWO DIFFERS', idempotencyKey: `w07-state-${TAG}`,
          }, io)
        } catch (error) {
          refused = { code: codeOf(error), message: messageOf(error) }
        }
        if (b !== null) {
          // The shipped call-layer guard: what the state tool runs before returning to a model.
          try {
            state.assertNoSilentReuse(b)
            record('idem-assertNoSilentReuse', 'UNEXPECTED-PASS', { note: 'a mismatched body was returned without a refusal' })
          } catch (error) {
            record('idem-assertNoSilentReuse', codeOf(error) === 'STATE_IDEMPOTENCY_CONFLICT' ? 'ok' : 'unexpected-code', {
              code: codeOf(error), message: messageOf(error),
            })
          }
        }
        if (b === null) {
          record('idem-state-different-body', refused?.code === 'STATE_IDEMPOTENCY_CONFLICT' ? 'ok' : 'unexpected-code', refused ?? {})
          b = { applied: false, retry: true, state: { stateId: null } }
        }
        record('idem-state', 'ok', {
          first: { applied: a.applied, retry: a.retry, stateId: a.state?.stateId },
          second: {
            applied: b.applied,
            retry: b.retry,
            retryKind: b.retryKind,
            contentMismatch: b.contentMismatch,
            discarded: b.discarded,
            stateId: b.state?.stateId,
            storedKind: b.state?.kind,
            storedNotes: b.state?.notes,
          },
        })
      } catch (error) {
        record('idem-state', 'error', { code: codeOf(error), message: messageOf(error) })
      }
    }

    if (MODE === 'export') {
      const projectId = await ensureProject(store, io, PROJECT)
      const artifactId = await ensureArtifact(store, io, projectId, 'w07 h1 shared seed v1')
      // A review round first: an empty reviews/ directory cannot be exported on 0.2.5 (B-07-1),
      // so seed one round to exercise the normal path, and reproduce the empty case separately.
      try {
        await store.recordReview(WORKSPACE, projectId, artifactId, {
          decision: 'accept', notes: 'seed round for export', reviewer: 'w07-export', idempotencyKey: `w07-export-seed-${TAG}`,
        }, io)
      } catch (error) {
        record('export-seed-review', 'ATTENTION', { code: codeOf(error), message: messageOf(error) })
      }
      await sleepUntil(AT)
      const rounds = []
      for (let index = 0; index < 6; index += 1) {
        const startedAt = Date.now()
        try {
          const exported = await store.exportScience(WORKSPACE, projectId, { name: `.dsh-scratch/w07/exports/export-${TAG}-${index}` }, io)
          rounds.push({
            index,
            path: exported?.path ?? exported?.archivePath ?? null,
            bytes: exported?.bytes ?? null,
            manifestEntries: exported?.manifest?.entries?.length ?? exported?.entries?.length ?? null,
            elapsedMs: Date.now() - startedAt,
          })
        } catch (error) {
          rounds.push({ index, error: codeOf(error), message: messageOf(error), elapsedMs: Date.now() - startedAt })
        }
        await new Promise(done => setTimeout(done, 600))
      }
      record('export-rounds', rounds.every(entry => entry.error === undefined) ? 'ok' : 'ATTENTION', { rounds })
      // Import the last archive back: a torn or overlapping export must fail here, not pass
      // because the tool returned a path.
      const last = rounds.at(-1)
      if (last?.path) {
        try {
          const archive = resolve(WORKSPACE, last.path)
          const imported = await store.importScience(WORKSPACE, archive, { name: `import-${TAG}` }, io)
          record('export-import-roundtrip', 'ok', {
            importedPath: imported?.path ?? imported?.importPath ?? null,
            manifestVersion: imported?.manifest?.schema ?? imported?.manifest?.version ?? null,
            files: imported?.files ?? imported?.fileCount ?? null,
          })
        } catch (error) {
          record('export-import-roundtrip', 'FAIL', { code: codeOf(error), message: messageOf(error) })
        }
      } else {
        record('export-import-roundtrip', 'SKIPPED', { note: 'no archive path was returned' })
      }
    }

    if (MODE === 'writer') {
      // Companion for `export`: keep appending review rounds across the export window.
      const projectId = await ensureProject(store, io, PROJECT)
      const artifactId = await ensureArtifact(store, io, projectId, 'w07 h1 shared seed v1')
      const results = []
      const until = Number(process.env.W07_UNTIL ?? Date.now() + 15000)
      let index = 0
      while (Date.now() < until) {
        index += 1
        try {
          const result = await store.recordReview(WORKSPACE, projectId, artifactId, {
            decision: 'accept', notes: `writer round ${index}`, reviewer: 'w07-writer', idempotencyKey: `w07-writer-${process.pid}-${index}`,
          }, io, { maxAttempts: 8 })
          results.push({ index, applied: result.applied, rounds: result.review?.history?.length ?? null })
        } catch (error) {
          results.push({ index, error: codeOf(error), message: messageOf(error) })
        }
        await new Promise(done => setTimeout(done, 120))
      }
      record('writer', 'ok', { rounds: results.length, errors: results.filter(entry => entry.error !== undefined), last: results.at(-1) })
    }

    if (MODE === 'acl') {
      const dir = resolve(WORKSPACE, process.env.W07_ACL_DIR ?? 'acl-denied')
      const target = join(dir, 'payload-with-denied-acl.bin')
      await mkdir(dir, { recursive: true })
      record('acl-dir', 'ok', { dir, username: process.env.USERNAME ?? null })
      try {
        await io.writeBytes(target, Buffer.alloc(1024, 7))
        record('acl-write', 'UNEXPECTED-SUCCESS', { note: 'the denied directory accepted the payload', target })
      } catch (error) {
        record('acl-write', 'ok', { code: codeOf(error), message: messageOf(error) })
      }
      // Binary write through ctx.fs (text path) should be refused the same way.
      try {
        await io.writeText(target, 'text-through-denied-acl', { kind: 'createIfAbsent' })
        record('acl-write-text', 'UNEXPECTED-SUCCESS', { target })
      } catch (error) {
        record('acl-write-text', 'ok', { code: codeOf(error), message: messageOf(error) })
      }
    }

    if (MODE === 'junction') {
      const projectId = await ensureProject(store, io, PROJECT)
      const inside = resolve(WORKSPACE, process.env.W07_JUNCTION ?? 'junction-inside')
      const outside = resolve(process.env.W07_JUNCTION_TARGET ?? join(WORKSPACE, '..', 'junction-outside'))
      record('junction-setup', 'ok', { inside, outside })
      // The junction itself is created by the orchestrator (mklink /J); here we only write
      // through it, which is what an artifact source path or a project path would do.
      try {
        const result = await store.recordArtifact(WORKSPACE, projectId, {
          title: 'junction write attempt',
          source: join(inside, 'outside-file.txt'),
        }, io)
        record('junction-recordArtifact', 'UNEXPECTED-SUCCESS', { artifact: result.artifact?.id ?? null })
      } catch (error) {
        record('junction-recordArtifact', 'ok', { code: codeOf(error), message: messageOf(error) })
      }
      try {
        await io.writeText(join(inside, 'through-junction.json'), '{"ok":true}', { kind: 'createIfAbsent' })
        record('junction-writeText', 'UNEXPECTED-SUCCESS', { note: 'a write through a junction landed' })
      } catch (error) {
        record('junction-writeText', 'ok', { code: codeOf(error), message: messageOf(error) })
      }
      record('junction-outside-check', 'ok', {
        outsideListed: await readFile(join(outside, 'through-junction.json'), 'utf8').then(() => 'WROTE-OUTSIDE', error => `absent:${codeOf(error)}`),
      })
    }

    if (MODE === 'kill9') {
      const projectId = await ensureProject(store, io, PROJECT)
      const size = Number(process.env.W07_KILL_BYTES ?? 48 * 1024 * 1024)
      const fill = Number(process.env.W07_KILL_FILL ?? 0x61) & 0xff
      // recordArtifact takes bytes from a file inside the workspace (`source`), not a Buffer.
      const sourceName = `kill9-source-${process.pid}${String.fromCharCode(fill)}.bin`
      const sourcePath = join(WORKSPACE, sourceName)
      await writeFile(sourcePath, Buffer.alloc(size, fill))
      // Real marker: the orchestrator watches for it to time the kill relative to the publish.
      await writeFile(join(OUT_DIR, `kill9-armed-${process.pid}.flag`), String(Date.now()), 'utf8')
      const startedAt = Date.now()
      record('kill9-start', 'ok', { projectId, size, sourceName, startedAt })
      const result = await store.recordArtifact(WORKSPACE, projectId, { title: `kill9 payload ${TAG}`, source: sourceName }, io)
      record('kill9-finished', 'ok', { artifactId: result.artifact?.id ?? null, elapsedMs: Date.now() - startedAt })
    }

    if (MODE === 'export-empty') {
      // B-07-1 regression: a project that exists but has never had a review still has no
      // `reviews/` directory. On 0.2.5 that made exportScience fail with FS_NOT_FOUND.
      const projectId = `w07-empty-${TAG}`
      const listed = await store.listProjectsDetailed(WORKSPACE, io).catch(() => ({ projects: [] }))
      if (!(listed.projects ?? []).some(project => project.id === projectId)) {
        await store.createProject(WORKSPACE, { name: projectId, template: 'literature-review' }, io)
      }
      const artifact = await store.recordArtifact(WORKSPACE, projectId, { title: 'empty-project artifact', content: 'export without reviews' }, io)
      record('export-empty-setup', 'ok', { projectId, artifactId: artifact.artifact?.id ?? null })
      try {
        const exported = await store.exportScience(WORKSPACE, projectId, { name: `.dsh-scratch/w07/exports/empty-${TAG}` }, io)
        const files = exported?.files ?? []
        record('export-empty', 'ok', {
          path: exported?.path ?? exported?.archivePath ?? null,
          bytes: exported?.bytes ?? null,
          files: files.length,
          fileNames: files.map(file => file.path ?? file.name),
        })
      } catch (error) {
        record('export-empty', 'FAIL', { code: codeOf(error), message: messageOf(error) })
      }
    }

    if (MODE === 'read') {
      const projectId = process.env.W07_PROJECT_READ ?? PROJECT
      try {
        const artifacts = await store.listArtifactsDetailed(WORKSPACE, projectId, io)
        record('read-artifacts', 'ok', {
          artifacts: (artifacts.artifacts ?? []).map(entry => ({ id: entry.id, title: entry.title, bytes: entry.bytes, checksum: entry.checksum?.value ?? entry.checksum })),
          problems: artifacts.problems ?? [],
        })
      } catch (error) {
        record('read-artifacts', 'error', { code: codeOf(error), message: messageOf(error) })
      }
      try {
        const reviews = await store.listReviewsDetailed(WORKSPACE, projectId, io)
        record('read-reviews', 'ok', {
          reviews: (reviews.reviews ?? []).map(entry => ({ round: entry.round, artifactId: entry.artifactId, notes: (entry.history ?? []).map(r => r?.notes) })),
        })
      } catch (error) {
        record('read-reviews', 'error', { code: codeOf(error), message: messageOf(error) })
      }
      try {
        const provenance = await store.getProvenance(WORKSPACE, projectId, process.env.W07_ARTIFACT ?? '', io)
        record('read-provenance', 'ok', { faces: Object.keys(provenance?.faces ?? {}), artifact: provenance?.artifact?.id ?? null })
      } catch (error) {
        record('read-provenance', 'error', { code: codeOf(error), message: messageOf(error) })
      }
    }
  }

  const finish = async error => {
    const verdict = error === undefined
      ? (cases.some(entry => entry.status !== 'ok') ? 'ATTENTION' : 'PASS')
      : 'PROBE-ERROR'
    const payload = {
      probe: 'w07-runtime-probe',
      mode: MODE,
      tag: TAG,
      verdict,
      pid: process.pid,
      startedAt: new Date().toISOString(),
      host: { execPath: process.execPath, node: process.version, dshVersion: process.env.DSH_CLIENT_VERSION ?? null },
      cases,
      ...(error === undefined ? {} : { error: { code: codeOf(error), message: messageOf(error) } }),
    }
    const destination = join(OUT_DIR, `probe-${MODE}-${process.pid}.json`)
    await mkdir(OUT_DIR, { recursive: true })
    await writeFile(destination, JSON.stringify(payload, null, 2), 'utf8')
    console.log(`[w07-probe] mode=${MODE} verdict=${verdict} result=${destination}`)
    for (const entry of cases) {
      const detail = entry.code ?? entry.message ?? entry.version ?? entry.rounds ?? entry.applied ?? ''
      console.log(`[w07-probe] ${String(entry.status).padEnd(18)} ${entry.name} ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`)
    }
  }

  void run().then(() => finish(), error => finish(error))
}
