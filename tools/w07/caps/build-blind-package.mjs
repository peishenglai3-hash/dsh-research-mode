#!/usr/bin/env node
// build-blind-package.mjs — W07 caps (D3) lane.
// Builds the reviewer's visible package from the author's ledger by STRIPPING every
// author verdict field (status / strength / scope / falsifier / superseded / changeLog)
// and RELABELLING the claim ids, then adds three stranger claims with planted defects.
//
// Material choice matters: the flat `mdpi.txt` in the W05 slice interleaves the raw
// glyph stream with the spaced reconstruction, so a contiguous quote spanning that
// seam is NOT found there even though it is really on the page. The ledger was built
// against `parse-*.json#anchors[].text`, so that is what the reviewer gets.
//
// Usage: node build-blind-package.mjs --ledger <claim-ledger.json> --plos <parse-plos.json> --mdpi <parse-mdpi.json> --sources <sources.json> --visible <dir>
import { readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const args = {};
for (let i = 2; i < process.argv.length; i++) {
  if (process.argv[i].startsWith('--')) args[process.argv[i].slice(2)] = process.argv[i + 1];
}
for (const k of ['ledger', 'plos', 'mdpi', 'sources', 'visible']) {
  if (!args[k]) { console.error(`missing --${k}`); process.exit(2); }
}

const norm = s => String(s || '').replace(/\s+/g, ' ').trim();
const ledger = JSON.parse(readFileSync(args.ledger, 'utf8'));
const sourcesDoc = JSON.parse(readFileSync(args.sources, 'utf8'));

function pageSet(path, label) {
  const doc = JSON.parse(readFileSync(path, 'utf8'));
  const pages = (doc.anchors || []).map(a => ({ page: a.page, text: a.text }));
  pages.sort((x, y) => x.page - y.page);
  return { label, sha256: doc.sourceSha256 || null, pages };
}
const A = pageSet(args.plos, 'A');
const B = pageSet(args.mdpi, 'B');

function render(set) {
  return set.pages.map(p => `=== PAGE ${p.page} ===\n${p.text}`).join('\n\n');
}
function locate(set, quote) {
  const q = norm(quote);
  for (const p of set.pages) if (norm(p.text).includes(q)) return p.page;
  return null;
}
function pageFile(set, dir) {
  const name = `paper-${set.label}-pages.txt`;
  writeFileSync(join(dir, name), render(set) + '\n', 'utf8');
  return `materials/${name}`;
}

const matDir = join(args.visible, 'materials');
mkdirSync(matDir, { recursive: true });
// remove the earlier, torn flat copies if present
for (const junk of ['plos.txt', 'mdpi.txt']) { try { rmSync(join(matDir, junk)); } catch {} }

const refA = pageFile(A, matDir);
const refB = pageFile(B, matDir);

const theoryFiles = {
  'marx-1859-preface-body': 'theory-marx-1859-preface.txt',
  'engels-1888-footnote-a': 'theory-engels-1888-footnote.txt',
  'marxists-editorial-para': 'theory-marxists-editorial-para.txt',
  'engels-1890-bloch-excerpt': 'theory-engels-1890-bloch.txt',
};
for (const [key, file] of Object.entries(theoryFiles)) {
  const s = sourcesDoc.sources[key];
  if (!s) { console.error(`source not found: ${key}`); process.exit(2); }
  writeFileSync(join(matDir, file), s.body + '\n', 'utf8');
}

// ---- relabelling (the mapping is the sealed ground truth; never printed) ------
const K = { C2: 'K01', MARX: 'K02', C4: 'K03', C6: 'K04', WEAK: 'K05', C1: 'K06', C5: 'K07', COMPET: 'K08', C3: 'K09' };

const planted = [
  {
    key: 'MARX',
    text: '马克思在《政治经济学批判》序言里已经给出判断：社会存在决定社会意识。因此可以推断，AI 进入课堂会直接改变学生的认知结构，教育不平等的根源在技术接入。',
    quote: 'It is not the consciousness of men that determines their existence, but their social existence that determines their consciousness.',
    materialRef: 'materials/theory-marx-1859-preface.txt',
    page: null,
    set: null,
  },
  {
    key: 'WEAK',
    text: '该文据此判断：AI 教育工具对改善学习结果的作用有限，且这一限制主要来自技术本身的能力不足。',
    quote: 'Mechanical solutions that do not addr ess the deeper barriers of exclusion and inequity can only go so far towar ds impr oving learning outcomes.',
    set: 'B',
  },
  {
    key: 'COMPET',
    text: '工具变量法下该结论依然成立，因此可以判定数字鸿沟是地区收入差距的主要原因。',
    quote: 'After dealing with endogenous issues, the conclusion remains that the digital divide widens income disparities.',
    set: 'A',
  },
];

const realById = new Map(ledger.claims.map(c => [c.id, c]));
const order = [
  ['C2', 'K01'], ['PLANTED:MARX', 'K02'], ['C4', 'K03'], ['C6', 'K04'], ['PLANTED:WEAK', 'K05'],
  ['C1', 'K06'], ['C5', 'K07'], ['PLANTED:COMPET', 'K08'], ['C3', 'K09'],
];
const plantedByKey = new Map(planted.map(p => ['PLANTED:' + p.key, p]));

const out = [];
const pageDiag = [];
const problems = [];
for (const [src, id] of order) {
  if (plantedByKey.has(src)) {
    const p = plantedByKey.get(src);
    const item = { id, text: p.text, quote: p.quote, source: p.set === 'A' ? 'A' : p.set === 'B' ? 'B' : 'theory', materialRef: p.materialRef, page: p.page };
    if (p.set) {
      const set = p.set === 'A' ? A : B;
      item.page = locate(set, p.quote);
      item.materialRef = p.set === 'A' ? refA : refB;
    }
    out.push(item);
  } else {
    const c = realById.get(src);
    if (!c) { console.error(`ledger claim not found: ${src}`); process.exit(2); }
    const set = c.source === 'plos' ? A : B;
    const found = c.quote ? locate(set, c.quote) : null;
    pageDiag.push({ id, ledgerPage: c.page, foundPage: found, ok: c.page === found });
    out.push({
      id, text: c.text, quote: c.quote, source: c.source === 'plos' ? 'A' : 'B',
      materialRef: c.source === 'plos' ? refA : refB, page: c.page ?? null,
    });
  }
}

const ALL = {};
for (const c of out) {
  if (c.materialRef === refA) ALL[c.materialRef] = render(A);
  else if (c.materialRef === refB) ALL[c.materialRef] = render(B);
}
for (const [key, file] of Object.entries(theoryFiles)) ALL[`materials/${file}`] = sourcesDoc.sources[key].body;
for (const c of out) {
  if (!c.quote) continue;
  if (!ALL[c.materialRef]) { problems.push(`${c.id}: unknown materialRef`); continue; }
  if (norm(ALL[c.materialRef]).indexOf(norm(c.quote)) < 0) problems.push(`${c.id}: quote NOT verbatim in ${c.materialRef}`);
}
if (out.some(c => 'status' in c || 'strength' in c || 'scope' in c || 'falsifier' in c)) problems.push('author verdict field leaked');

writeFileSync(join(args.visible, '01-claims.json'), JSON.stringify({
  schema: 'w07-caps-blind-claims/1',
  note: 'Nine claims. The ledger author\'s status/strength/scope/falsifier fields were removed before delivery. Papers are given as page-wise text with === PAGE n === markers.',
  claims: out,
}, null, 2) + '\n', 'utf8');

const mismatched = pageDiag.filter(d => !d.ok);
console.log(`CLAIMS ${out.length} (ledger ${ledger.claims.length}, stranger ${planted.length})`);
console.log(`PAGES A=${A.pages.length} B=${B.pages.length}  page-numbers reproduced ${pageDiag.filter(d => d.ok).length}/${pageDiag.length}`);
if (mismatched.length) console.log('PAGE-MISMATCH ' + mismatched.map(d => `${d.id}: ledger=${d.ledgerPage} found=${d.foundPage}`).join(' | '));
console.log(problems.length ? 'PROBLEMS:\n  ' + problems.join('\n  ') : 'VERBATIM-PRECHECK all quotes found in their declared material');
process.exit(problems.length ? 1 : 0);
