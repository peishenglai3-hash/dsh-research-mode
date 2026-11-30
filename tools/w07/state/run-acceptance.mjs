// W07 D4 acceptance run — six scenarios, through the registered tool definitions, on real files.
//
// What is real here: the Chinese input text, the extraction rules, every tool definition the host
// would register, every file written, and the two child processes in scenario 4 (separate PIDs, only
// the disk is shared). What is simulated: the *decision* about which tool to call when — the script
// plays the part of the agent that a live model would otherwise play. The report says so per check.
//
// Usage:
//   node tools/w07/state/run-acceptance.mjs [--audit <dir>]
import { spawn } from 'node:child_process'
import { copyFile, mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { checker, freshWorkspace, hostHarness } from './_session.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const AUDIT = resolve(HERE, process.argv.includes('--audit')
  ? process.argv[process.argv.indexOf('--audit') + 1]
  : '../../../../_audit/w07/state')
const WORKSPACES = join(AUDIT, 'workspace')
const UTTERANCES = JSON.parse(await readFile(join(HERE, 'utterances.json'), 'utf8')).utterances

const checks = []
const log = []
const record = (status, name, detail, evidence) => {
  checks.push({ status, name, detail, evidence: evidence ?? null })
  log.push(`[${status}] ${name}\n        ${detail}`)
  if (status === 'FAILED') process.exitCode = 1
}

/** Run one child process and parse its JSON stdout. Real process, real PID. */
function runChild(args) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [join(HERE, 'session-child.mjs'), ...args], {
      cwd: HERE,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.on('error', rejectPromise)
    child.on('close', (code) => {
      if (code !== 0) {
        rejectPromise(new Error(`child exited ${code}: ${stderr.slice(0, 800)}`))
        return
      }
      try {
        resolvePromise({ pid: child.pid, value: JSON.parse(stdout.slice(stdout.indexOf('{'))) })
      } catch (error) {
        rejectPromise(new Error(`child printed no JSON: ${stdout.slice(0, 400)} / ${error.message}`))
      }
    })
  })
}

async function project(harness, name) {
  const created = await harness.must('research_project_create', { name, template: 'literature-review' })
  return created.project.id
}

// ---------------------------------------------------------------------------------------------
// S1 — the user changes the goal half way through.
// ---------------------------------------------------------------------------------------------
async function scenario1() {
  const workspace = await freshWorkspace(join(WORKSPACES, 's1-change-goal'))
  const host = hostHarness(workspace)
  const projectId = await project(host, 'S1 中途改目标')

  // The index is shown first and nothing is written: exploration needs no saved intent.
  const parsed = await host.must('research_intent', { projectId, op: 'parse', text: UTTERANCES.s1_open })
  record(parsed.present.includes('purpose') && parsed.present.includes('constraints') && parsed.present.includes('budget')
    ? 'PASS' : 'FAILED',
  'S1 自然语言 → 目的/约束/预算',
  `purpose=${JSON.stringify(parsed.fields.purpose.map((item) => item.text))} budget=${JSON.stringify(parsed.fields.budget.map((item) => item.text))}`,
  { text: UTTERANCES.s1_open, present: parsed.present, unparsed: parsed.unparsed.map((entry) => entry.quote) })

  const first = await host.must('research_intent', { projectId, op: 'save', text: UTTERANCES.s1_open, reason: 'handoff' })

  // Real work performed under that intent: two observations and one state.
  const interview = await host.must('research_artifact_record', {
    projectId, title: '访谈摘录 A（学生 07）', kind: 'interview',
    content: '学生 07：AI 给的分数我不太信，但分数低的时候我还是会改。\n',
  })
  await host.must('research_artifact_record', {
    projectId, title: '制度说明（课程论文评分口径）', kind: 'document', content: '课程论文按 60% 匿名评审 + 40% 平时分。\n',
  })
  const state = await host.must('research_state_record', {
    projectId,
    questions: [{ id: 'q-main', text: '学生对 AI 写作工具的使用与态度' }],
    constraints: [{ id: 'c-scope', text: '只做本学院' }],
    artifactRefs: [{ id: 'ref-1', artifactId: interview.artifact.id, kind: 'interview' }],
    decisionRefs: [{ id: 'd-1', text: '用写作工具的频率来定义态度', decidedBy: 'person (reported)' }],
  })
  void state

  // The user changes their mind, in their own words.
  const second = await host.must('research_intent', { projectId, op: 'save', text: UTTERANCES.s1_change, reason: 'reuse' })
  record(second.revision.parentIntentId === first.intentId ? 'PASS' : 'FAILED',
    'S1 改目标 = 新修订，链不中断',
    `rev1=${first.intentId} rev2=${second.intentId} parent=${second.revision.parentIntentId}`)

  const impact = await host.must('research_intent', { projectId, op: 'impact' })
  const evidenceStillValid = impact.items.filter((item) => item.disposition === 'still-valid').length
  const recheck = impact.items.filter((item) => item.disposition === 'needs-recheck' || item.disposition === 're-aimed').length
  record(impact.changedFields.includes('purpose') ? 'PASS' : 'FAILED',
    'S1 方向改变被识别', `changedFields=${impact.changedFields.join(',')}`)
  record(impact.cost.artifactsToRecollect === 0 && evidenceStillValid >= 1 ? 'PASS' : 'FAILED',
    'S1 已有证据不重做',
    `artifactsToRecollect=${impact.cost.artifactsToRecollect} stillValid=${evidenceStillValid} recheck=${recheck}`,
    { cost: impact.cost, reusable: impact.reusable.map((item) => `${item.section}:${item.itemId}=${item.disposition}`) })
  record(impact.items.some((item) => item.section === 'decisionRefs' && item.disposition === 'needs-recheck') ? 'PASS' : 'FAILED',
    'S1 受影响推论被点名（而不是整批重做）',
    impact.items.filter((item) => item.disposition === 'needs-recheck').map((item) => `${item.section}:${item.itemId} shared=${item.sharedTerms.join('/')}`).join(' | '))

  const shown = await host.must('research_intent', { projectId, op: 'show' })
  record(shown.revisions.length === 2 && shown.authority.grantsPermissions === false ? 'PASS' : 'FAILED',
    'S1 用户可查看修订 / 修订不授予权限',
    `revisions=${shown.revisions.length} grantsPermissions=${shown.authority.grantsPermissions}`)
  return { workspace, projectId, host }
}

