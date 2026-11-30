#!/usr/bin/env node
// Render reading notes from notes.json. Quotes are copied out of the JSON, never
// retyped — hand-typed quotes are how a note silently stops matching its source.
//
// usage: node render-notes.mjs <notes.json> <out.md>

import fs from 'node:fs';
import { readJson, pathDir } from './lib/anchors.mjs';

const [input, out] = process.argv.slice(2);
if (!input || !out) { console.error('usage: node render-notes.mjs <notes.json> <out.md>'); process.exit(2); }

const n = readJson(input);
const L = [];
L.push(`# ${n.topic ?? 'Reading notes'}`);
L.push('');
L.push(`> run=${n.run ?? '-'} · produced=${n.producedAt ?? '-'} · operator=${n.operator ?? '-'}`);
L.push('> 本文件的每一条引文都由 `notes.json` 直接渲染，未经手打重抄；逐字性由 `anchor-check.mjs` 对 hash 固定的 PDF 页文本校验。');
L.push('');
L.push('## 来源');
L.push('');
L.push('| key | 文献 | pages | sha256 (前 16) |');
L.push('|---|---|---|---|');
for (const s of n.sources ?? []) L.push(`| ${s.key} | ${s.label} | ${s.pages} | \`${String(s.sha256).slice(0, 16)}\` |`);
L.push('');
L.push(`## 直接锚点（${(n.anchors ?? []).length}）`);
L.push('');
for (const a of n.anchors ?? []) {
  L.push(`### ${a.id} · ${a.source} p${a.page} @${a.offset}`);
  L.push('');
  L.push('> ' + a.quote);
  L.push('');
  L.push(String(a.gloss ?? ''));
  L.push('');
}
L.push(`## 推断（${(n.inferences ?? []).length}）`);
L.push('');
L.push('推断可以不成立；它不能冒充引文。');
L.push('');
for (const i of n.inferences ?? []) {
  L.push(`- **${i.id}** ← [${(i.from ?? []).join(', ')}]  ${i.statement}`);
  L.push(`  - 升级条件：${i.needs}`);
}
L.push('');
L.push(`## 未决（${(n.unknowns ?? []).length}）`);
L.push('');
L.push('这些是空位，不是待引用的结论；任何一条被补写成来源事实，本文档就作废。');
L.push('');
for (const u of n.unknowns ?? []) {
  L.push(`- **${u.id}** ${u.question}`);
  L.push(`  - 为什么来源答不了：${u.why}`);
  L.push(`  - 什么能解决：${u.whatWouldResolve}`);
  L.push(`  - 相关锚点：${(u.relatesTo ?? []).join(', ') || '—'}`);
}
L.push('');
L.push('## 复检');
L.push('');
L.push('```powershell');
L.push('node tools/w06/caps/anchor-check.mjs <this notes.json> --out <result.json>');
L.push('```');
L.push('');
fs.mkdirSync(pathDir(out), { recursive: true });
fs.writeFileSync(out, L.join('\n'), 'utf8');
console.log(`rendered ${out}  anchors=${(n.anchors ?? []).length} inferences=${(n.inferences ?? []).length} unknowns=${(n.unknowns ?? []).length}`);
