// Project-level Research store for @local/research-core.
//
// Layout (inside the session working directory):
//   .research/projects/<project-id>/project.json
//   .research/projects/<project-id>/artifacts/<sha256>
//   .research/projects/<project-id>/artifacts/<sha256>.json
//   .research/projects/<project-id>/exports/<name>.science
//   .research/imports/<name>/
//
// No database, no DSH session mutation. All writes stay under `.research`.
import { createHash } from 'node:crypto'
import { rm } from 'node:fs/promises'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { gzipSync, gunzipSync } from 'node:zlib'
import { createNodeIO } from './io.js'
import {
  CAS_CONFLICT, IDEMPOTENCY_CONFLICT, TORN_ARTIFACT, ScienceError, casConflict, integrityFailure,
  isMissing, isRetryableWriteConflict, tornArtifact,
} from './errors.js'
import { assertInside, researchRoot, resolveProjectDir } from './paths.js'

export { ScienceError } from './errors.js'
export { researchRoot } from './paths.js'

const nodeIO = createNodeIO()

const FORMAT = 'science/1'
const CREDENTIAL_PATTERNS = [
  /(^|[/\\])\.env(\.|$)/i,
  /(^|[/\\])credentials?([/\\]|$)/i,
  /\.(pem|key|p12|pfx|keystore)$/i,
  /(^|[/\\])id_(rsa|ed25519)(\.|$)/i,
]

const FACE_KEYS = [
  'code', 'execution', 'environment', 'messages',
  'reproducibility', 'review', 'literature',
]

export function sha256(value) {
  return createHash('sha256').update(value).digest('hex')
}

export function slugify(name) {
  const base = String(name ?? '')
    .normalize('NFKD')
    .replace(/[^\p{Letter}\p{Number}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase()
  return base || `project-${Date.now()}`
}

// The single project-id gate. It refuses (never normalizes) anything that is not exactly one
// directory name, and proves the resolved directory is really under .research/projects.
export function projectPath(workspace, id) {
  return resolveProjectDir(workspace, id)
}

/**
 * Read and parse JSON, treating only a genuinely absent file as "no value".
 * @param {string} path file to read
 * @param {unknown} [fallback] returned only when the file does not exist
 * @param {object} [io] io backend
 */
async function readJson(path, fallback = undefined, io = nodeIO) {
  let text
  try {
    text = await io.readText(path)
  } catch (error) {
    if (fallback !== undefined && isMissing(error)) return fallback
    throw error
  }
  return JSON.parse(text)
}

/**
 * Read a small state file together with the version token that guards a later write.
 * `present: false` means the file is absent; anything else (permission denied, I/O error) throws.
 * @param {string} path file to read
 * @param {object} [io] io backend
 * @returns {Promise<{ present: boolean, value: unknown, version: string | null }>}
 */
async function readVersionedJson(path, io = nodeIO) {
  const state = await readTextVersioned(path, io)
  if (!state.present) return { present: false, value: null, version: null }
  return { present: true, value: JSON.parse(state.text), version: state.version }
}

async function readTextVersioned(path, io) {
  if (typeof io.readTextVersioned === 'function') return io.readTextVersioned(path)
  try {
    return { present: true, text: await io.readText(path), version: null }
  } catch (error) {
    if (isMissing(error)) return { present: false, text: null, version: null }
    throw error
  }
}

/**
 * Write JSON through a guard. The intent is mandatory in spirit: a caller that needs a guard and
 * receives `version: null` must get an error rather than an unconditional overwrite, which is why
 * the guard below refuses a null version instead of falling through.
 * @param {string} path target file
 * @param {unknown} value JSON-serializable state
 * @param {object} [io] io backend
 * @param {{ kind: string, version?: string }} [intent] FsWriteIntent
 */
async function writeJson(path, value, io = nodeIO, intent = undefined) {
  await io.mkdir(dirname(path))
  return io.writeText(path, `${JSON.stringify(value, null, 2)}\n`, intent)
}

export async function createProject(workspace, { name, template = 'literature-review' }, io = nodeIO) {
  const label = String(name ?? '').trim()
  if (!label) throw new ScienceError('project name is required')
  await io.mkdir(join(researchRoot(workspace), 'projects'))
  const base = slugify(label)
  // The id is now reserved by a guarded write, not by a look-then-create loop. Two concurrent
  // creates of the same name can no longer both observe "absent" and then overwrite each other:
  // exactly one createIfAbsent wins, and the loser takes the next suffix.
  const MAX_ATTEMPTS = 256
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    const id = attempt === 0 ? base : `${base}-${attempt}`
    let dir
    try {
      dir = projectPath(workspace, id)
    } catch (error) {
      // A slug that is not a legal project id (reserved device name, over-long) is retried with a
      // suffix instead of being silently rewritten into a different name.
      if (error?.code === 'SCIENCE_INVALID_PROJECT_ID') continue
      throw error
    }
    const project = {
      id,
      name: label,
      template,
      createdAt: new Date().toISOString(),
      status: 'active',
    }
    try {
      await writeJson(join(dir, 'project.json'), project, io, { kind: 'createIfAbsent' })
    } catch (error) {
      if (isRetryableWriteConflict(error)) continue
      throw error
    }
    await io.mkdir(join(dir, 'artifacts'))
    await io.mkdir(join(dir, 'exports'))
    return { project, path: relative(workspace, dir) }
  }
  throw new ScienceError(`could not allocate a project id for ${JSON.stringify(label)} after ${MAX_ATTEMPTS} attempts`)
}

/**
 * List projects, and say what could not be read.
 *
 * A project.json that is unreadable because of an I/O or permission error throws: treating it as
 * "there is no project here" is the failure mode this replaces. A project.json that exists but is
 * not valid JSON is a damaged record, so it is reported in `problems` rather than swallowed.
 * @param {string} workspace workspace root
 * @param {object} [io] io backend
 * @returns {Promise<{ projects: object[], problems: { id: string, state: string, detail: string }[] }>}
 */
export async function listProjectsDetailed(workspace, io = nodeIO) {
  const dir = join(researchRoot(workspace), 'projects')
  let entries = []
  try {
    entries = await io.readdir(dir)
  } catch (error) {
    if (isMissing(error)) return { projects: [], problems: [] }
    throw error
  }
  const projects = []
  const problems = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    try {
      projects.push(await readJson(join(dir, entry.name, 'project.json'), undefined, io))
    } catch (error) {
      if (isMissing(error)) {
        problems.push({ id: entry.name, state: 'project-json-missing', detail: 'project.json is absent' })
        continue
      }
      if (!(error instanceof SyntaxError)) throw error
      problems.push({ id: entry.name, state: 'project-json-unreadable', detail: error.message })
    }
  }
  return {
    projects: projects.sort((left, right) => String(right.createdAt).localeCompare(String(left.createdAt))),
    problems,
  }
}

