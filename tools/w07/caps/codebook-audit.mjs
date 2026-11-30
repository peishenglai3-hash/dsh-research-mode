#!/usr/bin/env node
// codebook-audit.mjs — W07 caps (D3) lane, method C (qualitative).
//
// Three things this refuses:
//   1. a "code" that is really just the quotation rewritten (definition ≈ exemplar);
//   2. a code with no counterexample, i.e. a category that the material cannot
//      embarrass;
//   3. a corpus that quietly carries identifiers or private material.
// It also computes whether the researcher's literature-derived vocabulary outnumbers
// the vocabulary the material itself supplies — the "framework vs material" question
// the brief asks about, as a count rather than a self-assessment.
//
// Usage: node codebook-audit.mjs <codes.json> --material <material.json> [--out <report.json>]
import { readFileSync, writeFileSync } from 'node:fs';

const input = process.argv[2];
const flag = k => { const i = process.argv.indexOf('--' + k); return i > 0 ? process.argv[i + 1] : null; };
const matPath = flag('material'), outPath = flag('out');
if (!input || !matPath) { console.error('usage: codebook-audit.mjs <codes.json> --material <material.json> [--out <report.json>]'); process.exit(2); }

const norm = s => String(s || '').replace(/\s+/g, ' ').trim();
const codesDoc = JSON.parse(readFileSync(input, 'utf8'));
const mat = JSON.parse(readFileSync(matPath, 'utf8'));
const byId = new Map((mat.utterances || []).map(u => [u.id, u]));
const full = u => norm(u.text) + ' ' + norm(u.reply || '');
const problems = [];
const add = (id, msg) => problems.push(`${id}: ${msg}`);
const PROVENANCE = ['material', 'literature'];

// token overlap via character bigrams (works without a segmenter)
function bigrams(s) {
  const t = s.replace(/[^\p{L}\p{N}]/gu, '');
  const out = new Set();
  for (let i = 0; i < t.length - 1; i++) out.add(t.slice(i, i + 2));
  return out;
}
function jaccard(a, b) {
  const A = bigrams(a), B = bigrams(b);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const x of A) if (B.has(x)) inter++;
  return inter / (A.size + B.size - inter);
}

const REQ_REFLEX = ['priorFramework', 'whatMaterialActuallyDoes', 'frameworkPressure', 'selectionBias', 'whatICannotAccountFor', 'whatWouldFalsifyMyReading'];
const reflex = codesDoc.reflexivity || {};
for (const f of REQ_REFLEX) if (!String(reflex[f] || '').trim()) add('reflexivity', `missing '${f}'`);

const ethics = codesDoc.ethics || {};
if (ethics.privateMaterial !== false) add('ethics', 'privateMaterial must be declared false; private interview material is out of scope for this run');
if (ethics.identifiers !== 'removed') add('ethics', 'identifiers must be listed as removed');
if (!String(ethics.consentBasis || '').trim()) add('ethics', 'no stated basis for using the material');
for (const u of mat.utterances || []) {
  if (/@[^\s　]{2,}/.test(u.text || '') || /uid|https?:\/\//.test(u.text || '')) add(u.id, 'corpus item looks like it carries an identifier or a link');
}

const refCount = {};
for (const cx of codesDoc.counterexamples || []) {
  if (!cx.to || !codesDoc.codes.some(c => c.id === cx.to)) add('counterexamples', `targets unknown code '${cx.to}'`);
  if (!cx.utterance || !byId.has(cx.utterance)) add('counterexamples', `unknown utterance '${cx.utterance}'`);
  if (!String(cx.why || '').trim()) add('counterexamples', `counterexample for ${cx.to} has no reason`);
  refCount[cx.to] = (refCount[cx.to] || 0) + 1;
}

const prov = { material: 0, literature: 0 };
const rows = [];
for (const c of codesDoc.codes || []) {
  const id = c.id;
  if (!PROVENANCE.includes(c.provenance)) add(id, `provenance '${c.provenance}' not in vocabulary`);
  else prov[c.provenance] += 1;
  if (!String(c.definition || '').trim()) add(id, 'no definition');
  const ex = c.exemplars || [];
  if (!ex.length) add(id, 'no exemplar');
  for (const e of ex) {
    const u = byId.get(e.utterance);
    if (!u) { add(id, `exemplar references unknown utterance '${e.utterance}'`); continue; }
    if (norm(full(u)).indexOf(norm(e.quote)) < 0) add(id, `exemplar quote not verbatim in ${e.utterance}`);
    const ov = jaccard(c.definition, e.quote);
    if (ov > 0.5) add(id, `definition restates the exemplar (bigram overlap ${ov.toFixed(2)}) instead of naming an analytic category`);
  }
  const count = ex.length;
  if (count >= 3 && !refCount[id]) add(id, `major code (${count} exemplars) has no counterexample: a category the material cannot embarrass`);
  rows.push({ id, label: c.label, provenance: c.provenance, exemplars: count, counterexamples: refCount[id] || 0 });
}

const dominance = prov.literature > prov.material;
const report = {
  schema: 'w07-codebook-audit/1',
  case: codesDoc.case,
  codes: rows,
  provenance: prov,
  frameworkDominanceFlag: dominance,
  frameworkDominanceReading: dominance
    ? 'literature-derived codes outnumber material-derived ones: the researcher vocabulary is probably doing the work'
    : 'material-derived codes outnumber literature-derived ones by count — but the provenance label is the researcher\'s own attribution and cannot be independent evidence of it',
  problems,
  verdict: problems.length ? 'REJECT' : 'PASS',
};
if (outPath) writeFileSync(outPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
console.log(`CODES ${rows.length}  provenance material=${prov.material} literature=${prov.literature}`);
console.log(`FRAMEWORK-DOMINANCE flag=${dominance}`);
for (const r of rows) console.log(`  ${r.id} ${r.label}  prov=${r.provenance} ex=${r.exemplars} cx=${r.counterexamples}`);
if (problems.length) { console.log('PROBLEMS ' + problems.length); for (const p of problems) console.log('  - ' + p); }
console.log(problems.length ? 'CODEBOOK-AUDIT: REJECT' : 'CODEBOOK-AUDIT: PASS');
process.exit(problems.length ? 1 : 0);
