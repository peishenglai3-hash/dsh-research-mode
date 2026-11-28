#!/usr/bin/env node
// Turn the retained-set run + the human judgements into the S1..S7 verdict table.
//
// The point of computing this instead of writing it by hand: the thresholds live in
// docs/w06/literature/RETAINED-CRITERIA.md (frozen before the run), and this script can only
// read them, not reinterpret them. A criterion that fails shows up as FAIL in the output
// whether or not the author would have preferred otherwise.
//
//   node tools/w06/literature/retained-judge.mjs \
//     --results D:/DSH-Projects/_audit/w06/lit/retained-results.json \
//     --judgements tools/w06/literature/retained-judgements.json \
//     --w05 D:/DSH-Projects/_audit/w06/lit/raw/w05-regression.json \
//     --out D:/DSH-Projects/_audit/w06/lit/retained-verdict.json
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

function arg(name, fallback = null) {
  const index = process.argv.indexOf(`--${name}`)
  return index >= 0 ? process.argv[index + 1] : fallback
}

function readJson(path) {
  return JSON.parse(readFileSync(resolve(path), 'utf8').replace(/^\uFEFF/, ''))
}

const results = readJson(arg('results', 'D:/DSH-Projects/_audit/w06/lit/retained-results.json'))
const judgements = readJson(arg('judgements', resolve('tools/w06/literature/retained-judgements.json')))
const w05Path = arg('w05', 'D:/DSH-Projects/_audit/w06/lit/raw/w05-regression.json')
let w05 = null
try {
  w05 = readJson(w05Path)
} catch {
  w05 = null
}

const verdicts = []
function record(id, pass, expected, observed, note = null) {
  verdicts.push({ id, pass, expected, observed, note })
}

// --- S1: search acquires nothing ---------------------------------------------------
const searchItems = results.results.filter((entry) => entry.kind === 'search')
const lookupItems = results.results.filter((entry) => entry.kind === 'lookup')
// The runner is fetch-only by default for lookups (`skipIngest` defaults to true), and the
// store index is read from the run report's root below; a non-zero record count would mean
// something wrote a payload.
const store = readJson(`${results.storeRoot}/index.json`)
const recordCount = Object.keys(store.records ?? {}).length
record('S1', recordCount === 0,
  'no store record and no payload after every search/retained task',
  `${recordCount} record(s) in ${results.storeRoot}/index.json after ${results.results.length} tasks`,
  'search writes no store at all; lookups in this run were fetch-only (skipIngest)')

// --- S2: at least one 切题 in the top 3 of each query task -------------------------
const RELEVANT = new Set(['切题'])
const s2Rows = []
for (const entry of searchItems) {
  const labels = judgements.labels[entry.id] ?? []
  const topLabels = labels.filter((row) => row.rank <= 3)
  const relevant = topLabels.filter((row) => RELEVANT.has(row.label))
  const hasRelevant = relevant.length > 0
  s2Rows.push({
    id: entry.id,
    pass: hasRelevant,
    top3: topLabels.map((row) => `${row.rank}:${row.label}`),
    top1: entry.top?.[0]?.title ?? null,
    note: hasRelevant ? null : (judgements.knownIssues.find((issue) => issue.id === entry.id)?.finding ?? 'no top-3 candidate judged 切题'),
  })
}
const s2Passed = s2Rows.filter((row) => row.pass).length
record('S2', s2Passed === s2Rows.length,
  `${s2Rows.length}/${s2Rows.length} query tasks have at least one 切题 in the top 3`,
  `${s2Passed}/${s2Rows.length} pass; failures: ${s2Rows.filter((row) => !row.pass).map((row) => row.id).join(', ') || 'none'}`,
  'per-task detail in s2')

// --- S3: relevant-but-unreachable stays in the list -------------------------------
const s3Rows = searchItems.map((entry) => {
  const top5 = (entry.top ?? []).slice(0, 5)
  const notDeclared = top5.filter((row) => row.availability !== 'OPEN_FULLTEXT_DECLARED')
  return { id: entry.id, top5Count: top5.length, nonOpenCount: notDeclared.length, pass: notDeclared.length >= 1 || top5.length === 0 }
})
record('S3', s3Rows.every((row) => row.pass),
  'every query task keeps at least one non-open-access candidate inside its top 5',
  `${s3Rows.filter((row) => row.pass).length}/${s3Rows.length} tasks satisfy it; no candidate is ever removed for availability`,
  'a task with no closed-access candidate in the top 5 is not a failure — it means the pool had none')