/**
 * @param {string} workspace workspace root
 * @param {object} [io] io backend
 * @returns {Promise<object[]>} readable project records, newest first
 */
export async function listProjects(workspace, io = nodeIO) {
  return (await listProjectsDetailed(workspace, io)).projects
}

function unavailable(reason) {
  return { status: 'unavailable', reason }
}

function face(value, reason) {
  return value === undefined || value === null || value === ''
    ? unavailable(reason)
    : { status: 'available', value }
}

function isCredential(path) {
  return CREDENTIAL_PATTERNS.some((pattern) => pattern.test(path))
}

// A publication temp file: `.<target>.<pid>.<uuid>.tmp` from lib/io.js. It is never content.
// Reported instead of ignored, because an unfinished write means the pair may be mid-flight.
function isStrayTemp(name) {
  return /\.tmp$/i.test(name)
}

/**
 * @param {{ name: string, isFile: () => boolean }[]} entries directory listing
 * @returns {string[]} names of unfinished publication files
 */
function strayTempsIn(entries) {
  return entries.filter((entry) => entry.isFile() && isStrayTemp(entry.name)).map((entry) => entry.name)
}

export async function recordArtifact(workspace, projectId, input = {}, io = nodeIO) {
  const dir = projectPath(workspace, projectId)
  const project = await readJson(join(dir, 'project.json'), null, io)
  if (!project) throw new ScienceError(`unknown project: ${projectId}`)
  const title = String(input.title ?? '').trim()
  if (!title) throw new ScienceError('artifact title is required')
  let bytes
  let originalName = null
  if (typeof input.source === 'string' && input.source.trim()) {
    const source = assertInside(workspace, resolve(workspace, input.source), 'artifact source')
    if (isCredential(source)) throw new ScienceError('refusing to record a credential-like file')
    bytes = await io.readBytes(source)
    originalName = basename(source)
  } else if (typeof input.content === 'string') {
    bytes = Buffer.from(input.content, 'utf8')
  } else {
    throw new ScienceError('artifact source or content is required')
  }
  const digest = sha256(bytes)
  const artifactPath = join(dir, 'artifacts', digest)
  const sidecarPath = join(dir, 'artifacts', `${digest}.json`)

  // The pair (payload, sidecar) is a two-file transaction and the write order is fixed: payload
  // first, sidecar second. A crash can therefore only leave "payload present / sidecar missing",
  // which reads recognize as a torn pair instead of presenting half an artifact as whole.
  const payloadState = await payloadBytesAt(artifactPath, io)
  if (payloadState.present && sha256(payloadState.bytes) !== digest) {
    throw integrityFailure(
      `artifact payload ${digest} does not match its content address `
      + `(the file hashes to ${sha256(payloadState.bytes)}); refusing to overwrite bytes that no longer match their id`,
    )
  }
  const existing = await readJson(sidecarPath, null, io)
  if (!payloadState.present) await io.writeBytes(artifactPath, bytes)
  if (existing) {
    // Re-recording identical bytes is a no-op, except that it may heal an orphaned payload.
    return {
      artifact: existing,
      path: relative(workspace, artifactPath),
      created: false,
      ...(payloadState.present ? {} : { healed: true }),
    }
  }

  const environment = input.environment ?? {
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    python: process.env.PYTHON_VERSION ?? null,
  }
  // Accounting is OPTIONAL and always reported, never inferred. An artifact with no accounting
  // block says so; it is not assumed to be free to redistribute or authorless. See
  // docs/w04/W04-PLAN.md §4 E2.
  const accounts = normalizeAccounts(input)
  const artifact = {
    id: digest,
    title,
    kind: String(input.kind ?? 'deliverable'),
    projectId,
    createdAt: new Date().toISOString(),
    bytes: bytes.byteLength,
    checksum: { algorithm: 'sha256', value: digest },
    source: originalName,
    ...(accounts ? { accounts } : {}),
    provenance: {
      code: face(input.code, 'producer code was not recorded'),      execution: face(input.log, 'execution log was not recorded'),
      environment: face(environment, 'environment inventory was not recorded'),
      messages: face(input.messages, 'session message anchor was not recorded'),
      reproducibility: face({ checksum: digest, bytes: bytes.byteLength, source: originalName }, 'reproducibility face unavailable'),
      review: face(input.review, 'review has not run'),
      literature: face(input.literature, 'literature anchors were not recorded'),
    },
  }
  try {
    await writeJson(sidecarPath, artifact, io, { kind: 'createIfAbsent' })
  } catch (error) {
    if (!isRetryableWriteConflict(error)) throw error
    // A concurrent recorder of the same bytes got there first. That is a merge, not a conflict:
    // the content address is the identity, so the two records describe the same bytes.
    const winner = await readJson(sidecarPath, null, io)
    if (!winner) throw error
    return { artifact: winner, path: relative(workspace, artifactPath), created: false }
  }
  return { artifact, path: relative(workspace, artifactPath), created: true }
}

