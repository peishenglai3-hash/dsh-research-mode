// Capability snapshot for W05-D1a-04.
// The number "how many tools do we have" is meaningless without the host
// version, the profile, the effective config, and the actual exposed tool set.
// This script records all four so a later claim can be checked against it.
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`)
  return i === -1 ? fallback : process.argv[i + 1]
}

const profileDir = arg('profile-dir')
const probeJson = arg('probe')
const outFile = arg('out', 'docs/w05/CAPABILITY-SNAPSHOT.json')
const dshVersion = arg('dsh-version', 'unknown')
const preset = arg('preset', 'unknown')
// The probe runs inside a host whose DSH_PROFILE may be inherited from the
// launching shell; trust the profile directory we were told to read instead.
const profileName = arg('profile-name', path.basename(profileDir))

if (!profileDir || !probeJson) {
  console.error('usage: node capability-snapshot.mjs --profile-dir <dir> --probe <tools.json> [--dsh-version v] [--preset id] [--out file]')
  process.exit(2)
}

const profilePkg = JSON.parse(fs.readFileSync(path.join(profileDir, 'package.json'), 'utf8'))
const probe = JSON.parse(fs.readFileSync(probeJson, 'utf8'))

const deps = Object.fromEntries(
  Object.entries(profilePkg.dependencies ?? {})
    .filter(([name]) => name.includes('research'))
    .sort(([a], [b]) => a.localeCompare(b)),
)

const patchPath = path.join(profileDir, 'cordis.patch.yml')
const patchDigest = fs.existsSync(patchPath)
  ? crypto.createHash('sha256').update(fs.readFileSync(patchPath)).digest('hex')
  : null

const researchTools = probe.researchTools ?? []

const snapshot = {
  schema: 'research/capability-snapshot/0',
  capturedAt: new Date().toISOString(),
  host: { dshVersion, profile: profileName, preset, probeReportedProfile: probe.profile ?? null },
  effectiveConfig: { bundles: profilePkg.dsh?.profile?.bundles ?? [], patchSha256: patchDigest },
  packages: deps,
  tools: {
    total: probe.totalTools ?? null,
    researchCount: researchTools.length,
    research: researchTools,
    note: 'Exposed set for one profile+preset. Source count, reference-config count and runtime count are different denominators and must not be summed or substituted.',
  },
}

fs.mkdirSync(path.dirname(outFile), { recursive: true })
fs.writeFileSync(outFile, JSON.stringify(snapshot, null, 2) + '\n')
console.log(`wrote ${outFile}`)
console.log(`  dsh=${dshVersion} profile=${snapshot.host.profile} preset=${preset}`)
console.log(`  research tools=${researchTools.length} / total=${snapshot.tools.total}`)
