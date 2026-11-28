// Print the descriptor block for selected remote methods from a generated typert.host.js.
// Usage: node typert-dump.cjs <typert.host.js> <method1> [method2 ...]
const fs = require('node:fs');

const [file, ...methods] = process.argv.slice(2);
const text = fs.readFileSync(file, 'utf8');

const re = /\n {4}'([A-Za-z0-9._]+\/[A-Za-z0-9._]+)': \{/g;
const hits = [];
let m;
while ((m = re.exec(text)) !== null) hits.push({ name: m[1], start: m.index, end: re.lastIndex });
if (hits.length === 0) { console.error('no method blocks found'); process.exit(2); }

const want = methods.length > 0 ? new Set(methods) : undefined;
hits.forEach((h, i) => {
  if (want && !want.has(h.name)) return;
  const stop = i + 1 < hits.length ? hits[i + 1].start : text.length;
  let block = text.slice(h.start, stop);
  // keep only structural lines: drop zod schema bodies and descriptions to stay readable
  const lines = block.split('\n').filter((line) => {
    const t = line.trim();
    if (t.startsWith("'") && (t.includes(': z.') || t.endsWith('z.string(),'))) return false;
    if (/^z\.|^\}\)|^let |^const _/.test(t)) return false;
    return true;
  });
  console.log(`\n===== ${h.name} =====`);
  console.log(lines.join('\n').trimEnd());
});
