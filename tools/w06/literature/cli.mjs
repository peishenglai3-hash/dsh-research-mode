#!/usr/bin/env node
// research-literature CLI, V2. The same core modules the Host plugin registers, reachable
// with no mounting, no profile install and no build step.
//
//   node tools/w06/literature/cli.mjs search "中国城乡数字鸿沟 教育" --out result.json
//   node tools/w06/literature/cli.mjs rank --from result.json --query "…" --out reranked.json
//   node tools/w06/literature/cli.mjs verify --doi 10.15195/v4.a19
//   node tools/w06/literature/cli.mjs ingest --doi 10.1371/journal.pone.0273334 --root D:\tmp\lit
//   node tools/w06/literature/cli.mjs status --root D:\tmp\lit
//   node tools/w06/literature/cli.mjs anchors --file payload.pdf --quote "a sentence"
//   node tools/w06/literature/cli.mjs audit-url "http://127.0.0.1/x.pdf"
//   node tools/w06/literature/cli.mjs pack --root D:\tmp\lit --record <id> [--portable --consent]
//   node tools/w06/literature/cli.mjs retained --manifest tools/w06/literature/retained-set.json --out report.json
//
// Two things this CLI is deliberate about:
//
//   1. `search` never downloads. It returns candidates, scores and availability, writes its
//      structured output only where `--out` says, and touches no store. Discovery and
//      acquisition are separate commands because they are separate decisions.
//   2. `search` writes UTF-8 without a BOM, so `--out` is machine-readable on Windows
//      PowerShell, where `>` would produce UTF-16 and a `--json` redirect would add a BOM.
//
// Exit codes: 0 = the requested thing happened; 1 = it did not (RESTRICTED / FAILED are
// reported honestly and are not exceptions); 2 = usage error.
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { discover, defaultDeps, runManifest, runOne } from '../../../plugins/active/research-literature/lib/pipeline.js'
import { openStore, readRecord, storeStatus } from '../../../plugins/active/research-literature/lib/store.js'
import { verifyMetadata } from '../../../plugins/active/research-literature/lib/verify.js'
import { parseQuery, rankForQuery, explainEntry } from '../../../plugins/active/research-literature/lib/relevance.js'
import { pickBest } from '../../../plugins/active/research-literature/lib/sources.js'
import { confirmAnchor, locateQuote, pagination } from '../../../plugins/active/research-literature/lib/anchors.js'
import { scanForInjection, screenUrl } from '../../../plugins/active/research-literature/lib/safety.js'
import { attachSidecar, buildPackManifest, decidePackMode, describeScienceExport, writePack } from '../../../plugins/active/research-literature/lib/reviewpack.js'

const here = dirname(fileURLToPath(import.meta.url))
const USAGE = `research-literature V2 — discover / rank / verify / ingest / anchor / pack

Usage: node tools/w06/literature/cli.mjs <command> [options]

Discovery (never downloads)
  search <query>        Candidates across OpenAlex, arXiv, Crossref, SocArXiv, ranked by
                        RELEVANCE. Availability is reported per candidate and never scored.
  rank --from <json>    Re-rank an existing search result offline (same candidate pool,
                        deterministic — used by the retained evaluation set).

Acquisition
  verify                Identity checks only; downloads nothing.
  fetch                 Resolve, download and validate an openly published full text.
  ingest                The whole loop, committed to .research/literature.
  status               Store report.

Inspection
  anchors --file <path> [--quote <text>] [--confirm <label> --by <name>]
                        Page order vs printed page; quote location; refusals.
  audit-url <url>       Screen one URL against the fetch policy and print the verdict.
  scan --file <path>    Scan a local file's text for instruction-shaped content.

Review packs
  pack --root <dir> --record <id> [--portable --consent "<why>"] [--science <path>]
  retained --manifest <json> --out <json>

Lookup options (exactly one, or a free-text query)
  <query> | --doi | --arxiv | --osf | --url | --pdf-url

Options
  --root <dir>        Store root (default <cwd>/.research/literature)
  --limit <n>         Candidates per channel, 1-25 (default 8)
  --top <n>           How many ranked candidates to print (default 10)
  --sort <mode>       relevance (default) | availability  — choosing availability is an
                      explicit request for "what can I actually fetch", not a relevance order
  --out <file>        Write structured UTF-8 JSON here (no BOM)
  --json              Print structured JSON on stdout
  --mailto <email>    Contact for the OpenAlex polite pool
  --quiet / -h
`