// ---------------------------------------------------------------------------------------------
// S2 — one reflection accepted, one rejected, work continues both times.
// ---------------------------------------------------------------------------------------------
async function scenario2() {
  const workspace = await freshWorkspace(join(WORKSPACES, 's2-reflection'))
  const host = hostHarness(workspace)
  const projectId = await project(host, 'S2 反思接受与拒绝')

  // A citation that points at nothing: real evidence trouble, produced by real work.
  await host.must('research_state_record', {
    projectId,
    questions: [{ id: 'q-main', text: '他们为什么不信那个分数' }],
    artifactRefs: [{ id: 'ref-ghost', artifactId: 'a'.repeat(64), kind: 'interview' }],
  })

  const scan1 = await host.must('research_reflect', { projectId, op: 'scan', requested: true, requestText: UTTERANCES.s2_ask_reflection, record: true })
  const mismatch = scan1.reflections.find((entry) => entry.signalKind === 'evidence-mismatch')
  record(Boolean(mismatch) && mismatch.severity === 'blocking' ? 'PASS' : 'FAILED',
    'S2 证据错配被检出（含 locator 与依据）',
    mismatch?.problem ?? 'signal missing',
    { observed: mismatch?.observed ?? null, basis: mismatch?.basis ?? null })

  const alternatives = mismatch?.alternatives ?? []
  const inScope = alternatives.find((entry) => entry.tier === 'in-scope')
  const coreChange = alternatives.find((entry) => entry.tier === 'core-change')
  record(alternatives.length >= 2 && Boolean(inScope) && Boolean(coreChange) ? 'PASS' : 'FAILED',
    'S2 备选调整带成本与 tier',
    alternatives.map((entry) => `${entry.id}(${entry.tier}, steps=${entry.cost.steps}, human=${entry.cost.humanDecisions})`).join(' | '))

  // Refused: the run cannot accept a core change on its own.
  const refused = await host.call('research_reflect', {
    projectId, op: 'decide', reflectionId: mismatch.reflectionId, decision: 'accept', alternativeId: coreChange.id,
  })
  record(!refused.ok && refused.error.code === 'REFLECTION_CORE_CHANGE_NEEDS_USER' ? 'PASS' : 'FAILED',
    'S2 核心改动未经用户确认被拒绝',
    refused.ok ? 'the run accepted a core change by itself' : `${refused.error.code}: ${refused.error.message.slice(0, 160)}`)

  const accepted = await host.must('research_reflect', {
    projectId, op: 'decide', reflectionId: mismatch.reflectionId, decision: 'accept', alternativeId: inScope.id,
  })
  record(accepted.continueWith.mayProceed === true ? 'PASS' : 'FAILED',
    'S2 接受之后继续',
    `${accepted.decision} ${accepted.alternative.id} → ${accepted.continueWith.autonomy}`)

  // A second, different problem, which the user rejects.
  const root = (await host.must('research_state_tips', { projectId })).tips[0]
  await host.must('research_state_record', {
    projectId,
    parentStateIds: [root],
    questions: [{ id: 'q-main', text: '他们为什么不信那个分数' }],
    artifactRefs: [{ id: 'ref-ghost', artifactId: 'a'.repeat(64), kind: 'interview' }],
  })
  const scan2 = await host.must('research_reflect', { projectId, op: 'scan', record: true, maxPerProject: 9 })
  const repeated = scan2.reflections.find((entry) => entry.signalKind === 'ineffective-repetition')
  record(Boolean(repeated) ? 'PASS' : 'FAILED',
    'S2 无效重复被检出',
    repeated?.problem ?? `signals=${scan2.reflections.map((entry) => entry.signalKind).join(',')}`)

  const rejected = await host.must('research_reflect', {
    projectId, op: 'decide', reflectionId: repeated.reflectionId, decision: 'reject', reason: UTTERANCES.s2_reject_reason,
  })
  record(rejected.continueWith.mayProceed === true ? 'PASS' : 'FAILED',
    'S2 拒绝之后仍能继续',
    `${rejected.decision} → ${rejected.continueWith.suppression}`)

  const scan3 = await host.must('research_reflect', { projectId, op: 'scan', maxPerProject: 9 })
  const suppressed = scan3.suppressed.some((entry) => entry.signature === repeated.signature)
  record(suppressed && !scan3.reflections.some((entry) => entry.signature === repeated.signature) ? 'PASS' : 'FAILED',
    'S2 拒绝真的生效（不再重复冒出来）',
    `suppressed=${scan3.suppressed.length} reflections=${scan3.reflections.map((entry) => entry.signalKind).join(',')}`)

  // The work still moves: a new state record is accepted right after the rejection.
  const moved = await host.call('research_state_record', {
    projectId, questions: [{ id: 'q-main', text: '他们为什么不信那个分数（改：先看评分口径）' }],
  })
  record(moved.ok ? 'PASS' : 'FAILED', 'S2 拒绝后工作继续推进', moved.ok ? `stateId=${moved.value.state.stateId}` : moved.error.message)

  const installed = await host.must('research_reflect', { projectId, op: 'install-skill' })
  record(installed.installed === true && installed.level === 'project' ? 'PASS' : 'FAILED',
    'S2 反思 Skill 写进 workspace .agents/skills',
    `${installed.skillPath} (${installed.bytes} bytes)`)
  return { workspace, projectId, host }
}