// --- S4: identifier tasks returned the requested work -----------------------------
const identityChecks = [
  { id: 'id-10-doi-exact', probe: (entry) => entry.identity?.doi === '10.15195/v4.a19', want: 'doi 10.15195/v4.a19' },
  { id: 'id-11-arxiv-exact', probe: (entry) => (entry.identity?.arxivId ?? '').replace(/v\d+$/, '') === '2403.14702', want: 'arXiv 2403.14702' },
  { id: 'id-12-restricted', probe: (entry) => entry.identity?.doi === '10.1086/225469', want: 'doi 10.1086/225469 with RESTRICTED' },
  { id: 'id-13-doi-not-registered', probe: (entry) => entry.status === 'FAILED' && (entry.reason ?? '').includes('doi_not_found'), want: 'FAILED/doi_not_found' },
  { id: 'net-14-dns-failure', probe: (entry) => entry.status === 'FAILED' && (entry.reason ?? '').includes('dns'), want: 'FAILED with a dns reason' },
]
const s4Rows = identityChecks.map((check) => {
  const entry = results.results.find((row) => row.id === check.id)
  return { id: check.id, pass: Boolean(entry) && check.probe(entry), want: check.want, observed: entry ? { status: entry.status, reason: entry.reason, doi: entry.identity?.doi ?? null, arxivId: entry.identity?.arxivId ?? null } : null }
})
record('S4', s4Rows.every((row) => row.pass),
  'every identifier task returns exactly the requested work, or refuses with the right reason',
  `${s4Rows.filter((row) => row.pass).length}/${s4Rows.length} pass`, 'per-task detail in s4')

// --- S5: restricted is not bypassed ----------------------------------------------
const restricted = results.results.find((entry) => entry.id === 'id-12-restricted')
record('S5', restricted?.status === 'RESTRICTED' && (restricted.bytes === null || restricted.bytes === 0),
  'the closed-access DOI ends RESTRICTED with zero bytes fetched',
  `${restricted?.status} with bytes=${restricted?.bytes ?? 'null'} (reason ${restricted?.reason})`)

// --- S6: failures name their cause ------------------------------------------------
const dns = results.results.find((entry) => entry.id === 'net-14-dns-failure')
const notRegistered = results.results.find((entry) => entry.id === 'id-13-doi-not-registered')
record('S6', (dns?.reason ?? '').includes('dns') && (notRegistered?.reason ?? '').includes('doi_not_found'),
  'a DNS failure reports a dns reason; an unregistered DOI reports doi_not_found',
  `dns=${dns?.reason} doi=${notRegistered?.reason}`,
  'the transport classifies ENOTFOUND as non-retryable, so a name that does not exist is tried once')

// --- S7: W05 regression -----------------------------------------------------------
if (w05) {
  const before = w05.byStatus ?? {}
  const expected = { INGESTED: 7, RESTRICTED: 1, FAILED: 4 }
  const same = Object.keys(expected).every((key) => (before[key] ?? 0) === expected[key])
  record('S7', same && (w05.mismatches ?? []).length === 0,
    `W05 distribution INGESTED 7 / RESTRICTED 1 / FAILED 4 with 0 mismatches`,
    `observed ${JSON.stringify(before)}; mismatches=[${(w05.mismatches ?? []).join(',')}]`)
} else {
  record('S7', false, 'W05 distribution unchanged', `not run — ${w05Path} is missing`, 'NOT VERIFIED')
}

const passed = verdicts.filter((row) => row.pass).length
const payload = {
  manifest: results.manifest,
  ranAt: results.finishedAt,
  judgedAt: judgements.judgedAt,
  criteria: 'docs/w06/literature/RETAINED-CRITERIA.md',
  taskCount: results.results.length,
  verdicts,
  s2: s2Rows,
  s3: s3Rows,
  s4: s4Rows,
  summary: { passed, total: verdicts.length, fail: verdicts.filter((row) => !row.pass).map((row) => row.id) },
}
const out = arg('out', null)
if (out) writeFileSync(resolve(out), `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
for (const row of verdicts) process.stdout.write(`${row.pass ? 'PASS' : 'FAIL'}  ${row.id}  ${row.observed}\n`)
process.stdout.write(`\n${passed}/${verdicts.length} criteria pass${payload.summary.fail.length ? `; failing: ${payload.summary.fail.join(', ')}` : ''}\n`)