class UsageError extends Error {}

const TAKES_VALUE = new Set(['--doi', '--arxiv', '--osf', '--url', '--pdf-url', '--local-file', '--title', '--root', '--mailto', '--limit', '--top', '--sort', '--out', '--manifest', '--from', '--query', '--record', '--file', '--quote', '--by', '--confirm', '--science', '--consent'])

function parseArgs(argv) {
  const options = { json: false, quiet: false, positional: [] }
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (token === '-h' || token === '--help') { options.help = true; continue }
    if (token === '--json') { options.json = true; continue }
    if (token === '--quiet') { options.quiet = true; continue }
    if (token === '--portable') { options.portable = true; continue }
    if (TAKES_VALUE.has(token)) {
      const value = argv[index + 1]
      if (value === undefined || value.startsWith('--')) throw new UsageError(`${token} requires a value`)
      options[token.slice(2)] = value
      index += 1
      continue
    }
    if (token.startsWith('--')) throw new UsageError(`unknown option ${token}`)
    options.positional.push(token)
  }
  return options
}

function lookupFrom(options) {
  if (options['pdf-url']) return { pdfUrl: options['pdf-url'] }
  // T4: a file the caller already has. Absolute path, validated like any fetched file.
  if (options['local-file']) return { localFile: resolve(options['local-file']), title: options.title ?? null, doi: options.doi ?? null }
  if (options.doi) return { doi: options.doi }
  if (options.arxiv) return { arxivId: options.arxiv }
  if (options.osf) return { osfId: options.osf }
  if (options.url) return { url: options.url }
  if (options['pdf-url']) return { pdfUrl: options['pdf-url'] }
  const query = options.positional.join(' ').trim()
  if (query === '') throw new UsageError('one of <query>, --doi, --arxiv, --osf, --url or --pdf-url is required')
  return { query }
}

function storeRoot(options) {
  return resolve(options.root ?? join(process.cwd(), '.research', 'literature'))
}