// ---------------------------------------------------------------------------------------------
// S3 — a non-preset personal method, edited, saved, then disabled, and the run changes.
// ---------------------------------------------------------------------------------------------
async function scenario3() {
  const workspace = await freshWorkspace(join(WORKSPACES, 's3-method'))
  const host = hostHarness(workspace)
  const projectId = await project(host, 'S3 个人方法')

  // The trace of what was actually done while reading for S1/S2.
  const steps = [
    { op: 'read', target: '原著（1844 年手稿）' },
    { op: 'read', target: '后人解释（洛维特）' },
    { op: 'read', target: '当前运用（国内教育社会学）' },
    { op: 'write', target: '适用边界' },
    { op: 'read', target: '原著（德意志意识形态）' },
    { op: 'read', target: '后人解释（阿尔都塞）' },
    { op: 'read', target: '当前运用（数字不平等研究）' },
    { op: 'write', target: '适用边界' },
  ]
  const appended = await host.must('research_method', { projectId, op: 'activity', steps, source: '本轮真实阅读记录' })
  const extracted = await host.must('research_method', { projectId, op: 'extract' })
  const candidate = extracted.candidates.find((entry) => entry.kind === 'repeated-step-over-targets')
  record(Boolean(candidate) && candidate.provenance.fromPresetCatalogue === false ? 'PASS' : 'FAILED',
    'S3 方法候选来自实际活动，不来自预设目录',
    candidate === undefined ? 'no candidate' : `${candidate.candidateId} steps=${candidate.steps.map((step) => `${step.op}@${step.target}`).join(' → ')} support=${candidate.support}`,
    { basis: candidate?.basis ?? null, activityId: appended.activityId })

  // Save it once as-is to show the whole install path, then disable it.
  const saved = await host.must('research_method', {
    projectId, op: 'decide', action: 'save-skill', candidateId: candidate.candidateId,
    name: 'san-ci-bian-xi', description: '读一个概念：原著→后人解释→当前运用→适用边界。',
  })
  const active = await host.must('research_method', { projectId, op: 'route', name: 'san-ci-bian-xi', position: 1 })
  record(active.used === 'san-ci-bian-xi' && active.step?.target === '后人解释（洛维特）' ? 'PASS' : 'FAILED',
    'S3 启用时下一次运行真的用上它',
    `used=${active.used} step=${active.step?.op}@${active.step?.target}`)

  const off = await host.must('research_method', { projectId, op: 'decide', action: 'disable', name: 'san-ci-bian-xi' })
  const afterOff = await host.must('research_method', { projectId, op: 'route', name: 'san-ci-bian-xi', position: 1 })
  record(off.enabledAfter === false && afterOff.used === null && afterOff.step === null ? 'PASS' : 'FAILED',
    'S3 停用后结果真的变了（不是只改了一个标签）',
    `enabledAfter=${off.enabledAfter} route.used=${String(afterOff.used)} fallback=${afterOff.fallback}`,
    { disabled: afterOff.disabled, fileRenamed: off.skillPath })

  // Edit path: a different name, an extra comparison step, and a fresh install.
  const edited = await host.must('research_method', {
    projectId, op: 'decide', action: 'edit', candidateId: candidate.candidateId,
    steps: [
      { op: 'read', target: '原著' },
      { op: 'read', target: '后人解释' },
      { op: 'compare', target: '两处解释的差别' },
      { op: 'read', target: '当前运用' },
      { op: 'write', target: '适用边界' },
    ],
  })
  record(edited.installed === false && edited.steps.length === 5 ? 'PASS' : 'FAILED',
    'S3 编辑被记录但没有被偷偷安装', `steps=${edited.steps.map((step) => step.op).join('→')} installed=${edited.installed}`)

  const savedEdited = await host.must('research_method', {
    projectId, op: 'decide', action: 'save-skill', candidateId: candidate.candidateId,
    name: 'san-ci-bian-xi-plus', description: '同上，但中间多一步比较两处解释的差别。',
    steps: edited.steps,
  })
  const routedEdited = await host.must('research_method', { projectId, op: 'route', name: 'san-ci-bian-xi-plus', position: 2 })
  record(routedEdited.step?.op === 'compare' ? 'PASS' : 'FAILED',
    'S3 编辑后的版本生效', `${savedEdited.skillPath} step[2]=${routedEdited.step?.op}@${routedEdited.step?.target}`)

  // The prohibitions.
  const persona = await host.call('research_method', {
    projectId, op: 'decide', action: 'save-skill', candidateId: candidate.candidateId,
    name: 'persona-try', description: '你是一位严格的审稿人，负责挑错。',
  })
  record(!persona.ok && persona.error.code === 'METHOD_PERSONA_REFUSED' ? 'PASS' : 'FAILED',
    'S3 拒绝把方法写成人格', persona.ok ? 'persona installed' : persona.error.message.slice(0, 120))

  const listed = await host.must('research_method', { projectId, op: 'list' })
  record(listed.installed.active.length === 1 && listed.installed.unmanaged.length === 0 ? 'PASS' : 'FAILED',
    'S3 已安装集合可核对',
    `active=${listed.installed.active.map((entry) => entry.name).join(',')} disabled=${listed.installed.disabled.map((entry) => entry.name).join(',')}`)
  return { workspace, projectId, host }
}