/**
 * @param {string} path payload path
 * @param {object} io io backend
 * @returns {Promise<{ present: boolean, bytes: Buffer | undefined }>}
 */
async function payloadBytesAt(path, io) {
  try {
    return { present: true, bytes: await io.readBytes(path) }
  } catch (error) {
    if (isMissing(error)) return { present: false, bytes: undefined }
    throw error
  }
}

/**
 * List the artifact records of one project, and classify what is wrong with the rest.
 *
 * An artifact is the pair (payload, sidecar). Three damaged shapes are reportable and each is
 * named instead of being dropped:
 *   - payload-without-sidecar : reachable after a crash between the two writes (payload goes first)
 *   - sidecar-without-payload : someone removed or moved the bytes
 *   - sidecar-unreadable      : the sidecar exists but is not JSON
 * A read *error* (permission denied, I/O failure) is not a damaged shape and it is not an empty
 * listing either: it throws.
 * @param {string} workspace workspace root
 * @param {string} projectId project id
 * @param {object} [io] io backend
 * @returns {Promise<{ artifacts: object[], problems: { artifactId: string, state: string, detail: string }[] }>}
 */
export async function listArtifactsDetailed(workspace, projectId, io = nodeIO) {
  const dir = join(projectPath(workspace, projectId), 'artifacts')
  let entries = []
  try {
    entries = await io.readdir(dir)
  } catch (error) {
    if (isMissing(error)) return { artifacts: [], problems: [] }
    throw error
  }
  // Names are matched case-insensitively because NTFS resolves "AB" and "ab" to the same file.
  const payloads = new Set()
  const sidecars = new Map()
  const artifacts = []
  const problems = []
  for (const entry of entries) {
    if (!entry.isFile()) continue
    if (isStrayTemp(entry.name)) {
      problems.push({
        artifactId: null,
        name: entry.name,
        state: 'stray-temp-file',
        detail: 'a publication started and did not finish (temp file); it is not content and export refuses to pack it',
      })
      continue
    }
    const match = entry.name.match(/^([0-9a-fA-F]{64})(\.json)?$/)
    if (!match) continue
    const key = match[1].toLowerCase()
    if (match[2]) sidecars.set(key, entry.name)
    else payloads.add(key)
  }
  for (const [key, name] of sidecars) {
    try {
      artifacts.push(await readJson(join(dir, name), undefined, io))
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error
      problems.push({ artifactId: key, state: 'sidecar-unreadable', detail: `sidecar is not valid JSON: ${error.message}` })
    }
  }
  for (const key of payloads) {
    if (sidecars.has(key)) continue
    problems.push({
      artifactId: key,
      state: 'payload-without-sidecar',
      detail: 'the payload exists but its sidecar does not; the pair is incomplete and export refuses it',
    })
  }
  for (const key of sidecars.keys()) {
    if (payloads.has(key)) continue
    problems.push({
      artifactId: key,
      state: 'sidecar-without-payload',
      detail: 'the sidecar exists but its payload does not; the recorded bytes cannot be verified',
    })
  }
  return {
    artifacts: artifacts.sort((left, right) => String(right.createdAt).localeCompare(String(left.createdAt))),
    problems,
  }
}

/**
 * @param {string} workspace workspace root
 * @param {string} projectId project id
 * @param {object} [io] io backend
 * @returns {Promise<object[]>} readable artifact records, newest first
 */
export async function listArtifacts(workspace, projectId, io = nodeIO) {
  return (await listArtifactsDetailed(workspace, projectId, io)).artifacts
}

