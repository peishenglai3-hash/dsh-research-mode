# Research Intent — 候选结构，**未冻结**

> `research/intent/0-candidate`。实现：`plugins/active/research-host/lib/intent.js`。

## 1. 为什么这样设计

AUTH-001 §07-① 要的是：用自然语言说清目的、约束、授权、预算、保留决策、停止条件；
字段可缺省；**没有意图也能探索**；只在有交接/复用需求时才保存；用户能看修订；
**不自动授予权限**。四条决定：

1. **文字是权威，字段是有损索引。** 抽取是规则匹配，不是理解。所以每条字段都带它引用的
   原文片段（`span` / `quote`）、命中的规则源码（`rule`），而**没读懂的分句**写进
   `unparsed`，不丢、不猜。
2. **这里不授予任何东西。** `authorization` 分句一律存成 `granted:false` 的**声明**，
   并写明「真正执行的是宿主工具策略与沙箱」。即使调用方在 `fields` 里手写
   `granted:true`，写盘前也会被改回 `false`（有测试）。
3. **保存需要一个理由。** `save` 不带 `reason ∈ {handoff, reuse}` 直接拒绝，
   并提示「探索不必保存，用 op=parse 看看索引就行」。这样一次闷头试跑不会留下治理垃圾。
4. **修订是一条链，不是一张表。** 每条修订指向它的父修订，当前修订 = 链的**末端**
   （可以有多条，此时不猜），`createdAt` 不参与选择。

## 2. 记录字段

| 字段 | 说明 |
|---|---|
| `schema` | `research/intent/0-candidate` |
| `intentId` | `i_` + 32 hex，由 `{kind, parentIntentId, text, fields, reason}` 推导 |
| `kind` | `intent` \| `stop` \| `resume` |
| `parentIntentId` | 0 或 1 个。第一条为 `null` |
| `text` | 用户原话，逐字保存（≤ 20000 字符） |
| `fields` | 八个字段的索引数组，每项 `{id, text, quote, span, rule, confidence}` |
| `reason` | `handoff` \| `reuse`（`stop`/`resume` 为 `null`） |
| `frozen` | 仅 stop：记录被冻结的 `stateTips` / `recordCount` / `openConflicts` |
| `authoredBy` | **REPORTED**，不校验 |
| `authority` | 恒为 `{grantsPermissions:false}` |

八个字段（顺序即显示顺序）：
`purpose` / `nonGoals` / `constraints` / `authorization` / `budget` / `reservedDecisions` /
`stopConditions` / `resources`。

**一个分句可以命中多个字段**（"两周内，不要访谈" 既是预算也是约束）。两个都记，
并把这个分句列进 `ambiguousClauses`，而不是让某个字段悄悄胜出。

## 3. 抽取是怎么做的（以及它的诚实限度）

- 先按 `\n。；;！!？?，,` 切分句，保留每句在原文中的 span。
- 命中标记但内容不足 4 字符的分句会向后并句（`mergeShortFragments`，最多 3 次），
  否则 "我想知道，为什么……" 会变成一个无内容的 purpose。
- 每条字段项去掉开头标记（"目的是"、"我想搞清楚"、"重点改成" …）后作为值。
- "我看重的**不是** X，是 Y"：`purpose-negation-split` 规则额外把 X 记进 `nonGoals`
  （purpose 本身不动），这样后面的范围偏离检查有东西可比。
- 纯语气词（算了/好吧/嗯）进 `filler`，不算 `unparsed`。

**限度**：这是规则表，不是语义理解。同义改写、多重否定、反问句都会漏。
漏了不代表用户没说，只代表这个模块没读到——`unparsed` 与 `method` 字段就是为此存在的。

## 4. 修订与拒绝

- 只有一个末端时，新修订默认续它。
- 有多个末端时，`save` **拒绝**并要求 `parentIntentId`：分叉由人决定，不由时钟决定。
- 同一个末端上重复提交同样的 `{text, fields, reason}` → `retry:true`、
  `retryKind:"identical-to-parent"`，不新增修订。
  比较时**不含** `parentIntentId`（新修订的父必然是旧记录，这个字段永远不同）。

## 5. stop / resume —— 叫停要真的停

`stop` / `resume` 与意图修订同一条链（两种 kind），因此共用一套末端推导。

- **任何**活着的末端是 `stop`，就算停住（`stopped:true`）。分叉时**偏向停止**，不偏向继续。
- 停住期间，下列写路径全部被拒，并返回 `STATE_STOPPED` 且提示怎么恢复：
  `research_state_record`、`research_state_merge`、`research_intent op=save`、
  `research_method op=activity`、`research_method action=save-skill`。
- 停住期间**允许**：读、`stop` 记录本身、以及**收缩性**动作（拒绝候选、停用方法）。
  停用方法正是叫停时最可能要做的事。
- 链读不出来时，写路径**失败关闭**（拒绝），而不是假设任务还在跑。
- `stop` 记录会冻结当时的状态末端，`resume` 追加一条新记录；什么都不删。

## 6. 方向改变的影响图（§④ 的「不整批重做」）

`research_intent op=impact` 比较两个修订，输出：

| 字段 | 含义 |
|---|---|
| `changedFields` | 两边都有且不同，或新出现的字段 |
| `droppedFields` | 旧修订有、新文本未再提的字段。**不算改方向**，但单独列出（去掉一条约束可能很重要） |
| `items[]` | 当前状态末端每一条的处置：`still-valid` / `unaffected` / `needs-recheck` / `re-aimed` |
| `cost` | `itemsTotal / itemsReusable / itemsToRecheck / artifactsToRecollect(=0) / artifactsStillValid` |
| `notRedone` | 明确写出哪些没有被重做 |

分类规则：

- `artifactRefs` → 恒 `still-valid`，另给 `relevance: on-target | may-be-off-target`。
  **一个观察不会因为问题变了就变假**；它最多变得没那么相关。所以 `artifactsToRecollect` 恒为 0。
- `decisionRefs` → 与改动字段有词面重叠则 `needs-recheck`（原来的理由可能失效）。
- `questions` → 重叠则 `re-aimed`（改写，不删除）。
- `constraints` / `unresolvedIssues` → 重叠才 `needs-recheck`，否则 `unaffected`。

重叠判据是**中文二元组 + 拉丁词**，阈值 `shared≥2 且 ≥15%`，停用词表过滤常用二元组。
payload 里写出共享词（`sharedTerms`）与 `method` 说明：命中是重叠的证据，未命中**不是**
无关的证明。这条限制不藏起来。

## 7. 不变量（测试守着）

| 不变量 | 测试 |
|---|---|
| 解析不写盘 | `parsing is not saving…` |
| 授权永远是 `false`，调用方改不动 | `an authorisation sentence is stored as a claim…` |
| 无理由不保存 | `an intent is saved only for a handoff or a reuse…` |
| 多末端时拒绝猜 | `a branched revision history refuses to guess…` |
| 没有意图记录 = 没人写过，不是用户拒绝 | `no intent record at all means nobody wrote one…` |
| 叫停拦住五条写路径、放下之后恢复 | `a stop freezes expansion at the call layer…` |
| 改方向不重收证据 | `changing the direction keeps the evidence…` |
| 末端与时钟无关 | `the derived frontier never consults a clock` |
