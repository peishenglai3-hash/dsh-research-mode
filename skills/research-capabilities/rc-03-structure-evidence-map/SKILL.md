---
name: rc-03-structure-evidence-map
description: "为论文/章节出结构：每节每个论断映射到具体锚点，每节必须带竞争解释与反例，深度必须由机制/识别/概念区分/三角互证命名，禁止用篇幅与参考文献数量替代论证深度。调用 structure-check.mjs。"
---

# RC-03 结构与撰写

## 何时用

已有材料（笔记、锚点、数据），要决定"这一节说什么、靠什么撑、被什么威胁"。

## 不适用

还没有证据时。先做 RC-02；空手写结构会得到一份五节都成立、合起来什么也没说的目录。

## 输入契约（`structure.json`）

```json
{
  "title": "...", "thesisQuestion": "...",
  "sections": [{
    "id": "S1", "goal": "...",
    "claims": [{ "id": "S1c1", "text": "...", "anchors": ["A1","A2"],
                 "support": "direct|inference|unknown",
                 "consequenceIfFalse": "...", "risk": "unknown 时必填" }],
    "competingExplanations": [{ "text": "...", "anchors": ["A4"],
                                "whyItCouldBeTrue": "...", "cannotBeSettledBy": "..." }],
    "counterexamples": [{ "text": "...", "anchors": [],
                          "whatItWouldTake": "..." }],
    "depthBasis": { "kind": "mechanism|identification|conceptual-distinction|evidence-triangulation",
                    "statement": "本节的深度来自哪里" }
  }],
  "omissions": { "knownButUnusedAndWhy": [{ "anchor": "A5", "why": "..." }] },
  "partialUse": { "allowed": true, "plannedUse": "本文只使用哪一部分" }
}
```

## 程序

1. **每节先写一句 `goal`**，再写 claims。goal 是"这一节要让读者接受什么"，不是"这一节讲什么"。
2. **每条 claim 挂锚点**。挂不上就是标题。`support: unknown` 允许，但必须写 `risk`：错了会怎样。
3. **每节一条竞争解释**。没有竞争解释的小节，通常是作者没看过反方。
4. **每节一条反例**，并写 `whatItWouldTake`：什么观察会毁掉这一节。
5. **`depthBasis` 必须点名深度来源**：机制、识别、概念区分、三角互证。字数、页数、参考文献条数会被拒。
6. **`omissions`**：收集了但没用上的锚点，必须给理由。否则就是拿文献凑数。

## 强制检查

```powershell
node tools/w06/caps/structure-check.mjs <structure.json> --notes <notes.json> --out <result.json>
```

输出 `SECTION` 行（claims / anchors / comp / cex / depth）、`EVIDENCE-MAP`（用了几条、未用哪条、理由）、`PARTIAL-USE`。

## 拒绝条件（脚本会 exit 1）

- 某节没有 claim；某条 claim 没有锚点或锚点不存在
- 某节缺竞争解释或缺反例
- `depthBasis.kind` 不在四类里，或 `statement` 里出现字数/篇幅/参考文献数量
- 收集的锚点未被使用且没有理由
- `partialUse.allowed !== true`（结构必须允许"只用一部分材料"）

## 真实案例

`_audit/w06/caps/runs/rc-03/structure.json`：5 节、11 条 claim、10 条锚点用上、2 条未用并给了理由（一条是文本校勘问题，一条是转引数字无法复核）。阴性对照 `negatives/structure-bad.json` 用"8000 字 + 120 条参考文献"当深度，被拒。

## 边界

- 结构合法 ≠ 论证成立。脚本不知道你的机制对不对，只知道你有没有给它挂证据、有没有写下反例。
- 「每节一条反例」是下限，不是标准做法；有些节的反例在别节里被处理了，这时要在 `goal` 里写明交叉引用，否则会被重复要求。
- 允许只用一部分材料——写清 `plannedUse` 即可，不要为了对称把没用的材料塞回去。

## 用户如何修改

- 想加深度类型：改 `lib/anchors.mjs` 的 `DEPTH_BASIS`。
- 想禁止某些措辞：扩 `structure-check.mjs` 的 `DEPTH_WORDS` 正则。
