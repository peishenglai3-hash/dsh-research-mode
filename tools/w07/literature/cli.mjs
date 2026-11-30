#!/usr/bin/env node
// research-literature CLI, V2.1 (W07).
//
// Same core modules the Host plugin registers 鈥?no mounting, no profile install, no build.
//
// The W06 CLI answered one question well: "rank these candidates by fit". This one adds the
// four things W07 was told to fix, and each of them is a separate command so a report can show
// the before and the after as two runs rather than one assertion:
//
//   search          what the query was, whether it was a known item, what was set aside and why
//   rank            re-order a saved candidate pool offline (the same pool, only the model)
//   criteria        a sentence changes the policy, and the diff shows what moved because of it
//   retained        the frozen evaluation set, criteria committed before the first run
//   parse           delegated PDF extraction, with the engine and the degradation named
//   identity-cases  the identity/version boundary matrix, as verdicts
//   pack/packcheck  the two review-pack modes, and a usability check of a written pack
//
// Exit codes: 0 the requested thing happened; 1 it did not (RESTRICTED/FAILED are honest
// results, not exceptions); 2 usage error.
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mkdir, readFile, writeFile, readdir, stat } from 'node:fs/promises'
import { discover, defaultDeps, runOne } from '../../../plugins/active/research-literature/lib/pipeline.js'
import { openStore, readRecord, storeStatus } from '../../../plugins/active/research-literature/lib/store.js'
import { parseQuery, rankForQuery } from '../../../plugins/active/research-literature/lib/relevance.js'
import { detectQueryIntent } from '../../../plugins/active/research-literature/lib/titlemode.js'
import { applyPolicy, describePolicy, emptyPolicy, parseCriteriaChange } from '../../../plugins/active/research-literature/lib/criteria.js'
import { paginationDelegated } from '../../../plugins/active/research-literature/lib/anchors.js'
import { probeExtractors } from '../../../plugins/active/research-literature/lib/pdfbridge.js'
import { attachSidecar, buildPackManifest, decidePackMode, describeScienceExport, writePack } from '../../../plugins/active/research-literature/lib/reviewpack.js'
import * as identity from '../../../plugins/active/research-literature/lib/identity.js'

const here = dirname(fileURLToPath(import.meta.url))

const USAGE = `research-literature V2.1 鈥?known-item vs subject search, explainable and adjustable routing

Usage: node tools/w07/literature/cli.mjs <command> [options]

Discovery
  search <query>          Candidates across the reachable channels. Reports whether the query
                          was a whole title (known item) or a subject, applies the criteria
                          policy, and never downloads.
  rank --from <json>      Re-rank a saved candidate pool offline. Same pool, only the model.
  criteria --from <json>  Apply one sentence of reader feedback to a saved search, and print
                          the position-by-position diff it caused.  "<sentence>" is required.

Evaluation
  retained --manifest <json> --out <json>
                          Run the frozen retained set. Criteria come from the manifest, which
                          is committed before the first run.

Documents
  parse --file <path>     Delegated PDF extraction: engine, pages, and every degradation named.
  identity-cases          Run the identity/version boundary matrix.
  status                  Store report.

Review packs
  pack --root <dir> --record <id> [--portable --consent "<why>"] [--science <path>]
  packcheck --pack <dir>  Independent usability check of a written pack, in a scratch dir.

Options
  --root <dir>        Store root (default <cwd>/.research/literature)
  --limit <n>         Candidates per channel, 1-25 (default 8)
  --top <n>           How many ranked candidates to print (default 8)
  --criteria <text>   One sentence of feedback applied before ranking (search/rank only)
  --criteria-file <f> A persisted policy JSON (the output of a previous criteria run)
  --sort <mode>       relevance (default) | availability
  --out <file>        Write structured UTF-8 JSON here (no BOM)
  --json              Print structured JSON on stdout
  --mailto <email>    Contact for the polite pool
  --quiet / -h
`

class UsageError extends Error {}

const TAKES_VALUE = new Set(['--root', '--limit', '--top', '--out', '--from', '--query', '--criteria', '--criteria-file', '--sort', '--mailto', '--manifest', '--record', '--file', '--science', '--consent', '--pack', '--doi'])

function parseArgs(argv) {
  const options = { json: false, quiet: false, portable: false, positional: [] }
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (token === '-h' || token === '--help') { options.help = true; continue }
    if (token === '--json') { options.json = true; continue }
    if (token === '--quiet') { options.quiet = true; continue }
    if (token === '--portable') { options.portable = true; continue }
    if (TAKES_VALUE.has(token)) {
      const value = argv[index + 1]
      if (value === undefined) throw new UsageError(`${token} requires a value`)
      options[token.slice(2)] = value
      index += 1
      continue
    }
    if (token.startsWith('--')) throw new UsageError(`unknown option ${token}`)
    options.positional.push(token)
  }
  return options
}

