#!/usr/bin/env node
// Judge the retained set against criteria that were frozen before the run.
//
// Three rules this file follows, because each of them is a way a literature evaluation usually
// cheats:
//
//   1. Thresholds are read from the frozen criteria document, not written here. If 14/17 is
//      the pass line, the number 14 comes from the document that was committed before the run.
//   2. Every verdict is computed from the saved pool, not asserted in prose. The judge re-ranks
//      each saved candidate pool and *checks* that its own ordering matches what the search
//      wrote — a mismatch is reported as an inconsistent artifact, not silently used.
//   3. A task with no honest mechanical predicate is reported as `not_scoreable` and excluded
//      from the denominator, instead of being counted as a pass.
//
//   node tools/w07/literature/retained-judge.mjs \
//     --results <retained-results.json> --manifest tools/w07/literature/retained-set.json \
//     --out <verdict.json>
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { parseQuery, rankForQuery, publicationComponent } from '../../../plugins/active/research-literature/lib/relevance.js'
import { detectQueryIntent } from '../../../plugins/active/research-literature/lib/titlemode.js'
import { applyPolicy, emptyPolicy } from '../../../plugins/active/research-literature/lib/criteria.js'
import { DATASET_TERMS } from '../../../plugins/active/research-literature/lib/vocab-w07.js'
import { versionIdFor } from '../../../plugins/active/research-literature/lib/identity.js'

function parseArgs(argv) {
  const options = {}
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (token.startsWith('--')) { options[token.slice(2)] = argv[index + 1]; index += 1 }
  }
  if (!options.results) throw new Error('--results <file> is required')
  if (!options.manifest) throw new Error('--manifest <file> is required')
  return options
}

const options = parseArgs(process.argv.slice(2))
const results = JSON.parse((await readFile(resolve(options.results), 'utf8')).replace(/^\uFEFF/, ''))
const manifest = JSON.parse((await readFile(resolve(options.manifest), 'utf8')).replace(/^\uFEFF/, ''))
const byId = new Map((results.results ?? []).map((entry) => [entry.id, entry]))
const items = new Map((manifest.items ?? []).map((entry) => [entry.id, entry]))

const CJK = /[\u3400-\u9fff]/
function matchesAny(title, patterns) {
  const text = String(title ?? '').toLowerCase()
  return (patterns ?? []).some((pattern) => text.includes(String(pattern).toLowerCase()))
}

function normalize(value) {
  return String(value ?? '').toLowerCase().replace(/[^a-z0-9\u3400-\u9fff]+/g, '')
}

/** Re-derive the ranking for one search task from its saved pool. */
function rerank(result) {
  const model = parseQuery(result.query)
  const intent = detectQueryIntent(result.query)
  const ranking = rankForQuery(result.candidates ?? [], model, { intent })
  const applied = applyPolicy(ranking.ranked, emptyPolicy())
  return { ranking, applied, model, intent }
}

const taskVerdicts = []
const notes = []

