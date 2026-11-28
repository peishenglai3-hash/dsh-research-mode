#!/usr/bin/env node
// Before/after on one real query, using the candidate pool exactly as W05 recorded it.
//
// The point of doing this offline from a saved JSON is falsifiability: both orderings are
// computed from the *same 20 candidates*, so any change in position is caused by the
// ranking formula and nothing else (not a different network day, not a different limit).
//
//   node tools/w06/literature/compare-g1a.mjs
//   node tools/w06/literature/compare-g1a.mjs --raw <file> --out <file.md>
//
// "Before" is the W05 order: `rankScore` descending, then the merge order — what
// `search` printed and what `pickBest` used.
// "After" is the W06 order: `scoreCandidate` relevance descending, availability reported
// beside it and never scored.
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { rankScore } from '../../../plugins/active/research-literature/lib/sources.js'
import { parseQuery, rankForQuery, explainEntry } from '../../../plugins/active/research-literature/lib/relevance.js'

const here = dirname(fileURLToPath(import.meta.url))
const auditRoot = resolve(process.env.W06_AUDIT_ROOT ?? 'D:/DSH-Projects/_audit/w06/lit')
const labelsPath = join(here, 'labels-g1a.json')
const labelsFile = JSON.parse(readFileSync(labelsPath, 'utf8'))

function arg(name, fallback) {
  const index = process.argv.indexOf(`--${name}`)
  return index >= 0 ? process.argv[index + 1] : fallback
}

const rawPath = resolve(arg('raw', join(auditRoot, labelsFile.rawFile)))
const outPath = arg('out', null)
const query = arg('query', labelsFile.query)

const raw = JSON.parse(readFileSync(rawPath, 'utf8').replace(/^\uFEFF/, ''))
const candidates = raw.candidates ?? []

function labelFor(title) {
  const text = String(title ?? '')
  const hit = labelsFile.labels.find((entry) => text.includes(entry.match))
  return hit ?? null
}

const RELEVANT = new Set(['高度切题', '切题'])
const MARGINAL = new Set(['边缘', '无关'])

// --- before ---------------------------------------------------------------------
const before = candidates
  .map((candidate, index) => ({ candidate, index, score: rankScore(candidate) }))
  .sort((left, right) => right.score - left.score || left.index - right.index)
  .map((entry, position) => ({ ...entry, rank: position + 1, label: labelFor(entry.candidate.title) }))

// --- after ----------------------------------------------------------------------
const model = parseQuery(query)
const ranking = rankForQuery(candidates, model)
const after = ranking.ranked.map((entry) => ({ entry, rank: entry.rank, label: labelFor(entry.candidate.title), relevance: entry.relevance, availability: entry.availability }))
const afterByTitle = new Map(after.map((entry) => [entry.entry.candidate.title, entry]))

function summarise(rows) {
  const labelled = rows.filter((row) => row.label)
  const relevant = labelled.filter((row) => RELEVANT.has(row.label.label))
  const marginal = labelled.filter((row) => MARGINAL.has(row.label.label))
  const top5 = rows.slice(0, 5)
  const mean = (values) => (values.length === 0 ? null : Math.round((values.reduce((a, b) => a + b, 0) / values.length) * 100) / 100)
  return {
    labelledCount: labelled.length,
    relevantCount: relevant.length,
    relevantMeanRank: mean(relevant.map((row) => row.rank)),
    relevantBestRank: relevant.length ? Math.min(...relevant.map((row) => row.rank)) : null,
    relevantWorstRank: relevant.length ? Math.max(...relevant.map((row) => row.rank)) : null,
    marginalMeanRank: mean(marginal.map((row) => row.rank)),
    marginalBestRank: marginal.length ? Math.min(...marginal.map((row) => row.rank)) : null,
    relevantInTop5: top5.filter((row) => row.label && RELEVANT.has(row.label.label)).map((row) => row.candidate?.title ?? row.entry?.candidate?.title),
    downloadableInTop5: top5.filter((row) => (row.candidate ?? row.entry?.candidate)?.pdfUrl).length,
  }
}

