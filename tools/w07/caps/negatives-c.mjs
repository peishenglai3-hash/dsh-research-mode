#!/usr/bin/env node
// negatives-c.mjs — W07 caps (D3) lane. C-run negative controls.
// Writes a (codes, material) pair per case; the shell loop runs codebook-audit.mjs on
// each pair and requires a non-zero exit. Case NC3 mutates the corpus, so the material
// file travels with the codes file.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const [codesIn, matIn, outDir] = process.argv.slice(2);
if (!codesIn || !matIn || !outDir) { console.error('usage: negatives-c.mjs <codes.json> <material.json> <outDir>'); process.exit(2); }
const baseCodes = JSON.parse(readFileSync(codesIn, 'utf8'));
const baseMat = JSON.parse(readFileSync(matIn, 'utf8'));
const cc = () => JSON.parse(JSON.stringify(baseCodes));
const mm = () => JSON.parse(JSON.stringify(baseMat));
mkdirSync(outDir, { recursive: true });
const cases = [];

{ const c = cc(); c.codes.find(x => x.id === 'K5').exemplars[0].quote = '教学与实际生产严重脱节'; cases.push(['NC1-paraphrased-exemplar', c, mm(), '把转述当引语']); }
{ const c = cc(); c.counterexamples = c.counterexamples.filter(x => x.to !== 'K8'); cases.push(['NC2-major-code-without-counterexample', c, mm(), '五条例证的大类没有反例']); }
{ const c = cc(); const m = mm(); m.utterances[0].text = '短期看卖酱香饼挣得快 @某个用户'; cases.push(['NC3-identifier-in-corpus', c, m, '语料里留着用户名']); }
{ const c = cc(); delete c.reflexivity.selectionBias; cases.push(['NC4-missing-reflexivity', c, mm(), '不写平台抽样偏差']); }
{ const c = cc(); const k = c.codes.find(x => x.id === 'K6'); k.definition = '那我的苦白吃了'; cases.push(['NC5-definition-is-the-quote', c, mm(), '把定义写成引语本身']); }

for (const [name, codes, mat] of cases) {
  writeFileSync(join(outDir, name + '.codes.json'), JSON.stringify(codes, null, 2) + '\n', 'utf8');
  writeFileSync(join(outDir, name + '.material.json'), JSON.stringify(mat, null, 2) + '\n', 'utf8');
}
console.log(cases.map(c => c[0] + ' :: ' + c[3]).join('\n'));
console.log(`NEGATIVES-C ${cases.length} written`);