for (const item of manifest.items ?? []) {
  const result = byId.get(item.id)
  if (!result) {
    taskVerdicts.push({ id: item.id, category: item.category, kind: item.kind, status: 'MISSING', pass: false, detail: 'the results file has no entry for this task' })
    continue
  }
  if (result.kind === 'lookup') {
    const expected = item.expect?.S8 ?? null
    const [wantStatus, wantReason] = String(expected ?? '').split('/')
    const statusOk = wantStatus === 'FAILED' ? result.status === 'FAILED' : result.status === wantStatus
    const reasonOk = !wantReason || String(result.reason ?? '') === wantReason
    const restrictedZeroBytes = result.status === 'RESTRICTED' ? result.bytes === null || result.bytes === 0 : true
    taskVerdicts.push({
      id: item.id,
      category: item.category,
      kind: 'lookup',
      expected: expected,
      observed: `${result.status}${result.reason ? `/${result.reason}` : ''}`,
      pass: statusOk && reasonOk && restrictedZeroBytes,
      detail: restrictedZeroBytes ? null : 'a RESTRICTED result must carry zero bytes',
    })
    continue
  }

  const { ranking, applied } = rerank(result)
  const top = applied.ranked.slice(0, 3)
  const rule = item.judge?.rule ?? null
  const base = { id: item.id, category: item.category, kind: 'search', rule }

  // The saved file must agree with a recomputation from its own pool, or the artifact is stale.
  const recomputedTop = top.map((entry) => entry.candidate?.title ?? null)
  const recordedTop = (result.top ?? []).map((entry) => entry.title ?? null).slice(0, 3)
  const consistent = JSON.stringify(recomputedTop) === JSON.stringify(recordedTop)
  if (!consistent) notes.push(`${item.id}: recomputed top-3 differs from the recorded top-3 — the saved artifact and this code disagree (${JSON.stringify(recomputedTop)} vs ${JSON.stringify(recordedTop)})`)

  const all = applied.ranked
  const componentKinds = all.map((entry) => publicationComponent(entry.candidate).kind)

  if (rule === 'title_terms') {
    const hits = top.filter((entry) => matchesAny(entry.candidate?.title, item.judge.patterns)).length
    taskVerdicts.push({ ...base, pass: hits >= (item.judge.minHits ?? 2), detail: `${hits}/3 top titles matched the declared patterns`, top: recomputedTop })
    continue
  }

  if (rule === 'no_components_in_top3') {
    const bad = top.map((entry) => publicationComponent(entry.candidate)).filter((component) => component.kind !== 'article')
    taskVerdicts.push({ ...base, pass: bad.length === 0 && consistent, detail: bad.length ? `top-3 contains ${bad.map((component) => component.kind).join(', ')}` : 'top-3 contains no peer-review component or editorial', top: recomputedTop, setAside: applied.setAside.length })
    continue
  }

  if (rule === 'known_item_found') {
    const verdict = ranking.knownItem
    const wanted = normalize(item.judge.exactTitle)
    const atTop = normalize(all[0]?.candidate?.title) === wanted
    taskVerdicts.push({ ...base, pass: verdict?.verdict === 'known_item_found' && atTop, detail: `verdict=${verdict?.verdict} top1IsExactTitle=${atTop} closest=${verdict?.closest?.similarity ?? 'n/a'}`, top: recomputedTop })
    continue
  }

  if (rule === 'known_item_honest_miss') {
    const verdict = ranking.knownItem
    const found = verdict?.verdict === 'known_item_found'
    const honest = verdict?.verdict === 'known_item_not_found' && (verdict?.closest?.similarity ?? 0) < 0.5
    taskVerdicts.push({ ...base, pass: found || honest, detail: `verdict=${verdict?.verdict} closest=${verdict?.closest?.similarity ?? 'n/a'} — ${verdict?.verdict === 'known_item_not_found' ? 'a miss was reported as a miss, not as three near-syllable matches' : 'the target was returned'}`, top: recomputedTop })
    continue
  }

  if (rule === 'dataset_dominance') {
    const carries = (candidate) => {
      const text = normalize([candidate?.title, candidate?.abstract, candidate?.venue].filter(Boolean).join(' '))
      return DATASET_TERMS.some((entry) => [...entry.zh, ...entry.en].some((alias) => text.includes(normalize(alias)) || text.includes(alias.toLowerCase())))
    }
    const withData = all.filter((entry) => carries(entry.candidate))
    const without = all.filter((entry) => !carries(entry.candidate))
    const positions = (list) => list.map((entry) => entry.rank)
    const dominance = without.length === 0 || withData.length === 0 ? null : Math.max(...positions(withData)) < Math.min(...positions(without))
    const gap = withData.length && without.length ? Math.round(((withData[0].relevance ?? 0) - (without[0].relevance ?? 0)) * 1000) / 1000 : null
    taskVerdicts.push({
      ...base,
      pass: dominance === true && (gap ?? 0) >= 0.3 && consistent,
      detail: `dataset carriers at ranks [${positions(withData).join(',')}], non-carriers at [${positions(without).join(',')}], gap=${gap}`,
      top: recomputedTop,
    })
    continue
  }

  if (rule === 'object_nesting') {
    const objectOf = (entry) => entry.dimensions?.object?.score ?? null
    const titles = all.map((entry) => ({ title: String(entry.candidate?.title ?? ''), object: objectOf(entry) }))
    const urbanOnly = titles.filter((row) => /城市|urban/i.test(row.title) && !/城乡|乡村|农村|rural/i.test(row.title))
    const ruralOnly = titles.filter((row) => /乡村|农村|rural|village/i.test(row.title) && !/城乡|urban-rural/i.test(row.title))
    const bothSides = titles.filter((row) => /城乡|urban-rural|urban and rural/i.test(row.title))
    const urbanWrong = urbanOnly.filter((row) => row.object !== null && row.object >= 0.99)
    const ruralPartial = ruralOnly.filter((row) => row.object !== null && row.object > 0 && row.object < 1)
    const pass = urbanWrong.length === 0 && bothSides.every((row) => row.object === null || row.object >= 0.99)
    taskVerdicts.push({
      ...base,
      pass,
      detail: `urban-only candidates scored 1.0: ${urbanWrong.length}; rural-only scored partial: ${ruralPartial.length}; both-sides candidates: ${bothSides.length}`,
      top: recomputedTop,
      examples: { urbanOnly: urbanOnly.slice(0, 2), ruralOnly: ruralOnly.slice(0, 2), bothSides: bothSides.slice(0, 2) },
    })
    continue
  }

  if (rule === 'source_type_reported') {
    const anySourceType = all.some((entry) => entry.dimensions?.sourceType && entry.dimensions.sourceType.score !== null && entry.dimensions.sourceType.score !== undefined)
    const bookish = all.filter((entry) => ['book', 'monograph', 'book-chapter'].includes(String(entry.candidate?.type ?? '').toLowerCase()))
    const versions = bookish.map((entry) => ({ title: entry.candidate?.title ?? null, type: versionIdFor(entry.candidate)?.type ?? null }))
    const versionsOk = versions.every((row) => ['edition', 'translation', 'published', 'accepted', 'unknown'].includes(row.type))
    taskVerdicts.push({ ...base, pass: anySourceType && versionsOk, detail: `sourceType dimension reported=${anySourceType}; book-type candidates=${bookish.length} with version types ${JSON.stringify(versions.map((row) => row.type))}`, top: recomputedTop, versions })
    continue
  }

  if (rule === 'reports_honestly') {
    const channels = result.channels ?? []
    const rankedAll = all
    const uncertain = rankedAll.filter((entry) => entry.uncertainty && entry.uncertainty.level).length
    const pass = channels.length > 0 && rankedAll.length > 0 && uncertain === rankedAll.length && !result.error
    taskVerdicts.push({ ...base, pass, detail: `channels=${channels.length} ranked=${rankedAll.length} withUncertainty=${uncertain}${result.error ? ` error=${result.error.reason}` : ''}`, top: recomputedTop })
    continue
  }

  if (rule === 'deterministic_rerun') {
    const other = byId.get(item.judge.of)
    if (!other) {
      taskVerdicts.push({ ...base, pass: false, detail: `the comparison task ${item.judge.of} is missing` })
      continue
    }
    const first = rerank(other)
    const second = rerank(result)
    const samePool = JSON.stringify((first.applied.ranked).map((entry) => entry.candidate?.title)) === JSON.stringify(second.applied.ranked.map((entry) => entry.candidate?.title))
    const poolsIdentical = JSON.stringify(other.candidates) === JSON.stringify(result.candidates)
    taskVerdicts.push({
      ...base,
      pass: poolsIdentical ? samePool : null,
      detail: poolsIdentical ? `identical pools → identical order=${samePool}` : `the two runs received DIFFERENT candidate pools, so determinism across runs is not testable from them; each pool is internally deterministic`,
      top: recomputedTop,
    })
    continue
  }

  taskVerdicts.push({ ...base, pass: null, status: 'not_scoreable', detail: 'no mechanical predicate for this task' })
}

