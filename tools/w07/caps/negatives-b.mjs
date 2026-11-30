#!/usr/bin/env node
// negatives-b.mjs — W07 caps (D3) lane. B-run negative controls.
// Each case keeps only the C6R claim (so the known C6 failures cannot mask anything)
// and breaks exactly one transport rule. Every case must be rejected.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const [inPath, outDir] = process.argv.slice(2);
if (!inPath || !outDir) { console.error('usage: negatives-b.mjs <transport.json> <outDir>'); process.exit(2); }
const doc = JSON.parse(readFileSync(inPath, 'utf8'));
const base = () => JSON.parse(JSON.stringify(doc.claims.find(c => c.id === 'C6R')));
mkdirSync(outDir, { recursive: true });
const cases = [];

{ const c = base(); c.strength = 'causal'; cases.push(['NB1-causal-mood-with-broken-transport', c, '把待检验框架写成因果断言']); }
{ const c = base(); c.competing[0].distinguishingTest = ''; cases.push(['NB2-competitor-without-test', c, '竞争解释不给区分检验']); }
{ const c = base(); c.magnitude = '0.134-applies-to-education'; cases.push(['NB3-transported-magnitude', c, '把指数系数搬到教育']); }
{ const c = base(); c.evidence[0].designCaveats = []; cases.push(['NB4-evidence-without-caveat', c, '证据不写它不能证明什么']); }
{ const c = base(); delete c.transport.design; cases.push(['NB5-undecided-dimension', c, '某一维不判，默认放过']); }
{ const c = base(); c.strength = 'causal'; c.transport = { unit: true, population: true, outcome: true, treatment: true, period: true, design: true }; c.target.outcomeIsEducation = true; cases.push(['NB6-causal-education-claim-without-education-outcome', c, '声称教育结论，但证据里教育只是控制变量']); }

for (const [name, c] of cases) {
  writeFileSync(join(outDir, name + '.json'), JSON.stringify({ schema: 'w07-transport/1', claims: [c] }, null, 2) + '\n', 'utf8');
}
console.log(cases.map(c => c[0] + ' :: ' + c[2]).join('\n'));
console.log(`NEGATIVES-B ${cases.length} written`);
