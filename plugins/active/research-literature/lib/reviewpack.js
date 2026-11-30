// Independent-review packs: what may leave this machine for someone else to check.
//
// The rule that makes this module necessary:
//
//   PUBLICLY ACCESSIBLE IS NOT LICENSED TO REDISTRIBUTE.
//
// An open-access article can be downloaded by anyone and still not be redistributable: the
// publisher's licence may forbid redistribution, or may allow only non-commercial sharing,
// or the file may be an author manuscript under a licence we cannot read from metadata.
// Treating "I could fetch it" as "I may pass it on" is the single most common way a research
// tool turns a private reading list into a distribution event.
//
// So there are exactly two pack modes, and the choice is evidence-driven:
//
//   portable        the work's own licence allows redistribution AND the caller recorded an
//                   explicit decision to redistribute. Contains the payload bytes plus the
//                   parse products (extracted text, anchors, verification evidence).
//   reference_only  everything a reviewer needs to find and judge the work *without* a copy:
//                   bibliographic record, identifiers, entry point, abstract, locator,
//                   verification verdict, restrictions. Never the payload.
//
// Additive by construction: the established `.science` export is left untouched byte for
// byte, and the pack manifest is written *beside* it (`<export>.review-pack.json`) plus a
// `review-pack/` directory. Nothing here re-writes, re-packs or re-signs a `.science` file.
import { createHash } from 'node:crypto'
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { assertInside, safeFilename } from './safety.js'

export const PACK_MODES = Object.freeze(['portable', 'reference_only'])

/**
 * Rights classes. Deliberately about what may be *redistributed*, not about what may be read.
 *
 * `redistributable_noncommercial` is a separate class because CC BY-NC is not the same
 * permission as CC BY, and collapsing them would make the stricter licence disappear exactly
 * when it matters.
 */
export const RIGHTS = Object.freeze({
  REDISTRIBUTABLE: 'redistributable',
  REDISTRIBUTABLE_NONCOMMERCIAL: 'redistributable_noncommercial',
  PERSONAL_USE: 'personal_use',
  PROHIBITED: 'prohibited',
  UNKNOWN: 'unknown',
})


/**
 * Map a licence string to a rights class.
 *
 * Only licences we can recognise get a permissive class. "publisher-specific-oa",
 * "other-oa", an empty string and a bare `null` all fall to UNKNOWN — and UNKNOWN forbids a
 * portable pack. Refusing to guess is the whole design.
 */