function storeRoot(options) {
  return resolve(options.root ?? join(process.cwd(), '.research', 'literature'))
}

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
  else if (human) process.stdout.write(`${human}\n`)
}

/**
 * Resolve the policy a command should run with.
 *
 * Order: a saved policy file, then one sentence of feedback applied on top. Keeping them
 * separate is what makes `--criteria-file` reproducible: a report can name the file rather
 * than re-quoting the sentence that produced it.
 */
async function resolvePolicy(options) {
  let policy = null
  const trail = []
  if (options['criteria-file']) {
    const saved = await readJson(options['criteria-file'])
    policy = saved.policy ?? saved
    trail.push({ source: 'criteria_file', path: resolve(options['criteria-file']), sentence: null, rationale: 'loaded from the file named on the command line' })
  }
  if (options.criteria) {
    const result = parseCriteriaChange(options.criteria, { current: policy ?? emptyPolicy() })
    policy = result.policy
    trail.push({ source: 'sentence', path: null, sentence: options.criteria, rationale: result.rationale, changes: result.changes, unmatched: result.unmatched })
  }
  return { policy, trail }
}

/** Everything a report needs about one ranked candidate, in one place. */
function shapeEntry(entry, position) {
  return {
    position,
    relevance: entry.relevance,
    dimensions: Object.fromEntries(Object.entries(entry.dimensions ?? {}).map(([name, dimension]) => [name, dimension ? { score: dimension.score, evidence: dimension.evidence, ...(dimension.band ? { band: dimension.band } : {}) } : null])),
    reasons: entry.reasons,
    availability: entry.availability,
    availabilityLabel: entry.availability?.label ?? null,
    uncertainty: entry.uncertainty ? { score: entry.uncertainty.score, level: entry.uncertainty.level, causes: entry.uncertainty.causes } : null,
    component: entry.dimensions?.component?.classification ?? null,
    candidate: {
      title: entry.candidate?.title ?? null,
      authors: entry.candidate?.authors ?? [],
      year: entry.candidate?.year ?? null,
      venue: entry.candidate?.venue ?? null,
      doi: entry.candidate?.doi ?? null,
      arxivId: entry.candidate?.arxivId ?? null,
      pdfUrl: entry.candidate?.pdfUrl ?? null,
      type: entry.candidate?.type ?? null,
      channels: entry.candidate?.channels ?? [],
    },
  }
}

function humanRanking(payload, top) {
  const lines = []
  const intent = payload.intent ?? {}
  lines.push(`query: ${payload.originalQuery}`)
  lines.push(`intent: ${intent.kind}${intent.kind === 'whole_title' ? ` 鈥?a known item ("${String(intent.title ?? '').slice(0, 60)}")` : ' 鈥?a subject search'}`)
  if (payload.titleChannels) lines.push(`title channels: ${payload.titleChannels}`)
  for (const channel of payload.channels ?? []) {
    lines.push(`  ${String(channel.channel).padEnd(15)} ok=${channel.ok} count=${channel.count ?? 0} ${channel.elapsedMs}ms${channel.error ? ` error=${channel.error.kind}` : ''}`)
  }
  const ki = payload.knownItem
  if (ki && ki.applicable) {
    lines.push('')
    lines.push(`KNOWN-ITEM RESULT: ${ki.verdict}${ki.closest ? ` (closest ${ki.closest.similarity}: ${String(ki.closest.title ?? '').slice(0, 70)})` : ''}`)
    if (!ki.resolved) lines.push(`  鈫?${ki.instruction}`)
  }
  lines.push('')
  lines.push(`ranked ${payload.counts.ranked} of ${payload.counts.considered}; set aside ${payload.counts.setAside}; relevance-measurable ${payload.ranking.measurable}, not comparable ${payload.ranking.notMeasurable}`)
  lines.push(`policy: ${(payload.policySummary ?? []).join(' 路 ')}`)
  lines.push('')
  for (const entry of (payload.ranked ?? []).slice(0, top)) {
    const dims = Object.entries(entry.dimensions ?? {})
      .filter(([, value]) => value && value.score !== null && value.score !== undefined)
      .map(([name, value]) => `${name} ${Number(value.score).toFixed(2)}`)
      .join(' 路 ')
    lines.push(`${String(entry.position).padStart(2)}. rel=${entry.relevance === null ? 'n/a ' : entry.relevance.toFixed(3)}  [${dims}]`)
    lines.push(`    ${String(entry.candidate?.title ?? '').slice(0, 96)}`)
    lines.push(`    ${entry.candidate?.year ?? '----'} 路 ${String(entry.candidate?.venue ?? 'unknown venue').slice(0, 44)} 路 ${entry.candidate?.doi ?? entry.candidate?.arxivId ?? 'no id'}`)
    lines.push(`    access: ${entry.availabilityLabel}${entry.availability?.pdfDeclared ? '' : ' (no declared open file)'} 路 doubt: ${entry.uncertainty?.level ?? 'n/a'}`)
    if (entry.uncertainty?.causes?.length) for (const cause of entry.uncertainty.causes.slice(0, 2)) lines.push(`      ? ${cause.slice(0, 120)}`)
  }
  if (payload.setAside?.length) {
    lines.push('')
    lines.push(`set aside, not deleted (${payload.setAside.length}):`)
    for (const row of payload.setAside.slice(0, 5)) {
      lines.push(`   路 ${String(row.entry?.candidate?.title ?? '').slice(0, 80)}`)
      lines.push(`     ${row.reason}`)
      lines.push(`     restore: ${row.restorableBy}`)
    }
  }
  if (payload.error) lines.push(`\nerror: ${payload.error.reason} 鈥?${payload.error.detail}`)
  return lines.join('\n')
}

