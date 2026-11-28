---
name: rc-05-authorial-revision
description: "按作者风格（结论先行、行与符号承担转折、括注做限定与自我修正、长句带条件+短句落地、结尾报立场；反过度润色）对一段文字做局部修订，保留前后版本，申报每处改动并标出论证变化，允许作者拒绝或整段恢复。调用 revise-diff.mjs。"
---

# RC-05 作者定向修订

## 何时用

作者说某段"太规整"、"不像我"；或要把一段默认学术体改成他的札记体；或要检查某次修订有没有偷偷改变论证。

## 不适用

- 起草全新文章（那是写作，不是修订）。本能力要求**已有一份 before**。
- 替作者补写他的经历。**第一人称场景必须有出处**，没有就不写。

## 作者风格的可用依据（不是模板）

来自 `laipeisheng-writing` 的 `references/voice-evidence-and-revision-guide.md`，其中「判定先行」一节核对过作者 2026-11-21 签名样本《这是一篇次要的纠偏和思考》：

- 结论先到，支撑在后；①②③ 各一行。
- 换行与符号（`→`、`——`）承担转折，不展开成「因此／由此可见」。
- 长句堆条件，紧接一句极短的话落地。
- 括注做三件事：限定范围、自我修正、预防误读。
- 结尾报立场，不总结；「答案不由我作主」这类收束是对的。
- 保留刻意的不整齐：重复字、长短不齐、未完成的清单。

**这些是情境选项，不是普适模板。** 正式论文体不搬换行；日常消息不搬札记节奏。

## 输入契约（`revision.json`）

```json
{
  "genre": "思想札记 / 论文段落 / 消息",
  "source": { "path": "...", "provenance": { "kind": "user-draft|generated-draft|published|recorded-run", "ref": "..." } },
  "target": { "path": "..." },
  "declaredChanges": [{ "id": "d1", "layer": "meaning|attribution|paragraph-movement|sentence|word",
                        "before": "原文片段", "after": "改后片段", "why": "...", "argumentChange": true }],
  "preservedTerms": ["必须还在的词"],
  "newFirstPersonScene": [{ "text": "...", "source": "existing-text|user-provided|recorded-run", "ref": "..." }],
  "authorMayReject": true,
  "voiceSource": { "guide": "...", "featuresUsed": [], "featuresRefused": [] }
}
```

## 程序

1. **先读作者同类型的真样本**（一段就够），再动笔。没有同类样本时，明确写"只有文体特征清单，没有样本"。
2. **按层修**：先意义与归属，再段落运动，最后字词。不要一上来换词。
3. **每处改动都申报**，`argumentChange` 必须显式 true/false——论证有没有变，是作者最需要知道的事。
4. **列出不可丢的词**（`preservedTerms`）。改掉一个承载概念的重复词，往往等于换了讨论对象。
5. **第一人称场景必须有出处**。没有出处就删掉那句，或用括注表明这是起草者的话。
6. 跑脚本，脚本会**独立重算字符级 diff**，逐块检查是否被申报。

## 强制检查

```powershell
node tools/w06/caps/revise-diff.mjs <revision.json> --out <result.json>
```

输出 24 块左右的重算 hunk，每块标 `explainedBy=d1..d5` 或 `NONE`；打印 `argumentChanges` 列表、`preserved` 保留情况、场景归属。

## 拒绝条件（脚本会 exit 1）

- source 无 provenance
- 申报的 `before` 不在原文里 / `after` 不在改后文本里（防止"声称改了其实没改"）
- 重算 diff 有未申报的改动块
- `preservedTerms` 丢词
- 第一人称**场景**没有出处（`我记得／那天／我在……时` 之类只在改后出现）
- `authorMayReject !== true`

## 真实案例

`_audit/w06/caps/runs/rc-05/`：before 是一段四句、句间用「具体而言／因此」焊接的默认学术体；after 是札记体（①方向 ②单位 ③配角 + 自我攻击括注 + 立场收尾）。5 处申报改动，其中 3 处 `argumentChange: true`：
- d1 把「存在错位」抬成「这句话不成立」（**强度变了**）；
- d2 把两分法换成三条并列判定，并新增模态词与控制变量负号（**证据变了**）；
- d3 新增「不成立 ≠ 未被检验」的概念切分（**分析动作是新的**）。
阴性对照 `negatives/revision-bad.json` 删掉 d2 的申报，24 块里有 8 块变成 `explainedBy=NONE`，脚本 exit 1。

## 边界

- **不判定"像不像作者"**。脚本只保证改动被申报、原词没丢、没有编造的场景。声音的判定权在作者；"两版都不像"是合法结果，此时做一次定点重来，而不是全面重写。
- 没有作者同类型原段落时，本能力只能对齐"特征清单"，不能对齐"这个人"。
- 不要用 AI 检测分数当声音保真度的证据。

## 用户如何修改

- 想强制某类改动必须标 argumentChange：在 `revise-diff.mjs` 里把 `layer === 'meaning'` 与 `argumentChange !== true` 判为冲突。
- 想扩场景识别词：改 `SCENE_MARKERS` 正则（当前含 我记得／那天／当时我／我在…时／我读／我打开／我曾）。
