#!/usr/bin/env node
// research-literature CLI — the same core module the Host plugin registers, with no
// mounting, no profile install and no build step.
//
//   node tools/w05/literature/cli.mjs search  "digital divide china"
//   node tools/w05/literature/cli.mjs verify  --doi 10.15195/v4.a19
//   node tools/w05/literature/cli.mjs fetch   --doi 10.1371/journal.pone.0273334
//   node tools/w05/literature/cli.mjs ingest  --doi 10.1371/journal.pone.0273334
//   node tools/w05/literature/cli.mjs status
//   node tools/w05/literature/cli.mjs run --manifest tools/w05/literature/samples.json --root D:\tmp\lit --out report.json
//
// Exit codes: 0 = the requested work reached the expected verified state; 1 = it did not
// (RESTRICTED / FAILED / DOWNLOADED-without-verification are all reported honestly);
// 2 = usage error. `status` and `search` exit 0 when they could read the store / reach a
// channel — they are reporting commands, not verdicts.
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mkdir, writeFile } from 'node:fs/promises'
import { runManifest, runOne } from '../../../plugins/active/research-literature/lib/pipeline.js'
import { discover } from '../../../plugins/active/research-literature/lib/pipeline.js'
import { defaultDeps } from '../../../plugins/active/research-literature/lib/pipeline.js'
import { openStore, readRecord, storeStatus } from '../../../plugins/active/research-literature/lib/store.js'
import { verifyMetadata } from '../../../plugins/active/research-literature/lib/verify.js'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = join(here, '..', '..', '..')

const USAGE = `research-literature — real literature loop (discover / verify / fetch / ingest)

  node tools/w05/literature/cli.mjs <command> [options]

Commands
  search <query>            Discover candidates across OpenAlex, arXiv, Crossref, SocArXiv.
                            Metadata only; nothing is downloaded or written.
  verify                    Verify one work's identity (title/year/authors/stable id),
                            including doi.org handle registration and a Crossref cross-check.
  fetch                     Resolve, download and structurally validate the open full text.
                            No store record is written.
  ingest                    The whole loop, committed to the store (payload + sidecar).
  status                    Report the store: counts by status, bytes, events, orphans.
  run --manifest <file>     Run a manifest of works and write a JSON report.

Lookup options (exactly one, or a free-text query)
  <query>                   Positional free text, e.g. search "social atomization"
  --doi <doi>               Exact DOI
  --arxiv <id>              arXiv identifier
  --osf <id>                SocArXiv/OSF preprint id
  --url <url>               Article landing page (read through its citation_* meta tags)
  --pdf-url <url>           A direct PDF/DOCX URL with no metadata (diagnostic and negative tests)

Options
  --root <dir>              Store root (default: <cwd>/.research/literature)
  --mailto <email>          Contact for the OpenAlex polite pool
  --limit <n>               Candidates per channel, 1-25 (default 8)
  --record <id>             status: dump one record's sidecar
  --json                    Machine-readable JSON on stdout
  --out <file>              run: also write the full JSON report here
  --quiet                   Suppress the per-step progress lines
  -h, --help                This text

What the statuses mean
  FOUND                a channel returned a candidate
  METADATA_VERIFIED    title+year+authors+registered identifier agree across sources
  FULLTEXT_AVAILABLE   an openly published full-text target exists
  DOWNLOADED           bytes are on disk, not yet structurally verified
  FILE_VERIFIED        real format, complete container, identity observed in the file
  INGESTED             payload + sidecar committed under the store root
  RESTRICTED           no open full text exists; nothing was fetched through a paywall
  FAILED               stopped, for the stated reason (see .reason / .detail)

A DOI is not a full text. Only INGESTED (or FILE_VERIFIED on a fetch) means a file was
obtained and checked.
`

function parseArgs(argv) {
  const options = { json: false, quiet: false, positional: [] }
  const takesValue = new Set(['--doi', '--arxiv', '--osf', '--url', '--pdf-url', '--root', '--mailto', '--limit', '--record', '--manifest', '--out'])
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (token === '-h' || token === '--help') {
      options.help = true
      continue
    }
    if (token === '--json') {
      options.json = true
      continue
    }
    if (token === '--quiet') {
      options.quiet = true
      continue
    }
    if (takesValue.has(token)) {
      const value = argv[i + 1]
      if (value === undefined || value.startsWith('--')) throw new UsageError(`${token} requires a value`)
      options[token.slice(2)] = value
      i += 1
      continue
    }
    if (token.startsWith('--')) throw new UsageError(`unknown option ${token}`)
    options.positional.push(token)
  }
  return options
}

class UsageError extends Error {}

