# Method Emergence — 候选结构，**未冻结**

> `research/method/0-candidate` · `research/activity/0-candidate` ·
> `research/capability-manifest/0-candidate`。实现：`lib/method.js`。

## 1. 要解决的问题

AUTH-001 §07-③：从**当前活动**提取候选方法（例："原著 → 后人解释 → 当前运用 → 适用边界"
这样的多次辨析），先展示候选与依据，由用户决定：一次性使用 / 编辑 / 保存为 Skill / 拒绝 / 停用。
**不得自动人格化或固化为全局规则**；**停用要真正影响后续运行**。

三条落地决定：

1. **候选只能来自活动账本。** 这个模块里没有任何研究方法的目录。账本里没有出现的序列，
   就不会出现候选；`provenance.fromPresetCatalogue` 恒为 `false`，可被测试打红。
2. **安装一次只能一个，且由人点名。** 没有 `autoInstall` 这种"可以忘掉"的开关；
   写文件前要过四道拒绝（见 §4）。
3. **"停用"是改文件名，然后由下一次运行重新读。** `resolveMethods()` 同时看 manifest
   **和**盘上的文件；manifest 说 enabled 但 `SKILL.md` 不见了 → `inconsistent:true` 且
   **不算启用**。`routeStep()` 因此会给出不同答案——这就是"停用真的生效"的可核对形式。

## 2. 活动账本

`<project>/activity/records/<a_…>.json`，只追加，内容寻址：

```jsonc
{ "schema": "research/activity/0-candidate", "activityId": "a_…",
  "steps": [{ "op": "read", "target": "原著（1844 年手稿）" }, …],
  "source": "本轮真实阅读记录", "authoredBy": "person (reported)", "createdAt": "…" }
```

一份账本 = 一条**有顺序的**轨迹。重新提交同一条轨迹 → `retry:true`，不会让 support 变成 2。

## 3. 挖掘规则（全部在**单条轨迹内部**，不跨轨迹排序）

| kind | 规则 | 依据字段 |
|---|---|---|
| `repeated-step-over-targets` | 同一个 `op` 作用在 **≥3 个不同 target** 上 | `distinctTargets`、`occurrences` |
| `ordered-window-2..4` | 窗口内 2~4 步各不相同的有序子序列 | `order`、`windowStart` |

- `support` = 出现在几条**轨迹**里。`support:1` 的候选标 `thin:true` —— 不隐藏，也不升级。
- `candidateId` = `m_` + steps 序列哈希，因此跨运行稳定，可以用同一 id 连续操作。
- **不跨轨迹比较先后**：账本之间没有全序（本仓库刻意不用时间戳排序），
  所以 n-gram 只在单条轨迹内取。

## 4. 五个动作

| action | 写入 | 说明 |
|---|---|---|
| `one-shot` | 一条决策记录 | 只在本次运行用；`.agents` 下什么都不写 |
| `edit` | 一条决策记录 | 记下替换后的 steps；**仍不安装** |
| `save-skill` | `.agents/skills/<name>/SKILL.md` + manifest | 唯一会安装的动作 |
| `reject` | 一条决策记录 | 之后 `extract` 不再提供该候选（`rejectedCandidates` 里仍可见） |
| `disable` / `enable` | 改名 + manifest | 停用/恢复一个已安装方法 |

`save-skill` 的四道拒绝：

1. **人格**：description 以 "你是…" / "act as …" / "扮演…" 开头 → `METHOD_PERSONA_REFUSED`。
   方法是一套做法，不是身份设定。
2. **口号**：steps < 2 → 拒绝。"一步的方法"不是方法。
3. **全局**：`scope ≠ project` → `METHOD_GLOBAL_REFUSED`。用户自己的 `~/.agents/skills`
   不由一次研究运行写入；真要装到用户级，请用 W06 的 capability CLI（它要求显式 `--agents-home`）。
4. **别人的文件**：目标路径已存在且不含本模块标记 → 拒绝覆盖。

## 5. 安装产物

```
<workspace>/.agents/skills/<name>/SKILL.md                 # frontmatter 只有 name / description
<workspace>/.agents/capabilities/installed/<name>@project.json
```

manifest 关键字段：`state: enabled|disabled`、`sha256`、`steps`、`description`、
`permissions`（四项全 `false`）、`enforcement`（"the host tool policy enforces tools;
a SKILL.md cannot grant network, files, credentials or exec"），
`source: {managedBy, tool, projectId, candidateId}`。

停用 = `SKILL.md` → `SKILL.disabled.md` + manifest `state:disabled`。
两者不一致时以**文件**为准，并报 `inconsistent:true`。

## 6. 下一次运行怎么受影响

```js
await routeStep(workspace, { name: 'san-ci-bian-xi', position: 1 })
// 启用： { used: 'san-ci-bian-xi', step: { op: 'read', target: '后人解释（洛维特）' } }
// 停用： { used: null, step: null,
//          fallback: 'no active method: continue with the ordinary procedure and say so in the report',
//          disabled: { name: 'san-ci-bian-xi', … } }
```

`resolveMethods()` 是所有后续运行都必须经过的入口：`active` / `disabled` / `unmanaged` 三分，
`unmanaged` 是别人装的东西，本模块不改、不删。

## 7. 不变量（测试守着）

| 不变量 | 测试 |
|---|---|
| 没有活动就没有候选 | `a candidate method appears only when the recorded activity actually contains it` |
| support 按轨迹计数，单条标 thin | `support is counted per trace…` |
| 一次性使用不安装 | `one-shot use installs nothing…` |
| 停用改变下一次运行的输出 | `saving as a Skill writes instructions only, and disabling it changes what the next run does` |
| 人格 / 口号 / 全局 / 抢占 四道拒绝 | `the installer refuses a persona, a one-step slogan, a global scope and an unmanaged file` |
| 拒绝的候选不再出现 | `a rejected candidate is not offered again` |
| manifest 与文件不一致时不算启用 | `a manifest that says enabled while the file is gone is inconsistent, not active` |