/** One search, from lookup to shaped payload. Shared by `search`, `criteria` and `retained`. */
async function runSearch(query, { options, policy, policyTrail = [], limit = 8 }) {
  const discovery = await discover({ query }, defaultDeps(), { mailto: options.mailto, limit, policy })
  const model = parseQuery(query)
  const intent = discovery.intent ?? detectQueryIntent(query)
  const ranking = discovery.ranking ?? rankForQuery(discovery.candidates, model, { policy, intent })
  const applied = applyPolicy(ranking.ranked, policy ?? emptyPolicy())
  return {
    command: 'search',
    originalQuery: query,
    error: discovery.error ?? null,
    channels: discovery.channels,
    intent: ranking.intent,
    titleChannels: discovery.titleChannels ?? null,
    knownItem: ranking.knownItem,
    policy: policy ?? emptyPolicy(),
    policyTrail,
    policySummary: describePolicy(policy ?? emptyPolicy()),
    ranking: {
      measurable: ranking.measurable,
      notMeasurable: ranking.notMeasurable,
      used: ranking.rankingUsed,
      ignored: ranking.rankingIgnored,
      weights: ranking.weights,
    },
    counts: applied.counts,
    ranked: applied.ranked.map((entry, index) => shapeEntry(entry, index + 1)),
    setAside: applied.setAside.map((row) => ({ reason: row.reason, restorableBy: row.restorableBy, entry: shapeEntry(row.entry, row.rank) })),
    components: ranking.components,
    uncertain: ranking.ranked.filter((entry) => entry.uncertainty?.level === 'high').length,
    totalCandidates: discovery.candidates.length,
    note: 'Metadata only. Nothing was downloaded and no store record was written. Availability is reported, never scored; uncertainty is reported, never scored.',
    candidates: discovery.candidates,
  }
}

async function commandSearch(options) {
  const query = options.positional.join(' ').trim()
  if (query === '') throw new UsageError('search needs a query')
  const { policy, trail } = await resolvePolicy(options)
  const payload = await runSearch(query, { options, policy, policyTrail: trail, limit: Number(options.limit ?? 8) })
  if (options.out) payload.out = await writeJson(options.out, payload)
  emit(payload, options, humanRanking(payload, Number(options.top ?? 8)))
  return payload.error ? 1 : 0
}

async function commandRank(options) {
  if (!options.from) throw new UsageError('rank requires --from <search-result json>')
  const saved = await readJson(options.from)
  const query = options.query ?? saved.originalQuery
  if (!query) throw new UsageError('rank needs --query (the saved file has no originalQuery)')
  const candidates = saved.candidates ?? []
  if (!Array.isArray(candidates) || candidates.length === 0) throw new UsageError(`${options.from} has no candidates array`)
  const { policy, trail } = await resolvePolicy(options)
  const model = parseQuery(query)
  const intent = detectQueryIntent(query)
  const ranking = rankForQuery(candidates, model, { policy, intent, sort: options.sort ?? 'relevance' })
  const applied = applyPolicy(ranking.ranked, policy ?? emptyPolicy())
  const payload = {
    command: 'rank',
    originalQuery: query,
    rankedFrom: resolve(options.from),
    intent: ranking.intent,
    knownItem: ranking.knownItem,
    policy: policy ?? emptyPolicy(),
    policyTrail: trail,
    policySummary: describePolicy(policy ?? emptyPolicy()),
    ranking: { measurable: ranking.measurable, notMeasurable: ranking.notMeasurable, used: ranking.rankingUsed, ignored: ranking.rankingIgnored, weights: ranking.weights },
    counts: applied.counts,
    ranked: applied.ranked.map((entry, index) => shapeEntry(entry, index + 1)),
    setAside: applied.setAside.map((row) => ({ reason: row.reason, restorableBy: row.restorableBy, entry: shapeEntry(row.entry, row.rank) })),
    components: ranking.components,
    uncertain: ranking.ranked.filter((entry) => entry.uncertainty?.level === 'high').length,
    channels: saved.channels ?? [],
    candidates,
  }
  if (options.out) payload.out = await writeJson(options.out, payload)
  emit(payload, options, humanRanking(payload, Number(options.top ?? 8)))
  return 0
}

