// Extract selected files from app.asar into a scratch dir so grep/read work on them.
// Usage: node asar-extract.cjs <outDir> <pkg1> [pkg2 ...]
// Only /dsh/node_modules/@deepseek-ai/<pkg>/** is considered; within it we keep
// src/**, lib/*.js, lib/types/*.js, package.json, README*.md, cordis.patch.yml.
const fs = require('node:fs');
const path = require('node:path');

const ASAR = 'C:\\Users\\35636\\AppData\\Local\\Programs\\DeepSeek Harness\\resources\\app.asar';
const UNPACKED = 'C:\\Users\\35636\\AppData\\Local\\Programs\\DeepSeek Harness\\resources\\app.asar.unpacked';
const [outDir, ...pkgs] = process.argv.slice(2);
if (!outDir || pkgs.length === 0) {
  console.error('usage: node asar-extract.cjs <outDir> <pkg...>');
  process.exit(2);
}

const fd = fs.openSync(ASAR, 'r');
const head = Buffer.alloc(16);
fs.readSync(fd, head, 0, 16, 0);
// asar layout: u32@0=4, u32@4=header-pickle size, u32@8=pickle payload size,
// u32@12=JSON string length, JSON at 16, file data at 8 + u32@4.
const pickleSize = head.readUInt32LE(4);
const jsonLen = head.readUInt32LE(12);
const hb = Buffer.alloc(jsonLen);
fs.readSync(fd, hb, 0, jsonLen, 16);
const root = JSON.parse(hb.toString('utf8'));
const BASE = 8 + pickleSize;

function pick(rel) {
  if (rel.endsWith('.map')) return false;
  if (rel === 'package.json') return true;
  if (/^README(\.[a-z]+)?\.md$/.test(rel)) return true;
  if (/^src\//.test(rel)) return true;
  if (/^lib\/[^/]+\.js$/.test(rel)) return true;
  if (/^lib\/types\/[^/]+\.js$/.test(rel)) return true;
  if (/^cordis\.patch\.yml$/.test(rel)) return true;
  return false;
}

function nodeAt(segments) {
  let node = root;
  for (const seg of segments) {
    if (node.files === undefined || node.files[seg] === undefined) return undefined;
    node = node.files[seg];
  }
  return node;
}

let written = 0;
let bytes = 0;
const report = [];
for (const pkg of pkgs) {
  const pkgNode = nodeAt(['dsh', 'node_modules', '@deepseek-ai', pkg]);
  if (pkgNode === undefined) { report.push(`${pkg}: NOT FOUND in asar`); continue; }
  const entries = [];
  (function walk(node, rel) {
    for (const [name, v] of Object.entries(node.files || {})) {
      const r = rel === '' ? name : `${rel}/${name}`;
      if (v.files) walk(v, r);
      else entries.push([r, v]);
    }
  })(pkgNode, '');
  let seen = 0;
  for (const [rel, v] of entries) {
    if (!pick(rel)) continue;
    const local = rel.split('/').join(path.sep);
    const dest = path.join(outDir, pkg, local);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    if (v.unpacked) {
      const src = path.join(UNPACKED, 'dsh', 'node_modules', '@deepseek-ai', pkg, local);
      fs.writeFileSync(dest, fs.readFileSync(src));
    } else {
      const off = typeof v.offset === 'string' ? Number(v.offset) : v.offset;
      if (!Number.isFinite(off) || v.size === 0) { console.error(`SKIP ${pkg}/${rel} offset=${String(v.offset)} size=${v.size}`); continue; }
      const buf = Buffer.alloc(v.size);
      fs.readSync(fd, buf, 0, v.size, BASE + off);
      fs.writeFileSync(dest, buf);
    }
    written += 1;
    bytes += v.size;
    seen += 1;
  }
  report.push(`${pkg}: ${seen} files`);
}
fs.closeSync(fd);
console.log(report.join('\n'));
console.log(`total written=${written} bytes=${bytes} -> ${outDir}`);
