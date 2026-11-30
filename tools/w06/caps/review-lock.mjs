#!/usr/bin/env node
// RC-04 enforcer: a review that cannot be shown to precede the finding it
// reviews is not independent, and a review that collapses seven different
// questions into one "looks wrong" is not an audit.
//
// Three subcommands, deliberately separate:
//   lock    write the blind verdict + its hash + timestamp, before disclosure
//   verify  recheck that the locked bytes are still the verdict bytes
//   compare read the disclosed W05 finding and score agreement per dimension
//
// usage:
//   node review-lock.mjs lock    <blind.json> --out <lock.json>
//   node review-lock.mjs verify  <lock.json>  --verdict <blind.json>
//   node review-lock.mjs compare <lock.json>  --disclosure <disclosure.json> --out <compare.json>

import {
  readJson, writeJson, sha256Text,
} from './lib/anchors.mjs';

// The seven questions. They fail independently: a quote can be verbatim while the
// claim it carries is false. Collapsing them is the defect this tool exists for.
export const DIMENSIONS = [
  'sourceAuthenticity',
  'quoteFidelity',
  'interpretationReliability',
  'claimSupport',
  'causalStrength',
  'disciplineFit',
  'overExpression',
];
export const DIMENSION_ZH = {
  sourceAuthenticity: '来源真实性',
  quoteFidelity: '引文忠实性',
  interpretationReliability: '解析可靠性',
  claimSupport: '论点支持',
  causalStrength: '因果强度',
  disciplineFit: '学科适配',
  overExpression: '表达是否超出证据',
};

export function lock(inputPath, outPath) {
  const v = readJson(inputPath);
  const lines = [];
  const problems = [];

  const mode = v.mode;
  if (!['strict-blind', 'semi-blind'].includes(mode)) problems.push('mode must be strict-blind or semi-blind — say which one it was');
  const exposure = Array.isArray(v.exposure) ? v.exposure : null;
  if (exposure === null) problems.push('exposure[] missing: declare what the reviewer had already read');
  if (mode === 'strict-blind' && exposure && exposure.length > 0) problems.push('mode=strict-blind but exposure[] is non-empty: that is semi-blind');
  if (mode === 'semi-blind' && exposure && exposure.length === 0) problems.push('mode=semi-blind but exposure[] is empty: either it was blind or you have not declared the exposure');
  for (const e of exposure ?? []) {
    if (!e.what || !e.when) problems.push('exposure entries need {what, when}');
  }

  const ce = v.correlatedError ?? {};
  if (ce.status !== 'declared' || !String(ce.statement ?? '').trim()) {
    problems.push('correlatedError must be declared: if one base model played author and reviewer, independence is not established by construction');
  }

  const claims = Array.isArray(v.claims) ? v.claims : [];
  if (claims.length === 0) problems.push('no claims reviewed');

  for (const c of claims) {
    const vs = c.verdicts ?? {};
    for (const d of DIMENSIONS) if (!vs[d]) problems.push(`claim ${c.id}: dimension ${d} not judged (silence is not a pass)`);
    if (!String(c.severity ?? '').trim()) problems.push(`claim ${c.id}: severity missing`);
    if (!Array.isArray(c.category) || c.category.length === 0) problems.push(`claim ${c.id}: category[] missing`);
    if (!String(c.whatWouldMakeItPass ?? '').trim()) problems.push(`claim ${c.id}: whatWouldMakeItPass missing (a review with no exit condition is a verdict on the author)`);
    const qf = vs.quoteFidelity ?? {};
    if (qf.verdict === 'pass' && !String(qf.machineCheck ?? '').trim()) {
      problems.push(`claim ${c.id}: quoteFidelity=pass requires machineCheck (a prose assertion of verbatim is not a verbatim check)`);
    }
    for (const d of DIMENSIONS) {
      const x = vs[d];
      if (x && x.verdict && !['pass', 'fail', 'not-checked'].includes(x.verdict)) problems.push(`claim ${c.id}.${d}: verdict must be pass|fail|not-checked`);
      if (x && x.verdict === 'not-checked') lines.push(`  note ${c.id}.${DIMENSION_ZH[d]} = not-checked (recorded as a hole, not a pass)`);
    }
  }

  const ok = problems.length === 0;
  const lockBody = { schema: 'w06-caps/review-lock/1', lockedAt: new Date().toISOString(), mode, exposure: exposure ?? [], verdictSha256: sha256Text(JSON.stringify(v)), verdictPath: inputPath };
  lines.push(`REVIEW-LOCK mode=${mode ?? 'NONE'} claims=${claims.length} exposure=${(exposure ?? []).length} hash=${lockBody.verdictSha256.slice(0, 16)}  ${ok ? 'locked' : 'REFUSED'}`);
  for (const p of problems) lines.push('  ! ' + p);
  if (ok && outPath) writeJson(outPath, { ...lockBody, verdict: v });
  return { ok, lines, result: lockBody };
}

export function verify(lockPath, verdictPath) {
  const lockBody = readJson(lockPath);
  const v = readJson(verdictPath);
  const h = sha256Text(JSON.stringify(v));
  const ok = h === lockBody.verdictSha256;
  const lines = [
    `REVIEW-VERIFY lockedAt=${lockBody.lockedAt} mode=${lockBody.mode} exposure=${(lockBody.exposure ?? []).length}`,
    `  verdictSha256  recorded=${String(lockBody.verdictSha256).slice(0, 24)}  recomputed=${h.slice(0, 24)}  ${ok ? 'match' : 'MISMATCH (the verdict changed after it was locked)'}`,
    '  what this proves: the verdict bytes are the ones that were locked, and the lock names what the reviewer had already read.',
    '  what this cannot prove: that the lock was written before the reviewer read the disclosed finding.',
  ];
  return { ok, lines, result: { schema: 'w06-caps/review-verify/1', ok, lockedAt: lockBody.lockedAt, mode: lockBody.mode, verdictSha256: h } };
}

