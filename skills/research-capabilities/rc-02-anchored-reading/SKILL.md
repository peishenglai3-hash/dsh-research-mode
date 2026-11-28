---
name: rc-02-anchored-reading
description: "读真实文献并产出带锚点的笔记：每条直接引文给 (source, page, charOffset) 并对 hash 固定的 PDF 页文本逐字校验；读不出来的一律标 INFERENCE 或 UNKNOWN，禁止补写成来源事实。调用 anchor-check.mjs。"
---

# RC-02 文献与阅读（带锚点）

## 何时用

要引用具体文献的具体句子；或要判断一篇文献「到底支持到哪一步」；或要把「读到的」与「我记得的」分开。

## 不适用

成规模的检索与去重（那是文献库的能力）；只要摘要级别的印象（那时应明确标注"只读了摘要"）。

## 输入契约（`notes.json`）

```json
{
  "sources": [ { "key": "plos", "payload": "<payload.pdf>", "parse": "<parse.json>", "sha256": "...", "pages": 20 } ],
  "anchors":     [ { "id": "A1", "source": "plos", "page": 1, "offset": 1091,
                     "kind": "DIRECT", "quote": "…逐字…", "gloss": "这条能说/不能说什么" } ],
  "inferences":  [ { "id": "I1", "from": ["A1","A4"], "statement": "…", "needs": "什么能把它升级为直接依据" } ],
  "unknowns":    [ { "id": "U1", "question": "…", "why": "为什么来源答不了",
                     "whatWouldResolve": "…", "relatesTo": ["A4"] } ]
}
```

`parse.json` 是页序文本（本仓库 W05 的 `extract-pages.mjs` 产物：`anchors[{page,text}]`，`sourceSha256` 指向 PDF）。**没有 parse 就没有锚点**——只有"我读过"，那不叫锚点。

## 程序

1. 先跑 `find-anchors.mjs` 定位候选引文，拿到真实偏移。**不要凭记忆打引文**。
2. 把引文按抽取原样抄进 `notes.json`（连 `addr ess`、`c ould`、`literatur e` 这种字距/连字残缺也保留），在 `gloss` 里说明这不是错字。
3. 每条直接引文写 `gloss`：它能支持什么、不能支持什么（单位、层级、样本、证据类型）。
4. 需要跨句、跨页才能成立的判断 → 写成 `inferences`，并列 `from`。
5. 来源根本答不了的问题 → 写成 `unknowns`，写清"什么能解决"。

## 强制检查

```powershell
node tools/w06/caps/find-anchors.mjs <parse.json> <candidates.json>   # 定位
node tools/w06/caps/anchor-check.mjs  <notes.json> --out <result.json> # 校验
node tools/w06/caps/render-notes.mjs  <notes.json> <READING-NOTES.md>  # 渲染（引文不手抄）
```

## 拒绝条件（脚本会 exit 1）

- 声明的 sha256 ≠ 载荷真实 sha256，或 parse 的 `sourceSha256` ≠ 载荷
- 直接引文在 (page, offset) 处不逐字命中（若是"页内有、偏移错"，报 `offset-wrong`，与"页内没有"分开）
- INFERENCE 带 `quote`（推断带引文＝把推断洗成引文）
- UNKNOWN 带 `quote`（空位带引文＝把缺的证据补成来源事实）
- INFERENCE 的 `from` 指向不存在的锚点
- 阴性对照被接受

## 真实案例

`_audit/w06/caps/runs/rc-02/`：12 条直接锚点（PLOS 6 / MDPI 6）、3 条推断、3 条未决，两个来源各一次阴性对照被拒。
其中一条是**真实踩坑**：MDPI 摘要那句我第一次按可读英文写成 `could lead to greater educational inequality`，`find-anchors` 判 NOT FOUND；抽取器实际是 `c ould … gr eat er`。这不是我打错字，而是"把抽取产物整理成人话"这个动作本身会导致引文不再忠实。

## 边界与已知不足

- 逐字性是对**确定性抽取的页文本**，不是渲染像素。图、表内位图文字未覆盖。
- 断字（`hyphen-\nation`）、连字（fi/fl 掉成控制码）会让抽取与肉眼不同；这类位置**不要**用来支撑关键论证。
- 页码依据是 page-tree 顺序；若 PDF 有封面/插页，页索引可能与印刷页码差一。
- 本能力不判断"原文的结论对不对"，只判断"这句是否真在原文里"。

## 用户如何修改

- 换抽取器：保持 `{anchors:[{page,text}], sourceSha256}` 形状即可，其它脚本不用改。
- 想额外记录"页内印刷页码"，在 `sources[]` 加字段，`render-notes.mjs` 会渲染进来源表。