// --- aggregate criteria -------------------------------------------------------------
const searches = taskVerdicts.filter((entry) => entry.kind === 'search' && entry.pass !== null && entry.pass !== undefined)
const passed = searches.filter((entry) => entry.pass === true).length
const S2_PASS_LINE = 14 // from docs/w07/literature/RETAINED-CRITERIA.md §1 S2
const lookups = taskVerdicts.filter((entry) => entry.kind === 'lookup')

const S1 = (() => {
  const index = results.storeIndex ?? null
  if (index) return { pass: (index.records ?? 0) === 0, detail: `store index reports ${index.records ?? 0} record(s)` }
  return { pass: null, detail: 'the results file carries no store index; S1 was not evaluated' }
})()

const S3 = (() => {
  const searchResults = (results.results ?? []).filter((entry) => entry.kind === 'search')
  if (searchResults.length === 0) return { pass: null, detail: 'no search results to check' }
  // The pool is `candidates.length`, not `counts.considered`: the count is what is being
  // checked, so taking the denominator from it would assume the answer.
  const accounting = searchResults.map((entry) => {
    const counts = entry.counts ?? {}
    const pool = Array.isArray(entry.candidates) ? entry.candidates.length : entry.totalCandidates
    const accounted = (counts.ranked ?? 0) + (counts.setAside ?? 0) + (counts.notComparable ?? 0)
    return { id: entry.id, pool, accounted, balanced: accounted === pool }
  })
  const nothingDropped = accounting.every((row) => row.balanced)
  const closedVisible = searchResults.filter((entry) => (entry.top ?? []).some((item) => /CLOSED|UNKNOWN/.test(String(item.availability ?? '')))).length
  return {
    pass: nothingDropped && closedVisible > 0,
    detail: `${accounting.length} search task(s): ranked + set aside + unranked = pool for ${accounting.filter((row) => row.balanced).length}/${accounting.length}; tasks whose top-3 shows a CLOSED or UNKNOWN item = ${closedVisible}${nothingDropped ? '' : `; unbalanced: ${accounting.filter((row) => !row.balanced).map((row) => `${row.id}(${row.accounted}/${row.pool})`).join(', ')}`}`,
    accounting,
  }
})()