const beforeSummary = summarise(before)
const afterSummary = summarise(after.map((row) => ({ rank: row.rank, label: row.label, candidate: row.entry.candidate })))

// --- report ---------------------------------------------------------------------
const lines = []
lines.push(`# G1-A：同题排序改前/改后对照`)
lines.push('')
lines.push(`- 查询（原样保留）：\`${query}\``)
lines.push(`- 候选池：\`${rawPath.replace(/\\/g, '/')}\`（${candidates.length} 条，W05 真实抓取，${labelsFile.capturedAt}）`)
lines.push(`- **同一批候选**，只换排序公式；网络、limit、候选集合都不变。`)
lines.push(`- 人工切题标注：${labelsFile.labels.length} 条，来源见 \`labels-g1a.json\` 的 \`provenance\`（lead 于 2026-11-28 给出，早于本轮排序代码）。标注只用于**测量位移**，未用于选权重，也不是保留验收集。`)
lines.push('')
lines.push('## 0. 结论')
lines.push('')
lines.push('| 指标 | 改前（rankScore 降序） | 改后（relevance 降序） |')
lines.push('|---|---|---|')
lines.push(`| 已标注条目中"切题/高度切题"的平均名次 | ${beforeSummary.relevantMeanRank} | ${afterSummary.relevantMeanRank} |`)
lines.push(`| 同上，最好名次 | ${beforeSummary.relevantBestRank} | ${afterSummary.relevantBestRank} |`)
lines.push(`| 同上，最差名次 | ${beforeSummary.relevantWorstRank} | ${afterSummary.relevantWorstRank} |`)
lines.push(`| "边缘/无关"的平均名次（越靠后越好） | ${beforeSummary.marginalMeanRank} | ${afterSummary.marginalMeanRank} |`)
lines.push(`| "边缘/无关"的最好名次（越靠后越好） | ${beforeSummary.marginalBestRank} | ${afterSummary.marginalBestRank} |`)
lines.push(`| 前 5 名里有几条"切题/高度切题" | ${beforeSummary.relevantInTop5.length} | ${afterSummary.relevantInTop5.length} |`)
lines.push('')
lines.push(`前 5 名的切题条目：改前 ${beforeSummary.relevantInTop5.length ? beforeSummary.relevantInTop5.map((t) => `「${t}」`).join('、') : '（无）'}；改后 ${afterSummary.relevantInTop5.length ? afterSummary.relevantInTop5.map((t) => `「${t}」`).join('、') : '（无）'}。`)
lines.push('')
lines.push('## 1. 改前：W05 的实际顺序（按 rankScore 降序）')
lines.push('')
lines.push('| # | rankScore | 可下载信号 | 切题标注 | 标题 |')
lines.push('|---|---|---|---|---|')
for (const row of before) {
  const signal = [row.candidate.pdfUrl ? 'PDF' : null, row.candidate.isOa === true ? 'OA' : null, row.candidate.doi ? 'DOI' : null].filter(Boolean).join('+') || '—'
  lines.push(`| ${row.rank} | ${row.score} | ${signal} | ${row.label?.label ?? '—'} | ${String(row.candidate.title ?? '').slice(0, 60)} |`)
}
lines.push('')
lines.push('## 2. 改后：V2 的相关性顺序（可得性单列，不参与打分）')
lines.push('')
lines.push('| # | relevance | topic | object | 可得性 | 切题标注 | 标题 |')
lines.push('|---|---|---|---|---|---|---|')
for (const row of after) {
  const dimensions = row.entry.dimensions
  lines.push(`| ${row.rank} | ${row.relevance.toFixed(3)} | ${fmt(dimensions.topic?.score)} | ${fmt(dimensions.object?.score)} | ${row.availability.label} | ${row.label?.label ?? '—'} | ${String(row.entry.candidate.title ?? '').slice(0, 55)} |`)
}
if (ranking.notComparable.length) {
  lines.push('')
  lines.push(`未做相关性测量（脚本不可比，未当作"无关"处理）：${ranking.notComparable.length} 条`)
}
lines.push('')
lines.push('## 3. 逐条位移')
lines.push('')
lines.push('| 标题 | 切题标注 | 改前 # | 改后 # | 位移 |')
lines.push('|---|---|---|---|---|')
for (const row of before.filter((entry) => entry.label)) {
  const afterRow = afterByTitle.get(row.candidate.title)
  const shift = afterRow ? row.rank - afterRow.rank : null
  lines.push(`| ${String(row.candidate.title ?? '').slice(0, 46)} | ${row.label.label} | ${row.rank} | ${afterRow?.rank ?? '—'} | ${shift === null ? '—' : shift > 0 ? `↑${shift}` : shift < 0 ? `↓${-shift}` : '0'} |`)
}
lines.push('')
lines.push('## 4. 高相关但不可下载的文献还在不在')
lines.push('')
const closedRelevant = after.filter((row) => row.label && RELEVANT.has(row.label.label) && row.availability.label !== 'OPEN_FULLTEXT_DECLARED')
lines.push(`改后仍有 **${closedRelevant.length}** 条"切题/高度切题但没有已声明公开全文"的条目留在列表里：`)
lines.push('')
for (const row of closedRelevant) lines.push(`- #${row.rank} ${row.availability.label} · ${String(row.entry.candidate.title ?? '').slice(0, 70)}`)
lines.push('')
lines.push('## 5. 技术来源')
lines.push('')
lines.push('偏斜**不是** OpenAlex 的排序权重造成的，是我们自己的公式。原 `lib/sources.js` 中 `rankScore()`：')
lines.push('')
lines.push('```js')
lines.push('if (candidate.doi) score += 30        // DOI 存在')
lines.push('if (candidate.pdfUrl) score += 25     // 已声明 PDF')
lines.push('if (candidate.isOa === true) score += 20  // OA 标记')
lines.push('if (candidate.arxivId) score += 15')
lines.push('if (candidate.osfId) score += 15')
lines.push('if (candidate.year) score += 5')
lines.push('if (candidate.authors?.length) score += 5')
lines.push('if (candidate.title) score += 5')
lines.push('if (candidate.citedBy) score += Math.min(10, ...)')
lines.push('```')
lines.push('')
lines.push('前五项合计 105 分全部关于"能不能拿到"；主题合题性**一项都没有**。"15 分"正好等于 `year+authors+title = 5+5+5`，即"是一条真记录、但没有 DOI、没有声明 PDF、没有 OA 标记"——与"无关"无关。')
lines.push('')
lines.push('V2 把两者拆成两个字段：`relevance`（topic/object/method/sourceType/time 加权）与 `availability`（`OPEN_FULLTEXT_DECLARED` / `OA_FLAGGED_NO_DECLARED_FILE` / `CLOSED` / `UNKNOWN`）。`availability` 在代码上没有任何路径进入 `relevance`，见 `lib/relevance.js` 的 `availabilityOf()` 与 `scoreCandidate()`。')
lines.push('')
lines.push('## 6. 一个没修好的地方')
lines.push('')
const teacher = after.find((row) => row.entry.candidate.title.includes('乡村教师'))
if (teacher) {
  lines.push(`lead 标注为"切题"的「${String(teacher.entry.candidate.title).slice(0, 40)}…」改后排到 **#${teacher.rank}**（topic=${fmt(teacher.entry.dimensions.topic?.score)}、object=${fmt(teacher.entry.dimensions.object?.score)}）。`)
  lines.push('')
  lines.push('原因：词表把 `城乡`（query 里的研究对象）与 `乡村`（该文的研究对象）当成不同对象，object 记 0；而它照字面只覆盖 `数字`+`教育` 两个二字词，specificity 拿不到 `数字鸿沟` 那 4 个字。')
  lines.push('')
  lines.push('这是词法模型的真实边界，**没有**为了把这个案例掰回来去改权重或加规则——那才是调参。留作下一轮：`城乡/乡村/农村` 是否该给部分对象分，需要独立标注集验证。')
}

const markdown = `${lines.join('\n')}\n`
if (outPath) writeFileSync(resolve(outPath), markdown, 'utf8')
process.stdout.write(markdown)
process.exitCode = 0

function fmt(value) {
  return value === null || value === undefined ? '—' : Number(value).toFixed(2)
}
