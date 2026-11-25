// Packaging guard: no packaged text file may start with a UTF-8 BOM, and every
// bundle patch must be readable as UTF-8 without one. A BOM made
// research-preset-cn-social/cordis.patch.yml fail to parse at install time
// (2026-11-25), so this check exists to keep that from coming back.
import fs from 'node:fs'
import path from 'node:path'

const roots = process.argv.slice(2)
if (roots.length === 0) {
  console.error('usage: node check-packaging.mjs <dir...>')
  process.exit(2)
}

const TEXT_EXT = new Set(['.js', '.mjs', '.cjs', '.json', '.yml', '.yaml', '.md'])
let bad = 0
let scanned = 0

function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) { walk(full); continue }
    if (!entry.isFile()) continue
    if (!TEXT_EXT.has(path.extname(entry.name))) continue
    scanned++
    const bytes = fs.readFileSync(full)
    if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
      bad++
      console.error(`BOM    ${full}`)
    }
    // A bundle patch must be valid UTF-8; a stray BOM is the failure we have seen.
    if (entry.name === 'cordis.patch.yml') {
      try {
        new TextDecoder('utf-8', { fatal: true }).decode(bytes)
      } catch {
        bad++
        console.error(`UTF8   ${full}`)
      }
    }
  }
}

for (const root of roots) {
  if (!fs.existsSync(root)) {
    console.error(`missing root: ${root}`)
    process.exit(2)
  }
  walk(root)
}

if (bad > 0) {
  console.error(`\n${bad} packaging problem(s); scanned ${scanned} text files`)
  process.exit(1)
}
console.log(`ok: scanned ${scanned} text files, no BOM`)
