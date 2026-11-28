#!/usr/bin/env node
// W06 caps / real-run envelope.
//
// Runs the five capability checks over the recorded inputs in one pass and
// prints one verdict per capability. This exists so that "the capability works"
// is a command with an exit code, not a paragraph of prose.
//
// usage: node run-all.mjs <runsRoot>
//   <runsRoot>/rc-01/brief.json
//   <runsRoot>/rc-02/notes.json
//   <runsRoot>/rc-03/structure.json
//   <runsRoot>/rc-04/blind-verdict.json  + lock.json + disclosure.json
//   <runsRoot>/rc-05/revision.json

import fs from 'node:fs';
import path from 'node:path';
import { readJson } from './lib/anchors.mjs';
import * as anchorCheck from './anchor-check.mjs';
import * as briefCheck from './brief-check.mjs';
import * as structureCheck from './structure-check.mjs';
import { verify as verifyRun, compare as compareReviews } from './review-lock.mjs';
import * as reviseDiff from './revise-diff.mjs';

const root = process.argv[2];
if (!root) { console.error('usage: node run-all.mjs <runsRoot>'); process.exit(2); }

const rows = [];
const emit = (id, name, r) => {
  rows.push({ id, name, ok: r.ok });
  console.log('');
  console.log(`############ ${id} ${name} ############`);
  for (const l of r.lines) console.log(l);
};

const j = (p) => path.join(root, p);
const exists = (p) => fs.existsSync(j(p));

if (exists('rc-01/brief.json')) emit('RC-01', '破题', briefCheck.run(j('rc-01/brief.json'), j('rc-01/brief-check.json')));
else rows.push({ id: 'RC-01', name: '破题', ok: false });

let noteIds = new Set();
if (exists('rc-02/notes.json')) {
  const r = anchorCheck.run(j('rc-02/notes.json'), j('rc-02/anchor-check.json'));
  noteIds = new Set((readJson(j('rc-02/notes.json')).anchors ?? []).map((a) => a.id));
  emit('RC-02', '文献与阅读', r);
} else rows.push({ id: 'RC-02', name: '文献与阅读', ok: false });

if (exists('rc-03/structure.json')) emit('RC-03', '结构与撰写', structureCheck.run(j('rc-03/structure.json'), j('rc-03/structure-check.json'), noteIds));
else rows.push({ id: 'RC-03', name: '结构与撰写', ok: false });

if (exists('rc-04/blind-verdict.json')) {
  const v = verifyRun(j('rc-04/lock.json'), j('rc-04/blind-verdict.json'));
  if (exists('rc-04/disclosure.json')) {
    v.lines.push('');
    v.lines.push('--- comparison against the disclosed finding ---');
    const c = compareReviews(j('rc-04/lock.json'), j('rc-04/disclosure.json'), j('rc-04/compare.json'));
    v.lines.push(...c.lines);
    emit('RC-04', '独立对抗审核', { ok: v.ok && c.ok, lines: v.lines });
  } else { emit('RC-04', '独立对抗审核', v); }
} else rows.push({ id: 'RC-04', name: '独立对抗审核', ok: false });

if (exists('rc-05/revision.json')) emit('RC-05', '作者定向修订', reviseDiff.run(j('rc-05/revision.json'), j('rc-05/revise-diff.json')));
else rows.push({ id: 'RC-05', name: '作者定向修订', ok: false });

console.log('');
console.log('================ W06 CAPS RUN ================');
for (const r of rows) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.id}  ${r.name}`);
const allOk = rows.length === 5 && rows.every((r) => r.ok);
console.log(`------------ ${allOk ? 'ALL FIVE PASS' : 'INCOMPLETE'} ------------`);
process.exit(allOk ? 0 : 1);