function lookupFrom(options) {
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

function line(label, value) {
  return `${label}: ${value}`
}

function printSteps(result, options) {
  if (options.quiet) return
  for (const entry of result.steps) {
    if (String(entry.step).startsWith('state:')) continue
    const status = entry.status ? ` [${entry.status}]` : ''
    process.stderr.write(`  · ${entry.step}${status} ${entry.elapsedMs}ms — ${entry.detail ?? ''}\n`)
  }
}

function humanRun(result) {
  const out = []
  out.push('')
  out.push(line('run', result.runId))
  out.push(line('status', result.status))
  if (result.identity) {
    out.push(line('title', String(result.identity.title ?? '').slice(0, 120)))
    out.push(line('authors', (result.identity.authors ?? []).slice(0, 4).join('; ') || '(none)'))
    out.push(line('year', result.identity.year ?? '(unknown)'))
    out.push(line('venue', result.identity.venue ?? '(unknown)'))
    out.push(line('doi', result.identity.doi ?? '(none)'))
    out.push(line('sid', result.identity.stableId ?? '(none)'))
    out.push(line('version', result.identity.versionType ?? 'unknown'))
    out.push(line('channels', (result.identity.channels ?? []).join(', ')))
  }
  if (result.metadata) out.push(line('metadata', `${result.metadata.status}; warnings=${(result.metadata.warnings ?? []).join(',') || 'none'}`))
  if (result.fulltext) out.push(line('fulltext', `${result.fulltext.outcome}${result.fulltext.reason ? ` (${result.fulltext.reason})` : ''}`))
  if (result.download?.succeeded) {
    out.push(line('downloaded', `${result.download.bytes} bytes from ${result.download.url}`))
    out.push(line('sha256', result.download.sha256))
  }
  if (result.verification) out.push(line('file', `${result.verification.status} · ${result.verification.format} · evidence=${result.verification.evidence.map((entry) => entry.kind).join(',') || 'none'}`))
  if (result.dedupe?.duplicate) out.push(line('duplicate', `reused ${result.dedupe.matchedRecordId} (match ${result.dedupe.match}); no new download`))
  if (result.record) out.push(line('record', `${result.record.recordId} → ${result.record.payloadPath} (${result.record.bytes} bytes)`))
  if (result.reason) out.push(line('reason', `${result.reason}${result.detail ? ` — ${result.detail}` : ''}`))
  out.push(line('elapsed', `${result.elapsedMs}ms`))
  return out.join('\n')
}

function humanStatus(status) {
  const out = []
  out.push(line('store', status.root))
  out.push(line('records', status.recordCount))
  out.push(line('orphans', status.orphanCount))
  out.push(line('payload bytes', status.payloadBytes))
  out.push(line('index sha256', status.indexSha256))
  out.push(line('by status', JSON.stringify(status.byStatus)))
  out.push(line('events', status.events.total))
  out.push('')
  for (const record of status.records) {
    out.push(`  ${record.recordId}  ${String(record.status).padEnd(16)} ${record.bytes ?? '-'}B  ${record.doi ?? record.title}`)
  }
  for (const orphan of status.orphans) out.push(`  ${orphan.recordId}  ORPHAN_PAYLOAD (payload without a committed sidecar)`)
  return out.join('\n')
}

async function commandSearch(options) {
  const lookup = lookupFrom(options)
  const result = await discover(lookup, defaultDeps(), { mailto: options.mailto, limit: Number(options.limit ?? 8) })
  if (options.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    return result.error ? 1 : 0
  }
  process.stdout.write(`${line('lookup', JSON.stringify(lookup))}\n`)
  for (const channel of result.channels) {
    const attempts = channel.attempts?.length ?? 0
    process.stdout.write(`  ${String(channel.channel).padEnd(10)} ok=${channel.ok} count=${channel.count ?? 0} ${channel.elapsedMs}ms attempts=${attempts}${channel.error ? ` error=${channel.error.kind}/${channel.error.status ?? '-'}` : ''}\n`)
  }
  process.stdout.write('\n')
  result.candidates.slice(0, 15).forEach((candidate, index) => {
    process.stdout.write(`${index + 1}. ${String(candidate.title ?? '').slice(0, 100)}\n`)
    process.stdout.write(`   ${candidate.year ?? '----'} · ${String(candidate.venue ?? 'unknown venue').slice(0, 60)} · ${candidate.doi ?? candidate.stableId ?? candidate.arxivId ?? candidate.osfId ?? 'no id'}\n`)
    process.stdout.write(`   oa=${candidate.isOa}/${candidate.oaStatus} version=${candidate.versionType} channels=${(candidate.channels ?? []).join(',')} score=${candidate.score}\n`)
    if (candidate.pdfUrl) process.stdout.write(`   pdf: ${candidate.pdfUrl}\n`)
  })
  if (result.error) process.stdout.write(`\nerror: ${result.error.reason} — ${result.error.detail}\n`)
  return result.error ? 1 : 0
}

async function commandVerify(options) {
  const lookup = lookupFrom(options)
  const deps = defaultDeps()
  const discovery = await discover(lookup, deps, { mailto: options.mailto, limit: Number(options.limit ?? 8) })
  if (discovery.error) {
    const payload = { lookup, status: 'FAILED', error: discovery.error, channels: discovery.channels }
    process.stdout.write(options.json ? `${JSON.stringify(payload, null, 2)}\n` : `${line('status', 'FAILED')}\nerror: ${discovery.error.reason} — ${discovery.error.detail}\n`)
    return 1
  }
  const candidate = [...discovery.candidates].sort((left, right) => (right.score ?? 0) - (left.score ?? 0))[0]
  const verification = await verifyMetadata(candidate, deps)
  const payload = { lookup, status: verification.status, identity: verification.identity, checks: verification.checks, warnings: verification.warnings, reasons: verification.reasons, doiHandle: verification.doiHandle, channels: discovery.channels, candidate }
  if (options.json) {
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`)
    return verification.status === 'METADATA_VERIFIED' ? 0 : 1
  }
  process.stdout.write(`${line('status', verification.status)}\n`)
  for (const check of verification.checks) process.stdout.write(`  ${check.ok ? 'PASS' : 'FAIL'}  ${check.id}: ${check.detail}\n`)
  if (verification.warnings.length) process.stdout.write(`  warnings: ${verification.warnings.join(', ')}\n`)
  process.stdout.write('note: a verified DOI is not a full text; use `fetch` or `ingest`.\n')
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
  if (!options.quiet) printSteps(result, options)
  if (options.json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
  else process.stdout.write(`${humanRun(result)}\n`)
  return result.status === 'INGESTED' || result.status === 'FILE_VERIFIED' ? 0 : 1
}

async function commandStatus(options) {
  const root = storeRoot(options)
  const store = await openStore(root)
  if (options.record) {
    const record = await readRecord(store, options.record)
    process.stdout.write(options.json ? `${JSON.stringify(record, null, 2)}\n` : record ? `${JSON.stringify(record, null, 2)}\n` : `record ${options.record} not found in ${root}\n`)
    return record ? 0 : 1
  }
  const status = await storeStatus(store)
  process.stdout.write(options.json ? `${JSON.stringify(status, null, 2)}\n` : `${humanStatus(status)}\n`)
  return 0
}

async function commandRun(options) {
  if (!options.manifest) throw new UsageError('run requires --manifest <file>')
  const manifestPath = resolve(options.manifest)
  const manifest = JSON.parse(await readFileUtf8(manifestPath))
  const root = storeRoot(options)
  await mkdir(root, { recursive: true })
  const report = await runManifest(manifest, { storeRoot: root, mailto: options.mailto, limit: Number(options.limit ?? 8) })
  report.manifestPath = manifestPath
  if (!options.quiet) {
    process.stdout.write(`\nmanifest: ${manifest.name ?? manifestPath}\nstore: ${root}\n`)
    process.stdout.write(`${'id'.padEnd(22)} ${'expected'.padEnd(18)} ${'observed'.padEnd(18)} ${'bytes'.padEnd(10)} ms\n`)
    for (const entry of report.results) {
      const bytes = entry.result.download?.bytes ?? '-'
      process.stdout.write(`${String(entry.id).padEnd(22)} ${String(entry.expectation ?? '-').padEnd(18)} ${String(entry.status).padEnd(18)} ${String(bytes).padEnd(10)} ${entry.result.elapsedMs}\n`)
    }
    process.stdout.write(`\nby status: ${JSON.stringify(report.byStatus)}\nmismatches: ${report.mismatches.length ? report.mismatches.join(', ') : 'none'}\ntotal: ${report.elapsedMs}ms\n`)
  }
  if (options.json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
  if (options.out) {
    await writeFile(resolve(options.out), `${JSON.stringify(report, null, 2)}\n`, 'utf8')
    if (!options.quiet) process.stdout.write(`report: ${resolve(options.out)}\n`)
  }
  return report.mismatches.length === 0 ? 0 : 1
}

async function readFileUtf8(path) {
  const { readFile } = await import('node:fs/promises')
  return readFile(path, 'utf8')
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
  if (command === 'search') return commandSearch(options)
  if (command === 'verify') return commandVerify(options)
  if (command === 'fetch' || command === 'ingest') return commandRunOne(command, options)
  if (command === 'status') return commandStatus(options)
  if (command === 'run') return commandRun(options)
  process.stderr.write(`unknown command "${command}"\n\n${USAGE}`)
  return 2
}

main(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code
  })
  .catch((error) => {
    if (error instanceof UsageError) {
      process.stderr.write(`${error.message}\n\n`)
      process.stderr.write(USAGE)
      process.exitCode = 2
      return
    }
    process.stderr.write(`fatal: ${error?.stack ?? error}\n`)
    process.exitCode = 2
  })