export function compare(lockPath, disclosurePath, outPath) {
  const lockBody = readJson(lockPath);
  const dis = readJson(disclosurePath);
  const lines = [];
  const problems = [];

  const tLock = Date.parse(lockBody.lockedAt);
  const tDis = Date.parse(dis.recordedAt);
  if (!Number.isFinite(tLock) || !Number.isFinite(tDis)) problems.push('lockedAt / recordedAt must be ISO timestamps');
  const orderOk = Number.isFinite(tLock) && Number.isFinite(tDis) && tDis >= tLock;
  lines.push(`ORDER lock=${lockBody.lockedAt} disclosure=${dis.recordedAt}  ${orderOk ? 'lock preceded disclosure (file order)' : 'FAIL: disclosure predates the lock'}`);
  if (!orderOk) problems.push('disclosure predates the blind lock: the "blind" verdict may have been written after reading the finding');

  const blind = lockBody.verdict ?? {};
  const blindClaims = new Map((blind.claims ?? []).map((c) => [c.id, c]));
  const disclosed = new Map((dis.claims ?? []).map((c) => [c.id, c]));

  const rows = [];
  for (const [id, bc] of blindClaims) {
    const dc = disclosed.get(id);
    if (!dc) { rows.push({ id, disclosed: false, note: 'the reviewer flagged a claim the disclosure never discusses' }); continue; }
    const per = {};
    for (const d of DIMENSIONS) {
      const a = bc.verdicts?.[d]?.verdict ?? 'not-checked';
      const b = dc.dimensions?.[d] ?? 'not-stated';
      per[d] = a === 'not-checked' ? 'reviewer-silent' : b === 'not-stated' ? 'not-disclosed' : a === b ? 'agree' : 'disagree';
    }
    rows.push({ id, disclosed: true, per, disclosedVerdict: dc.dimensions ?? {}, disclosedFinding: dc.findingId ?? null });
    lines.push(`CLAIM ${id}  ` + DIMENSIONS.map((d) => `${DIMENSION_ZH[d]}=${per[d]}`).join('  '));
  }
  for (const [id, dc] of disclosed) {
    if (!blindClaims.has(id)) rows.push({ id, disclosed: true, missedByReviewer: true, note: 'disclosed finding names a claim the blind pass did not flag' });
  }

  const disagreeing = rows.filter((r) => r.disclosed && Object.entries(r.per ?? {}).some(([, x]) => x === 'disagree')).map((r) => r.id);
  const missed = rows.filter((r) => r.missedByReviewer).map((r) => r.id);
  const novel = rows.filter((r) => r.disclosed === false).map((r) => r.id);
  // Comparable coverage matters more than a headline: a prior review that never
  // separated two dimensions cannot agree or disagree on them.
  const cells = rows.flatMap((r) => Object.values(r.per ?? {}));
  const comparable = cells.filter((x) => x === 'agree' || x === 'disagree').length;
  const notDisclosed = cells.filter((x) => x === 'not-disclosed').length;

  const headlineAgree = disagreeing.length === 0 && missed.length === 0 && novel.length === 0;
  lines.push('');
  lines.push(`DISCLOSED-FINDING-IDS ${[...disclosed.keys()].join(',') || '-'}`);
  lines.push(`AGREE-on-headline=${headlineAgree ? 'yes' : 'no'}  disagree=[${disagreeing.join(',')}]  missed=[${missed.join(',')}]  reviewer-only=[${novel.join(',')}]`);
  lines.push(`COVERAGE comparable-dimensions=${comparable}/${cells.length}  prior-review-silent=${notDisclosed}  (silence is not agreement)`);
  lines.push('NOTE: agreement with a prior finding is not independent confirmation. The lock proves file order only; it cannot prove the reviewer had not already seen the same categories.');

  const ok = problems.length === 0;
  for (const p of problems) lines.push('  ! ' + p);
  const result = { schema: 'w06-caps/review-compare/1', ok, orderOk, headlineAgree, comparableDimensions: comparable, cells: cells.length, notDisclosed, rows, disagreeing, missed, novel, problems, lockHash: lockBody.verdictSha256 };
  if (outPath) writeJson(outPath, result);
  return { ok, lines, result };
}

if (process.argv[1] && process.argv[1].replace(/\\/g, '/').endsWith('/review-lock.mjs')) {
  const args = process.argv.slice(2);
  const [cmd, p1] = args;
  const outIdx = args.indexOf('--out');
  const out = outIdx >= 0 ? args[outIdx + 1] : null;
  if (cmd === 'lock') {
    const r = lock(p1, out);
    for (const l of r.lines) console.log(l);
    process.exit(r.ok ? 0 : 1);
  }
  if (cmd === 'verify') {
    const vIdx = args.indexOf('--verdict');
    if (vIdx < 0) { console.error('verify needs --verdict <blind-verdict.json>'); process.exit(2); }
    const r = verify(p1, args[vIdx + 1]);
    for (const l of r.lines) console.log(l);
    process.exit(r.ok ? 0 : 1);
  }
  if (cmd === 'compare') {
    const dIdx = args.indexOf('--disclosure');
    if (dIdx < 0) { console.error('compare needs --disclosure <file>'); process.exit(2); }
    const r = compare(p1, args[dIdx + 1], out);
    for (const l of r.lines) console.log(l);
    process.exit(r.ok ? 0 : 1);
  }
  console.error('usage: node review-lock.mjs lock|verify|compare <file> [--verdict f] [--disclosure f] [--out f]');
  process.exit(2);
}
