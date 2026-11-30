# W07 D4 · Research Intent / Reflection / Method Emergence / State 修复

> 状态：**候选实现，Schema 未冻结**（CONTEXT-W07 §6 / R-07：只冻结三个方向，不冻结
> Schema 与模块）。本目录描述代码**今天**做什么，不是契约；字段名与推导方式下一轮可以改，
> 但改的时候要连文件名一起改（`research/*/0-candidate` 标签也必须跟着变）。
>
> 落点：`plugins/active/research-host/lib/{intent,reflection,method,state}.js`
> 测试：`plugins/active/research-host/test/{intent,reflection,method,state-call-layer}.test.mjs`
> 真实运行：`tools/w07/state/`，报告 `_audit/w07/state/`。

## 1. 四份说明

| 文件 | 内容 |
|---|---|
| `INTENT.md` | 意图链：自然语言 → 字段索引 → 修订链 → 方向改变的影响图；stop/resume |
| `REFLECTION.md` | 过程反思：四类可观察触发 + 主动请求；成本；自主边界；拒绝与抑制 |
| `METHOD.md` | 方法涌现：活动账本 → 候选 → 一次性/编辑/存 Skill/拒绝/停用 |
| `SKILL-research-reflectivity.md` | 供 caps lane 采纳的反思 Skill 正文（本 lane 不写 `skills/**`） |

## 2. 一句话说明

三件事共用一个原则：**系统可以计算，但不能替人决定，也不能在报告里假装自己决定了。**

- 意图：说的话是权威，字段是**有损索引**；索引没读懂的部分（`unparsed`）要写出来。
- 反思：信号必须指向能打开的文件（`observed.locator`）；改核心方向/证据标准/权限/预算必须交回。
- 方法：候选只能来自**真实活动账本**；没有预设目录；停用要能让下一次运行真的换做法。

## 3. 怎么跑

```powershell
cd D:\DSH-Projects\dsh-research-mode-w07-state

# 单测（新增 34 条）
node --test plugins/active/research-host/test/intent.test.mjs `
              plugins/active/research-host/test/reflection.test.mjs `
              plugins/active/research-host/test/method.test.mjs `
              plugins/active/research-host/test/state-call-layer.test.mjs

# 全仓回归
node tools/w03/run-tests.mjs

# 六个真实验收场景（写 _audit/w07/state/acceptance-report.json）
node tools/w07/state/run-acceptance.mjs
```

## 4. 宿主工具面（+3）

| 工具 | op | 是否只读 |
|---|---|---|
| `research_intent` | parse / save / show / impact / stop / resume | parse、show、impact 只读；其余追加 |
| `research_reflect` | scan / decide / list / install-skill / classify | scan/list/classify 只读（`record:true` 才写） |
| `research_method` | activity / extract / decide / list / route | extract/list/route 只读 |

既有 10 + 4 个工具一字未改；`index.js` 只多了三个注册循环。

## 5. 落盘位置

```
<workspace>/.research/projects/<id>/
  intent/records/<i_…>.json          # 意图修订链（kind: intent | stop | resume），末端 = 当前
  reflection/records/<r_…>.json      # kind: reflection | decision
  activity/records/<a_…>.json        # 活动账本（方法候选的唯一来源）
  methods/decisions/<d_…>.json       # 方法决策：one-shot / edit / save-skill / reject / disable / enable
  state/records/<s_…>.json           # W06 的多亲 State，本轮只加固调用层
<workspace>/.agents/
  skills/<name>/SKILL.md             # 存下来的方法（停用 = 改名为 SKILL.disabled.md）
  capabilities/installed/<name>@project.json
```

全部只追加，`createIfAbsent` 守卫；没有索引文件、没有计数器、没有可变指针。
「当前是哪一条」一律由图/链的**末端**推导，`createdAt` 只抄给读者看，从不参与排序。

## 6. 本轮明确没做

- 不冻结 Schema、不做不可逆迁移、不改 `lib/store.js`（`.science` 仍不含 `state/`、`intent/`）。
- 不新建插件、不做通用 Orchestrator、不做完整 Auto-Research。
- 不写 `skills/**`（caps lane 独占）；反思 Skill 只作为正文候选与运行时安装件存在于 workspace。
- 不给 state 写入加鉴权（W06 §9-2 的缺口仍在，见 `_audit/w07/state/W07-REFLEXIVITY.md` §7）。
