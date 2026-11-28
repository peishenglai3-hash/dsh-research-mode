---
name: research-capabilities
description: "五类科研生产能力（破题、带锚点阅读、结构与证据映射、独立对抗审核、作者定向修订）与三类社科方法能力（理论/思想史、经验社科、质性）的入口。每类都绑定一个可执行脚本，脚本没跑就只是文本。"
---

# 科研生产能力入口（W06 / D3）

这九个文件里，**能力不在文件里，在文件调用的脚本里**。一个 Skill 被加载但没跑脚本，等于没有这个能力——这正是 W05 留下教训的地方（`_audit/w05-d1/reports/W05-D1-RESEARCH-RECEIPT.md` §7-1：自查被写成通过）。

## 五类能力

| # | 能力 | Skill 文件 | 强制脚本 | 它拒绝什么 |
|---|---|---|---|---|
| RC-01 | 破题：同一观察的多条异质路径 | `rc-01-problem-framing/SKILL.md` | `tools/w06/caps/brief-check.mjs` | 单一答案、同类路径冒充备选、没有 reject-all |
| RC-02 | 带锚点阅读 | `rc-02-anchored-reading/SKILL.md` | `tools/w06/caps/anchor-check.mjs` | 引文与页文本不符、推断带引文、UNKNOWN 带引文 |
| RC-03 | 结构与证据映射 | `rc-03-structure-evidence-map/SKILL.md` | `tools/w06/caps/structure-check.mjs` | 章节无锚点、无竞争解释、无反例、用篇幅当深度 |
| RC-04 | 独立对抗审核 | `rc-04-adversarial-review/SKILL.md` | `tools/w06/caps/review-lock.mjs` | 七维缺判、无相关性声明、未声明暴露的"盲审" |
| RC-05 | 作者定向修订 | `rc-05-authorial-revision/SKILL.md` | `tools/w06/caps/revise-diff.mjs` | 未申报改动、丢失原词、编造第一人称场景 |

## 三类方法能力

| 类 | Skill 文件 | 核心问题 |
|---|---|---|
| A 理论/思想史 | `method-a-theory-history/SKILL.md` | 原典、版本、历史语境、概念边界 |
| B 经验社科 | `method-b-empirical-social-science/SKILL.md` | 测量、样本、识别策略、因果与外推 |
| C 质性 | `method-c-qualitative/SKILL.md` | 材料来源、编码、行动者意义、反身性、伦理 |

## 怎么用（最小闭环）

```powershell
# 1. 一条观察 -> 至少两条异质路径，写进 brief.json
node tools/w06/caps/brief-check.mjs <runs>/rc-01/brief.json --out <runs>/rc-01/brief-check.json

# 2. 阅读笔记：每条引文给 (source,page,offset)，推断与未决分开
node tools/w06/caps/anchor-check.mjs <runs>/rc-02/notes.json --out <runs>/rc-02/anchor-check.json
node tools/w06/caps/render-notes.mjs <runs>/rc-02/notes.json <runs>/rc-02/READING-NOTES.md

# 3. 结构：每节 claim -> 锚点，加竞争解释与反例
node tools/w06/caps/structure-check.mjs <runs>/rc-03/structure.json --notes <runs>/rc-02/notes.json

# 4. 审核：先锁盲判，再看被审结论
node tools/w06/caps/review-lock.mjs lock <runs>/rc-04/blind-verdict.json --out <runs>/rc-04/lock.json
node tools/w06/caps/review-lock.mjs compare <runs>/rc-04/lock.json --disclosure <runs>/rc-04/disclosure.json

# 5. 修订：申报每一处改动，工具独立重算 diff
node tools/w06/caps/revise-diff.mjs <runs>/rc-05/revision.json --out <runs>/rc-05/revise-diff.json

# 一次全跑
node tools/w06/caps/run-all.mjs <runs>
```

## 本组能力的已知边界（不要读成"已实现的通用能力"）

- **RC-04 不产生独立性**。脚本能证明"锁在披露之前写入"（文件顺序）与"七维都判了"，**不能**证明评审者此前没看过同一类结论，也不能证明两个角色不是同一个模型。同一基础模型承担作者与评审时，存在相关性错误，评审不得冒充人类专家。
- **RC-02 的逐字性是对确定性抽取的页文本**，不是对渲染像素。连字、字距、CID 字体都会让抽取结果与肉眼所见不同。
- **RC-01 的"异质"是结构判定的**（种类、分析单位、证据类型、能结算到哪一步），不是语义判定的。两条真不同的路径若被人写成同义复述，脚本只能抓到高度重合的那种。
- **RC-05 不判定"像不像作者"**。声音的最终判定权在作者；脚本只保证改动被申报、原词没丢、没有被编造的场景。

## 用户如何修改

这些文件与脚本都在 `tools/w06/caps/` 与 `skills/research-capabilities/` 下，都是纯文本 + 无依赖的 Node 脚本。改阈值在 `lib/anchors.mjs` 的 `KIND_VOCAB` / `OPPOSITION_KINDS` / `DEPTH_BASIS`；改七维在 `review-lock.mjs` 的 `DIMENSIONS`。改完必须重跑 `run-all.mjs` 与 `_audit/w06/caps/runs/negatives/` 里的阴性对照——只改脚本不重跑阴性对照，等于把校验器关掉还说它通过。
