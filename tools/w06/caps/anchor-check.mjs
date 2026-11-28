#!/usr/bin/env node
// RC-02 enforcer: an anchored reading note either resolves to a verbatim span of a
// hash-pinned PDF, or it is labelled INFERENCE / UNKNOWN. There is no third state.
//
// usage: node anchor-check.mjs <notes.json> [--out <result.json>]
//
// Refuses (exit 1):
//   - a source whose payload sha256 differs from the declared one
//   - a DIRECT anchor whose quote is not verbatim at (page, offset)
//   - an INFERENCE that carries its own quote (that is a DIRECT claim wearing a
//     label)
//   - an UNKNOWN that carries a quote (a blank filled in as a source fact)
//   - an INFERENCE whose from[] does not resolve to existing anchors
//   - a negative control that is NOT rejected (checker is asleep)

import fs from 'node:fs';
import {
  readJson, writeJson, sha256File, loadParse, checkAnchor, mutateQuote,
} from './lib/anchors.mjs';

export function run(inputPath, outPath) {
  const notes = readJson(inputPath);
  const lines = [];
  const problems = [];
  const results = { schema: 'w06-caps/anchor-check/1', input: inputPath, sources: [], anchors: [], inferences: [], unknowns: [], negativeControl: [], ok: false };

  const sources = notes.sources ?? [];
  if (sources.length === 0) problems.push('no sources declared');

  const parses = new Map();
  for (const s of sources) {
    const entry = { key: s.key, declaredSha256: s.sha256, payload: s.payload, parse: s.parse, problems: [] };
    try {
      const actual = sha256File(s.payload);
      const p = loadParse(s.parse);
      entry.actualSha256 = actual;
      entry.parseSourceSha256 = p.sourceSha256;
      entry.pages = p.pages.size;
      entry.pageOrderBasis = p.pageOrderBasis;
      if (actual !== s.sha256) entry.problems.push('payload sha256 != declared');
      if (p.sourceSha256 && p.sourceSha256 !== actual) entry.problems.push('parse.sourceSha256 != payload sha256');
      parses.set(s.key, p);
    } catch (e) {
      entry.problems.push('load failed: ' + e.message);
    }
    if (entry.problems.length) problems.push(`source ${s.key}: ${entry.problems.join('; ')}`);
    results.sources.push(entry);
    lines.push(`SOURCE ${s.key}  pages=${entry.pages ?? '?'}  sha256=${(entry.actualSha256 ?? '?').slice(0, 16)}  ${entry.problems.length ? 'FAIL' : 'ok'}`);
  }

  const anchorIds = new Set();
  for (const a of notes.anchors ?? []) {
    anchorIds.add(a.id);
    const kind = String(a.kind ?? '').toUpperCase();
    if (kind !== 'DIRECT') {
      problems.push(`anchor ${a.id}: kind must be DIRECT here (got ${kind || 'none'}); put inferences/unknowns in their own arrays`);
      results.anchors.push({ id: a.id, ok: false, reason: 'wrong-array' });
      continue;
    }
    const p = parses.get(a.source);
    if (!p) { problems.push(`anchor ${a.id}: unknown source ${a.source}`); results.anchors.push({ id: a.id, ok: false, reason: 'unknown-source' }); continue; }
    const r = checkAnchor(p, a);
    results.anchors.push({ id: a.id, source: a.source, ...r });
    lines.push(`ANCHOR  ${a.id.padEnd(4)} ${a.source} p${a.page}@${a.offset}  ${r.ok ? 'verbatim' : 'FAIL:' + r.reason}  (${r.quoteChars ?? 0} chars)`);
    if (!r.ok) problems.push(`anchor ${a.id}: ${r.reason}`);
  }

  for (const inf of notes.inferences ?? []) {
    const from = inf.from ?? [];
    const bad = from.filter((id) => !anchorIds.has(id));
    const entry = { id: inf.id, from, ok: bad.length === 0 && !inf.quote, problems: [] };
    if (bad.length) entry.problems.push('from[] unresolved: ' + bad.join(','));
    if (inf.quote) entry.problems.push('an INFERENCE may not carry a quote; that is how an inference is laundered into a quote');
    if (!inf.statement) entry.problems.push('no statement');
    if (!inf.needs) entry.problems.push('no needs (what would turn it into a direct claim)');
    if (entry.problems.length) problems.push(`inference ${inf.id}: ${entry.problems.join('; ')}`);
    results.inferences.push(entry);
    lines.push(`INFER   ${String(inf.id).padEnd(4)} from=[${from.join(',')}]  ${entry.problems.length ? 'FAIL' : 'labelled'}`);
  }

  for (const u of notes.unknowns ?? []) {
    const entry = { id: u.id, ok: !u.quote, problems: [] };
    if (u.quote) entry.problems.push('an UNKNOWN may not carry a quote; that is how a missing source becomes a source fact');
    if (!u.question) entry.problems.push('no question');
    if (!u.why) entry.problems.push('no why (why the sources cannot settle it)');
    if (!u.whatWouldResolve) entry.problems.push('no whatWouldResolve');
    if (entry.problems.length) problems.push(`unknown ${u.id}: ${entry.problems.join('; ')}`);
    results.unknowns.push(entry);
    lines.push(`UNKNOWN ${String(u.id).padEnd(4)} ${entry.problems.length ? 'FAIL' : 'declared-open'}`);
  }

  // Negative control per source: mutate a real quote, demand rejection.
  for (const [key, p] of parses) {
    const victim = (notes.anchors ?? []).find((a) => a.source === key);
    if (!victim) { results.negativeControl.push({ source: key, skipped: 'no anchor to mutate' }); continue; }
    const { mutated } = mutateQuote(p, victim);
    const r = checkAnchor(p, { page: victim.page, offset: victim.offset, quote: mutated });
    const nc = { source: key, baseAnchor: victim.id, mutated: mutated.slice(0, 60) + (mutated.length > 60 ? '…' : ''), rejected: !r.ok };
    results.negativeControl.push(nc);
    lines.push(`NEGCTRL ${key} mutated ${victim.id} -> ${nc.rejected ? 'rejected (correct)' : 'ACCEPTED (checker is asleep)'}`);
    if (!nc.rejected) problems.push(`negative control for ${key} was ACCEPTED`);
  }

  results.ok = problems.length === 0;
  results.problems = problems;
  results.counts = {
    sources: results.sources.length,
    direct: results.anchors.length,
    inference: results.inferences.length,
    unknown: results.unknowns.length,
  };

  lines.push('');
  lines.push(`ANCHOR-CHECK: ${results.ok ? 'PASS' : 'FAIL'}  direct=${results.counts.direct} inference=${results.counts.inference} unknown=${results.counts.unknown}`);
  if (!results.ok) for (const p of problems) lines.push('  ! ' + p);
  if (outPath) writeJson(outPath, results);
  return { ok: results.ok, lines, result: results };
}

if (process.argv[1] && process.argv[1].replace(/\\/g, '/').endsWith('/anchor-check.mjs')) {
  const args = process.argv.slice(2);
  const input = args[0];
  const outIdx = args.indexOf('--out');
  if (!input) { console.error('usage: node anchor-check.mjs <notes.json> [--out <result.json>]'); process.exit(2); }
  const r = run(input, outIdx >= 0 ? args[outIdx + 1] : null);
  for (const l of r.lines) console.log(l);
  process.exit(r.ok ? 0 : 1);
}