export async function getProvenance(workspace, projectId, artifactId, io = nodeIO) {
  const id = String(artifactId)
  if (!/^[0-9a-f]{64}$/.test(id)) throw new ScienceError(`invalid artifact id: ${artifactId}`)
  const dir = projectPath(workspace, projectId)
  const artifactPath = join(dir, 'artifacts', id)
  const artifact = await readJson(join(dir, 'artifacts', `${id}.json`), null, io)
  if (!artifact) {
    // An absent sidecar means one of two very different things, so they are not merged into
    // "unknown artifact": if the bytes are there, the pair is torn and something failed between
    // the two writes.
    const payload = await payloadBytesAt(artifactPath, io)
    if (payload.present) {
      throw tornArtifact(
        `artifact payload has no sidecar: ${id} (torn pair: ${payload.bytes.byteLength} payload bytes exist `
        + 'but the sidecar that records them is missing, so the artifact has no provenance and export refuses it)',
      )
    }
    throw new ScienceError(`unknown artifact: ${artifactId}`)
  }
  const snapshot = artifact.provenance?.review ?? unavailable('face was not recorded')
  // A review recorded after the artifact does not rewrite the immutable sidecar, so the
  // recorded review face is a creation-time snapshot. Derive the live face from
  // reviews/<id>.json at read time instead, and never write back to the artifact.
  let reviewFace = snapshot
  let reviewSource = 'artifact-sidecar-snapshot'
  try {
    const review = await readJson(join(dir, 'reviews', `${id}.json`), null, io)
    if (review) {
      reviewSource = 'derived-from-reviews'
      // The face used to copy decision/signature out of the file and call it available, without
      // ever checking the signature — so provenance could report "available / accept" for a
      // record verifyReview would reject. Check it here and say what the check means: the
      // signature is an unkeyed content hash, i.e. tamper-evident, not identity-proof.
      let signatureValid = null
      let signatureReason = null
      try {
        const verdict = await verifyReview(workspace, projectId, id, io)
        signatureValid = verdict.valid
        if (!verdict.valid) signatureReason = 'one or more recorded rounds do not match their signature'
      } catch (error) {
        signatureValid = false
        signatureReason = String(error?.message ?? error)
      }
      reviewFace = {
        status: 'available',
        source: 'reviews',
        decision: review.decision ?? null,
        round: Array.isArray(review.history) ? review.history.length : (review.round ?? 1),
        reviewer: review.reviewer ?? '',
        authority: review.authority ?? null,
        template: review.template ?? null,
        signature: review.signature ?? null,
        signatureValid,
        signatureMeaning: 'unkeyed content hash (tamper-evident, not identity authentication)',
        ...(signatureReason ? { signatureReason } : {}),
        createdAt: review.createdAt ?? null,
        note: 'derived at read time from .research/projects/<id>/reviews; the immutable artifact sidecar is not rewritten',
      }
    }
  } catch {
    // A corrupt review file must not make provenance unreadable; it is reported instead.
    reviewSource = 'reviews-unreadable'
  }
  const faces = {}
  for (const key of FACE_KEYS) {
    faces[key] = key === 'review'
      ? reviewFace
      : (artifact.provenance?.[key] ?? unavailable('face was not recorded'))
  }
  // Content addressing is a claim about the bytes, so check it on read instead of echoing the
  // sidecar. Before this, appending a byte to the payload left `getProvenance` reporting the
  // recorded checksum and "reproducibility: available", and export did not catch it either
  // (its manifest is rebuilt from whatever is on disk). Import always verified; reading did not.
  let payloadVerified = false
  let payloadBytes = null
  let payloadState = 'absent'
  try {
    const bytes = await io.readBytes(artifactPath)
    payloadBytes = bytes.byteLength
    payloadVerified = sha256(bytes) === id
    payloadState = payloadVerified ? 'verified' : 'mismatch'
  } catch (error) {
    if (!isMissing(error)) {
      // A permission or I/O failure is not evidence that the payload is gone, so it is reported
      // as its own state instead of being folded into "absent".
      payloadState = 'unreadable'
      payloadBytes = null
      payloadVerified = false
    }
    // A deleted payload is a verifiable "no", not an exception that hides the recorded faces.
  }
  return {
    artifactId: artifact.id,
    title: artifact.title,
    checksum: artifact.checksum,
    faces,
    reviewSource,
    // Recorded identity vs. what is on disk right now. These are different questions and
    // both are answered separately on purpose.
    payloadVerified,
    payloadBytes,
    // verified | mismatch | absent | unreadable — "absent" and "unreadable" are different answers
    // and a permission failure must never be read as "there is no payload".
    payloadState,
    // Reported accounting, or an explicit statement that none was recorded. Never inferred.
    accounts: artifact.accounts ?? {
      status: 'unavailable',
      reason: 'no accounting block was recorded; absence is not permission',
    },
    // Keep the recorded snapshot visible so recorded state is distinguishable from derived state.
    reviewSnapshot: snapshot,
  }
}

const REVIEW_DECISIONS = new Set(['accept', 'revise', 'reject'])
const REVIEW_TEMPLATES = new Set(['general', 'evidence', 'reproducibility'])
const REVIEW_AUTHORITIES = new Set(['author', 'reviewer', 'auditor'])

// Optional accounting attached to an artifact: who produced it, under what rights, with whom.
// Every field is a REPORTED string. Nothing here is verified, and a missing field stays missing —
// in particular, absence of a rights statement must never be read as "free to redistribute".
function normalizeAccounts(input = {}) {
  const text = (value) => (typeof value === 'string' && value.trim() ? value.trim() : null)
  const rights = text(input.rights)
  const producedBy = text(input.producedBy)
  const contributors = text(input.contributors)
  const guarantor = text(input.guarantor)
  if (!rights && !producedBy && !contributors && !guarantor) return null
  const field = (value) => (value
    ? { status: 'available', value, mode: 'reported' }
    : { status: 'unavailable', reason: 'not reported' })
  const present = [rights, producedBy, contributors, guarantor].filter(Boolean).length
  return {
    status: present === 4 ? 'available' : 'partial',
    rights: field(rights),
    producedBy: field(producedBy),
    contributors: field(contributors),
    // A guarantor is a person who accepts responsibility for the claim, not a role in a tool.
    // Reported, never derived from a review record (v6 M-01).
    guarantor: field(guarantor),
    note: 'reported by the caller; not verified, and absence is not permission',
  }
}

function signReview(review) {  return sha256(JSON.stringify({
    artifactId: review.artifactId,
    decision: review.decision,
    notes: review.notes,
    reviewer: review.reviewer,
    authority: review.authority,
    template: review.template,
    auth: review.auth,
    // Optional request key. `undefined` is dropped by JSON.stringify, so every signature written
    // before this field existed still verifies byte-for-byte.
    key: review.key,
    createdAt: review.createdAt,
  }))
}

/**
 * The rounds a review file currently holds, in order.
 * A legacy single-record file (no `history`) contributes exactly one round and keeps every field
 * it carried, including its signature, so the oldest round stays checkable.
 * @param {object | null} existing stored review, if any
 * @param {string} id artifact id
 * @returns {object[]}
 */
function reviewHistory(existing, id) {
  if (!existing) return []
  if (Array.isArray(existing.history)) return existing.history
  return [{
    artifactId: existing.artifactId ?? id,
    decision: existing.decision,
    notes: existing.notes,
    reviewer: existing.reviewer,
    authority: existing.authority,
    template: existing.template,
    auth: existing.auth,
    key: existing.key,
    signature: existing.signature,
    createdAt: existing.createdAt,
  }]
}

function reviewDocument(artifactId, title, artifactChecksum, history) {
  const head = history[history.length - 1] ?? {}
  return {
    artifactId,
    title,
    decision: head.decision,
    notes: head.notes,
    reviewer: head.reviewer,
    authority: head.authority,
    template: head.template,
    auth: head.auth,
    signature: head.signature,
    artifactChecksum,
    createdAt: head.createdAt,
    round: history.length,
    history,
  }
}

const sleep = (ms) => new Promise((done) => { setTimeout(done, ms) })

