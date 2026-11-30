#!/usr/bin/env node
// Before/after on ONE frozen candidate pool.
//
// The comparison this needs is not "W06 crashed and W07 worked". It is: take the candidates
// W06 actually retrieved, rank that exact set with W06's formula (as recorded in its own
// output file) and with W07's, and show what moved. Nothing re-fetched, nothing re-weighted
// after seeing the outcome — the pool is a file, and both columns are computed from it.
//
//   node tools/w07/literature/compare.mjs --before <w06-search.json> [--policy <policy.json>] [--json]
//
// The W06 column is read from `ranked[]` in the file, which W06 wrote with its own code before
// W07 existed. The W07 column is computed here. That is the whole method, stated so a reader
// can check it rather than trust it.
import { readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { parseQuery, rankForQuery, publicationComponent } from '../../../plugins/active/research-literature/lib/relevance.js'
import { detectQueryIntent, titleMatchOf } from '../../../plugins/active/research-literature/lib/titlemode.js'
import { applyPolicy, emptyPolicy } from '../../../plugins/active/research-literature/lib/criteria.js'

function parseArgs(argv) {
  const options = { json: false, policy: null, before: null, query: null, out: null }
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (token === '--json') { options.json = true; continue }
    if (token === '--before') { options.before = argv[index + 1]; index += 1; continue }
    if (token === '--policy') { options.policy = argv[index + 1]; index += 1; continue }
    if (token === '--query') { options.query = argv[index + 1]; index += 1; continue }
    if (token === '--out') { options.out = argv[index + 1]; index += 1; continue }
    if (token.startsWith('--')) throw new Error(`unknown option ${token}`)
  }
  if (!options.before) throw new Error('compare requires --before <search-result json>')
  return options
}

const options = parseArgs(process.argv.slice(2))
const beforeFile = JSON.parse((await readFile(resolve(options.before), 'utf8')).replace(/^\uFEFF/, ''))
const policy = options.policy ? JSON.parse((await readFile(resolve(options.policy), 'utf8')).replace(/^\uFEFF/, '')) : null
const query = options.query ?? beforeFile.originalQuery ?? beforeFile.lookup?.query ?? beforeFile.query ?? null
const candidates = beforeFile.candidates ?? []
if (!query) throw new Error('the saved file has no originalQuery; pass --query')
if (candidates.length === 0) throw new Error('the saved file has no candidate pool')

// A W05-era file has no `ranked` array — it has 20 candidates already sorted by its own
// formula and a `score` field on each. That order IS the "before" column, so it is used when
// no explicit ranked list was recorded.
const w06Order = (beforeFile.ranked ?? []).length
  ? beforeFile.ranked.map((entry) => ({ rank: entry.rank, title: entry.candidate?.title ?? null, relevance: entry.relevance ?? null, doi: entry.candidate?.doi ?? null }))
  : [...candidates].map((candidate, index) => ({ rank: index + 1, title: candidate.title ?? null, relevance: candidate.score ?? null, doi: candidate.doi ?? null, basis: 'file order (the writer\'s own ranking)' }))
const model = parseQuery(query)
const intent = detectQueryIntent(query)
const ranking = rankForQuery(candidates, model, { policy, intent })
const applied = applyPolicy(ranking.ranked, policy ?? emptyPolicy())

const w06Position = new Map(w06Order.map((entry) => [entry.title, entry.rank]))
const rows = applied.ranked.map((entry, index) => ({
  w07: index + 1,
  w06: w06Position.get(entry.candidate?.title) ?? null,
  title: entry.candidate?.title ?? null,
  relevance: entry.relevance,
  availability: entry.availability?.label ?? null,
  uncertainty: entry.uncertainty?.level ?? null,
  dimensions: Object.fromEntries(Object.entries(entry.dimensions ?? {}).map(([name, value]) => [name, value?.score ?? null])),
}))
const setAside = applied.setAside.map((row) => ({ w06: w06Position.get(row.entry?.candidate?.title) ?? null, title: row.entry?.candidate?.title ?? null, reason: row.reason }))

