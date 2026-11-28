#!/usr/bin/env node
// D4-05 — a real cross-session handoff.
//
// Four OS processes share nothing but the project directory:
//
//   session1  establishes the framework, writes a draft, stops
//   session2  reads the tips from disk, continues from that tip, the user changes direction,
//             writes a handoff record, stops
//   branch    opens a second line from the same handoff point (a real fork)
//   merge     merges the two tips with declared decisions, then returns to session 1's
//             state, which appends a record and deletes nothing
//
// The script asserts the properties the handoff is supposed to have, so a regression is a
// failed run rather than a paragraph in a report:
//   * session 2 read session 1's tip from disk (it could not have generated that id);
//   * session 2's records are children of that tip, not new roots;
//   * the question session 1 wrote is still there, unchanged, after the user's turn;
//   * the draft stayed outside the graph;
//   * the fork produced two tips and the merge collapsed them to one;
//   * the rollback left every earlier record readable.
//
//   node tools/w06/state/handoff.mjs [--keep]   # --keep reuses the existing project

import { spawn } from 'node:child_process'
import { rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { readStateGraph } from '../../../plugins/active/research-host/lib/state.js'
import { auditRoot, demoWorkspace, ensureProject, writeReport } from './_demo.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const sessionScript = join(here, '_session.mjs')

function runPhase(phase, workspace, projectId) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [sessionScript, '--phase', phase, '--workspace', workspace, '--project', projectId], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.on('error', reject)
    child.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(`phase ${phase} failed (exit ${code}): ${stderr || stdout}`))
        return
      }
      try {
        resolve(JSON.parse(stdout))
      } catch (error) {
        reject(new Error(`phase ${phase} produced unparsable output: ${stdout}`))
      }
    })
  })
}

async function main() {
  const keep = process.argv.includes('--keep')
  const workspace = demoWorkspace()
  const outDir = join(auditRoot, 'handoff')
  const projectId = await ensureProject(workspace, 'handoff-d4-05')
  if (!keep) {
    // Each run starts from an empty project so the ids in the report belong to this run.
    await rm(join(workspace, '.research', 'projects', projectId), { recursive: true, force: true })
    await ensureProject(workspace, 'handoff-d4-05')
  }

  const session1 = await runPhase('session1', workspace, projectId)
  const session2 = await runPhase('session2', workspace, projectId)
  const branch = await runPhase('branch', workspace, projectId)
  const merge = await runPhase('merge', workspace, projectId)

  const graph = await readStateGraph(workspace, projectId, { includeHistory: true })
  const rootQuestions = graph.history[0]?.stateId
  const final = graph.tipSummary[0]

  const assertions = {
    session1_wrote_one_record_and_one_draft: session1.observation.recordCount === 1 && session1.draftEvidenceLayer === false,
    session2_read_session1_tip: session2.readTip === session1.rootStateId,
    session2_continued_rather_than_regenerated: session2.carriedForward === true,
    session2_saw_the_draft_but_it_is_not_state: session2.sawDraftFromSession1.includes('wip-1') && session2.continuedStateId !== session1.rootStateId,
    handoff_record_points_at_the_turn: session2.handoffParent.length === 1 && session2.handoffParent[0] === session2.turnedStateId,
    branch_opened_a_fork: branch.forkReported.fork === true && branch.forkReported.siblingStateIds.length === 1,
    two_tips_are_legal: branch.observation.tipCount === 2 && branch.observation.ambiguous === true,
    merge_referenced_both_real_parents: merge.parents.length === 2 && merge.mergeStateId !== merge.parents[0],
    // A merge that reported "complete" would mean no disagreement reached the record. This one
    // keeps a substantive conflict open on purpose, and the open conflict stays visible after
    // the rollback because the merge is still an ancestor of the tip.
    merge_declared_decisions_and_left_one_open: merge.mergeResult === 'partial' && merge.mergeOpenConflicts === 1,
    open_conflict_survives_the_rollback: merge.observation.openConflicts.some((conflict) => conflict.id === 'questions:q-main-v2'),
    rollback_is_a_new_record_over_intact_history: merge.rollbackKind === 'rollback' && merge.historyIntact === true,
    final_frontier_is_single: graph.tipCount === 1 && graph.tips[0] === merge.rollbackStateId,
    history_kept_every_record: graph.recordCount === graph.history.length && graph.integrityProblems.length === 0,
    first_record_still_readable: rootQuestions !== undefined && graph.history.some((entry) => entry.stateId === session1.rootStateId),
    final_state_is_the_restored_framework: final?.rollbackOf === session1.rootStateId,
  }

  const report = {
    schema: 'research/d4-05-handoff-report/0-candidate',
    generatedAt: new Date().toISOString(),
    workspace,
    projectId,
    processes: 4,
    sessions: { session1, session2, branch, merge },
    assertions,
    state: {
      recordCount: graph.recordCount,
      tips: graph.tips,
      tipCount: graph.tipCount,
      forks: graph.forks,
      openConflicts: graph.openConflicts,
      integrityProblems: graph.integrityProblems,
      history: graph.history.map((entry) => ({
        stateId: entry.stateId,
        kind: entry.kind,
        parentStateIds: entry.parentStateIds,
        rollbackOf: entry.rollbackOf,
        createdAt: entry.createdAt,
      })),
    },
  }
  const path = await writeReport(outDir, 'handoff-report.json', report)
  const failed = Object.entries(assertions).filter(([, value]) => value === false).map(([key]) => key)
  process.stdout.write(`${JSON.stringify({
    ok: failed.length === 0,
    report: path,
    projectId,
    failedAssertions: failed,
    assertionsPassed: Object.keys(assertions).length - failed.length,
    assertionsTotal: Object.keys(assertions).length,
    tips: graph.tips,
    recordCount: graph.recordCount,
  }, null, 2)}\n`)
  if (failed.length !== 0) process.exitCode = 1
}

main().catch((error) => {
  process.stdout.write(`${JSON.stringify({ ok: false, error: error instanceof Error ? error.stack : String(error) }, null, 2)}\n`)
  process.exitCode = 1
})
