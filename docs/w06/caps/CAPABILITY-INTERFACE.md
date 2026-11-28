# W06 caps · 能力接口（给集成方）

本目录只描述**接口**：每条能力吃什么、吐什么、什么时候会拒绝。实现与真实运行记录见 `tools/w06/caps/`、`skills/research-capabilities/`，运行证据见 `_audit/w06/caps/`。

## 七个脚本（无外部依赖，Node ≥ 18）

| 脚本 | 输入 | 退出码 0 | 退出码 1 |
|---|---|---|---|
| `lib/anchors.mjs` | — | 共享库：parse 载入、锚点校验、引文变异（阴性对照）、词表 | — |
| `find-anchors.mjs` | `<parse.json> <candidates.json>` | 只为定位，不判 | — |
| `anchor-check.mjs` | `<notes.json> [--out]` | 所有直接锚点逐字命中 + 阴性对照被拒 | 见 rc-02 Skill 的拒绝条件 |
| `brief-check.mjs` | `<brief.json> [--out]` | ≥2 异质路径 + 反对性覆盖 + reject-all | 单一答案 / 同类路径 / 无停止规则 |
| `structure-check.mjs` | `<structure.json> [--notes] [--out]` | 每节 claim 有锚点 + 竞争解释 + 反例 + 深度来源 | 用篇幅当深度 / 收集未用且无理由 |
| `review-lock.mjs` | `lock\|verify\|compare` | 七维齐 + 声明暴露与相关性错误；锁与判定字节一致 | 缺维 / 未声明暴露 / 披露早于锁定 |
| `revise-diff.mjs` | `<revision.json> [--out]` | 重算 diff 全部被申报 + 原词未丢 + 场景有出处 | 未申报改动 / 编造场景 |
| `run-all.mjs` | `<runsRoot>` | RC-01..05 全部 PASS | 任一失败或缺文件 |
| `render-notes.mjs` | `<notes.json> <out.md>` | 渲染（引文不手抄） | — |

## 数据结构（最小字段）

- `notes.json`：`sources[{key,payload,parse,sha256}]`、`anchors[{id,source,page,offset,kind:"DIRECT",quote,gloss}]`、`inferences[{id,from[],statement,needs}]`、`unknowns[{id,question,why,whatWouldResolve}]`
- `brief.json`：`observation{text,source{kind,ref}}`、`paths[{id,kind,question,unitOfAnalysis,whatWouldCountAsEvidence,discipline,whatItCannotSettle,continueIf[],stopIf[]}]`、`userOptions[]`（须含 `reject-all`）
- `structure.json`：`sections[{id,goal,claims[{id,text,anchors[],support,consequenceIfFalse,risk?}],competingExplanations[],counterexamples[],depthBasis{kind,statement}}]`、`omissions.knownButUnusedAndWhy[]`、`partialUse{allowed,plannedUse}`
- `blind-verdict.json`：`mode`、`exposure[]`、`correlatedError{status,statement}`、`claims[{id,severity,category[],verdicts{sourseAuthenticity,…seven},whatWouldMakeItPass}]`（`quoteFidelity: pass` 必须带 `machineCheck`）
- `revision.json`：`source{path,provenance{kind,ref}}`、`target{path}`、`declaredChanges[{id,layer,before,after,why,argumentChange}]`、`preservedTerms[]`、`newFirstPersonScene[]`、`authorMayReject:true`

## 集成注意

1. **能力 = 脚本跑过**。把 Skill 文件装进去不等于能力可用；没有 `runs/` 下的输出时，状态应写作 NOT VERIFIED。
2. **`run-all.mjs` 是唯一的总判据**，退出码 0 才等于五类全过；单项 PASS 不算。
3. **阴性对照必须跟着跑**（`_audit/w06/caps/runs/negatives/`）。校验器改过之后不跑对照，等于把它关掉还说它通过。
4. **RC-04 的输出不能当独立评审引用**：`mode=semi-blind` 时它只是"带已声明暴露的再推导"；`strict-blind` 需要 `exposure: []` 与一个未被污染的上下文。
