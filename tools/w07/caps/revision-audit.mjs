#!/usr/bin/env node
// revision-audit.mjs — W07 caps (D3) lane, RC-05 (author-directed revision).
//
// The revision is allowed to change the argument. What it may not do is change the
// argument silently, and it may not exist in order to look less machine-written.
// So: every edited sentence must be declared; every declared change must say what it
// did to the argument; a change that removes a modal word must be declared as an
// argument change; and any change justified by "sounds more human / lowers AI score"
// is rejected outright.
//
// Usage: node revision-audit.mjs --before <md> --after <md> --revision <json> [--out <json>]
import { readFileSync, writeFileSync } from 'node:fs';

const flag = k => { const i = process.argv.indexOf('--' + k); return i > 0 ? process.argv[i + 1] : null; };
const [b, a, r] = ['before', 'after', 'revision'].map(flag);
if (!b || !a || !r) { console.error('usage: revision-audit.mjs --before <md> --after <md> --revision <json> [--out <json>]'); process.exit(2); }

const body = s => s.split(/\n---\s*\n/)[0].split('\n').filter(l => !l.trim().startsWith('#')).join('\n').trim();
const norm = s => String(s || '').replace(/\s+/g, ' ').trim();
function sentences(s) {
  return norm(body(s)).split(/(?<=[。！？])/).map(x => x.trim()).filter(Boolean);
}
const B = sentences(readFileSync(b, 'utf8'));
const A = sentences(readFileSync(a, 'utf8'));
const rev = JSON.parse(readFileSync(r, 'utf8'));
const decls = rev.declaredChanges || [];
const problems = [];
const add = (id, msg) => problems.push(`${id}: ${msg}`);

const deleted = B.filter(s => !A.includes(s));
const inserted = A.filter(s => !B.includes(s));

const strip = s => norm(s).replace(/[。！？\s]+$/, '');
const covered = (s, key) => decls.some(d => {
  const t = strip(d[key]);
  return t && (t.includes(strip(s)) || strip(s).includes(t));
});

for (const s of deleted) if (!covered(s, 'before')) add('coverage', `被删句未申报：${s}`);
for (const s of inserted) if (!covered(s, 'after')) add('coverage', `新增句未申报：${s}`);

const MODALS = ['可能', '会', '一定', '必然', '所有', '只', '从不', '证明', '说明', '因此', '主要原因'];
for (const d of decls) {
  if (typeof d.argumentChange !== 'boolean') add(d.id, 'argumentChange must be true/false');
  if (!String(d.effect || '').trim()) add(d.id, 'no stated effect on the argument');
  if (!String(d.reason || '').trim()) add(d.id, 'no reason');
  const reasons = norm(d.reason) + ' ' + norm(d.effect);
  if (/AI\s*检测|降AI|降低AI|躲避检测|规避检测|更像人写|去AI化|降重/.test(reasons)) {
    add(d.id, 'change justified by detector evasion; this revision is not allowed to optimise for detection');
  }
  const before = norm(d.before || '');
  const after = norm(d.after || '');
  if (before && after) {
    const lost = MODALS.filter(m => before.includes(m) && !after.includes(m));
    const gained = MODALS.filter(m => !before.includes(m) && after.includes(m));
    if ((lost.length || gained.length) && d.argumentChange !== true) {
      add(d.id, `modal/connective changed (${[...lost.map(x => '-' + x), ...gained.map(x => '+' + x)].join(',')}) but argumentChange is not declared true`);
    }
  }
}

for (const t of rev.preservedTerms || []) if (!norm(body(readFileSync(a, 'utf8'))).includes(t)) add('preserved', `保留项在修订后消失：${t}`);
if (rev.rejectable !== true) add('revision', 'revision must be rejectable/restorable by the author');
if (!String(rev.restoreInstruction || '').trim()) add('revision', 'no restore instruction');

const report = {
  schema: 'w07-revision-audit/1',
  before: { sentences: B.length, chars: body(readFileSync(b, 'utf8')).length },
  after: { sentences: A.length, chars: body(readFileSync(a, 'utf8')).length },
  edits: { deleted, inserted },
  declaredChanges: decls.map(d => ({ id: d.id, argumentChange: d.argumentChange, effect: d.effect })),
  preserved: (rev.preservedTerms || []).length,
  problems,
  verdict: problems.length ? 'REJECT' : 'PASS',
};
const out = flag('out');
if (out) writeFileSync(out, JSON.stringify(report, null, 2) + '\n', 'utf8');
console.log(`REVISION changes=${decls.length} argumentChanges=${decls.filter(d => d.argumentChange).length} deleted=${deleted.length} inserted=${inserted.length} preserved=${(rev.preservedTerms || []).length}`);
if (problems.length) { console.log('PROBLEMS ' + problems.length); for (const p of problems) console.log('  - ' + p); }
console.log(problems.length ? 'REVISION-AUDIT: REJECT' : 'REVISION-AUDIT: PASS');
process.exit(problems.length ? 1 : 0);