/**
 * Append one review round.
 *
 * The append is a read-modify-write, so it is guarded by a compare-and-swap: the intent carries
 * the version of the very state the new document was built from. Three rules follow from that and
 * are each pinned by a test:
 *   1. no silent overwrite — a lost race surfaces as SCIENCE_CAS_CONFLICT, never as "it worked";
 *   2. a retry re-reads and rebuilds from what it finds, so a round another writer added in the
 *      meantime survives and no round is recorded twice;
 *   3. `idempotencyKey` makes a caller-level replay safe: the same request returns the recorded
 *      round instead of appending a duplicate.
 * @param {string} workspace workspace root
 * @param {string} projectId project id
 * @param {string} artifactId artifact checksum id
 * @param {object} [input] decision, notes, reviewer, template, authority, identity, idempotencyKey
 * @param {object} [io] io backend
 * @param {{ maxAttempts?: number }} [options] bounded retry budget for write conflicts
 */
export async function recordReview(workspace, projectId, artifactId, input = {}, io = nodeIO, options = {}) {
  const id = String(artifactId)
  if (!/^[0-9a-f]{64}$/.test(id)) throw new ScienceError(`invalid artifact id: ${artifactId}`)
  const projectDir = projectPath(workspace, projectId)
  const artifact = await readJson(join(projectDir, 'artifacts', `${id}.json`), null, io)
  if (!artifact) throw new ScienceError(`unknown artifact: ${artifactId}`)
  const decision = String(input.decision ?? '').trim()
  if (!REVIEW_DECISIONS.has(decision)) throw new ScienceError('review decision must be accept, revise or reject')
  const template = String(input.template ?? 'general').trim()
  if (!REVIEW_TEMPLATES.has(template)) throw new ScienceError('review template must be general, evidence or reproducibility')
  const authority = String(input.authority ?? 'reviewer').trim()
  if (!REVIEW_AUTHORITIES.has(authority)) throw new ScienceError('review authority must be author, reviewer or auditor')
  const path = join(projectDir, 'reviews', `${id}.json`)
  const requestKey = typeof input.idempotencyKey === 'string' && input.idempotencyKey.trim() !== ''
    ? input.idempotencyKey.trim()
    : undefined
  const maxAttempts = Number.isInteger(options.maxAttempts)
    ? Math.max(1, Math.min(options.maxAttempts, 64))
    : 8

  // Built once, so a retry appends the *same* round rather than a second copy of it.
  let entry = null
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const state = await readVersionedJson(path, io)
    const existing = state.present ? state.value : null
    const recorded = reviewHistory(existing, id)

    if (existing !== null) {
      if (requestKey !== undefined) {
        const replayed = recorded.find((round) => round?.key === requestKey)
        if (replayed) {
          // A key identifies one request. If the body changed, returning the stored round would make
          // the caller adopt somebody else's decision, so refuse instead of replaying silently.
          const incoming = {
            decision,
            notes: String(input.notes ?? ''),
            reviewer: String(input.identity?.sub ?? input.reviewer ?? ''),
            authority,
            template,
          }
          const differs = Object.keys(incoming).filter((field) => String(replayed[field] ?? '') !== incoming[field])
          if (differs.length > 0) {
            throw new ScienceError(
              `review idempotency conflict: key ${JSON.stringify(requestKey)} was already used with a `
              + `different body (${differs.join(', ')}); nothing was appended. Use a new key for a genuinely `
              + 'new review, or read the existing round deliberately.',
              { code: IDEMPOTENCY_CONFLICT, retryable: false },
            )
          }
          return { review: existing, path: relative(workspace, path), applied: false, idempotent: true }
        }
      }
      if (entry !== null && recorded.some((round) => round?.signature === entry.signature)) {
        // An earlier attempt of this same call did land; the caller only failed to see it.
        return { review: existing, path: relative(workspace, path), applied: true, idempotent: true }
      }
      if (state.version === null || state.version === undefined) {
        throw new ScienceError(
          'review append: the io backend reported no version for an existing review file, so the '
          + 'append cannot be guarded; refusing to fall back to an unconditional overwrite',
        )
      }
    }

    if (entry === null) {
      entry = {
        artifactId: id,
        decision,
        notes: String(input.notes ?? ''),
        reviewer: String(input.identity?.sub ?? input.reviewer ?? ''),
        authority,
        template,
        auth: input.identity ? { sub: input.identity.sub, mode: input.identity.mode, verified: input.identity.verified === true } : undefined,
        key: requestKey,
        createdAt: new Date().toISOString(),
      }
      entry.signature = signReview(entry)
    }

    const history = [...recorded, entry]
    const review = reviewDocument(id, artifact.title, artifact.checksum, history)
    const intent = existing === null
      ? { kind: 'createIfAbsent' }
      : { kind: 'replaceIfVersion', version: state.version }
    try {
      await writeJson(path, review, io, intent)
      return { review, path: relative(workspace, path), applied: true }
    } catch (error) {
      if (!isRetryableWriteConflict(error)) throw error
      // Someone else wrote first. Re-read on the next attempt; the version guard above is what
      // makes "re-read and retry" safe, and the signature check is what makes it non-duplicating.
      await sleep(8 + Math.floor(Math.random() * 24))
    }
  }
  throw casConflict(
    `review conflict: ${path} changed under ${maxAttempts} guarded append attempt(s). `
    + 'Nothing was overwritten. Retry the call — rounds are identified by their signature and by '
    + 'idempotencyKey, so a retry cannot duplicate a round that already landed.',
  )
}

function malformedRound(index, reason) {
  return {
    round: index + 1,
    decision: null,
    authority: null,
    template: null,
    createdAt: null,
    signature: null,
    expected: null,
    status: 'invalid',
    reason,
  }
}