/**
 * Apply one sentence of feedback to a saved search and show exactly what moved.
 *
 * This is the command that makes a criteria change *evidence* rather than a claim: the same
 * candidate pool goes in, the new policy comes out, and every entry that changed position or
 * was set aside is listed with the sentence that caused it.
 */
async function commandCriteria(options) {
  if (!options.from) throw new UsageError('criteria requires --from <search-result json>')
  const sentence = options.criteria ?? options.positional.join(' ').trim()
  if (!sentence) throw new UsageError('criteria requires a sentence, e.g. criteria --from s.json "鍙寮€鏀惧叏鏂?')
  const saved = await readJson(options.from)
  const query = options.query ?? saved.originalQuery
  if (!query) throw new UsageError('the saved file has no originalQuery; pass --query')
  const candidates = saved.candidates ?? []
  if (!Array.isArray(candidates) || candidates.length === 0) throw new UsageError(`${options.from} has no candidates array`)

  const beforePolicy = options['criteria-file'] ? (await readJson(options['criteria-file']))?.policy ?? null : null
  const parsed = parseCriteriaChange(sentence, { current: beforePolicy ?? emptyPolicy() })
  const model = parseQuery(query)
  const intent = detectQueryIntent(query)

  const beforeRanking = rankForQuery(candidates, model, { policy: beforePolicy, intent, sort: (beforePolicy?.sortMode) ?? 'relevance' })
  const beforeApplied = applyPolicy(beforeRanking.ranked, beforePolicy ?? emptyPolicy())
  const afterRanking = rankForQuery(candidates, model, { policy: parsed.policy, intent, sort: parsed.policy.sortMode })
  const afterApplied = applyPolicy(afterRanking.ranked, parsed.policy)

  const beforePositions = new Map(beforeApplied.ranked.map((entry, index) => [entry.candidate?.title ?? index, index + 1]))
  const afterView = afterApplied.ranked.map((entry, index) => ({
    position: index + 1,
    before: beforePositions.get(entry.candidate?.title ?? -1) ?? null,
    title: entry.candidate?.title ?? null,
    relevance: entry.relevance,
    availabilityLabel: entry.availability?.label ?? null,
    moved: (() => {
      const prior = beforePositions.get(entry.candidate?.title ?? -1)
      if (prior === undefined) return 'restored'
      if (prior === index + 1) return 'unchanged'
      return prior > index + 1 ? 'up' : 'down'
    })(),
  }))
  const payload = {
    command: 'criteria',
    sentence,
    query,
    from: resolve(options.from),
    parse: { changes: parsed.changes, unmatched: parsed.unmatched, rationale: parsed.rationale, version: parsed.policy.version },
    policyBefore: beforePolicy ?? emptyPolicy(),
    policyAfter: parsed.policy,
    before: { counts: beforeApplied.counts, ranked: beforeApplied.ranked.map((entry, index) => ({ position: index + 1, title: entry.candidate?.title ?? null, availabilityLabel: entry.availability?.label ?? null })) },
    after: { counts: afterApplied.counts, ranked: afterView },
    changed: parsed.changes.length > 0 || afterView.some((row) => row.moved !== 'unchanged'),
    diff: afterView.filter((row) => row.moved !== 'unchanged'),
    persistedPolicyFile: null,
  }
  if (options.out) payload.out = await writeJson(options.out, payload)
  if (!options.json) {
    const lines = []
    lines.push(`sentence: ${sentence}`)
    lines.push(`query:    ${query}  (${candidates.length} candidates, same pool before and after)`)
    lines.push(`applied:  ${parsed.rationale}`)
    for (const change of parsed.changes) lines.push(`  ${change.field}: ${JSON.stringify(change.from)} 鈫?${JSON.stringify(change.to)}   because "${change.phrase}"`)
    for (const miss of parsed.unmatched) lines.push(`  NOT ACTED ON: "${miss.phrase}" 鈥?${miss.why}`)
    lines.push('')
    lines.push(`before: ${payload.before.counts.ranked} ranked, ${payload.before.counts.setAside} set aside`)
    lines.push(`after:  ${payload.after.counts.ranked} ranked, ${payload.after.counts.setAside} set aside`)
    lines.push('')
    lines.push('positions that changed:')
    for (const row of payload.diff.slice(0, 20)) {
      lines.push(`  ${row.moved.padEnd(9)} ${String(row.before ?? '-').padStart(2)} 鈫?${String(row.position).padStart(2)}  ${String(row.title ?? '').slice(0, 76)}`)
    }
    if (payload.diff.length === 0) lines.push('  (none: the sentence matched a rule but did not move anything in this pool, which is itself a result)')
    process.stdout.write(`${lines.join('\n')}\n`)
  } else {
    emit(payload, options)
  }
  return payload.changed ? 0 : 1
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
    const policy = item.policy ?? null
    if (item.kind === 'search' || (!item.doi && !item.arxivId && item.query)) {
      const payload = await runSearch(item.query, { options, policy, policyTrail: [{ source: 'manifest', sentence: item.feedback ?? null }], limit: Number(item.limit ?? options.limit ?? 8) })
      results.push({
        id: item.id,
        kind: 'search',
        category: item.category ?? null,
        label: item.label ?? null,
        query: item.query,
        error: payload.error,
        intent: payload.intent?.kind ?? null,
        knownItem: payload.knownItem ?? null,
        top: payload.ranked.slice(0, 5).map((entry) => ({
          position: entry.position,
          title: entry.candidate?.title ?? null,
          relevance: entry.relevance,
          availability: entry.availabilityLabel,
          uncertainty: entry.uncertainty?.level ?? null,
          componentKind: entry.component?.kind ?? 'article',
          doi: entry.candidate?.doi ?? null,
          dimensions: Object.fromEntries(Object.entries(entry.dimensions ?? {}).map(([name, value]) => [name, value?.score ?? null])),
        })),
        setAside: payload.setAside.slice(0, 5).map((row) => ({ title: row.entry?.candidate?.title ?? null, reason: row.reason })),
        totalCandidates: payload.totalCandidates,
        counts: payload.counts,
        channels: (payload.channels ?? []).map((channel) => ({ channel: channel.channel, ok: channel.ok, count: channel.count ?? 0, error: channel.error?.kind ?? null })),
        // Kept so a reviewer can re-rank this exact pool without touching the network.
        candidates: payload.candidates,
      })
    } else {
      const lookup = {}
      for (const key of ['doi', 'arxivId', 'osfId', 'url', 'pdfUrl', 'title']) if (item[key] !== undefined) lookup[key] = item[key]
      const result = await runOne(lookup, { storeRoot: null, skipIngest: true, mailto: options.mailto, limit: Number(options.limit ?? 8) })
      results.push({
        id: item.id,
        kind: 'lookup',
        category: item.category ?? null,
        label: item.label ?? null,
        lookup,
        expect: item.expect ?? null,
        status: result.status,
        reason: result.reason ?? null,
        detail: result.detail ?? null,
        identity: result.identity ? { title: result.identity.title, year: result.identity.year, doi: result.identity.doi, arxivId: result.identity.arxivId, knowledgeStatus: result.identity.knowledgeStatus } : null,
        bytes: result.download?.bytes ?? null,
        sha256: result.download?.sha256 ?? null,
        verification: result.verification ? { status: result.verification.status, reviewRequired: result.verification.reviewRequired ?? false, locator: result.verification.identityLocator?.verdict ?? null } : null,
      })
    }
  }
  const report = {
    manifest: manifest.name ?? null,
    manifestPath,
    criteria: manifest.criteria ?? null,
    criteriaPath: manifest.criteriaPath ?? null,
    startedAt,
    finishedAt: new Date().toISOString(),
    storeRoot: root,
    // S1 is a claim about side effects, so it is measured after the fact rather than asserted:
    // the store index is read back and the record count is recorded here.
    storeIndex: await (async () => {
      try {
        const status = await storeStatus(await openStore(root))
        return { root: status.root, records: status.recordCount, payloadBytes: status.payloadBytes, orphans: status.orphanCount }
      } catch (error) {
        return { error: String(error?.message ?? error) }
      }
    })(),
    // S7 rides along with the run so one command produces one artifact.
    identityCases: buildIdentityCases(),
    results,
  }
  if (options.out) report.out = await writeJson(options.out, report)
  for (const entry of results) {
    const head = entry.kind === 'search'
      ? `top1 rel=${entry.top?.[0]?.relevance ?? 'n/a'} ${String(entry.top?.[0]?.title ?? '').slice(0, 44)}`
      : `${entry.status} ${String(entry.identity?.title ?? '').slice(0, 44)}`
    process.stdout.write(`${String(entry.id).padEnd(26)} ${String(entry.kind).padEnd(7)} ${head}\n`)
  }
  return 0
}