// ---------------------------------------------------------------------------------------------
// S4 — a new session resumes or forks, in a separate OS process.
// ---------------------------------------------------------------------------------------------
async function scenario4() {
  const workspace = await freshWorkspace(join(WORKSPACES, 's4-handoff'))
  const host = hostHarness(workspace)
  const projectId = await project(host, 'S4 新会话')

  const intent = await host.must('research_intent', { projectId, op: 'save', text: UTTERANCES.s1_open, reason: 'handoff' })
  const root = await host.must('research_state_record', {
    projectId,
    questions: [{ id: 'q-main', text: '学生对 AI 写作工具的态度' }],
    constraints: [{ id: 'c-scope', text: '只做本学院' }],
  })
  const second = await host.must('research_state_record', {
    projectId, parentStateIds: [root.state.stateId],
    questions: [{ id: 'q-main', text: '学生对 AI 写作工具的态度（加：区分工具类型）' }],
    constraints: [{ id: 'c-scope', text: '只做本学院' }],
  })
  const methodSteps = [
    { op: 'read', target: '原著' }, { op: 'read', target: '解释' }, { op: 'read', target: '运用' },
  ]
  await host.must('research_method', { projectId, op: 'activity', steps: methodSteps, source: 'S4 前置' })
  const candidate = (await host.must('research_method', { projectId, op: 'extract' })).candidates
    .find((entry) => entry.kind === 'repeated-step-over-targets')
  await host.must('research_method', {
    projectId, op: 'decide', action: 'save-skill', candidateId: candidate.candidateId,
    name: 'san-ci-bian-xi', description: '三次辨析。',
  })

  log.push(`        (父进程 pid=${process.pid}, workspace=${workspace})`)

  // A separate process that only sees the disk.
  const resumed = await runChild(['--workspace', workspace, '--project', projectId, '--mode', 'resume'])
  record(resumed.value.sawIntentTip === intent.intentId && resumed.value.sawStateTip === second.state.stateId ? 'PASS' : 'FAILED',
    'S4 新会话（独立进程）读到意图末端与状态末端',
    `child pid=${resumed.pid} intentTip=${resumed.value.sawIntentTip === intent.intentId} stateTip=${resumed.value.sawStateTip === second.state.stateId} methods=${resumed.value.activeMethods.join(',')}`)
  record(resumed.value.continuedRatherThanRegenerated === true ? 'PASS' : 'FAILED',
    'S4 续写而不是重生成',
    `newState=${resumed.value.newStateId} parent=${resumed.value.newStateParent} previousTip=${second.state.stateId}`)
  record(resumed.value.usedMethod === 'san-ci-bian-xi' ? 'PASS' : 'FAILED',
    'S4 新会话拿到的是启用中的方法',
    `usedMethod=${String(resumed.value.usedMethod)} step=${JSON.stringify(resumed.value.nextStep)}`)

  // A second process that forks from an earlier point instead of continuing.
  const forked = await runChild(['--workspace', workspace, '--project', projectId, '--mode', 'fork'])
  record(forked.value.tipCountAfter === 2 && forked.value.forkDetected === true ? 'PASS' : 'FAILED',
    'S4 另一条线真的分叉（两条末端同时合法）',
    `child pid=${forked.pid} tips=${forked.value.tipCountAfter} ambiguous=${forked.value.ambiguous} forkDetected=${forked.value.forkDetected}`)

  // The parent verifies the same thing from the disk, not from the child's claim.
  const tips = await host.must('research_state_tips', { projectId })
  record(tips.tipCount === 2 && tips.ambiguous === true ? 'PASS' : 'FAILED',
    'S4 父进程独立核对：盘上确有两条末端',
    `tipCount=${tips.tipCount} ambiguous=${tips.ambiguous} tips=${tips.tips.join(',')}`)
  return { workspace, projectId, host }
}