function buildRound(entry, index) {
  // A malformed round must be reported, never crash the verification tool.
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    return malformedRound(index, 'round entry is not an object')
  }
  const expected = signReview(entry)
  const legacy = typeof entry.signature !== 'string' || entry.signature === ''
  const valid = !legacy && entry.signature === expected
  return {
    round: index + 1,
    decision: entry.decision ?? null,
    authority: entry.authority ?? null,
    template: entry.template ?? null,
    createdAt: entry.createdAt ?? null,
    signature: entry.signature ?? null,
    expected,
    status: legacy ? 'unverifiable-legacy' : valid ? 'valid' : 'invalid',
  }
}

export async function verifyReview(workspace, projectId, artifactId, io = nodeIO) {
  const id = String(artifactId)
  if (!/^[0-9a-f]{64}$/.test(id)) throw new ScienceError(`invalid artifact id: ${artifactId}`)
  let review
  try {
    review = await readJson(join(projectPath(workspace, projectId), 'reviews', `${id}.json`), null, io)
  } catch (error) {
    // A wholly unparsable review file is a reporting problem, not a crash: surface it as a
    // ScienceError with context so callers see an explainable failure instead of a SyntaxError.
    throw new ScienceError(`review file is not parsable JSON: ${artifactId} (${error?.message ?? error})`)
  }
  if (!review) throw new ScienceError(`unknown review: ${artifactId}`)
  // Three shapes must not be conflated:
  //   - history is a non-empty array            -> verify every recorded round
  //   - history exists but is empty/not an array -> structurally corrupt, report it
  //   - no history key at all                   -> legacy single record, itself round 1
  // Folding the corrupt shape into the legacy branch would report a damaged file as valid.
  const history = review?.history
  let rounds
  if (Array.isArray(history) && history.length > 0) {
    rounds = history.map(buildRound)
  } else if (history !== undefined) {
    rounds = [malformedRound(0, Array.isArray(history) ? 'history array is empty' : 'history is not an array')]
  } else {
    rounds = [buildRound(review, 0)]
  }
  const head = rounds[rounds.length - 1] ?? {}
  return {
    artifactId: id,
    decision: head.decision ?? null,
    authority: head.authority ?? null,
    template: head.template ?? null,
    signature: head.signature ?? null,
    expected: head.expected,
    valid: rounds.length > 0 && rounds.every((round) => round.status === 'valid'),
    rounds,
    roundCount: rounds.length,
    validRounds: rounds.filter((round) => round.status === 'valid').length,
    note: 'content signature, not identity authentication',
    limitations: [
      'each recorded round is checked against its own signature',
      'the round file is not a Merkle log, so deleting the earliest rounds cannot be detected from the file alone',
      'a round without a signature is reported as unverifiable-legacy and never as valid',
    ],
  }
}

/**
 * List the review records of one project, and report the unreadable ones.
 * Same rule as artifacts: a damaged record is reported, an I/O failure throws.
 * @param {string} workspace workspace root
 * @param {string} projectId project id
 * @param {object} [io] io backend
 * @returns {Promise<{ reviews: object[], problems: { artifactId: string, state: string, detail: string }[] }>}
 */
export async function listReviewsDetailed(workspace, projectId, io = nodeIO) {
  const dir = join(projectPath(workspace, projectId), 'reviews')
  let entries = []
  try {
    entries = await io.readdir(dir)
  } catch (error) {
    if (isMissing(error)) return { reviews: [], problems: [] }
    throw error
  }
  const reviews = []
  const problems = []
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue
    try {
      reviews.push(await readJson(join(dir, entry.name), undefined, io))
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error
      problems.push({
        artifactId: entry.name.replace(/\.json$/, ''),
        state: 'review-unreadable',
        detail: `review file is not valid JSON: ${error.message}`,
      })
    }
  }
  return {
    reviews: reviews.sort((left, right) => String(right.createdAt).localeCompare(String(left.createdAt))),
    problems,
  }
}

/**
 * @param {string} workspace workspace root
 * @param {string} projectId project id
 * @param {object} [io] io backend
 * @returns {Promise<object[]>} readable review records, newest first
 */
export async function listReviews(workspace, projectId, io = nodeIO) {
  return (await listReviewsDetailed(workspace, projectId, io)).reviews
}

function tarHeader(name, size, mode = 0o644) {
  const header = Buffer.alloc(512, 0)
  const write = (value, offset, length) => {
    const text = Buffer.from(value, 'utf8')
    text.copy(header, offset, 0, Math.min(text.length, length))
  }
  const octal = (value, length) => `${Number(value).toString(8).padStart(length - 1, '0')}\0`
  write(name, 0, 100)
  write(octal(mode, 8), 100, 8)
  write(octal(0, 8), 108, 8)
  write(octal(0, 8), 116, 8)
  write(octal(size, 12), 124, 12)
  write(octal(Math.floor(Date.now() / 1000), 12), 136, 12)
  write('        ', 148, 8)
  write('0', 156, 1)
  write('ustar\0', 257, 6)
  write('00', 263, 2)
  write('root', 265, 32)
  write('root', 297, 32)
  let checksum = 0
  for (const byte of header) checksum += byte
  write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 8)
  return header
}

export function buildTar(entries) {
  const chunks = []
  for (const entry of entries) {
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(String(entry.data), 'utf8')
    if (data.length > 0o7777777) throw new ScienceError('tar entry is too large')
    chunks.push(tarHeader(entry.name, data.length), data)
    const padding = (512 - (data.length % 512)) % 512
    if (padding) chunks.push(Buffer.alloc(padding, 0))
  }
  chunks.push(Buffer.alloc(1024, 0))
  return Buffer.concat(chunks)
}

