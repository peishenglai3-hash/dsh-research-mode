// One "new session" as a real separate process: it sees only the disk.
//
// Scenario 4 needs this because "a new session resumes" cannot be shown inside one process — the
// point is that nothing is carried in memory. Two pids, one shared directory.
//
//   node session-child.mjs --workspace <dir> --project <id> --mode resume|fork
//
// Prints one JSON object on stdout; everything else must stay off stdout.
import { hostHarness } from './_session.mjs'

const args = Object.fromEntries(process.argv.slice(2).reduce((pairs, token, index, all) => {
  if (token.startsWith('--')) pairs.push([token.slice(2), all[index + 1]])
  return pairs
}, []))

const workspace = args.workspace
const projectId = args.project
const mode = args.mode ?? 'resume'
if (typeof workspace !== 'string' || typeof projectId !== 'string') {
  process.stderr.write('need --workspace and --project\n')
  process.exit(2)
}

const host = hostHarness(workspace)

// What the new session can see: the intent chain's leaf, the state frontier, the active methods.
const intent = await host.must('research_intent', { projectId, op: 'show' })
const tips = await host.must('research_state_tips', { projectId, includeHistory: true })
const methods = await host.must('research_method', { projectId, op: 'route', position: 1 })

const stateTip = tips.tips.length === 1 ? tips.tips[0] : null
// The earliest record is the root of the history; a fork starts a second line from there.
const earliest = tips.history?.[0]?.stateId ?? null

let newState = null
let continuedRatherThanRegenerated = false
let forkDetected = false
if (mode === 'resume') {
  if (stateTip === null) throw new Error(`resume needs exactly one live tip; found ${tips.tipCount}`)
  const parentRecord = tips.tipSummary.find((entry) => entry.stateId === stateTip)
  newState = await host.must('research_state_record', {
    projectId,
    parentStateIds: [stateTip],
    // Continuing means keeping the inherited items and adding to them, not starting over.
    questions: [{ id: 'q-main', text: `（续）第 ${(parentRecord?.counts?.questions ?? 0) + 1} 次追问：他们到底信什么` }],
    constraints: [{ id: 'c-scope', text: '只做本学院' }],
    notes: '会话 2 从磁盘上的末端续写',
  })
  continuedRatherThanRegenerated = newState.state.parentStateIds.includes(stateTip) && stateTip !== null
} else {
  if (earliest === null) throw new Error('fork needs at least one record')
  newState = await host.must('research_state_record', {
    projectId,
    parentStateIds: [earliest],
    questions: [{ id: 'q-alt', text: '另一条路：从评分口径切入' }],
    notes: '会话 2 从最早那一版再开一条线',
  })
  forkDetected = newState.divergence?.fork === true || (newState.divergence?.siblingStateIds ?? []).length > 0
}

const after = await host.must('research_state_tips', { projectId })

process.stdout.write(`${JSON.stringify({
  childPid: process.pid,
  mode,
  sawIntentTip: intent.tips.length === 1 ? intent.tips[0] : null,
  sawIntentCount: intent.revisions?.length ?? 0,
  sawStateTip: stateTip,
  sawRecordCount: tips.recordCount,
  activeMethods: methods.activeMethods ?? [],
  usedMethod: methods.used,
  nextStep: methods.step,
  continuedRatherThanRegenerated,
  newStateId: newState.state.stateId,
  newStateParent: newState.state.parentStateIds,
  forkDetected,
  tipCountAfter: after.tipCount,
  ambiguous: after.ambiguous,
})}\n`)