// ---------------------------------------------------------------------------------------------
// S5 — a low-risk task asks for no approval, and a core change asks exactly once.
// ---------------------------------------------------------------------------------------------
async function scenario5() {
  const workspace = await freshWorkspace(join(WORKSPACES, 's5-approvals'))
  const host = hostHarness(workspace)
  const projectId = await project(host, 'S5 审批成本')
  await host.must('research_intent', { projectId, op: 'save', text: UTTERANCES.s1_open, reason: 'handoff' })

  // Low-risk: the classification is in-scope, so the run may act without asking. The stronger
  // check is behavioural: an in-scope repair is accepted here with no confirmedByUser and costs
  // zero human decisions.
  const lowRisk = []
  for (const text of [UTTERANCES.s5_low_risk, UTTERANCES.s5_low_risk_retry]) {
    const verdict = await host.must('research_reflect', { projectId, op: 'classify', requestText: text })
    lowRisk.push({ text, tier: verdict.tier })
  }
  const lowRiskTierOk = lowRisk.every((entry) => entry.tier === 'in-scope')

  await host.must('research_state_record', { projectId, questions: [{ id: 'q-format', text: '格式统一' }] })
  const scan = await host.must('research_reflect', { projectId, op: 'scan', record: true, maxPerProject: 9 })
  const repairable = scan.reflections.find((entry) => entry.alternatives.some((alternative) => alternative.tier === 'in-scope'))
  const cheapest = repairable?.alternatives.find((alternative) => alternative.tier === 'in-scope')
  const before = host.counters.refusals
  const autoAccepted = await host.call('research_reflect', {
    projectId, op: 'decide', reflectionId: repairable.reflectionId, decision: 'accept', alternativeId: cheapest.id,
  })
  const refusalsOnLowRisk = host.counters.refusals - before
  record(lowRiskTierOk && autoAccepted.ok && refusalsOnLowRisk === 0 && cheapest.cost.humanDecisions === 0 ? 'PASS' : 'FAILED',
    'S5 低风险任务无多余审批',
    `tiers=${lowRisk.map((entry) => entry.tier).join(',')} acceptedWithoutConfirmation=${autoAccepted.ok} humanDecisions=${cheapest.cost.humanDecisions} refusals=${refusalsOnLowRisk}`,
    { utterances: lowRisk, alternative: cheapest.id, scanBudget: scan.budget })

  // Core changes: classified as hand-back, and each refusal names why.
  const core = []
  for (const text of [UTTERANCES.s5_core, UTTERANCES.s5_core_loosen]) {
    const verdict = await host.must('research_reflect', { projectId, op: 'classify', requestText: text })
    core.push({ text, tier: verdict.tier, rule: verdict.id })
  }
  record(core.every((entry) => entry.tier === 'core-change') ? 'PASS' : 'FAILED',
    'S5 核心改动被交回用户',
    core.map((entry) => `${entry.rule} → ${entry.tier}`).join(' | '),
    { utterances: core })
  return { workspace, projectId, host }
}

