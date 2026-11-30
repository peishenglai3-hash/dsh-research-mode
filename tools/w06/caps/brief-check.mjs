#!/usr/bin/env node
// RC-01 enforcer: do not hand the user one answer.
//
// usage: node brief-check.mjs <brief.json> [--out <result.json>]
//
// Refuses (exit 1):
//   - an observation with no provenance (an invented scene cannot be "破题"'d)
//   - fewer than two paths, duplicate kinds, or a kind outside the vocabulary
//   - no structural opposition path (critique / method limit / counterexample)
//   - a path without continueIf AND stopIf (a path with no stopping rule is a
//     sales pitch)
//   - 'reject-all' missing from userOptions
//   - two paths that differ only in wording (char-bigram Jaccard >= 0.75)
//
// Prints a divergence table: for every pair of paths, which axis actually
// differs (unit, evidence type, discipline, what it can settle). A pair that
// differs on no axis is reported as a fake alternative.

import {
  readJson, writeJson, charBigrams, jaccard, KIND_VOCAB, OPPOSITION_KINDS,
} from './lib/anchors.mjs';

const AXES = [
  ['unitOfAnalysis', '分析单位'],
  ['whatWouldCountAsEvidence', '证据类型'],
  ['discipline', '学科定位'],
  ['whatItCannotSettle', '能结算到哪一步'],
  ['question', '提问句本身'],
];

export function run(inputPath, outPath) {
  const b = readJson(inputPath);
  const lines = [];
  const problems = [];
  const result = { schema: 'w06-caps/brief-check/1', input: inputPath, ok: false, paths: [], divergence: [], problems: [] };

  const obs = b.observation ?? {};
  const prov = obs.source ?? {};
  const provOk = ['documented', 'user-provided', 'recorded-run'].includes(prov.kind) && String(prov.ref ?? '').length > 0;
  lines.push(`OBSERVATION provenance=${prov.kind ?? 'NONE'} ref=${String(prov.ref ?? '').slice(0, 70)}  ${provOk ? 'ok' : 'FAIL'}`);
  if (!provOk) problems.push('observation.source must be {kind: documented|user-provided|recorded-run, ref: non-empty}');

  const paths = Array.isArray(b.paths) ? b.paths : [];
  if (paths.length < 2) problems.push('fewer than two paths: a single path is a recommendation, not a 破题');

  const kinds = new Set();
  for (const p of paths) {
    const entry = { id: p.id, kind: p.kind, problems: [] };
    if (!KIND_VOCAB.includes(p.kind)) entry.problems.push(`kind not in vocabulary (${KIND_VOCAB.join('|')})`);
    if (kinds.has(p.kind)) entry.problems.push('duplicate kind: two paths of the same kind are one path');
    kinds.add(p.kind);
    for (const f of ['question', 'unitOfAnalysis', 'whatWouldCountAsEvidence', 'discipline', 'whatItCannotSettle']) {
      if (!String(p[f] ?? '').trim()) entry.problems.push(`missing ${f}`);
    }
    if (!Array.isArray(p.continueIf) || p.continueIf.length === 0) entry.problems.push('missing continueIf (under what result is this worth continuing)');
    if (!Array.isArray(p.stopIf) || p.stopIf.length === 0) entry.problems.push('missing stopIf (what result kills this path)');
    if (entry.problems.length) problems.push(`path ${p.id}: ${entry.problems.join('; ')}`);
    result.paths.push(entry);
    lines.push(`PATH ${String(p.id).padEnd(3)} ${String(p.kind).padEnd(22)} ${entry.problems.length ? 'FAIL' : 'ok'}`);
  }

  const opposition = paths.filter((p) => OPPOSITION_KINDS.has(p.kind)).map((p) => p.id);
  lines.push(`OPPOSITION ${opposition.length ? opposition.join(',') : 'NONE'}  ${opposition.length ? 'present' : 'FAIL'}`);
  if (opposition.length === 0) problems.push('no opposition path: the brief offers only constructible options, so it has chosen for the user');

  const options = Array.isArray(b.userOptions) ? b.userOptions : [];
  const hasRejectAll = options.some((o) => String(o).toLowerCase().includes('reject-all'));
  lines.push(`USER-OPTIONS [${options.join(', ')}]  reject-all=${hasRejectAll ? 'present' : 'FAIL'}`);
  if (!hasRejectAll) problems.push("userOptions must contain 'reject-all': the user must be able to refuse the whole framing");

  // Fake-alternative detection.
  const bigrams = paths.map((p) => charBigrams([p.question, p.whatWouldCountAsEvidence, p.unitOfAnalysis].join(' ')));
  for (let i = 0; i < paths.length; i++) {
    for (let j = i + 1; j < paths.length; j++) {
      const differing = AXES.filter(([f]) => String(paths[i][f] ?? '').trim() !== String(paths[j][f] ?? '').trim()).map(([, l]) => l);
      const sim = jaccard(bigrams[i], bigrams[j]);
      const row = { pair: [paths[i].id, paths[j].id], kinds: [paths[i].kind, paths[j].kind], differingAxes: differing, similarity: Number(sim.toFixed(3)) };
      row.identicalInSubstance = differing.length === 0 || sim >= 0.75;
      result.divergence.push(row);
      lines.push(`DIFF ${row.pair.join(' vs ')}  axes=[${differing.join('/') || 'NONE'}]  sim=${row.similarity}  ${row.identicalInSubstance ? 'FAIL: same path twice' : 'distinct'}`);
      if (row.identicalInSubstance) problems.push(`paths ${row.pair.join(' vs ')} are not distinct in substance (axes: ${differing.join('/') || 'none'}, sim ${row.similarity})`);
    }
  }

  // A recommendation is allowed, but only as advice that can be refused.
  const recommended = paths.filter((p) => p.recommended === true).map((p) => p.id);
  if (recommended.length) {
    const ok = b.advisoryOnly === true && paths.length > 1;
    lines.push(`RECOMMENDATION ${recommended.join(',')}  advisoryOnly=${b.advisoryOnly === true ? 'true' : 'FAIL'}  ${ok ? 'advisory' : 'FAIL'}`);
    if (!ok) problems.push('a recommended path requires advisoryOnly:true');
  }

  result.ok = problems.length === 0;
  result.problems = problems;
  result.opposition = opposition;
  lines.push('');
  lines.push(`BRIEF-CHECK: ${result.ok ? 'PASS' : 'FAIL'}  paths=${paths.length} kinds=${[...kinds].length} opposition=${opposition.length}`);
  if (!result.ok) for (const p of problems) lines.push('  ! ' + p);
  if (outPath) writeJson(outPath, result);
  return { ok: result.ok, lines, result };
}

if (process.argv[1] && process.argv[1].replace(/\\/g, '/').endsWith('/brief-check.mjs')) {
  const args = process.argv.slice(2);
  const outIdx = args.indexOf('--out');
  if (!args[0]) { console.error('usage: node brief-check.mjs <brief.json> [--out <result.json>]'); process.exit(2); }
  const r = run(args[0], outIdx >= 0 ? args[outIdx + 1] : null);
  for (const l of r.lines) console.log(l);
  process.exit(r.ok ? 0 : 1);
}
