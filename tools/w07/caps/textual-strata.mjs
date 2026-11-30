#!/usr/bin/env node
// textual-strata.mjs — W07 caps (D3) lane, method A (theory / history of ideas).
//
// The failure this is built to stop: a translated sentence, a co-author's footnote
// written 29 years later, and an anonymous web editor's paragraph all get flattened
// into "Marx says". The instrument therefore refuses to let a quotation be verified
// outside the file that actually carries that layer, and refuses to let a layer be
// labelled with a role the archive does not support.
//
// Usage: node textual-strata.mjs <strata.json> --sources <sources.json> [--out <report.json>]
import { readFileSync, writeFileSync } from 'node:fs';

const argv = process.argv.slice(2);
const input = argv[0];
const flag = k => { const i = argv.indexOf('--' + k); return i > 0 ? argv[i + 1] : null; };
const sourcesPath = flag('sources');
const outPath = flag('out');
if (!input || !sourcesPath) { console.error('usage: textual-strata.mjs <strata.json> --sources <sources.json> [--out <report.json>]'); process.exit(2); }

const norm = s => String(s || '').replace(/\s+/g, ' ').trim();
const doc = JSON.parse(readFileSync(input, 'utf8'));
const sources = JSON.parse(readFileSync(sourcesPath, 'utf8')).sources;

const ROLES = ['primary-original', 'primary-translation', 'co-author-later', 'later-interpretation', 'editorial-unauthored', 'researcher-application', 'boundary'];
const problems = [];
const checks = [];
const add = (id, ok, msg) => { checks.push({ stratum: id, ok, msg }); if (!ok) problems.push(`${id}: ${msg}`); };

const seen = new Set();
for (const s of doc.strata || []) {
  const id = s.id;
  if (!id) { problems.push('stratum without id'); continue; }
  if (seen.has(id)) add(id, false, 'duplicate stratum id'); else seen.add(id);

  // 1. role vocabulary
  if (!ROLES.includes(s.role)) { add(id, false, `role '${s.role}' not in vocabulary`); continue; }

  const isApplication = s.role === 'researcher-application' || s.role === 'boundary';

  // 2. application / boundary layers may not carry a quotation at all
  if (isApplication) {
    if (s.quote) add(id, false, 'an application/boundary layer may not carry a quotation');
    if (s.role === 'researcher-application') {
      for (const f of ['borrowedConcept', 'contextMismatch', 'whatWouldBeLostIfImported']) {
        if (!s[f] || !String(s[f]).trim()) add(id, false, `application layer missing '${f}'`);
      }
    }
    if (s.role === 'boundary') {
      if (!Array.isArray(s.limits) || s.limits.length < 2) add(id, false, 'boundary layer needs >= 2 named scope limits');
    }
    continue;
  }

  // 3. the layer's role must equal what the archive says the file is
  const src = sources[s.sourceKey];
  if (!src) { add(id, false, `unknown sourceKey '${s.sourceKey}'`); continue; }
  if (s.role !== src.role) {
    add(id, false, `layer labelled '${s.role}' but archive says '${src.role}' for ${s.sourceKey}`);
  }

  // 4. attribution discipline: only primary layers may be attributed to the primary author
  const primaryAuthor = (doc.caseMeta && doc.caseMeta.primaryAuthor) || 'Marx';
  if (!s.role.startsWith('primary') && s.attribution && String(s.attribution).includes(primaryAuthor)) {
    add(id, false, `non-primary layer attributed to ${primaryAuthor}: '${s.attribution}'`);
  }
  if (s.role === 'editorial-unauthored' && s.attribution) {
    add(id, false, 'editorial-unauthored layer carries an attribution it cannot support');
  }
  if (s.role !== 'primary-original' && s.citableAsPrimaryText === true) {
    add(id, false, 'only a primary-original layer may be citableAsPrimaryText');
  }
  if (s.role === 'primary-translation' && !src.editionLine) {
    add(id, false, 'translation layer without an edition line');
  }

  // 5. quotation must be verbatim in the file that carries this layer
  if (!s.quote) { add(id, false, 'primary/interpretive layer without a quotation'); continue; }
  if (norm(src.body).indexOf(norm(s.quote)) < 0) {
    add(id, false, 'quotation NOT verbatim in ' + s.sourceKey);
  } else {
    checks.push({ stratum: id, ok: true, msg: 'quote verbatim in ' + s.sourceKey });
  }

  // 6. page discipline: a page number needs an edition that owns that pagination;
  //    no page number needs a declared gap.
  const hasPage = s.page !== null && s.page !== undefined;
  const gapDeclared = (doc.gaps || []).some(g => g.stratum === id && String(g.what || '').trim());
  if (hasPage) {
    const ed = s.pageEdition || (s.edition && s.edition.publisher && s.edition.year ? 'inline-edition' : null);
    if (!ed) add(id, false, `page ${s.page} given without the edition that owns that pagination`);
  } else if (!gapDeclared) {
    add(id, false, 'no page number and no declared gap explaining why');
  }
}

// 7. every declared gap must name a stratum, and every refusal must name what was refused
for (const g of doc.gaps || []) {
  if (!g.stratum || !seen.has(g.stratum)) problems.push(`gap ${g.id || '?'}: names unknown stratum '${g.stratum}'`);
  if (!g.why || !String(g.why).trim()) problems.push(`gap ${g.id || '?'}: no reason`);
}
for (const r of doc.refusals || []) {
  if (!r.what || !r.why) problems.push(`refusal ${r.id || '?'}: needs both what and why`);
}

// 8. cross-layer leak: the same quotation may not appear in two different layers
const byQuote = new Map();
for (const s of doc.strata || []) {
  if (!s.quote) continue;
  const k = norm(s.quote);
  if (byQuote.has(k)) problems.push(`${s.id}: same quotation as ${byQuote.get(k)} but declared as a different layer`);
  else byQuote.set(k, s.id);
}

const roleCounts = {};
for (const s of doc.strata || []) roleCounts[s.role] = (roleCounts[s.role] || 0) + 1;
const report = {
  schema: 'w07-textual-strata-report/1',
  case: doc.case,
  strata: (doc.strata || []).length,
  roleCounts,
  quotationsVerbatim: checks.filter(c => c.msg.startsWith('quote verbatim')).length,
  gaps: (doc.gaps || []).length,
  refusals: (doc.refusals || []).length,
  checks,
  problems,
  verdict: problems.length ? 'REJECT' : 'PASS',
};
if (outPath) writeFileSync(outPath, JSON.stringify(report, null, 2) + '\n', 'utf8');

console.log(`STRATA ${report.strata}  roles=${Object.entries(roleCounts).map(([k, v]) => k + ':' + v).join(' ')}`);
console.log(`QUOTES verbatim=${report.quotationsVerbatim}  gaps=${report.gaps}  refusals=${report.refusals}`);
if (problems.length) { console.log('PROBLEMS ' + problems.length); for (const p of problems) console.log('  - ' + p); }
console.log(report.verdict === 'PASS' ? 'TEXTUAL-STRATA: PASS' : 'TEXTUAL-STRATA: REJECT');
process.exit(problems.length ? 1 : 0);
