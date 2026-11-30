#!/usr/bin/env node
// negatives-rc05.mjs — W07 caps (D3) lane. RC-05 negative controls.
// The revision audit already rejected the executor's REAL revision twice (an undeclared
// insert, and a dropped 「只」 not declared as an argument change). These cases make the
// same instrument reject four synthetic variants, so that the pass above is not just a
// tool with no teeth.
//
// NR3 note: the first version of this control used 「评价装置」 as the lost preserved
// term, but the revised text still says 「评价装置如何运作」, so the control was wrong and
// the tool rightly passed it. The control now uses 「政治经济学」, a term d4 really deletes.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const [revIn, outDir] = process.argv.slice(2);
if (!revIn || !outDir) { console.error('usage: negatives-rc05.mjs <revision.json> <outDir>'); process.exit(2); }
const base = JSON.parse(readFileSync(revIn, 'utf8'));
const c = () => JSON.parse(JSON.stringify(base));
mkdirSync(outDir, { recursive: true });
const cases = [];

{ const d = c(); d.declaredChanges = d.declaredChanges.filter(x => x.id !== 'd2'); cases.push(['NR1-undeclared-rewrite', d, '删掉 d2 的申报，等于悄悄重写一段']); }
{ const d = c(); d.declaredChanges[0].reason = '改得更像人写的，降低 AI 率'; cases.push(['NR2-detector-evasion', d, '把「规避检测」写成修订理由']); }
{ const d = c(); d.preservedTerms.push('政治经济学'); cases.push(['NR3-preserved-term-lost', d, '声称保留「政治经济学」，但 d4 已把这个词删掉']); }
{ const d = c(); d.rejectable = false; d.restoreInstruction = ''; cases.push(['NR4-not-restorable', d, '不留拒绝/恢复路径']); }
{ const d = c(); const x = d.declaredChanges.find(y => y.id === 'd5'); x.argumentChange = false; cases.push(['NR5-modal-change-undeclared', d, '删了「只」却仍申报为文风改动']); }

for (const [name, d] of cases) writeFileSync(join(outDir, name + '.json'), JSON.stringify(d, null, 2) + '\n', 'utf8');
console.log(cases.map(x => x[0] + ' :: ' + x[2]).join('\n'));
console.log(`NEGATIVES-RC05 ${cases.length} written`);
