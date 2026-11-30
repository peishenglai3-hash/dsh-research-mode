#!/usr/bin/env node
// flattext-check.mjs — W07 caps (D3) lane.
// Evidence for a defect inherited from the W05 slice: `out/mdpi.txt` interleaves the
// raw PDF glyph stream with the spaced reconstruction of the same run, so the two
// renderings of one sentence are glued together and any quote spanning that seam
// disappears as a contiguous substring. A verbatim checker pointed at that file
// reports a real quotation as NOT FOUND — a false negative that would have been read
// as "the author fabricated the quote".
//
// Usage: node flattext-check.mjs --ledger <f> --flat-plos <f> --flat-mdpi <f> --parse-plos <f> --parse-mdpi <f> --out <dir>
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const args = {};
for (let i = 2; i < process.argv.length; i++) if (process.argv[i].startsWith('--')) args[process.argv[i].slice(2)] = process.argv[i + 1];
const ledger = JSON.parse(readFileSync(args.ledger, 'utf8'));
const flat = { plos: readFileSync(args['flat-plos'], 'utf8'), mdpi: readFileSync(args['flat-mdpi'], 'utf8') };
const parsed = { plos: JSON.parse(readFileSync(args['parse-plos'], 'utf8')), mdpi: JSON.parse(readFileSync(args['parse-mdpi'], 'utf8')) };

const rows = [];
for (const c of ledger.claims) {
  const q = c.quote;
  if (!q) continue;
  const f = flat[c.source];
  const pages = (parsed[c.source].anchors || []).map(a => a.text).join('\n');
  const n = s => s.replace(/\s+/g, ' ').trim();
  rows.push({
    id: c.id,
    source: c.source,
    inFlat: f.includes(q),
    inFlatNormalised: n(f).includes(n(q)),
    inPageText: pages.includes(q),
    inPageTextNormalised: n(pages).includes(n(q)),
    quoteHead: q.slice(0, 46),
  });
}

// Locate the seam for the report: the first point where a run-together block is
// immediately followed by the spaced rendering of the same words.
function seamSample(text) {
  const i = text.indexOf('exclusionandinequity');
  if (i < 0) return null;
  return { index: i, excerpt: text.slice(Math.max(0, i - 210), i + 230) };
}
const seam = { mdpi: seamSample(flat.mdpi) };

const bad = rows.filter(r => !r.inFlatNormalised && r.inPageTextNormalised);
const report = {
  schema: 'w07-flattext-check/1',
  claim: 'the flat paper .txt files are not usable as a verbatim oracle; the page-wise text from parse-*.json#anchors is the verified material',
  twoDistinctEffects: {
    rawMismatch: 'every quotation fails a RAW substring test against the flat file, because the flat file wraps lines and the ledger quote is one line — a container artefact, not evidence of fabrication',
    normalisedMismatch: 'after the standard whitespace normalisation (the fair comparison), the mdpi file still fails: the raw glyph stream and its spaced reconstruction are interleaved, so words that are adjacent on the page are separated by inserted text in the file',
  },
  rows,
  summary: {
    claimsWithQuotes: rows.length,
    rawFoundInFlat: rows.filter(r => r.inFlat).length,
    normalisedFoundInFlat: rows.filter(r => r.inFlatNormalised).length,
    normalisedFoundInPageText: rows.filter(r => r.inPageTextNormalised).length,
    falseNegativesIfCheckedAgainstFlatNormalised: bad.length,
    falseNegativeIds: bad.map(r => r.id),
  },
  seam,
  reading: 'inFlatNormalised=false while inPageTextNormalised=true means the words are on the page but the flat file cannot contain them contiguously; the defect is in the container, not in the author\'s quote',
};
if (args.out) { mkdirSync(args.out, { recursive: true }); writeFileSync(join(args.out, 'flattext-check.json'), JSON.stringify(report, null, 2) + '\n', 'utf8'); }

for (const r of rows) console.log(`${r.id}  ${r.source}  rawFlat=${r.inFlat ? 'yes' : 'NO '}  normFlat=${r.inFlatNormalised ? 'yes' : 'NO '}  normPageText=${r.inPageTextNormalised ? 'yes' : 'NO '}  ${r.quoteHead}`);
console.log(`FLATTEXT claims=${report.summary.claimsWithQuotes} rawFlat=${report.summary.rawFoundInFlat} normFlat=${report.summary.normalisedFoundInFlat} normPageText=${report.summary.normalisedFoundInPageText} falseNegatives=${report.summary.falseNegativesIfCheckedAgainstFlatNormalised} [${report.summary.falseNegativeIds.join(',')}]`);
process.exit(bad.length ? 1 : 0);
