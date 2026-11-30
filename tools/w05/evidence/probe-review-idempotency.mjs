// Probe: does the TOOL surface honour idempotencyKey?
// The store layer implemented it, but the tool did not accept or forward the
// field (additionalProperties:false made it uncallable). This probe calls the
// registered tool twice with one key and checks that only one round lands.
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const repo = process.argv[2]
const scratch = process.argv[3]
if (!repo || !scratch) {
  console.error('usage: node probe-review-idempotency.mjs <repo> <scratch>')
  process.exit(2)
}
fs.rmSync(scratch, { recursive: true, force: true })
fs.mkdirSync(scratch, { recursive: true })

const definitions = new Map()
const ctx = {
  tools: { register: (d) => { definitions.set(d.name, d); return () => definitions.delete(d.name) } },
  effect: (fn) => fn(),
  logger: { warn: (m) => console.error(`warn: ${m}`) },
  get: (n) => (n === 'workingDirectory' ? { ensure: async () => scratch } : undefined),
  fs: undefined,
}
const mod = await import(pathToFileURL(path.join(repo, 'plugins/active/research-host/index.js')).href)
mod.apply(ctx)

const exec = { agent: { id: 'probe' }, signal: AbortSignal.timeout(15000) }
const create = definitions.get('research_project_create')
const record = definitions.get('research_artifact_record')
const review = definitions.get('research_review_record')

await create.execute({ name: 'idem-probe', template: 'blank' }, exec)
const rec = JSON.parse(String(await record.execute({ projectId: 'idem-probe', title: 'idempotency probe note', kind: 'note', content: 'idempotency probe' }, exec)))
const artifactId = rec.artifact.id
const key = 'probe-key-0001'

const first = JSON.parse(String(await review.execute({ projectId: 'idem-probe', artifactId, decision: 'revise', notes: 'first', idempotencyKey: key }, exec)))
const second = JSON.parse(String(await review.execute({ projectId: 'idem-probe', artifactId, decision: 'revise', notes: 'first', idempotencyKey: key }, exec)))

const file = path.join(scratch, '.research', 'projects', 'idem-probe', 'reviews', `${artifactId}.json`)
const onDisk = JSON.parse(fs.readFileSync(file, 'utf8'))
const rounds = onDisk.history.length

console.log(JSON.stringify({
  keyAcceptedByTool: first.review ? true : false,
  firstApplied: first.applied,
  secondApplied: second.applied,
  roundsOnDisk: rounds,
  verdict: rounds === 1 && second.applied === false ? 'PASS' : 'FAIL',
}, null, 2))
process.exit(rounds === 1 && second.applied === false ? 0 : 1)