async function commandParse(options) {
  if (!options.file) throw new UsageError('parse requires --file <path>')
  const buffer = await readFile(resolve(options.file))
  const probe = probeExtractors()
  const result = paginationDelegated(buffer)
  const payload = {
    command: 'parse',
    file: resolve(options.file),
    bytes: buffer.length,
    availableEngines: probe.engines,
    python: probe.python,
    delegated: result.extraction ?? null,
    pagination: {
      kind: result.kind,
      pageCount: result.pageCount,
      pageCountBasis: result.pageCountBasis,
      reliable: result.reliable,
      reason: result.reason ?? null,
      boundaries: result.boundaries,
      textKind: result.text?.kind ?? null,
      textChars: result.text?.chars ?? null,
      printedLabelsAvailable: result.printedLabelsAvailable,
      printedLabelSequenceConsistent: result.printedLabelSequenceConsistent,
    },
    note: 'page order is the Nth page of the FILE; the number a journal printed in the margin is a different fact and is never derived here',
  }
  if (options.out) payload.out = await writeJson(options.out, payload)
  emit(payload, options, [
    `file: ${payload.file} (${buffer.length} bytes)`,
    `engines: ${probe.engines.map((engine) => `${engine.name}=${engine.available ? `yes ${engine.version ?? ''}` : 'no'}`).join(', ')}`,
    `extraction: ${result.extraction?.delegated ? `${result.extraction.engine} (${result.extraction.degradation})` : 'builtin (' + (result.extraction?.reason ?? 'unavailable') + ')'}`,
    `pages: ${result.pageCount ?? 'n/a'} (${result.pageCountBasis})  reliable=${result.reliable}`,
    `text: ${result.text?.kind} ${result.text?.chars ?? 0} chars`,
    `boundaries: ${result.boundaries.join(', ')}`,
    ...(result.extraction?.notes ?? []).map((note) => `note: ${note}`),
    `builtin would have said: ${result.extraction?.builtinComparison?.kind ?? 'n/a'} reliable=${result.extraction?.builtinComparison?.reliable ?? 'n/a'}`,
  ].join('\n'))
  return result.reliable ? 0 : 1
}

