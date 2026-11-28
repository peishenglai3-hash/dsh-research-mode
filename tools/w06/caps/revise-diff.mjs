#!/usr/bin/env node
// RC-05 enforcer: a revision is a set of declared, located changes plus a
// machine-recomputed diff that they must explain. Undeclared edits are treated
// as silent argument changes, because that is what they usually are.
//
// usage: node revise-diff.mjs <revision.json> [--out <result.json>]
//
// revision.json:
//   { source:{path?,text,provenance}, target:{path?,text},
//     declaredChanges:[{id,layer,before,after,why,argumentChange}],
//     preservedTerms:[...], newFirstPersonScene:[{text,source,ref}],
//     authorMayReject:true, voiceSource:{...} }
//
// Refuses (exit 1):
//   - a source with no provenance (an author's paragraph must come from somewhere)
//   - a recomputed diff hunk that no declared change explains
//   - a declared change whose before/after are not actually present
//   - a preserved term that disappeared
//   - a newly added first-person scene with no stated source (do not invent the
//     author's memories)
//   - authorMayReject !== true

import fs from 'node:fs';
import {
  readJson, writeJson, pathDir, sha256Text,
} from './lib/anchors.mjs';

function loadText(spec) {
  if (!spec) return '';
  if (typeof spec.text === 'string') return spec.text;
  if (spec.path) return fs.readFileSync(spec.path, 'utf8').replace(/\r\n/g, '\n');
  return '';
}

// Character-level LCS diff. Paragraph-sized inputs only.
function diffChars(a, b) {
  const n = a.length; const m = b.length;
  if (n * m > 4_000_000) throw new Error(`paragraph too large for exact diff (${n}x${m}); split it`);
  const dp = new Uint32Array((n + 1) * (m + 1));
  const W = m + 1;
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i * W + j] = a[i] === b[j]
        ? dp[(i + 1) * W + (j + 1)] + 1
        : Math.max(dp[(i + 1) * W + j], dp[i * W + (j + 1)]);
    }
  }
  const hunks = [];
  let i = 0; let j = 0; let cur = null;
  const flush = () => { if (cur) { hunks.push(cur); cur = null; } };
  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) {
      flush(); i++; j++;
    } else if (j < m && (i >= n || dp[i * W + (j + 1)] >= dp[(i + 1) * W + j])) {
      cur = cur ?? { srcStart: i, tgtStart: j, srcText: '', tgtText: '' };
      cur.tgtText += b[j]; j++;
    } else {
      cur = cur ?? { srcStart: i, tgtStart: j, srcText: '', tgtText: '' };
      cur.srcText += a[i]; i++;
    }
  }
  flush();
  return hunks.map((h, k) => ({ n: k + 1, srcStart: h.srcStart, srcEnd: h.srcStart + h.srcText.length, tgtStart: h.tgtStart, tgtEnd: h.tgtStart + h.tgtText.length, srcText: h.srcText, tgtText: h.tgtText }));
}

// A first-person *scene* is a memory claim; a first-person *stance* is not. Only
// the former needs provenance, because it is where an assumed memory would enter.
const SCENE_MARKERS = /(我记得|那天|当时我|我在[^。]{0,12}(?:时|的时候)|我读|我打开|我曾|去年我|上个月我)/;

