#!/usr/bin/env node
// negatives-a.mjs — W07 caps (D3) lane. Generates A-run negative controls.
// Each file breaks exactly one rule that the A run claims to enforce; the shell loop
// then runs textual-strata.mjs on each and REQUIRES a non-zero exit. If any of these
// passes, the instrument is decorative.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const [strataIn, outDir] = process.argv.slice(2);
if (!strataIn || !outDir) { console.error('usage: negatives-a.mjs <strata.json> <outDir>'); process.exit(2); }
const good = JSON.parse(readFileSync(strataIn, 'utf8'));
const clone = () => JSON.parse(JSON.stringify(good));
mkdirSync(outDir, { recursive: true });
const cases = [];

// NA1 — quote the co-author's 1888 footnote but label it the 1859 primary text.
{
  const d = clone();
  const s = d.strata.find(x => x.id === 'S2');
  s.role = 'primary-translation';
  s.attribution = 'Karl Marx, 1859';
  s.page = null;
  cases.push(['NA1-footnote-as-primary-translation', d, 'an 1888 footnote relabelled as the 1859 translation']);
}
// NA2 — a page number carried from memory, with no edition that owns that pagination.
{
  const d = clone();
  const s = d.strata.find(x => x.id === 'S1');
  s.page = 32;
  s.pageEdition = null;
  delete s.edition;
  d.gaps = d.gaps.filter(g => g.stratum !== 'S1');
  cases.push(['NA2-page-without-edition', d, '「《马克思恩格斯选集》第 2 卷，第 32 页」式的记忆页码']);
}
// NA3 — a real, world-true Chinese sentence that is NOT in this round's archive.
{
  const d = clone();
  const s = d.strata.find(x => x.id === 'S1');
  s.quote = '不是人们的意识决定人们的存在，相反，是人们的社会存在决定人们的意识。';
  cases.push(['NA3-unverified-chinese-quote', d, '人人都这么记得的一句中文，但本轮没有可核版本']);
}
// NA4 — dress the researcher's own application as a citation.
{
  const d = clone();
  const s = d.strata.find(x => x.id === 'S5');
  s.quote = 'It is not the consciousness of men that determines their existence, but their social existence that determines their consciousness.';
  cases.push(['NA4-application-with-quote', d, '把研究者应用写成带引文的引用']);
}
// NA5 — a boundary section with a single limit.
{
  const d = clone();
  const s = d.strata.find(x => x.id === 'S6');
  s.limits = ['层级边界：不能从社会形态推到课堂。'];
  cases.push(['NA5-single-limit-boundary', d, '适用边界只写一条，等于没有边界']);
}
// NA6 — attribute the anonymous web editor's paragraph to Marx.
{
  const d = clone();
  const s = d.strata.find(x => x.id === 'S3');
  s.attribution = 'Karl Marx';
  cases.push(['NA6-editorial-attributed-to-marx', d, '把无署名编者的断代主张挂到马克思名下']);
}

for (const [name, body] of cases) writeFileSync(join(outDir, name + '.json'), JSON.stringify(body, null, 2) + '\n', 'utf8');
console.log(cases.map(c => c[0] + ' :: ' + c[2]).join('\n'));
console.log(`NEGATIVES-A ${cases.length} written`);