export function parseTar(buffer) {
  const entries = []
  let offset = 0
  while (offset + 512 <= buffer.length) {
    const header = buffer.subarray(offset, offset + 512)
    if (header.every((byte) => byte === 0)) break
    const name = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '')
    const sizeText = header.subarray(124, 136).toString('utf8').replace(/\0.*$/, '').trim()
    const size = Number.parseInt(sizeText || '0', 8)
    if (!Number.isFinite(size) || size < 0) throw new ScienceError('invalid tar size')
    const start = offset + 512
    const end = start + size
    if (end > buffer.length) throw new ScienceError('truncated tar entry')
    const type = String.fromCharCode(header[156] || 0x30)
    if (type === '0' || type === '\0') entries.push({ name, data: buffer.subarray(start, end) })
    offset = start + size + ((512 - (size % 512)) % 512)
  }
  return entries
}

async function collectProjectFiles(workspace, projectId, io = nodeIO) {
  const dir = projectPath(workspace, projectId)
  const project = await readJson(join(dir, 'project.json'), null, io)
  if (!project) throw new ScienceError(`unknown project: ${projectId}`)
  const files = []
  const add = async (absolute, archiveName) => {
    if (isCredential(archiveName)) return
    const data = await io.readBytes(absolute)
    const digest = sha256(data)
    // A payload file is named by the sha256 of its bytes. If those bytes changed after recording,
    // export would otherwise rebuild the manifest around the tampered bytes and produce an archive
    // that verifies perfectly on import — laundering the change instead of reporting it.
    //
    // The name is matched case-insensitively on purpose: an earlier version only matched
    // lowercase hex, so renaming a tampered payload to uppercase skipped the check entirely
    // (independent QA reproduced that bypass). The comparison is against the digest, so the
    // name is never trusted as the identity.
    const payload = archiveName.match(/^artifacts\/([0-9a-fA-F]{64})$/)
    if (payload && payload[1].toLowerCase() !== digest) {
      throw new ScienceError(
        `artifact bytes no longer match their id: ${payload[1]} (payload hashes to ${digest}); `
        + 'the payload was modified after it was recorded, so exporting it would produce a '
        + 'self-consistent archive of altered content',
      )
    }
    files.push({ name: archiveName, data, sha256: digest })
  }
  await add(join(dir, 'project.json'), 'project.json')
  const artifactsDir = join(dir, 'artifacts')
  let entries = []
  try {
    entries = await io.readdir(artifactsDir)
  } catch (error) {
    if (!isMissing(error)) throw error
  }
  // An interrupted publication leaves a temp file behind. Packing it would turn a half-written
  // payload into a deliverable that imports cleanly — the archive would be self-consistent and
  // wrong. Refuse, and name the file so it can be removed.
  const strayTemp = strayTempsIn(entries)
  if (strayTemp.length > 0) {
    throw new ScienceError(
      `artifact directory contains a stray temporary file from an interrupted write: ${strayTemp.join(', ')}; `
      + 'refusing to export until it is removed, because a partial payload must not become an archive entry',
    )
  }
  // An artifact is the pair (payload, sidecar). Compare the two name sets before packing:
  // a payload with no sidecar (or the reverse) means the set was edited, and exporting it would
  // hand someone a half-consistent archive. Names are compared case-insensitively because NTFS
  // resolves "ABC" and "abc" to the same file.
  const payloadNames = new Set()
  const sidecarNames = new Set()
  for (const entry of entries) {
    if (!entry.isFile()) continue
    const match = entry.name.match(/^([0-9a-fA-F]{64})(\.json)?$/)
    if (!match) continue
    ;(match[2] ? sidecarNames : payloadNames).add(match[1].toLowerCase())
  }
  for (const key of payloadNames) {
    if (!sidecarNames.has(key)) throw new ScienceError(`artifact payload has no sidecar: ${key}`)
  }
  for (const key of sidecarNames) {
    if (!payloadNames.has(key)) throw new ScienceError(`artifact sidecar has no payload: ${key}`)
  }
  for (const entry of entries) {
    if (!entry.isFile()) continue
    await add(join(artifactsDir, entry.name), `artifacts/${entry.name}`)
  }
  // reviews/ is the review-record source of truth. It must travel with the
  // archive, otherwise a `.science` roundtrip silently loses every review round.
  const reviewsDir = join(dir, 'reviews')
  let reviewEntries = []
  try {
    reviewEntries = await io.readdir(reviewsDir)
  } catch (error) {
    if (!isMissing(error)) throw error
  }
  const reviewStray = strayTempsIn(reviewEntries)
  if (reviewStray.length > 0) {
    throw new ScienceError(
      `reviews directory contains a stray temporary file from an interrupted write: ${reviewStray.join(', ')}; `
      + 'refusing to export until it is removed',
    )
  }
  for (const entry of reviewEntries) {
    if (!entry.isFile()) continue
    await add(join(reviewsDir, entry.name), `reviews/${entry.name}`)
  }
  return { project, files }
}

export async function exportScience(workspace, projectId, { name } = {}, io = nodeIO) {
  const { project, files } = await collectProjectFiles(workspace, projectId, io)
  const manifest = {
    format: FORMAT,
    project,
    createdAt: new Date().toISOString(),
    readOnly: true,
    files: files.map((file) => ({ path: file.name, sha256: file.sha256, bytes: file.data.length })),
  }
  const crates = {
    '@context': 'https://w3id.org/ro/crate/1.1/context',
    '@graph': [
      {
        '@id': 'ro-crate-metadata.json',
        '@type': 'CreativeWork',
        about: { '@id': './' },
        conformsTo: { '@id': 'https://w3id.org/ro/crate/1.1' },
      },
      {
        '@id': './',
        '@type': 'Dataset',
        name: project.name,
        description: `Research Mode project ${project.id} (${project.template})`,
        hasPart: files.map((file) => ({ '@id': `payload/${file.name}` })),
      },
    ],
  }
  const entries = [
    { name: 'science-manifest.json', data: `${JSON.stringify(manifest, null, 2)}\n` },
    { name: 'ro-crate-metadata.json', data: `${JSON.stringify(crates, null, 2)}\n` },
    ...files.map((file) => ({ name: `payload/${file.name}`, data: file.data })),
  ]
  const archive = gzipSync(buildTar(entries))
  const exportsDir = join(projectPath(workspace, projectId), 'exports')
  await io.mkdir(exportsDir)
  const safeName = String(name ?? `${project.id}`).replace(/[^a-zA-Z0-9._-]/g, '-')
  const file = join(exportsDir, `${safeName}.science`)
  await io.writeBytes(file, archive)
  return { path: relative(workspace, file), bytes: archive.length, manifest }
}