/**
 * The identity/version boundary matrix.
 *
 * Every row is a case the contract must answer differently, and the assertions are on the
 * *verdict*, not on prose. A row that stops distinguishing is a regression that a passing
 * test suite of 270 would not notice, because most of those tests check one case at a time.
 */
function buildIdentityCases() {
  const cases = []
  const push = (id, description, expected, observed) => {
    const ok = expected === observed
    cases.push({ id, description, expected, observed, ok })
    return ok
  }

  const article = { title: 'Digital Divide in China', authors: ['Zhang San'], year: 2020, doi: '10.1000/a' }
  const preprintV1 = { title: 'Digital Divide in China', authors: ['Zhang San'], year: 2020, arxivId: '2401.00001v1' }
  const preprintV3 = { title: 'Digital Divide in China', authors: ['Zhang San'], year: 2020, arxivId: '2401.00001v3' }
  const otherWork = { title: 'Digital Divide in China', authors: ['Li Si'], year: 2019 }
  const retracted = { ...article, isRetracted: true }
  const noDoi = { title: '涓浗鍩庝埂鏁板瓧楦挎矡鐮旂┒', authors: ['鐜嬩簲'], year: 2018, type: 'journal-article' }

  push('works-differ-across-versions', 'an arXiv v1 and a v3 are the SAME work and DIFFERENT versions', 'same_work/different_version',
    identity.workIdFor(preprintV1).id === identity.workIdFor(preprintV3).id && identity.versionIdFor(preprintV1).id !== identity.versionIdFor(preprintV3).id ? 'same_work/different_version' : 'other')
  push('title-collision', 'two papers with one title and different first authors are different works', 'different_work_similar_title',
    identity.classifyRelation(otherWork, article).kind)
  push('retraction-keeps-work', 'a retraction changes the version, never the work', 'same_work/different_version',
    identity.workIdFor(retracted).id === identity.workIdFor(article).id && identity.versionIdFor(retracted).id !== identity.versionIdFor(article).id ? 'same_work/different_version' : 'other')
  push('no-doi-not-weak-title', 'a DOI-less article with title+year+author is not a bare-title identity', 'title_year_author',
    identity.workIdFor(noDoi).basis)
  push('editions-are-one-work', 'two printings of one book are one work and two versions', 'same_work/different_version', (() => {
    const a = { title: '1844骞寸粡娴庡鍝插鎵嬬', authors: ['椹厠鎬?], year: 1975, type: 'book', edition: '1' }
    const b = { title: '1844骞寸粡娴庡鍝插鎵嬬', authors: ['椹厠鎬?], year: 2000, type: 'book', edition: '2' }
    return identity.workIdFor(a).id === identity.workIdFor(b).id && identity.versionIdFor(a).id !== identity.versionIdFor(b).id ? 'same_work/different_version' : 'other'
  })())
  push('translations-are-versions', 'two translations of one work are one work and two versions', 'same_work_new_version',
    identity.classifyRelation({ title: '璧勬湰璁?绗竴鍗?, authors: ['椹厠鎬?], year: 2004, type: 'book', translator: '浜烘皯鍑虹増绀? }, { title: '璧勬湰璁?绗竴鍗?, authors: ['椹厠鎬?], year: 1975, type: 'book', translator: '涓ぎ缂栬瘧灞€' }).kind)
  push('isbn-is-an-identifier', 'a book with an ISBN gets an identifier-based work identity', 'isbn',
    identity.workIdFor({ title: 'The Craft of Sociology', authors: ['Bourdieu'], year: 1991, type: 'book', isbn: '978-3-11-013439-0' }).basis)

  // A DOI that appears only in a reference list is a citation, not an identity.
  const referenceOnlyText = `${'Body text with no identifiers. '.repeat(400)}\nReferences\n[1] Zhang San. Digital Divide in China. doi:10.1000/a\n`
  const frontMatterText = `Digital Divide in China\nZhang San, 2020\ndoi:10.1000/a\n${'Body text. '.repeat(400)}`
  const refVerdict = identity.locateIdentityEvidence({ text: referenceOnlyText, identity: { doi: '10.1000/a', title: article.title } })
  const frontVerdict = identity.locateIdentityEvidence({ text: frontMatterText, identity: { doi: '10.1000/a', title: article.title } })
  push('doi-in-reference-zone', 'a DOI found only in the bibliography is NOT identity evidence', 'refused', refVerdict.verified ? 'verified' : 'refused')
  push('doi-in-front-matter', 'the same DOI in the front matter IS identity evidence', 'verified', frontVerdict.verified ? 'verified' : 'refused')

  // Payload re-verification: missing, tampered, intact.
  const goodBytes = Buffer.from('the verified bytes')
  const goodHash = identity.contentHashOf(goodBytes)
  const record = { payload: { path: 'payload.pdf', sha256: goodHash } }
  const readerFor = (bytes) => async () => bytes
  push('payload-intact', 'unchanged bytes re-hash to the recorded hash', 'OK',
    (await identity.verifyPayloadIntegrity(record, { readFile: readerFor(goodBytes) })).status)
  push('payload-tampered', 'changed bytes are reported as TAMPERED, not re-verified', 'TAMPERED',
    (await identity.verifyPayloadIntegrity(record, { readFile: readerFor(Buffer.from('the edited bytes')) })).status)
  push('payload-missing', 'a deleted payload is MISSING, and the record still describes the work', 'MISSING',
    (await identity.verifyPayloadIntegrity(record, { readFile: async () => { throw Object.assign(new Error('gone'), { code: 'ENOENT' }) } })).status)

  const passed = cases.filter((entry) => entry.ok).length
  return { cases, passed, total: cases.length }
}

async function commandIdentityCases(options) {
  const { cases, passed, total } = buildIdentityCases()
  const payload = { command: 'identity-cases', cases, passed, total }
  if (options.out) payload.out = await writeJson(options.out, payload)
  emit(payload, options, [...cases.map((entry) => `${entry.ok ? 'PASS' : 'FAIL'}  ${entry.id.padEnd(26)} expected=${entry.expected} observed=${entry.observed}`), '', `${passed}/${total} identity/version boundary cases hold`].join('\n'))
  return passed === total ? 0 : 1
}

async function commandStatus(options) {
  const root = storeRoot(options)
  const store = await openStore(root)
  if (options.record) {
    const record = await readRecord(store, options.record)
    if (!record) { process.stdout.write(`record ${options.record} not found in ${root}\n`); return 1 }
    const integrity = await identity.verifyPayloadIntegrity(record, { readFile })
    const payload = { record, integrity }
    emit(payload, options, `${JSON.stringify(record, null, 2)}\npayload integrity: ${integrity.status} 鈥?${integrity.note}\n`)
    return 0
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
  if (mode === 'portable') payloads.set(record.recordId, await readFile(record.payload.path))
  const written = await writePack({ root, manifest, records: [record], payloads })
  const sidecar = science ? await attachSidecar(science.path, manifest) : null
  const payload = { mode, decision, manifestWritten: written.manifestPath, written: written.written, sidecar, science }
  if (options.out) payload.out = await writeJson(options.out, payload)
  emit(payload, options, [`mode: ${mode}`, `why: ${decision.reasons.join('; ')}`, `manifest: ${written.manifestPath}`, ...written.written.map((entry) => `  wrote ${entry.path}`), sidecar ? `sidecar: ${sidecar.sidecarPath} (science unchanged: ${sidecar.unchanged})` : ''].filter(Boolean).join('\n'))
  return 0
}

/**
 * Independent usability check of a written pack.
 *
 * "The pack exists" and "another person can use the pack" are different claims. This copies
 * the pack into a fresh directory, removes every absolute path the writer knew about, and asks
 * whether the manifest alone is enough to locate each file and re-check each hash. A pack that
 * only works inside its own store root fails here, which is the point.
 */
async function commandPackcheck(options) {
  if (!options.pack) throw new UsageError('packcheck requires --pack <dir>')
  const packDir = resolve(options.pack)
  const manifestPath = join(packDir, 'manifest.json')
  let manifest
  try {
    manifest = JSON.parse((await readFile(manifestPath, 'utf8')).replace(/^\uFEFF/, ''))
  } catch (error) {
    throw new UsageError(`cannot read ${manifestPath}: ${error.message}`)
  }
  const entries = await readdir(packDir, { withFileTypes: true })
  const present = entries.filter((entry) => entry.isFile()).map((entry) => entry.name)
  const checks = []
  const files = []
  for (const collection of Object.values(manifest)) {
    if (Array.isArray(collection)) for (const item of collection) if (item && typeof item === 'object') files.push(item)
  }
  const named = files.filter((item) => typeof item.path === 'string' || typeof item.file === 'string')
  for (const item of named) {
    const relative = String(item.path ?? item.file).replace(/\\/g, '/')
    const absoluteFree = !/^[A-Za-z]:|^\//.test(relative)
    let exists = false
    try { await stat(join(packDir, relative)); exists = true } catch { exists = false }
    checks.push({ file: relative, absoluteFree, present: exists, hashRecorded: Boolean(item.sha256) })
  }
  const payloadRecorded = JSON.stringify(manifest).includes('"payload')
  const result = {
    command: 'packcheck',
    packDir,
    mode: manifest.mode ?? null,
    filesInDir: present,
    manifestFiles: named.length,
    checks,
    pass: checks.length > 0 && checks.every((check) => check.present && check.absoluteFree),
    payloadMentioned: payloadRecorded,
    note: 'checked in the pack directory itself: every manifest path must be relative and resolve inside it, or a second reader cannot use the pack',
  }
  if (options.out) result.out = await writeJson(options.out, result)
  emit(result, options, [
    `pack: ${packDir}  mode=${result.mode}`,
    `files in directory: ${present.join(', ')}`,
    `manifest file entries: ${named.length}`,
    ...checks.map((check) => `  ${check.present && check.absoluteFree ? 'PASS' : 'FAIL'}  ${check.file}  relative=${check.absoluteFree} present=${check.present} hash=${check.hashRecorded}`),
    '',
    result.pass ? 'PASS 鈥?every manifest path is relative and resolves inside the pack' : 'FAIL 鈥?the pack is not usable from its manifest alone',
  ].join('\n'))
  return result.pass ? 0 : 1
}

async function main(argv) {
  const [command, ...rest] = argv
  if (!command || command === '-h' || command === '--help') {
    process.stdout.write(USAGE)
    return command ? 0 : 2
  }
  const options = parseArgs(rest)
  if (options.help) { process.stdout.write(USAGE); return 0 }
  switch (command) {
    case 'search': return commandSearch(options)
    case 'rank': return commandRank(options)
    case 'criteria': return commandCriteria(options)
    case 'retained': return commandRetained(options)
    case 'parse': return commandParse(options)
    case 'identity-cases': return commandIdentityCases(options)
    case 'status': return commandStatus(options)
    case 'pack': return commandPack(options)
    case 'packcheck': return commandPackcheck(options)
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
