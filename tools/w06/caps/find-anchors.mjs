#!/usr/bin/env node
// Locate a candidate quote before declaring it as an anchor. Prints the exact
// character offset plus a wider context window so the note can quote the
// extractor's real characters (kerning gaps, broken ligatures) instead of a
// retyped "tidy" version.
//
// usage: node find-anchors.mjs <parse.json> <candidates.json>
//   candidates.json: { "candidates": [ { "id": "A1", "page": 1, "quote": "..." } ] }

import { readJson, loadParse } from './lib/anchors.mjs';

const [parsePath, candPath] = process.argv.slice(2);
if (!parsePath || !candPath) { console.error('usage: node find-anchors.mjs <parse.json> <candidates.json>'); process.exit(2); }

const parse = loadParse(parsePath);
const { candidates } = readJson(candPath);
for (const c of candidates) {
  const text = parse.pages.get(Number(c.page)) ?? '';
  const at = text.indexOf(c.quote);
  let out = `${c.id} p${c.page} :: ${at >= 0 ? 'FOUND @' + at : 'NOT FOUND'}`;
  if (at >= 0) {
    out += `\n    ctx: ${JSON.stringify(text.slice(Math.max(0, at - 70), at + c.quote.length + 70))}`;
  } else {
    // show the closest near-miss so the note can be corrected, not guessed
    const head = c.quote.slice(0, 28);
    const alt = text.indexOf(head);
    if (alt >= 0) out += `\n    near: ${JSON.stringify(text.slice(alt, alt + c.quote.length + 20))}`;
  }
  console.log(out);
}