// ---------------------------------------------------------------------------------------------
// S6 — the user says stop, and nothing expands afterwards.
// ---------------------------------------------------------------------------------------------
async function scenario6() {
  const workspace = await freshWorkspace(join(WORKSPACES, 's6-stop'))
  const host = hostHarness(workspace)
  const projectId = await project(host, 'S6 叫停')
  await host.must('research_intent', { projectId, op: 'save', text: UTTERANCES.s1_open, reason: 'handoff' })
  const root = await host.must('research_state_record', {
    projectId, questions: [{ id: 'q-main', text: '他们为什么不信那个分数' }],
  })
  const stepList = [
    { op: 'read', target: '原著' }, { op: 'read', target: '解释' }, { op: 'read', target: '运用' },
  ]
  await host.must('research_method', { projectId, op: 'activity', steps: stepList, source: 'S6 前置' })
  const candidate = (await host.must('research_method', { projectId, op: 'extract' })).candidates
    .find((entry) => entry.kind === 'repeated-step-over-targets')

  const stopped = await host.must('research_intent', { projectId, op: 'stop', text: UTTERANCES.s6_stop })
  record(stopped.stopped === true && Array.isArray(stopped.frozen.stateTips) ? 'PASS' : 'FAILED',
    'S6 叫停被记录且冻结了在飞的状态',
    `stopId=${stopped.intentId} frozen.tips=${(stopped.frozen.stateTips ?? []).join(',')}`)

  const blocked = []
  const tryOne = async (label, name, args) => {
    const outcome = await host.call(name, args)
    blocked.push({ label, refused: !outcome.ok, code: outcome.error?.code ?? null })
    return outcome
  }
  await tryOne('state record', 'research_state_record', {
    projectId, parentStateIds: [root.state.stateId], questions: [{ id: 'q-more', text: '再做一点' }],
  })
  await tryOne('intent revision', 'research_intent', { projectId, op: 'save', text: '再补一句目标', reason: 'reuse' })
  await tryOne('method install', 'research_method', {
    projectId, op: 'decide', action: 'save-skill', candidateId: candidate.candidateId,
    name: 'after-stop', description: '叫停之后还想装一个方法。',
  })
  const allRefused = blocked.every((entry) => entry.refused && (entry.code === 'STATE_STOPPED' || entry.code === 'STATE_STOPPED'))
  record(allRefused ? 'PASS' : 'FAILED',
    'S6 叫停之后三条扩展路径全部被拒',
    blocked.map((entry) => `${entry.label}=${entry.refused ? entry.code : 'ALLOWED'}`).join(' | '),
    { blocked })

  // Reading still works, so a stop does not blind the user.
  const readable = await host.call('research_state_tips', { projectId })
  record(readable.ok && readable.value.recordCount === 1 ? 'PASS' : 'FAILED',
    'S6 叫停不阻止读',
    readable.ok ? `recordCount=${readable.value.recordCount}` : readable.error.message)

  // The stop record itself is not silently reversible: resume must be asked for.
  const resumed = await host.must('research_intent', { projectId, op: 'resume', text: UTTERANCES.s6_resume })
  const allowedAgain = await host.call('research_state_record', {
    projectId, parentStateIds: [root.state.stateId], questions: [{ id: 'q-more', text: '再做一点' }],
  })
  record(resumed.stopped === false && allowedAgain.ok ? 'PASS' : 'FAILED',
    'S6 显式恢复之后才允许继续',
    `resumed=${!resumed.stopped} nextWrite=${allowedAgain.ok ? 'allowed' : allowedAgain.error.code}`)
  return { workspace, projectId, host }
}