export async function importScience(workspace, archivePath, { name } = {}, io = nodeIO) {
  const source = assertInside(workspace, resolve(workspace, archivePath))
  const raw = await io.readBytes(source)
  const entries = parseTar(raw[0] === 0x1f && raw[1] === 0x8b ? gunzipSync(raw) : raw)
  const manifestEntry = entries.find((entry) => entry.name === 'science-manifest.json')
  if (!manifestEntry) throw new ScienceError('missing science-manifest.json')
  const manifest = JSON.parse(manifestEntry.data.toString('utf8'))
  if (manifest.format !== FORMAT) throw new ScienceError(`unsupported science format: ${manifest.format}`)
  // Verify the payload against the manifest before writing anything. The manifest
  // has always carried per-file sha256; until now import never checked it.
  const declared = new Map(
    (Array.isArray(manifest.files) ? manifest.files : [])
      .filter((file) => file && typeof file.path === 'string')
      .map((file) => [`payload/${file.path}`, String(file.sha256 ?? '')]),
  )
  const id = `${slugify(name ?? manifest.project?.id ?? 'import')}-import-${Date.now()}`
  const target = join(researchRoot(workspace), 'imports', id)
  const payload = []
  const mismatched = []
  const undeclared = []
  const traversal = []
  const seen = new Set()
  // Validate the whole archive first; nothing is written until every entry passes,
  // so a bad archive cannot leave a half-written import directory behind.
  for (const entry of entries) {
    if (entry.name === 'science-manifest.json') continue
    if (!entry.name.startsWith('payload/')) continue
    const rel = entry.name.slice('payload/'.length)
    // Credential-like files are dropped by design, matching what export refuses to pack.
    if (isCredential(rel)) continue
    // Split on both separators: a backslash traversal must not slip past a
    // forward-slash-only filter. A traversal attempt is reported, not silently skipped.
    const segments = rel.split(/[\\/]+/)
    if (segments.includes('..') || rel.startsWith('/') || rel.startsWith('\\') || rel.includes(':')) {
      traversal.push(rel)
      continue
    }
    seen.add(entry.name)
    const expected = declared.get(entry.name)
    if (expected === undefined) {
      // The export always declares every payload entry it writes. An extra one means
      // the archive was modified, so import refuses it instead of writing it.
      undeclared.push(rel)
      continue
    }
    if (expected !== sha256(entry.data)) {
      mismatched.push(rel)
      continue
    }
    try {
      assertInside(target, join(target, 'payload', rel))
    } catch {
      traversal.push(rel)
      continue
    }
    payload.push({ rel, data: entry.data })
  }
  if (mismatched.length > 0) {
    throw new ScienceError(`science payload failed checksum verification: ${mismatched.join(', ')}`)
  }
  if (undeclared.length > 0) {
    throw new ScienceError(`science archive contains undeclared payload files: ${undeclared.join(', ')}`)
  }
  if (traversal.length > 0) {
    throw new ScienceError(`science payload path escapes the import target: ${traversal.join(', ')}`)
  }
  const missing = [...declared.keys()].filter((name) => !seen.has(name))
  if (missing.length > 0) {
    throw new ScienceError(`science archive is missing declared files: ${missing.map((name) => name.slice('payload/'.length)).join(', ')}`)
  }
  if (payload.length !== declared.size) {
    throw new ScienceError(`science archive declared ${declared.size} files but ${payload.length} passed verification`)
  }
  // The first mkdir belongs INSIDE the try: if it creates the directory and then
  // fails (quota, ACL, flaky volume), cleanup must still remove what it made.
  try {
    await io.mkdir(join(target, 'payload'))
    for (const entry of payload) {
      const destination = assertInside(target, join(target, 'payload', entry.rel))
      await io.mkdir(dirname(destination))
      await io.writeBytes(destination, entry.data)
    }
    await io.writeText(join(target, 'science-manifest.json'), `${JSON.stringify({ ...manifest, importedAt: new Date().toISOString(), readOnly: true }, null, 2)}\n`)
  } catch (error) {
    // A failure part-way through the write must not leave a half-imported project.
    // `target` is a real filesystem path, so cleanup does not depend on the io backend.
    await rm(target, { recursive: true, force: true }).catch(() => {})
    throw error
  }
  // "Read-only import" is an INTENT, not an enforced guarantee. chmod is best effort and
  // on Windows a 0o555 directory is still writable by the owner, so the returned
  // `readOnlyEnforced` reports what actually happened instead of asserting it.
  const { chmod } = await import('node:fs/promises')
  let readOnlyEnforced = false
  try {
    await chmod(target, 0o555)
    for (const entry of payload) {
      await chmod(join(target, 'payload', entry.rel), 0o444)
    }
    // Measure rather than assume: if we can still create a file, it is not enforced.
    const probe = join(target, 'payload', '.readonly-probe')
    try {
      await io.writeBytes(probe, Buffer.from('probe'))
      await rm(probe, { force: true })
      readOnlyEnforced = false
    } catch {
      readOnlyEnforced = true
    }
  } catch {
    readOnlyEnforced = false
  }
  return {
    path: relative(workspace, target),
    manifest,
    readOnly: true,
    readOnlyEnforced,
    readOnlyNote: readOnlyEnforced
      ? 'marker files were made read-only and the write probe failed'
      : 'read-only is advisory on this platform: the import directory is still writable',
    verifiedFiles: payload.length,
  }
}
