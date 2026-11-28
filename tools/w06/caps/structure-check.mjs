#!/usr/bin/env node
// RC-03 enforcer: a chapter structure is a claim -> evidence map, not a table of
// contents. Depth must be named by mechanism / identification / conceptual
// distinction / triangulation; word count and reference count are refused.
//
// usage: node structure-check.mjs <structure.json> [--out <result.json>]
//
// Refuses (exit 1):
//   - a section with no claim
//   - a claim with no anchor, or an anchor id that does not exist
//   - a section with no competing explanation or no counterexample
//   - depthBasis of kind "word-count" / "reference-count", or a statement that
//     argues length in words / references
//   - evidence collected but unused with no stated reason (padding)
//   - a claim marked unknown without a risk note

import { readJson, writeJson, DEPTH_BASIS } from './lib/anchors.mjs';

const DEPTH_WORDS = /字数|篇幅|页数|字数限制|参考文献(数量|篇数|条数)|word count|page count|number of references/i;

export function run(inputPath, outPath, anchorIds) {
  const s = readJson(inputPath);
  const lines = [];
  const problems = [];
  const result = { schema: 'w06-caps/structure-check/1', input: inputPath, ok: false, sections: [], usedAnchors: [], unusedAnchors: [], problems: [] };

  const ids = anchorIds instanceof Set ? anchorIds : new Set(anchorIds ?? []);
  const used = new Set();
  const sections = Array.isArray(s.sections) ? s.sections : [];
  if (sections.length === 0) problems.push('no sections');

  for (const sec of sections) {
    const entry = { id: sec.id, claims: 0, anchors: [], problems: [] };
    const claims = Array.isArray(sec.claims) ? sec.claims : [];
    if (claims.length === 0) entry.problems.push('section has no claim');
    for (const c of claims) {
      entry.claims++;
      const a = Array.isArray(c.anchors) ? c.anchors.filter(Boolean) : [];
      if (a.length === 0) entry.problems.push(`claim ${c.id}: no anchor — this is a heading, not a claim`);
      for (const id of a) {
        if (ids.size && !ids.has(id)) entry.problems.push(`claim ${c.id}: anchor ${id} does not exist in the notes`);
        else { used.add(id); entry.anchors.push(id); }
      }
      if (String(c.support) === 'unknown' && !String(c.risk ?? '').trim()) entry.problems.push(`claim ${c.id}: support=unknown needs a risk note (what breaks if it is wrong)`);
      if (!String(c.consequenceIfFalse ?? '').trim()) entry.problems.push(`claim ${c.id}: no consequenceIfFalse`);
    }

    const comp = Array.isArray(sec.competingExplanations) ? sec.competingExplanations : [];
    if (comp.length === 0) entry.problems.push('no competing explanation: a section with one explanation has not looked');
    for (const c of comp) {
      if (!String(c.whyItCouldBeTrue ?? '').trim()) entry.problems.push('competing explanation without whyItCouldBeTrue');
      if (Array.isArray(c.anchors)) for (const id of c.anchors) if (ids.size && !ids.has(id)) entry.problems.push(`competing explanation anchor ${id} does not exist`);
    }

    const cex = Array.isArray(sec.counterexamples) ? sec.counterexamples : [];
    if (cex.length === 0) entry.problems.push('no counterexample: state the observation that would damage this section');
    for (const c of cex) {
      if (!String(c.whatItWouldTake ?? '').trim()) entry.problems.push('counterexample without whatItWouldTake');
      if (Array.isArray(c.anchors)) for (const id of c.anchors) if (ids.size && !ids.has(id)) entry.problems.push(`counterexample anchor ${id} does not exist`);
    }

    const d = sec.depthBasis ?? {};
    if (!DEPTH_BASIS.has(String(d.kind))) entry.problems.push(`depthBasis.kind must be one of ${[...DEPTH_BASIS].join('|')} (got ${d.kind ?? 'none'})`);
    if (DEPTH_WORDS.test(String(d.statement ?? ''))) entry.problems.push('depthBasis argues length; length is not depth');
    if (!String(d.statement ?? '').trim()) entry.problems.push('depthBasis.statement is empty');

    if (entry.problems.length) problems.push(`section ${sec.id}: ${entry.problems.join('; ')}`);
    result.sections.push(entry);
    lines.push(`SECTION ${String(sec.id).padEnd(4)} claims=${entry.claims} anchors=[${entry.anchors.join(',')}] comp=${comp.length} cex=${cex.length} depth=${d.kind ?? '-'}  ${entry.problems.length ? 'FAIL' : 'ok'}`);
  }

  // Padding check: an anchor collected and never used must be explained.
  const reasons = (s.omissions?.knownButUnusedAndWhy ?? []).map((o) => o.anchor);
  for (const id of ids) if (!used.has(id) && !reasons.includes(id)) problems.push(`anchor ${id} is never used and no reason is given (collected evidence is not used evidence)`);
  result.usedAnchors = [...used];
  result.unusedAnchors = [...ids].filter((id) => !used.has(id));
  lines.push(`EVIDENCE-MAP used=${result.usedAnchors.length}/${ids.size}  unused=${result.unusedAnchors.join(',') || '-'}  explained=${reasons.join(',') || '-'}`);

  // The doc must be allowed to use only part of its material, and say so.
  const partial = s.partialUse ?? {};
  const partialOk = partial.allowed === true && String(partial.plannedUse ?? '').trim().length > 0;
  lines.push(`PARTIAL-USE allowed=${partial.allowed === true ? 'true' : 'FAIL'} planned=${String(partial.plannedUse ?? '').slice(0, 60) || 'NONE'}  ${partialOk ? 'ok' : 'FAIL'}`);
  if (!partialOk) problems.push('partialUse must be allowed:true with a plannedUse sentence (a structure may use only part of its material)');

  result.ok = problems.length === 0;
  result.problems = problems;
  lines.push('');
  lines.push(`STRUCTURE-CHECK: ${result.ok ? 'PASS' : 'FAIL'}  sections=${sections.length}`);
  if (!result.ok) for (const p of problems) lines.push('  ! ' + p);
  if (outPath) writeJson(outPath, result);
  return { ok: result.ok, lines, result };
}

if (process.argv[1] && process.argv[1].replace(/\\/g, '/').endsWith('/structure-check.mjs')) {
  const args = process.argv.slice(2);
  const inPath = args[0];
  const outIdx = args.indexOf('--out');
  const notesIdx = args.indexOf('--notes');
  if (!inPath) { console.error('usage: node structure-check.mjs <structure.json> [--notes <notes.json>] [--out <result.json>]'); process.exit(2); }
  let ids = new Set();
  if (notesIdx >= 0) {
    const notes = readJson(args[notesIdx + 1]);
    ids = new Set((notes.anchors ?? []).map((a) => a.id));
  }
  const r = run(inPath, outIdx >= 0 ? args[outIdx + 1] : null, ids);
  for (const l of r.lines) console.log(l);
  process.exit(r.ok ? 0 : 1);
}