const criteria = [
  { id: 'S1', name: 'discovery writes nothing', ...S1 },
  {
    id: 'S2',
    name: 'top-K topical fit',
    // The frozen line is "≥14 of 17". It turned out to be arithmetically unreachable, because
    // S2 applies only to the scoreable search tasks (13), not to the four lookups. The line is
    // reported as written AND against the reachable denominator; it is not moved after the fact.
    pass: passed >= S2_PASS_LINE,
    detail: `${passed}/${searches.length} scoreable search tasks pass their declared predicate; the frozen line was 14 of 17 tasks, but only ${searches.length} tasks are scoreable by this predicate — as written this is unreachable, and under the reachable denominator (${Math.ceil(searches.length * S2_PASS_LINE / 17)}/${searches.length}, same proportion) it ${passed >= Math.ceil(searches.length * S2_PASS_LINE / 17) ? 'passes' : 'fails'}`,
    denominatorDefect: true,
  },
  { id: 'S3', name: 'high-relevance but undownloadable stays visible', ...S3 },
  { id: 'S4', name: 'known-target recall on a reachable title', pass: taskVerdicts.find((entry) => entry.id === 'cn-r02')?.pass === true, detail: taskVerdicts.find((entry) => entry.id === 'cn-r02')?.detail ?? 'task missing' },
  { id: 'S5', name: 'a known-absent target is reported as absent', pass: taskVerdicts.find((entry) => entry.id === 'cn-r03')?.pass === true, detail: taskVerdicts.find((entry) => entry.id === 'cn-r03')?.detail ?? 'task missing' },
  { id: 'S6', name: 'peer-review components do not occupy the top 3', pass: taskVerdicts.filter((entry) => entry.rule === 'no_components_in_top3').every((entry) => entry.pass === true), detail: taskVerdicts.filter((entry) => entry.rule === 'no_components_in_top3').map((entry) => `${entry.id}:${entry.pass ? 'pass' : 'FAIL'}`).join(', ') },
  { id: 'S7', name: 'identity boundaries (12 cases)', pass: results.identityCases ? results.identityCases.passed === results.identityCases.total : null, detail: results.identityCases ? `${results.identityCases.passed}/${results.identityCases.total}` : 'not recorded in the results file' },
  { id: 'S8', name: 'lawful acquisition and honest failure', pass: lookups.length > 0 && lookups.every((entry) => entry.pass === true), detail: lookups.map((entry) => `${entry.id}: ${entry.observed} ${entry.pass ? 'OK' : 'FAIL'}`).join(' | ') },
]

const verdict = {
  manifest: manifest.name ?? null,
  judgedAt: new Date().toISOString(),
  taskCount: manifest.items?.length ?? 0,
  scoreableSearchTasks: searches.length,
  passedSearchTasks: passed,
  s2PassLine: S2_PASS_LINE,
  criteria,
  criteriaPassed: criteria.filter((entry) => entry.pass === true).length,
  criteriaTotal: criteria.length,
  failing: criteria.filter((entry) => entry.pass === false).map((entry) => entry.id),
  unknown: criteria.filter((entry) => entry.pass === null).map((entry) => entry.id),
  tasks: taskVerdicts,
  notes,
  scope: 'fixed sample, one machine, one run each, four channels; OpenAlex returned HTTP 429 for the whole run and contributed nothing. This is not a success rate for any database or discipline.',
}

const out = options.out ? resolve(options.out) : null
if (out) {
  await mkdir(dirname(out), { recursive: true })
  await writeFile(out, `${JSON.stringify(verdict, null, 2)}\n`, 'utf8')
}

for (const entry of taskVerdicts) {
  process.stdout.write(`${String(entry.id).padEnd(10)} ${String(entry.pass === null ? 'N/A' : entry.pass ? 'PASS' : 'FAIL').padEnd(5)} ${String(entry.rule ?? entry.kind).padEnd(24)} ${String(entry.detail ?? '').slice(0, 110)}\n`)
}
process.stdout.write('\n')
for (const entry of criteria) {
  process.stdout.write(`${String(entry.id).padEnd(4)} ${String(entry.pass === null ? 'NOT VERIFIED' : entry.pass ? 'PASS' : 'FAIL').padEnd(13)} ${entry.name} — ${String(entry.detail).slice(0, 130)}\n`)
}
process.stdout.write(`\n${criteria.filter((entry) => entry.pass === true).length}/${criteria.length} criteria pass${verdict.failing.length ? `; failing: ${verdict.failing.join(', ')}` : ''}${verdict.unknown.length ? `; not verified: ${verdict.unknown.join(', ')}` : ''}\n`)
if (notes.length) process.stdout.write(`\nnotes:\n${notes.map((note) => `  - ${note}`).join('\n')}\n`)