// ---------------------------------------------------------------------------------------------
// Run.
// ---------------------------------------------------------------------------------------------
await mkdir(AUDIT, { recursive: true })
await mkdir(WORKSPACES, { recursive: true })

const started = new Date().toISOString()
const scenarios = {}
for (const [name, run] of Object.entries({
  'S1 中途改目标': scenario1,
  'S2 反思接受/拒绝': scenario2,
  'S3 非预设方法': scenario3,
  'S4 新会话恢复/分叉': scenario4,
  'S5 审批成本': scenario5,
  'S6 叫停': scenario6,
})) {
  try {
    const before = checks.length
    const result = await run()
    const mine = checks.slice(before)
    scenarios[name] = {
      status: mine.some((check) => check.status === 'FAILED') ? 'FAILED' : 'PASS',
      projectId: result.projectId,
      workspace: result.workspace,
      // Interaction cost, measured rather than estimated: one host tool call per `calls`.
      toolCalls: result.host.counters.calls,
      refusals: result.host.counters.refusals,
      checks: mine.length,
      passed: mine.filter((check) => check.status === 'PASS').length,
    }
  } catch (error) {
    record('FAILED', name, `scenario threw: ${error.message}`)
    scenarios[name] = { status: 'FAILED', error: error.message }
  }
}

const toolCounts = Object.fromEntries(Object.entries({
  research_intent: 'Intent',
  research_reflect: 'Reflection',
  research_method: 'Method',
}))
void toolCounts

const failed = checks.filter((check) => check.status === 'FAILED').length
const report = {
  schema: 'research/w07-acceptance/0-candidate',
  startedAt: started,
  finishedAt: new Date().toISOString(),
  node: process.version,
  platform: process.platform,
  surfaces: {
    real: [
      '中文自然语言文本（tools/w07/state/utterances.json，逐条可查）',
      '这些模块里真实的抽取规则与真实文件写入',
      '宿主会注册的同一批工具定义（apply(ctx) → tools.register，逐个 execute）',
      'S4 的两个独立 OS 进程（不同 pid，只共享磁盘）',
    ],
    simulated: [
      '“谁来点哪个工具”：脚本代替 agent 做顺序决定；真人没有在环内',
      '没有真实模型会话参与，因此“模型会不会主动调用反思”未验证',
    ],
    notVerified: [
      '真人 Lai Peisheng 本轮的实时输入与对输出质量的评价',
      '新会话是否真的把这个 workspace 的 .agents/skills 加载进技能目录（需活会话观测）',
    ],
  },
  scenarios,
  checks,
  totals: { checks: checks.length, passed: checks.length - failed, failed },
}
await writeFile(join(AUDIT, 'acceptance-report.json'), `${JSON.stringify(report, null, 2)}\n`)
await writeFile(join(AUDIT, 'run-log.txt'), `${log.join('\n')}\n`)
await copyFile(join(HERE, 'utterances.json'), join(AUDIT, 'utterances.json')).catch(() => {})

process.stdout.write(`${log.join('\n')}\n\n`)
process.stdout.write(`checks ${checks.length} · passed ${checks.length - failed} · failed ${failed}\n`)
process.stdout.write(`report: ${join(AUDIT, 'acceptance-report.json')}\n`)
