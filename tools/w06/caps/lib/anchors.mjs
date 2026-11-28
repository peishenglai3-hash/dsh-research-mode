// W06 caps / shared anchor primitives.
// A "parse" is a page-ordered text extract of a hash-pinned PDF. An "anchor" is
// (sourceKey, page, charOffsetInPageText, quote) — nothing more. Everything the
// capability claims about a source must resolve through here or be labelled
// INFERENCE / UNKNOWN. There is no third path.

import fs from 'node:fs';
import crypto from 'node:crypto';

export function sha256Text(s) {
  return crypto.createHash('sha256').update(s, 'utf8').digest('hex');
}

export function sha256File(p) {
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

export function readJson(p) {
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

export function writeJson(p, v) {
  fs.mkdirSync(pathDir(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(v, null, 2) + '\n', 'utf8');
}

export function pathDir(p) {
  const i = Math.max(p.lastIndexOf('\\'), p.lastIndexOf('/'));
  return i < 0 ? '.' : p.slice(0, i);
}

// Accepts the two shapes produced in this repo: anchors[{page,text}] (W05 parse)
// and pages[{page,text}]. Refuses anything else instead of guessing.
export function loadParse(parsePath) {
  const j = readJson(parsePath);
  const pages = new Map();
  if (Array.isArray(j.anchors)) {
    for (const a of j.anchors) if (typeof a.page === 'number') pages.set(a.page, String(a.text ?? ''));
  } else if (Array.isArray(j.pages)) {
    for (const a of j.pages) if (typeof a.page === 'number') pages.set(a.page, String(a.text ?? ''));
  } else {
    throw new Error('parse has neither anchors[] nor pages[]: ' + parsePath);
  }
  if (pages.size === 0) throw new Error('parse has zero pages: ' + parsePath);
  return {
    schema: j.schema ?? null,
    sourceSha256: j.sourceSha256 ?? null,
    pageOrderBasis: j.pageOrderBasis ?? null,
    pages,
  };
}

export function checkAnchor(parse, anchor) {
  const page = Number(anchor.page);
  const offset = Number(anchor.offset);
  const quote = String(anchor.quote ?? '');
  const text = parse.pages.get(page);
  if (typeof text !== 'string') {
    return { ok: false, reason: 'page-not-in-parse', page, pages: [...parse.pages.keys()] };
  }
  if (!quote) return { ok: false, reason: 'empty-quote', page };
  const exactAtOffset = text.slice(offset, offset + quote.length) === quote;
  const foundAt = text.indexOf(quote);
  return {
    ok: exactAtOffset,
    page,
    offset,
    quoteChars: quote.length,
    pageChars: text.length,
    exactAtOffset,
    foundAt,
    // a quote can be verbatim elsewhere on the page: that is a locator error,
    // not a fabrication, and the two must not be reported as the same failure.
    reason: exactAtOffset ? 'verbatim-at-offset' : foundAt >= 0 ? 'offset-wrong' : 'not-on-page',
  };
}

// Negative control: a checker that passes everything proves nothing. Mutate a
// quote so that it cannot be present, and require the checker to reject it.
export function mutateQuote(parse, anchor) {
  const quote = String(anchor.quote ?? '');
  const text = parse.pages.get(Number(anchor.page)) ?? '';
  const cands = [];
  for (let i = 0; i < quote.length; i++) {
    const c = quote[i];
    if (c === ' ' || !/[A-Za-z0-9.]/.test(c)) continue;
    for (const repl of [c === '0' ? '9' : '0', 'z', 'Q']) {
      if (repl === c) continue;
      cands.push(quote.slice(0, i) + repl + quote.slice(i + 1));
    }
  }
  for (const m of cands) if (!text.includes(m)) return { mutated: m, invisible: false };
  return { mutated: quote + ' zq', invisible: true };
}

export const KIND_VOCAB = [
  'empirical-measurement',
  'theory-history',
  'expert-critique',
  'conceptual-break',
  'method-limitation',
  'counterexample',
];

// Structural opposition: a briefing made only of constructive paths has
// silently chosen for the user. At least one path must attack the framing.
export const OPPOSITION_KINDS = new Set(['expert-critique', 'method-limitation', 'counterexample']);

// The three capability classes required by AUTH-001 / R-07.
export const DEPTH_BASIS = new Set([
  'mechanism',
  'identification',
  'conceptual-distinction',
  'evidence-triangulation',
]);

export function charBigrams(s) {
  const t = String(s).toLowerCase().replace(/\s+/g, '');
  const set = new Set();
  for (let i = 0; i + 1 < t.length; i++) set.add(t.slice(i, i + 2));
  return set;
}

export function jaccard(a, b) {
  if (a.size === 0 && b.size === 0) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  return inter / (a.size + b.size - inter);
}
