#!/usr/bin/env node
// blind-lock.mjs — W07 caps (D3) lane, independent-review instrument.
//
// Modes
//   lock    --verdict <f> --agent <name> --visible <dir>
//   verify  --lock <f> --verdict <f>
//   compare --lock <f> --verdict <f> --disclosure <f>
//
// What `lock` proves: the verdict bytes are the bytes that existed at `lockedAt`, and
// the exact set of files that were visible to the reviewer is named by hash.
// What it cannot prove: that the reviewer had not already seen the disclosed finding
// before it ran this command. A lock orders files, not thoughts. The `exposure` field
// is the reviewer's own declaration and is recorded as a declaration, not as fact.
import { readFileSync, writeFileSync, readdirSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, relative, sep } from 'node:path';

const args = {};
for (let i = 2; i < process.argv.length; i++) {
  if (process.argv[i].startsWith('--')) args[process.argv[i].slice(2)] = process.argv[i + 1];
}
const mode = process.argv[2];
const sha = b => createHash('sha256').update(b).digest('hex');

function walk(dir, base = dir, acc = []) {
  for (const name of readdirSync(dir).sort()) {
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) walk(p, base, acc);
    else acc.push({ path: relative(base, p).split(sep).join('/'), bytes: st.size, sha256: sha(readFileSync(p)) });
  }
  return acc;
}

if (mode === 'lock') {
  for (const k of ['verdict', 'agent', 'visible']) if (!args[k]) { console.error(`missing --${k}`); process.exit(2); }
  const vb = readFileSync(args.verdict);
  let parsed;
  try { parsed = JSON.parse(vb.toString('utf8')); } catch (e) { console.error('verdict is not valid JSON: ' + e.message); process.exit(2); }
  const manifest = walk(args.visible);
  const manifestSha = sha(manifest.map(m => `${m.path}\t${m.bytes}\t${m.sha256}`).join('\n'));
  const lock = {
    schema: 'w07-blind-lock/1',
    mode: 'strict-blind',
    reviewer: args.agent,
    lockedAt: new Date().toISOString(),
    verdictPath: args.verdict,
    verdictSha256: sha(vb),
    verdictBytes: vb.length,
    claimsInVerdict: parsed.claims ? Object.keys(parsed.claims).sort() : [],
    visibleDir: args.visible,
    visibleManifestSha256: manifestSha,
    visibleFileCount: manifest.length,
    visibleManifest: manifest,
    exposure: parsed.contaminationNotice ? [parsed.contaminationNotice] : [],
    exposureDeclaration: 'self-declared by the reviewer, recorded as a declaration and not verified',
    whatThisProves: 'the verdict bytes are the ones present at lockedAt; the set of visible files is named by hash',
    whatThisCannotProve: 'that the reviewer had not read the disclosed finding before locking; a lock orders files, not thoughts',
    independentHumanExpert: false,
    sameBaseModelAsAuthor: true,
  };
  const out = args.out || join(args.verdict, '..', 'lock.json');
  writeFileSync(out, JSON.stringify(lock, null, 2) + '\n', 'utf8');
  console.log(`LOCK mode=strict-blind reviewer=${lock.reviewer} claims=${lock.claimsInVerdict.length} visibleFiles=${manifest.length}`);
  console.log(`  lockedAt=${lock.lockedAt}`);
  console.log(`  verdictSha256=${lock.verdictSha256.slice(0, 24)}  bytes=${vb.length}`);
  console.log(`  visibleManifestSha256=${manifestSha.slice(0, 24)}`);
  console.log(`  exposure=${lock.exposure.length} (self-declared)`);
  process.exit(0);
}

if (mode === 'verify') {
  for (const k of ['lock', 'verdict']) if (!args[k]) { console.error(`missing --${k}`); process.exit(2); }
  const lock = JSON.parse(readFileSync(args.lock, 'utf8'));
  const vb = readFileSync(args.verdict);
  const now = sha(vb);
  const ok = now === lock.verdictSha256;
  console.log(`VERIFY lockedAt=${lock.lockedAt} mode=${lock.mode} reviewer=${lock.reviewer}`);
  console.log(`  verdictSha256 recorded=${lock.verdictSha256.slice(0, 24)} recomputed=${now.slice(0, 24)} ${ok ? 'match' : 'MISMATCH'}`);
  console.log(`  cannot prove: that the lock preceded exposure to the disclosed finding`);
  process.exit(ok ? 0 : 1);
}

if (mode === 'compare') {
  for (const k of ['lock', 'verdict', 'disclosure']) if (!args[k]) { console.error(`missing --${k}`); process.exit(2); }
  const lock = JSON.parse(readFileSync(args.lock, 'utf8'));
  const v = JSON.parse(readFileSync(args.verdict, 'utf8'));
  const d = JSON.parse(readFileSync(args.disclosure, 'utf8'));
  const dims = ['D1', 'D2', 'D3', 'D4', 'D5', 'D6', 'D7'];
  const rows = [];
  let comparable = 0, agree = 0, silent = 0, reviewerOnly = 0;
  for (const cid of Object.keys(v.claims || {})) {
    const prior = d.claims && d.claims[cid];
    if (!prior) { rows.push(`${cid}: prior-silent (no prior verdict supplied)`); silent++; continue; }
    for (const dim of dims) {
      const a = v.claims[cid][dim] && v.claims[cid][dim].verdict;
      const b = prior[dim];
      if (!a) continue;
      if (b === undefined || b === null || b === 'not-disclosed') { reviewerOnly++; continue; }
      comparable++;
      if (a === b) agree++;
      else rows.push(`${cid}.${dim}: reviewer=${a} prior=${b}  <-- DISAGREE`);
    }
  }
  console.log(`COMPARE lockedAt=${lock.lockedAt} reviewer=${lock.reviewer}`);
  console.log(`  comparableDimensions=${comparable} agree=${agree} disagree=${comparable - agree}`);
  console.log(`  priorSilentClaims=${silent} reviewerOnlyDimensions=${reviewerOnly}`);
  for (const r of rows) console.log('  ' + r);
  console.log(`  note: agreement between two runs of the same base model is not independent confirmation`);
  process.exit(0);
}

console.error('usage: blind-lock.mjs lock|verify|compare ...');
process.exit(2);
