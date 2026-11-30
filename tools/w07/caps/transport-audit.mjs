#!/usr/bin/env node
// transport-audit.mjs — W07 caps (D3) lane, method B (empirical social science).
//
// The failure this is built to stop: an estimate about one unit/outcome/period is
// carried to another unit/outcome/period, and the carry-over is written in the same
// grammatical mood as the estimate. The instrument does not decide whether the study
// is good; it decides whether THIS claim is allowed to travel.
//
// Usage: node transport-audit.mjs <transport.json> --out <report.json>
import { readFileSync, writeFileSync } from 'node:fs';

const input = process.argv[2];
const outIdx = process.argv.indexOf('--out');
const outPath = outIdx > 0 ? process.argv[outIdx + 1] : null;
if (!input) { console.error('usage: transport-audit.mjs <transport.json> [--out <report.json>]'); process.exit(2); }
const doc = JSON.parse(readFileSync(input, 'utf8'));
const onlyIdx = process.argv.indexOf('--only');
const only = onlyIdx > 0 ? process.argv[onlyIdx + 1] : null;
const claims = (doc.claims || []).filter(c => !only || c.id === only);
if (only && !claims.length) { console.error(`no claim with id ${only}`); process.exit(2); }

const DIMS = ['unit', 'population', 'outcome', 'treatment', 'period', 'design'];
const STRENGTH_OK_WITH_BREAK = ['associational', 'framework', 'not-a-causal-claim', 'descriptive'];
const ASSERTING = ['causal', 'predictive', 'causal-predictive'];
const SETTLED = ['settled-in-source', 'partially-settled-in-source', 'cannot-be-settled-with-available-data', 'not-verified-by-this-review'];
const EDU_ROLES = ['outcome', 'treatment', 'control', 'absent', 'decomposition-weight'];
const problems = [];
const add = (id, msg) => problems.push(`${id}: ${msg}`);

for (const c of claims) {
  const id = c.id;

  // R1 — every transport dimension must be decided, not left implicit
  for (const d of DIMS) {
    if (!c.transport || !(d in c.transport)) add(id, `transport.${d} not decided`);
    else if (typeof c.transport[d] !== 'boolean') add(id, `transport.${d} must be true/false, got ${JSON.stringify(c.transport[d])}`);
  }
  // every decided dimension must say why
  for (const d of DIMS) {
    if (!c.transportReasons || !String(c.transportReasons[d] || '').trim()) add(id, `transportReasons.${d} empty`);
  }

  // R2 — a broken unit/population/outcome/treatment forbids causal or predictive mood
  const hardBreaks = ['unit', 'population', 'outcome', 'treatment'].filter(d => c.transport && c.transport[d] === false);
  if (hardBreaks.length && !STRENGTH_OK_WITH_BREAK.includes(c.strength)) {
    add(id, `strength '${c.strength}' is not allowed while ${hardBreaks.join('/')} do(es) not transport`);
  }

  // R3 — competing explanations must be plural AND each must have a distinguishing test
  const comp = c.competing || [];
  if (comp.length < 2) add(id, `needs >= 2 competing explanations, has ${comp.length}`);
  for (const e of comp) {
    if (!String(e.distinguishingTest || '').trim()) add(id, `competing '${e.explanation}' has no distinguishing test`);
    if (!SETTLED.includes(e.settledBy)) add(id, `competing '${e.explanation}' settledBy '${e.settledBy}' not in vocabulary`);
  }
  if (comp.some(e => e.settledBy !== 'settled-in-source') && !String(c.residual || '').trim()) {
    add(id, 'a competing explanation is not settled in the source, so the claim must carry a residual');
  }

  // R4 — magnitude may not travel when the outcome or unit does not
  if (c.magnitude && c.magnitude !== 'not-transportable' && !(c.transport.outcome && c.transport.unit)) {
    add(id, `magnitude '${c.magnitude}' transported although outcome/unit do not`);
  }

  // R5 — each piece of evidence must name what its design does NOT establish
  for (const e of c.evidence || []) {
    if (!Array.isArray(e.designCaveats) || !e.designCaveats.length) add(id, `evidence ${e.id} lists no design caveat`);
    if (!String(e.outcome || '').trim()) add(id, `evidence ${e.id} has no outcome variable`);
    if (!String(e.treatment || '').trim()) add(id, `evidence ${e.id} has no treatment variable`);
    if (!EDU_ROLES.includes(e.educationRole)) add(id, `evidence ${e.id} must declare educationRole (${EDU_ROLES.join('/')})`);
  }

  // R6 — an asserting claim about an educational outcome needs evidence in which
  // education is actually the outcome, not a control variable or a decomposition weight
  if (ASSERTING.includes(c.strength) && c.target && c.target.outcomeIsEducation === true) {
    const hasEduOutcome = (c.evidence || []).some(e => e.educationRole === 'outcome');
    if (!hasEduOutcome) add(id, 'claim asserts an educational outcome but no evidence has education as its outcome variable');
  }
}

const census = claims.map(c => {
  const hard = ['unit', 'population', 'outcome', 'treatment'].filter(d => c.transport && c.transport[d] === false);
  return { id: c.id, strength: c.strength, hardBreaks: hard, magnitude: c.magnitude };
});

const report = {
  schema: 'w07-transport-audit/1',
  claim: doc.claim || null,
  census,
  problems,
  verdict: problems.length ? 'REJECT' : 'PASS',
  reading: 'REJECT here means the claim on the page may not travel as written; it is not a verdict on the source study',
};
if (outPath) writeFileSync(outPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
for (const r of census) console.log(`${r.id}  strength=${r.strength}  hardBreaks=[${r.hardBreaks.join(',')}]  magnitude=${r.magnitude || '-'}`);
if (problems.length) { console.log('PROBLEMS ' + problems.length); for (const p of problems) console.log('  - ' + p); }
console.log(problems.length ? 'TRANSPORT-AUDIT: REJECT' : 'TRANSPORT-AUDIT: PASS');
process.exit(problems.length ? 1 : 0);