export function rightsFromLicense(license) {
  const raw = typeof license === 'string' ? license.trim() : ''
  if (raw === '') return { rights: RIGHTS.UNKNOWN, license: null, reason: 'no licence recorded in the metadata' }
  // Two spellings are in the wild: a Creative Commons URL and a short code like
  // "cc-by-nc-4.0". Both fold to the same path form ("by-nc-4.0") before classification, so
  // the two spellings cannot end up in different rights classes.
  const path = raw
    .replace(/^https?:\/\/(www\.)?creativecommons\.org\/(licenses|publicdomain)\//i, '')
    .replace(/\/+$/, '')
    .replace(/\//g, '-')
    .replace(/^cc-/, '')
    .toLowerCase()
  if (path === 'zero-1.0' || path === 'cc0' || /^cc0-/.test(path)) {
    return { rights: RIGHTS.REDISTRIBUTABLE, license: raw, reason: 'CC0 public-domain dedication' }
  }
  if (/^by-nc(?:-sa|-nd)?(?:-[\d.]+)?$/.test(path)) {
    return { rights: RIGHTS.REDISTRIBUTABLE_NONCOMMERCIAL, license: raw, reason: 'Creative Commons non-commercial licence: sharable, but not commercially' }
  }
  if (/^by(?:-sa|-nd)?(?:-[\d.]+)?$/.test(path)) {
    return { rights: RIGHTS.REDISTRIBUTABLE, license: raw, reason: 'Creative Commons licence that permits redistribution' }
  }
  if (/publisher-?specific|other-?oa|elsevier|springer|wiley|sage|taylor/i.test(raw)) {
    return { rights: RIGHTS.PERSONAL_USE, license: raw, reason: 'publisher-specific terms: readable, not redistributable by default' }
  }
  return { rights: RIGHTS.UNKNOWN, license: raw, reason: `licence "${raw.slice(0, 60)}" is not one this module can classify as permitting redistribution` }
}

/**
 * Choose the pack mode, and explain the choice in the terms a reviewer would ask about.
 *
 * `explicitRedistributionConsent` is not a permission check — it is a record that a person
 * made a decision. Both are required for a portable pack; neither alone is enough.
 */
export function decidePackMode({ record = {}, explicitRedistributionConsent = false, authorSupplied = false } = {}) {
  // Where a licence may live in a record, in order of authority. Until W07 only the first two
  // were read, and the pipeline dropped the licence before writing the record, so every stored
  // record looked licence-free and portable mode was unreachable in practice — a mode that
  // exists, is tested, and can never run. The order is recorded, not just the value, so a
  // reader can see which field authorised redistribution.
  const candidates = [
    ['record.license', record?.license],
    ['record.download.license', record?.download?.license],
    ['record.identity.license', record?.identity?.license],
    ['record.metadata.license', record?.metadata?.license],
    ['record.candidate.license', record?.candidate?.license],
  ]
  const found = candidates.find(([, value]) => typeof value === 'string' && value.trim() !== '') ?? null
  const license = found ? found[1] : null
  const classified = rightsFromLicense(license)
  const blockers = []
  if (classified.rights === RIGHTS.UNKNOWN) blockers.push(`rights unknown: ${classified.reason}`)
  if (classified.rights === RIGHTS.PERSONAL_USE) blockers.push(`rights are personal-use only: ${classified.reason}`)
  if (classified.rights === RIGHTS.PROHIBITED) blockers.push('rights prohibit redistribution')
  if (!explicitRedistributionConsent) blockers.push('no explicit redistribution decision was recorded; accessibility is not permission')
  if (authorSupplied) blockers.push('a locally supplied file has no verifiable licence, so its rights are unknown')
  const mode = blockers.length === 0 ? 'portable' : 'reference_only'
  return {
    mode,
    rights: classified.rights,
    license: classified.license,
    licenseField: found ? found[0] : null,
    reasons: blockers.length ? blockers : [`${classified.reason}; redistribution explicitly authorised`],
    // The distinction stated in the returned object so no caller can lose it.
    note: mode === 'reference_only'
      ? 'reference-only pack: bibliographic record, identifiers, entry point, abstract, locators and restrictions. No payload bytes.'
      : 'portable pack: payload bytes and parse products included, under a licence that permits redistribution.',
  }
}

/** Everything a reviewer needs that is not the file itself. */
export function referenceEntryFor(record) {
  const identity = record?.identity ?? {}
  const verification = record?.verification ?? null
  const download = record?.download ?? null
  return {
    recordId: record?.recordId ?? null,
    title: identity.title ?? null,
    authors: identity.authors ?? [],
    year: identity.year ?? null,
    venue: identity.venue ?? null,
    versionType: identity.versionType ?? null,
    identifiers: {
      doi: identity.doi ?? null,
      arxivId: identity.arxivId ?? null,
      osfId: identity.osfId ?? null,
      stableId: identity.stableId ?? null,
      workId: record?.identityKinds?.workId ?? null,
      versionId: record?.identityKinds?.versionId ?? null,
    },
    contentHash: record?.identityKinds?.contentSha256 ?? record?.payload?.sha256 ?? null,
    knowledgeStatus: record?.identityKinds?.knowledgeStatus ?? 'unknown',
    // Where a reviewer goes to look for themselves. A URL is not a licence.
    entryPoint: download?.url ?? identity.landingUrl ?? null,
    retrievedAt: download?.fetchedAt ?? record?.committedAt ?? null,
    bytes: record?.payload?.bytes ?? null,
    format: record?.payload?.extension ?? null,
    abstract: identity.abstract ?? null,
    // Locators: page ORDER and any human-confirmed printed page, kept separate.
    locators: record?.locators ?? null,
    verification: verification
      ? {
          status: verification.status ?? null,
          identityVerdict: verification.identityLocator?.verdict ?? null,
          strongEvidence: verification.identityLocator?.strong ?? [],
          weakEvidence: verification.identityLocator?.weak ?? [],
          reviewRequired: verification.reviewRequired ?? false,
        }
      : null,
    restrictions: {
      redistribution: 'not granted: this is a reference-only entry',
      payloadIncluded: false,
      note: 'the file stays in the local store; only its description travels',
    },
  }
}

function sha256Of(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

/**
 * Build the pack manifest. Pure: no writes, so a caller can inspect a pack before creating it.
 *
 * `scienceExport` describes the existing export this pack accompanies. It is recorded, and
 * its hash recorded, so a reviewer can tell whether the pack was built against the same
 * export they received — but nothing about the export is modified.
 */
export function buildPackManifest({ records = [], mode, scienceExport = null, decision = null, note = null }) {
  if (!PACK_MODES.includes(mode)) throw new Error(`unknown pack mode ${mode}`)
  if (mode === 'portable' && !decision) throw new Error('a portable pack requires the rights decision that authorised it')
  const entries = mode === 'reference_only'
    ? records.map(referenceEntryFor)
    : records.map((record) => ({
        ...referenceEntryFor(record),
        restrictions: { redistribution: 'granted by licence', payloadIncluded: true, note: decision?.reasons?.join('; ') ?? null },
        payload: {
          // A relative path inside the pack, never the store's absolute path: a pack is
          // meant to be opened somewhere else.
          path: `payloads/${record.recordId}.${record.payload?.extension ?? 'bin'}`,
          sha256: record.payload?.sha256 ?? null,
          bytes: record.payload?.bytes ?? null,
        },
      }))
  return {
    format: 'dsh-research-review-pack',
    version: 1,
    mode,
    createdAt: new Date().toISOString(),
    // What this pack is an accompaniment to — never a replacement for it.
    companion: scienceExport
      ? {
          path: scienceExport.path ?? null,
          sha256: scienceExport.sha256 ?? null,
          bytes: scienceExport.bytes ?? null,
          note: 'the .science export is unchanged by this pack; this manifest is an additive sidecar',
        }
      : null,
    rightsDecision: decision,
    note,
    entryCount: entries.length,
    entries,
    // Stated in the artifact itself, so a recipient does not need the code to know the rules.
    rules: [
      'publicly accessible is not licensed to redistribute',
      'a reference-only entry carries no payload bytes',
      'a portable entry is included only when the licence permits redistribution and a named decision says so',
      'this manifest does not alter, re-pack or re-sign any .science export',
    ],
  }
}

/**
 * Write a pack. Returns every path it created, so a caller can report them honestly.
 *
 * Refuses to write payloads for a reference-only pack even if asked: the mode is the decision.
 */
export async function writePack({ root, manifest, records = [], payloads = new Map() }) {
  const base = join(root, 'review-pack')
  const containment = await assertInside(root, base)
  if (!containment.ok) throw new Error(`review pack path escapes the store root: ${JSON.stringify(containment.violations)}`)
  await mkdir(base, { recursive: true })
  const written = []
  const payloadDir = join(base, 'payloads')
  if (manifest.mode === 'portable') {
    await mkdir(payloadDir, { recursive: true })
    for (const record of records) {
      const buffer = payloads.get(record.recordId)
      if (!buffer) continue
      const name = safeFilename(`${record.recordId}.${record.payload?.extension ?? 'bin'}`)
      const path = join(payloadDir, name)
      await writeFile(path, buffer)
      written.push({ path, sha256: sha256Of(buffer), bytes: buffer.length })
    }
  } else {
    // A reference-only manifest promises "no payload bytes". If a previous portable write left
    // files in this directory, that promise is false on disk even though the manifest is
    // correct — found on 2026-11-30 by writing a portable pack and then a reference-only pack
    // for a different record into the same store root: the second pack's directory still held
    // 873,729 bytes of the first one's PDF. The manifest is the authority, so the bytes go.
    const removed = await removePayloadDir(payloadDir)
    if (removed.removed) written.push({ path: payloadDir, removed: removed.files.length, note: 'stale payloads from an earlier portable write were removed so the reference-only promise holds on disk' })
  }
  const manifestPath = join(base, 'manifest.json')
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  written.push({ path: manifestPath, sha256: sha256Of(await readFile(manifestPath)) })
  return { base, manifestPath, written, mode: manifest.mode }
}

/** Remove a pack's payload directory, reporting what was there. Best effort, never silent. */
async function removePayloadDir(payloadDir) {
  let names = []
  try {
    names = await readdir(payloadDir)
  } catch {
    return { removed: false, files: [] }
  }
  const files = []
  for (const name of names) {
    try {
      const target = join(payloadDir, name)
      const info = await stat(target)
      if (info.isFile()) { await rm(target, { force: true }); files.push({ name, bytes: info.size }) }
    } catch { /* a file that will not delete is reported by the manifest check, not hidden */ }
  }
  try { await rm(payloadDir, { recursive: true, force: true }) } catch { /* same */ }
  return { removed: names.length > 0, files }
}

/**
 * Write the sidecar next to an existing `.science` export.
 *
 * The export's bytes are hashed before and after; if they disagree the function throws,
 * because a "sidecar" that touched its companion is not a sidecar.
 */
export async function attachSidecar(sciencePath, manifest) {
  const before = await readFile(sciencePath)
  const beforeHash = sha256Of(before)
  const sidecarPath = `${sciencePath}.review-pack.json`
  const payload = {
    ...manifest,
    companion: {
      path: sciencePath,
      sha256: beforeHash,
      bytes: before.length,
      detectedBy: 'attachSidecar',
      note: 'the .science export is unchanged by this pack; this manifest is an additive sidecar',
    },
  }
  await writeFile(sidecarPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
  const after = await readFile(sciencePath)
  const afterHash = sha256Of(after)
  if (afterHash !== beforeHash) {
    throw new Error(`the .science export changed while writing its sidecar: ${beforeHash} → ${afterHash}`)
  }
  return { sidecarPath, scienceSha256: afterHash, scienceBytes: after.length, unchanged: true }
}

/** The export's own digest, for a manifest that has to be built before the sidecar write. */
export async function describeScienceExport(path) {
  const buffer = await readFile(path)
  return { path, sha256: sha256Of(buffer), bytes: buffer.length, dir: dirname(path) }
}
