# Research Reflection — 候选结构，**未冻结**

> `research/reflection/0-candidate`。实现：`plugins/active/research-host/lib/reflection.js`。

## 1. 要解决的问题

AUTH-001 §07-②：过程反思必须能**主动调用**；在证据错配、解释不足、无效重复、范围偏离或
用户要求时触发；给出**可观察的问题、依据、备选调整与成本**；用户可以**接受或拒绝并继续**；
普通重试与范围内修复自主执行；改核心方向/观点/证据标准/权限/预算才交回用户；
**不要求每一步强制反思**。

四条落地决定：

1. **信号必须指向一个能打开的东西。** 每个信号带 `observed[].locator`（state 记录路径、
   artifact id、review 文件），没有 locator 的"感觉"不构成信号。
2. **成本要写出来。** 每条备选带 `cost:{steps, humanDecisions, writes, mayLoseWork, estimatedMinutes, estimated:true}`。
   不写成本就等于把决定成本藏起来。
3. **自主边界是可执行的函数，不是散文。** `classifyProposedAction(text)` 查两张表：
   core-change 先查（失败关闭），in-scope 次之，**两张都不中 = unclassified = 交回**。
   「拿不准不是许可」。
4. **反思不是闸门。** 主动扫描受预算限制（默认每项目 4 次、两次之间至少 2 条新 state 记录）；
   `blocking` 信号与显式请求不受预算限制。拒绝会被记住，同一条不会反复冒出来。

## 2. 四类可观察触发

| kind | 判据（全部来自磁盘） | severity |
|---|---|---|
| `evidence-mismatch` | 活着的 state 引用的 artifact 不存在 / 成对不完整 / 最近审查是 revise·reject | **blocking**（缺件时） |
| `insufficient-explanation` | 活着的 state 有 ≥1 个 question 且 0 个 artifactRef | advisory |
| `ineffective-repetition` | 拓扑序相邻两条记录五个 section **逐字节相同**，且后者是末端 | advisory |
| `scope-drift` | 活着的条目文本里出现意图 `nonGoals` 中的条目（长度 ≥2 的包含匹配） | advisory |
| `user-requested` | 调用方 `requested:true` | requested |

`precision` 字段统一写「deterministic on file contents; no model judgement is involved」，
因为这里确实没有模型判断：全是文件内容比较。

## 3. 一条反思的形状

```jsonc
{
  "reflectionId": "r_…",           // 内容寻址；同一条重复扫描 = 同一条
  "signature": "insufficient-explanation:…",   // 拒绝/抑制的键
  "signalKind": "evidence-mismatch",
  "severity": "blocking",
  "problem": "state s_… cites artifact a_…, which is not in this project",   // 可观察
  "observed": [{ "locator": ".research/projects/<id>/artifacts/<sha>", "value": "absent", "note": "…" }],
  "basis": { "trigger": "observable project state", "rule": "evidence-mismatch",
             "inputs": ["<locator>"], "precision": "…" },
  "alternatives": [
    { "id": "record-it", "change": "补录 artifact …", "tier": "in-scope",
      "tierRule": "record-evidence", "tierWhy": "…",
      "cost": { "steps": 1, "humanDecisions": 0, "writes": 1, "mayLoseWork": false,
                "estimatedMinutes": 2, "estimated": true },
      "reversible": true }
  ],
  "proactive": true,
  "ifNoAnswer": "nothing changes; the run continues …, and this signal stays visible in every later scan"
}
```

`ifNoAnswer` 是给"用户不回答"准备的：默认什么也不变，信号继续可见。反思不制造悬空阻塞。

## 4. 自主 / 交回 的两张表

**core-change（必须先问人）**：改目的/问题/方向、改观点/结论、改证据标准（放宽或收紧）、
改权限/联网/凭据、改预算/工期、删证据、对外发布。

**in-scope（可自己做完再报告）**：重试/重跑、重读/复查、改格式/措辞、在已声明范围内收窄、
补录已有证据、记为未决。

`tier` 的判定看**备选调整的措辞**。这是它的弱点：一句话换个说法可能换一个 tier。
真实运行里就发生过一次——"mark-unverified" 那条里写了英文 `claim`，被 `change-viewpoint`
规则命中而误判成 core-change（见 `_audit/w07/state/W07-REFLEXIVITY.md` §5）。
修法是改措辞，不是放宽表；这条限制写在这里，免得下次被当成"已经解决了"。

## 5. 决策

```
op=decide { reflectionId | signature, decision: accept|reject, alternativeId?, reason?, confirmedByUser? }
```

- `accept` 必须指名 `alternativeId`，否则拒绝。
- 被选中的备选是 `core-change` 时必须带 `confirmedByUser:true`，否则
  `REFLECTION_CORE_CHANGE_NEEDS_USER` 拒绝：**运行不能自己接受一次核心改动**。
- `reject` 记下 `reason` 与 `signature`；此后同一 signature 进 `suppressed`，
  下次扫描不再冒出来，除非调用方显式 `reopen:[signature]`。
- 无论接受还是拒绝，返回 `continueWith.mayProceed:true`：**反思不是闸门**。
- 记录决策**不执行**改动：`authority.performsTheChange:false`。谁执行是另一回事。

## 6. 预算（"不要求每一步强制反思"的可观察形式）

```
maxPerProject       默认 4    主动扫描最多几条被记录
minRecordsBetween   默认 2    两次主动扫描之间至少要新增几条 state
```

超预算的软信号进 `deferred`（不丢弃，只是这次不打扰），`blocking` / `requested` /
`reopen` 不受限。`budget.whyNotPerStep` 明说理由：每步都检查的注意力成本高于它省下的。

## 7. 反思 Skill

`op=install-skill` 把 `reflectionSkillText()` 写进 `<workspace>/.agents/skills/research-reflectivity/SKILL.md`，
frontmatter **只有** `name` 与 `description`（宿主只读这两个字段，W06 §3.4 的源码证据）。
正文见 `SKILL-research-reflectivity.md`。

安装路径属于 workspace 级（`.agents/skills`，宿主发现根 rank 200）。
**未验证**：由本工具新写出的技能被一个新会话真的加载进技能目录——需要活会话观测，本 lane 没做。

## 8. 不变量（测试守着）

| 不变量 | 测试 |
|---|---|
| 信号带 locator，扫描默认不写盘 | `a citation that points at nothing is a blocking signal…` |
| 核心改动未经确认不能接受 | `accepting an in-scope fix is recorded; accepting a core change is refused…` |
| 拒绝生效且工作继续 | `a rejection silences that signal and the work continues` |
| 预算只压软信号 | `reflection is not a per-step tax…` |
| 拿不准 = 交回 | `the autonomy boundary is executable…` |
| 无效重复靠正文逐字节相等判定 | `an unchanged record appended after another is reported…` |
| 范围偏离对照意图 nonGoals | `scope drift is detected against the saved non-goals` |
| 一条反思记录不会覆盖另一条（曾因 id 撞车静默丢决策） | `appendReflection` 的 id 冲突守卫 + `a rejection silences…` |