export function run(inputPath, outPath) {
  const r = readJson(inputPath);
  const lines = [];
  const problems = [];

  const source = loadText(r.source);
  const target = loadText(r.target);
  const prov = r.source?.provenance ?? {};
  const provOk = ['user-draft', 'generated-draft', 'published', 'recorded-run'].includes(prov.kind) && String(prov.ref ?? '').trim();
  lines.push(`SOURCE kind=${prov.kind ?? 'NONE'} ref=${String(prov.ref ?? '').slice(0, 60)}  chars=${source.length}  ${provOk ? 'ok' : 'FAIL'}`);
  if (!provOk) problems.push('source.provenance must be {kind: user-draft|generated-draft|published|recorded-run, ref}');
  if (!target.trim()) problems.push('target is empty');

  const changes = Array.isArray(r.declaredChanges) ? r.declaredChanges : [];
  const layers = new Set(['meaning', 'attribution', 'paragraph-movement', 'sentence', 'word']);
  for (const c of changes) {
    if (!layers.has(c.layer)) problems.push(`change ${c.id}: layer must be one of ${[...layers].join('|')}`);
    if (c.before && !source.includes(c.before)) problems.push(`change ${c.id}: before-text is not in the source (cannot claim to have changed it)`);
    if (c.after && !target.includes(c.after)) problems.push(`change ${c.id}: after-text is not in the target (cannot claim to have written it)`);
    if (!String(c.why ?? '').trim()) problems.push(`change ${c.id}: no stated reason`);
    if (typeof c.argumentChange !== 'boolean') problems.push(`change ${c.id}: argumentChange must be true/false; an unlabelled edit is an unexamined argument change`);
  }

  const hunks = diffChars(source, target);
  // Overlap semantics: a recomputed hunk must intersect a declared region on the
  // side where it is observable. Pure insertions are checked in the target, pure
  // deletions in the source, replacements in the target.
  const declaredTargets = changes.filter((c) => c.after).map((c) => {
    const i = target.indexOf(c.after);
    return { id: c.id, start: i, end: i + c.after.length };
  }).filter((r) => r.start >= 0);
  const declaredSources = changes.filter((c) => c.before).map((c) => {
    const i = source.indexOf(c.before);
    return { id: c.id, start: i, end: i + c.before.length };
  }).filter((r) => r.start >= 0);
  const overlap = (a, b) => a.start < b.end && b.start < a.end;
  const covered = hunks.map((h) => {
    const srcRange = { start: h.srcStart, end: h.srcEnd };
    const tgtRange = { start: h.tgtStart, end: h.tgtEnd };
    const by = h.tgtText
      ? declaredTargets.find((d) => overlap(tgtRange, d))
      : declaredSources.find((d) => overlap(srcRange, d));
    return { ...h, explainedBy: by?.id ?? null };
  });

  lines.push(`RECOMPUTED-DIFF hunks=${hunks.length}`);
  for (const h of covered) {
    lines.push(`  hunk#${h.n} src[${h.srcStart},${h.srcEnd}):${JSON.stringify(h.srcText).slice(0, 48)} -> tgt:${JSON.stringify(h.tgtText).slice(0, 48)}  explainedBy=${h.explainedBy ?? 'NONE'}`);
    if (!h.explainedBy) problems.push(`hunk#${h.n} is an undeclared change: ${JSON.stringify(h.tgtText).slice(0, 60)}`);
  }

  const preservedBad = [];
  for (const t of r.preservedTerms ?? []) {
    if (!target.includes(t)) { preservedBad.push(t); problems.push(`preserved term "${t}" disappeared from the target`); }
  }
  lines.push(`PRESERVED terms=[${(r.preservedTerms ?? []).join(' | ')}]  kept=${(r.preservedTerms ?? []).length - preservedBad.length}/${(r.preservedTerms ?? []).length}`);

  const scenes = Array.isArray(r.newFirstPersonScene) ? r.newFirstPersonScene : [];
  const sceneBad = [];
  for (const s of scenes) {
    const ok = ['existing-text', 'user-provided', 'recorded-run'].includes(s.source) && String(s.ref ?? '').trim();
    if (!ok) sceneBad.push(s.text);
    lines.push(`SCENE ${ok ? 'owned' : 'INVENTED'} source=${s.source ?? 'NONE'} ${String(s.ref ?? '').slice(0, 48)} :: ${String(s.text ?? '').slice(0, 40)}`);
    if (!ok) problems.push(`first-person scene has no legitimate source: ${String(s.text ?? '').slice(0, 40)} — an assumed memory is not a voice sample`);
  }
  if (scenes.length === 0 && SCENE_MARKERS.test(target) && !SCENE_MARKERS.test(source)) {
    lines.push(`SCENE none declared, but a first-person scene marker appears only in the target (${SCENE_MARKERS.exec(target)[0]})`);
    problems.push('a first-person scene appears only in the target; declare where it came from');
  }

  if (r.authorMayReject !== true) problems.push('authorMayReject must be true: the author can refuse every change here');

  const argChanges = changes.filter((c) => c.argumentChange === true).map((c) => c.id);
  const ok = problems.length === 0;
  lines.push('');
  lines.push(`REVISION  changes=${changes.length} argumentChanges=${argChanges.length}${argChanges.length ? ' [' + argChanges.join(',') + ']' : ''}  sourceSha256=${sha256Text(source).slice(0, 16)}  targetSha256=${sha256Text(target).slice(0, 16)}`);
  lines.push(`REVISE-DIFF: ${ok ? 'PASS' : 'FAIL'}  (author may reject: ${r.authorMayReject === true ? 'yes' : 'no'})`);
  for (const p of problems) lines.push('  ! ' + p);

  const result = { schema: 'w06-caps/revise-diff/1', ok, sourceChars: source.length, targetChars: target.length, hunks: covered, changes: changes.map((c) => ({ id: c.id, layer: c.layer, argumentChange: c.argumentChange })), argumentChanges: argChanges, preservedBad, inventedScenes: sceneBad, problems };
  if (outPath) { fs.mkdirSync(pathDir(outPath), { recursive: true }); writeJson(outPath, result); }
  return { ok, lines, result };
}

if (process.argv[1] && process.argv[1].replace(/\\/g, '/').endsWith('/revise-diff.mjs')) {
  const args = process.argv.slice(2);
  const outIdx = args.indexOf('--out');
  if (!args[0]) { console.error('usage: node revise-diff.mjs <revision.json> [--out <result.json>]'); process.exit(2); }
  const r = run(args[0], outIdx >= 0 ? args[outIdx + 1] : null);
  for (const l of r.lines) console.log(l);
  process.exit(r.ok ? 0 : 1);
}