/** UTF-8, no BOM. Windows PowerShell's `>` and Out-File produce UTF-16/BOM, which breaks JSON. */
async function writeJson(path, value) {
  const target = resolve(path)
  await mkdir(dirname(target), { recursive: true })
  await writeFile(target, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  return target
}

function readJson(path) {
  return readFile(resolve(path), 'utf8').then((text) => JSON.parse(text.replace(/^\uFEFF/, '')))
}

function emit(value, options, human) {
  if (options.json) process.stdout.write(`${JSON.stringify(value, null, 2)}\n`)
  else if (human) process.stdout.write(human)
}

/** Shared by `search` and `rank`: one shape of structured output. */
function shapeSearch({ lookup, discovery, ranking, limit }) {
  return {
    command: 'search',
    lookup,
    originalQuery: lookup.query ?? null,
    error: discovery.error ?? null,
    channels: discovery.channels,
    steps: discovery.steps,
    totalCandidates: discovery.candidates.length,
    ranking: {
      sort: ranking.sort,
      measurable: ranking.measurable,
      notMeasurable: ranking.notMeasurable,
      used: ranking.rankingUsed,
      ignored: ranking.rankingIgnored,
      weights: { topic: 0.55, object: 0.2, method: 0.1, sourceType: 0.1, time: 0.05 },
    },
    ranked: ranking.ranked.map((entry) => ({
      rank: entry.rank,
      relevance: entry.relevance,
      relevanceParts: entry.dimensions,
      reasons: entry.reasons,
      availability: entry.availability,
      comparability: entry.comparability,
      candidate: {
        title: entry.candidate.title,
        authors: entry.candidate.authors,
        year: entry.candidate.year,
        venue: entry.candidate.venue,
        doi: entry.candidate.doi,
        arxivId: entry.candidate.arxivId,
        osfId: entry.candidate.osfId,
        pdfUrl: entry.candidate.pdfUrl,
        landingUrl: entry.candidate.landingUrl,
        versionType: entry.candidate.versionType,
        channels: entry.candidate.channels,
        type: entry.candidate.type,
        license: entry.candidate.license,
      },
    })),
    notComparable: ranking.notComparable.map((entry) => ({
      relevance: null,
      reason: entry.comparabilityReason,
      availability: entry.availability,
      candidate: { title: entry.candidate.title, year: entry.candidate.year, doi: entry.candidate.doi, pdfUrl: entry.candidate.pdfUrl },
    })),
    note: 'Metadata only. `search` downloads nothing and writes no store record. A declared pdfUrl is a claim by the metadata source, not a verified file. Availability is reported, never scored.',
    printedLimit: limit,
    // The full candidate pool, so `rank --from` can re-order exactly this set and a reviewer
    // can re-derive any number in this file without re-running the network.
    candidates: discovery.candidates,
  }
}

function humanSearch(payload, top) {
  const lines = []
  lines.push(`query: ${payload.originalQuery ?? JSON.stringify(payload.lookup)}`)
  for (const channel of payload.channels ?? []) {
    lines.push(`  ${String(channel.channel).padEnd(10)} ok=${channel.ok} count=${channel.count ?? 0} ${channel.elapsedMs}ms${channel.error ? ` error=${channel.error.kind}` : ''}`)
  }
  lines.push('')
  lines.push(`ranked by relevance (availability shown, not scored): ${payload.ranking.measurable} measurable, ${payload.ranking.notMeasurable} not comparable`)
  lines.push('')
  for (const entry of payload.ranked.slice(0, top)) {
    const parts = Object.entries(entry.relevanceParts ?? {})
      .filter(([, value]) => value && value.score !== null && value.score !== undefined)
      .map(([name, value]) => `${name} ${Number(value.score).toFixed(2)}`)
      .join(' · ')
    lines.push(`${String(entry.rank).padStart(2)}. rel=${entry.relevance.toFixed(3)}  [${parts}]`)
    lines.push(`    ${String(entry.candidate.title ?? '').slice(0, 100)}`)
    lines.push(`    ${entry.candidate.year ?? '----'} · ${String(entry.candidate.venue ?? 'unknown venue').slice(0, 50)} · ${entry.candidate.doi ?? entry.candidate.arxivId ?? entry.candidate.osfId ?? 'no id'}`)
    lines.push(`    availability: ${entry.availability.label}${entry.availability.pdfDeclared ? '' : '  (no declared open file)'}`)
  }
  if (payload.notComparable.length) {
    lines.push('')
    lines.push(`not lexically comparable (kept, not demoted to irrelevant): ${payload.notComparable.length}`)
    for (const entry of payload.notComparable.slice(0, 5)) lines.push(`   · ${String(entry.candidate.title ?? '').slice(0, 90)}`)
  }
  if (payload.error) lines.push(`\nerror: ${payload.error.reason} — ${payload.error.detail}`)
  return lines.join('\n')
}

async function commandSearch(options) {
  const lookup = lookupFrom(options)
  const limit = Number(options.limit ?? 8)
  const top = Number(options.top ?? 10)
  const discovery = await discover(lookup, defaultDeps(), { mailto: options.mailto, limit })
  const ranking = discovery.ranking ?? rankForQuery(discovery.candidates, parseQuery(lookup.query ?? ''))
  const payload = shapeSearch({ lookup, discovery, ranking, limit })
  if (options.out) payload.out = await writeJson(options.out, payload)
  emit(payload, options, humanSearch(payload, top))
  return payload.error ? 1 : 0
}

async function commandRank(options) {
  if (!options.from) throw new UsageError('rank requires --from <search result json>')
  const saved = await readJson(options.from)
  const query = options.query ?? saved.originalQuery ?? saved.lookup?.query
  if (!query) throw new UsageError('rank needs --query (the saved file has no originalQuery)')
  const candidates = saved.candidates ?? saved.rawCandidates ?? []
  if (!Array.isArray(candidates) || candidates.length === 0) throw new UsageError(`${options.from} has no candidates array`)
  const ranking = rankForQuery(candidates, parseQuery(query), { sort: options.sort ?? 'relevance' })
  const payload = shapeSearch({ lookup: { query }, discovery: { candidates, channels: saved.channels ?? [], steps: [], error: null }, ranking, limit: options.limit ? Number(options.limit) : null })
  payload.command = 'rank'
  payload.rankedFrom = resolve(options.from)
  if (options.out) payload.out = await writeJson(options.out, payload)
  emit(payload, options, humanSearch(payload, Number(options.top ?? 10)))
  return 0
}

async function commandVerify(options) {
  const lookup = lookupFrom(options)
  const deps = defaultDeps()
  const discovery = await discover(lookup, deps, { mailto: options.mailto, limit: Number(options.limit ?? 8) })
  if (discovery.error) {
    emit({ lookup, status: 'FAILED', error: discovery.error, channels: discovery.channels }, options, `status: FAILED\nerror: ${discovery.error.reason} — ${discovery.error.detail}\n`)
    return 1
  }
  const candidate = pickBest(discovery.candidates, { query: lookup.query })
  const verification = await verifyMetadata(candidate, deps)
  const payload = { lookup, status: verification.status, knowledgeStatus: verification.knowledgeStatus, identity: verification.identity, checks: verification.checks, warnings: verification.warnings, reasons: verification.reasons, pickedBy: candidate.__pickedBy ?? null }
  const human = [`status: ${verification.status}`, `pickedBy: ${payload.pickedBy ?? 'n/a'}`, ...verification.checks.map((check) => `  ${check.ok ? 'PASS' : 'FAIL'}  ${check.id}: ${check.detail}`), verification.warnings.length ? `  warnings: ${verification.warnings.join(', ')}` : '', 'note: a verified identity is not a full text.'].filter(Boolean).join('\n')
  emit(payload, options, human)
  return verification.status === 'METADATA_VERIFIED' ? 0 : 1
}

async function commandRunOne(command, options) {
  const lookup = lookupFrom(options)
  const result = await runOne(lookup, {
    storeRoot: command === 'ingest' ? storeRoot(options) : null,
    skipIngest: command === 'fetch',
    mailto: options.mailto,
    limit: Number(options.limit ?? 8),
  })
  const payload = { command, ...result }
  if (options.out) payload.out = await writeJson(options.out, payload)
  if (options.json) {
    emit(payload, options)
  } else {
    const lines = ['', `status: ${result.status}`, `pickedBy: ${result.pickedBy ?? 'n/a'}`]
    if (result.candidate) lines.push(`relevance: ${result.candidate.relevance ?? 'not measurable'}  availability: ${result.candidate.availability?.label ?? 'unknown'}`)
    if (result.identity) lines.push(`title: ${String(result.identity.title ?? '').slice(0, 100)}`, `doi: ${result.identity.doi ?? '(none)'}`, `knowledge: ${result.identity.knowledgeStatus ?? 'unknown'}`)
    if (result.download?.succeeded) lines.push(`downloaded: ${result.download.bytes} bytes sha256=${result.download.sha256}`)
    if (result.verification) lines.push(`file: ${result.verification.status} · ${result.verification.format} · locator=${result.verification.identityLocator?.verdict ?? 'n/a'}${result.verification.reviewRequired ? ' · REVIEW REQUIRED' : ''}`, `content safety: injection=${result.verification.contentSafety?.detected ?? false}`)
    if (result.reason) lines.push(`reason: ${result.reason}${result.detail ? ` — ${result.detail}` : ''}`)
    lines.push(`elapsed: ${result.elapsedMs}ms`)
    process.stdout.write(`${lines.join('\n')}\n`)
  }
  return result.status === 'INGESTED' || result.status === 'FILE_VERIFIED' ? 0 : 1
}

async function commandStatus(options) {
  const root = storeRoot(options)
  const store = await openStore(root)
  if (options.record) {
    const record = await readRecord(store, options.record)
    emit(record, options, record ? `${JSON.stringify(record, null, 2)}\n` : `record ${options.record} not found in ${root}\n`)
    return record ? 0 : 1
  }
  const status = await storeStatus(store)
  emit(status, options, [
    `store: ${status.root}`,
    `records: ${status.recordCount}`,
    `orphans: ${status.orphanCount}`,
    `payload bytes: ${status.payloadBytes}`,
    `by status: ${JSON.stringify(status.byStatus)}`,
    '',
    ...status.records.map((record) => `  ${record.recordId}  ${String(record.status).padEnd(16)} ${record.bytes ?? '-'}B  ${record.doi ?? record.title}`),
    ...status.orphans.map((orphan) => `  ${orphan.recordId}  ORPHAN_PAYLOAD`),
  ].join('\n'))
  return 0
}

async function commandAnchors(options) {
  if (!options.file) throw new UsageError('anchors requires --file <path>')
  const buffer = await readFile(resolve(options.file))
  const pages = pagination(buffer)
  const payload = { file: resolve(options.file), pagination: pages, quote: null, confirmation: null }
  if (options.quote) payload.quote = locateQuote(buffer, options.quote)
  if (options.confirm) payload.confirmation = confirmAnchor({ printedLabel: options.confirm, confirmedBy: options.by ?? null })
  emit(payload, options, [
    `file: ${payload.file}`,
    `kind: ${pages.kind}  pages: ${pages.pageCount ?? 'n/a'}  (${pages.pageCountBasis})`,
    `page order available: ${pages.pageOrderAvailable}  printed labels available: ${pages.printedLabelsAvailable}`,
    `reliable: ${pages.reliable}${pages.reason ? `  reason: ${pages.reason}` : ''}`,
    `boundaries: ${pages.boundaries.join(', ')}`,
    payload.quote ? `quote: ${payload.quote.found ? `found in page-order ${payload.quote.pageOrder} (printed page: not derivable)` : `NOT FOUND — ${payload.quote.reason}`}` : '',
  ].filter(Boolean).join('\n'))
  return 0
}

async function commandAuditUrl(options) {
  const url = options.positional.join(' ').trim()
  if (url === '') throw new UsageError('audit-url requires a URL')
  const verdict = screenUrl(url)
  emit(verdict, options, `url: ${url}\nallowed: ${verdict.ok}\n${verdict.violations.map((entry) => `  REFUSED ${entry.code}: ${entry.detail}`).join('\n')}`)
  return verdict.ok ? 0 : 1
}

async function commandScan(options) {
  if (!options.file) throw new UsageError('scan requires --file <path>')
  const text = await readFile(resolve(options.file), 'utf8')
  const report = scanForInjection(text)
  emit(report, options, `detected: ${report.detected}\ninvisible characters: ${report.invisibleCharacters}\n${report.hits.map((hit) => `  ${hit.id} @${hit.offset}: ${hit.excerpt}`).join('\n')}${report.note ? `\nnote: ${report.note}` : ''}`)
  return report.detected ? 1 : 0
}

async function commandPack(options) {
  if (!options.record) throw new UsageError('pack requires --record <id>')
  const root = storeRoot(options)
  const store = await openStore(root)
  const record = await readRecord(store, options.record)
  if (!record) throw new UsageError(`record ${options.record} not found in ${root}`)
  const decision = decidePackMode({ record, explicitRedistributionConsent: Boolean(options.consent) })
  const mode = options.portable && decision.mode === 'portable' ? 'portable' : 'reference_only'
  const science = options.science ? await describeScienceExport(resolve(options.science)) : null
  const manifest = buildPackManifest({ records: [record], mode, decision, scienceExport: science, note: options.consent ?? null })
  const payloads = new Map()
  if (mode === 'portable') {
    const { readFile: readPayload } = await import('node:fs/promises')
    payloads.set(record.recordId, await readPayload(record.payload.path))
  }
  const written = await writePack({ root, manifest, records: [record], payloads })
  const sidecar = science ? await attachSidecar(science.path, manifest) : null
  const payload = { mode, decision, manifestWritten: written.manifestPath, written: written.written, sidecar, science }
  emit(payload, options, [`mode: ${mode}`, `why: ${decision.reasons.join('; ')}`, `manifest: ${written.manifestPath}`, ...written.written.map((entry) => `  wrote ${entry.path}`), sidecar ? `sidecar: ${sidecar.sidecarPath} (science unchanged: ${sidecar.unchanged})` : ''].filter(Boolean).join('\n'))
  return 0
}

async function commandRetained(options) {
  if (!options.manifest) throw new UsageError('retained requires --manifest <json>')
  const manifestPath = resolve(options.manifest)
  const manifest = await readJson(manifestPath)
  const root = storeRoot(options)
  await mkdir(root, { recursive: true })
  const results = []
  const startedAt = new Date().toISOString()
  for (const item of manifest.items ?? []) {
    const lookup = {}
    for (const key of ['query', 'doi', 'arxivId', 'osfId', 'url', 'pdfUrl', 'title']) if (item[key] !== undefined) lookup[key] = item[key]
    const kind = item.kind ?? (lookup.query ? 'search' : 'lookup')
    if (kind === 'search') {
      const discovery = await discover(lookup, defaultDeps(), { mailto: options.mailto, limit: Number(options.limit ?? 8) })
      const ranking = discovery.ranking ?? rankForQuery(discovery.candidates, parseQuery(lookup.query ?? ''))
      results.push({
        id: item.id,
        kind,
        category: item.category ?? null,
        lookup,
        error: discovery.error ?? null,
        measurable: ranking.measurable,
        notMeasurable: ranking.notMeasurable,
        top: ranking.ranked.slice(0, 3).map((entry) => ({ rank: entry.rank, relevance: entry.relevance, title: entry.candidate.title, availability: entry.availability.label, doi: entry.candidate.doi, dimensions: Object.fromEntries(Object.entries(entry.dimensions).map(([name, value]) => [name, value?.score ?? null])) })),
        totalCandidates: discovery.candidates.length,
      })
    } else {
      const result = await runOne(lookup, { storeRoot: item.noStore ? null : root, skipIngest: item.skipIngest ?? true, mailto: options.mailto, limit: Number(options.limit ?? 8) })
      results.push({
        id: item.id,
        kind,
        category: item.category ?? null,
        lookup,
        expect: item.expect ?? null,
        status: result.status,
        reason: result.reason ?? null,
        detail: result.detail ?? null,
        identity: result.identity ? { title: result.identity.title, year: result.identity.year, doi: result.identity.doi, arxivId: result.identity.arxivId, osfId: result.identity.osfId, knowledgeStatus: result.identity.knowledgeStatus } : null,
        pickedBy: result.pickedBy ?? null,
        relevance: result.candidate?.relevance ?? null,
        availability: result.candidate?.availability?.label ?? null,
        bytes: result.download?.bytes ?? null,
        sha256: result.download?.sha256 ?? null,
        verification: result.verification ? { status: result.verification.status, reviewRequired: result.verification.reviewRequired ?? false, injection: result.verification.contentSafety?.detected ?? false } : null,
      })
    }
  }
  const report = {
    manifest: manifest.name ?? null,
    manifestPath,
    criteria: manifest.criteria ?? null,
    startedAt,
    finishedAt: new Date().toISOString(),
    storeRoot: root,
    results,
  }
  if (options.out) report.out = await writeJson(options.out, report)
  for (const entry of results) {
    process.stdout.write(`${String(entry.id).padEnd(28)} ${String(entry.kind).padEnd(7)} ${String(entry.status ?? `top=${entry.top?.[0]?.relevance ?? 'n/a'}`).padEnd(20)} ${String(entry.top?.[0]?.title ?? entry.identity?.title ?? '').slice(0, 55)}\n`)
  }
  return 0
}

async function main(argv) {
  const [command, ...rest] = argv
  if (!command || command === '-h' || command === '--help') {
    process.stdout.write(USAGE)
    return command ? 0 : 2
  }
  const options = parseArgs(rest)
  if (options.help) {
    process.stdout.write(USAGE)
    return 0
  }
  switch (command) {
    case 'search': return commandSearch(options)
    case 'rank': return commandRank(options)
    case 'verify': return commandVerify(options)
    case 'fetch':
    case 'ingest': return commandRunOne(command, options)
    case 'status': return commandStatus(options)
    case 'anchors': return commandAnchors(options)
    case 'audit-url': return commandAuditUrl(options)
    case 'scan': return commandScan(options)
    case 'pack': return commandPack(options)
    case 'retained': return commandRetained(options)
    default:
      process.stderr.write(`unknown command "${command}"\n\n${USAGE}`)
      return 2
  }
}

main(process.argv.slice(2))
  .then((code) => { process.exitCode = code })
  .catch((error) => {
    if (error instanceof UsageError) {
      process.stderr.write(`${error.message}\n\n${USAGE}`)
      process.exitCode = 2
      return
    }
    process.stderr.write(`fatal: ${error?.stack ?? error}\n`)
    process.exitCode = 2
  })