// The three specific claims a W06 report made, measured rather than asserted.
const components = candidates.map((candidate) => ({ candidate, component: publicationComponent(candidate) })).filter((row) => row.component.kind !== 'article')
const w06Top3 = w06Order.slice(0, 3).map((entry) => ({ ...entry, component: components.find((row) => row.candidate.title === entry.title)?.component.kind ?? null }))
const w07Top3 = rows.slice(0, 3).map((row) => ({ ...row, component: components.find((item) => item.candidate.title === row.title)?.component.kind ?? null }))
const knownItem = ranking.knownItem

const payload = {
  command: 'compare',
  before: resolve(options.before),
  query,
  intent: ranking.intent,
  poolSize: candidates.length,
  policy: policy ?? emptyPolicy(),
  w06: { top: w06Order.slice(0, 5), top3Components: w06Top3.map((entry) => entry.component ?? 'article'), decisionLettersInTop3: w06Top3.filter((entry) => entry.component === 'peer_review_component').length },
  w07: { top: rows.slice(0, 5), top3Components: w07Top3.map((entry) => entry.component ?? 'article'), decisionLettersInTop3: w07Top3.filter((entry) => entry.component === 'peer_review_component').length },
  counts: applied.counts,
  rows,
  setAside,
  knownItem,
  materialSetAside: components.length,
}

if (options.out) {
  await writeFile(resolve(options.out), `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
}
if (options.json) {
  process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`)
} else {
  const lines = []
  lines.push(`query: ${query}`)
  lines.push(`pool: ${candidates.length} candidates, frozen in ${options.before}`)
  lines.push(`intent: ${ranking.intent.kind}${ranking.intent.kind === 'whole_title' ? ' (known item)' : ' (subject search)'}`)
  lines.push('')
  lines.push('W06 top 3 (as W06 recorded it):')
  w06Order.slice(0, 3).forEach((entry, index) => {
    const component = components.find((row) => row.candidate.title === entry.title)?.component.kind ?? 'article'
    lines.push(`  ${index + 1}. ${component === 'article' ? '' : `[${component}] `}${String(entry.title ?? '').slice(0, 78)}`)
  })
  lines.push('')
  lines.push('W07 top 3 (same pool, new model, components set aside):')
  rows.slice(0, 3).forEach((row) => {
    lines.push(`  ${row.w07}. rel=${row.relevance === null ? 'n/a' : row.relevance.toFixed(3)} as=${row.availability} doubt=${row.uncertainty} ${String(row.title ?? '').slice(0, 70)}`)
  })
  lines.push('')
  lines.push(`decision letters in W06 top 3: ${payload.w06.decisionLettersInTop3}`)
  lines.push(`decision letters in W07 top 3: ${payload.w07.decisionLettersInTop3}   (${setAside.length} component record(s) set aside, listed with a reason)`)
  if (knownItem?.applicable) {
    lines.push('')
    lines.push(`known-item verdict: ${knownItem.verdict}${knownItem.closest ? ` closest=${knownItem.closest.similarity} "${String(knownItem.closest.title ?? '').slice(0, 60)}"` : ''}`)
  }
  lines.push('')
  lines.push('every item, W06 position → W07 position:')
  for (const row of rows) lines.push(`  ${String(row.w06 ?? '-').padStart(3)} → ${String(row.w07).padStart(3)}  rel=${row.relevance === null ? '  n/a' : row.relevance.toFixed(3)} ${String(row.title ?? '').slice(0, 72)}`)
  if (setAside.length) {
    lines.push('')
    lines.push('set aside:')
    for (const row of setAside) lines.push(`  was ${String(row.w06 ?? '-').padStart(3)}  ${String(row.title ?? '').slice(0, 60)} — ${row.reason}`)
  }
  process.stdout.write(`${lines.join('\n')}\n`)
}
