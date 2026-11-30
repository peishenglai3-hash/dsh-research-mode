---
name: rc-01-problem-framing
description: "把一条原始观察拆成至少两条性质不同的研究路径，写清它们在哪一轴上分岔、各自在什么结果下值得继续、什么结果会杀死它，并明确保留用户全部否定的权利。调用 brief-check.mjs 强制检查。"
---

# RC-01 破题

## 何时用

用户给了一条观察、一句抱怨、一个「这好像能写」的直觉，而**还没有**研究问题。或者已有问题，但只有一个方向，用户需要看见替代方案。

## 不适用

- 用户已经指定题目与识别策略，只需要写作协助 → 走 RC-03 / RC-05。
- 用户在问「哪个更好」——本能力不回答这个。它给的是**分岔图**，不是排行榜。

## 输入契约（`brief.json`）

```json
{
  "observation": { "text": "...", "whatIsSurprising": "...",
                   "source": { "kind": "documented|user-provided|recorded-run", "ref": "路径或对话位置" } },
  "paths": [ { "id": "P1", "kind": "<六类之一>", "discipline": "...", "question": "...",
               "unitOfAnalysis": "...", "whatWouldCountAsEvidence": "...",
               "whatItCannotSettle": "...", "continueIf": ["..."], "stopIf": ["..."] } ],
  "opposition": ["P3", "P4"],
  "userOptions": ["select:P1", "...", "reject-all: ..."],
  "advisoryOnly": true
}
```

`kind` 只能取：`empirical-measurement`｜`theory-history`｜`expert-critique`｜`conceptual-break`｜`method-limitation`｜`counterexample`。

## 程序

1. **先给观察定位来源**。写不出 `source` 的观察是编的，不进入破题（脚本会拒）。
2. **至少两条，且种类不同**。两条 `empirical-measurement` 是同一路径的两个说法。
3. **至少一条是反对性的**（`expert-critique` / `method-limitation` / `counterexample`）。只有建设性路径，等于已经替用户选了。
4. **每条路径写 `continueIf` 与 `stopIf`**。没有停止规则的路径是推销。
5. **写 `whatItCannotSettle`**。一条能结算一切的路径通常是空话。
6. 允许给建议，但必须 `advisoryOnly: true`，且 `userOptions` 含 `reject-all`。

## 强制检查

```powershell
node tools/w06/caps/brief-check.mjs <brief.json> --out <result.json>
```

它逐对打印 `DIFF`：两条路径在哪些轴上真的不同（分析单位／证据类型／学科定位／能结算到哪一步／提问句），并给出字二元组相似度。轴全相同或相似度 ≥0.75 判为「同一条路径写两遍」。

## 拒绝条件（脚本会 exit 1）

- 观察无来源
- 路径 < 2、种类重复、种类不在词表
- 无反对性路径
- 缺 `continueIf` / `stopIf` / `whatItCannotSettle`
- 缺 `reject-all`
- 两条路径实质相同

## 输出长什么样

一行一行的 `PATH / OPPOSITION / USER-OPTIONS / DIFF`，最后 `BRIEF-CHECK: PASS|FAIL`。真实案例见 `_audit/w06/caps/runs/rc-01/`（5 条路径、3 条反对、10 对分岔全部打印）。

## 边界

- 「异质」是**结构判定**，不是语义判定。脚本能抓同义复述，抓不到"两条都错得一样"。
- 本能力**不排序**。五条路径里哪条值得做，取决于用户的时间、材料与导师，而不是脚本。
- 如果用户全部否掉，那是合法结果；此时**不要**自动给一条替代路径——先问他要的是哪种拒绝（否掉问题、否掉前提、还是否掉这个题目的学科归属）。

## 用户如何修改

- 想扩/缩路径种类：改 `lib/anchors.mjs` 的 `KIND_VOCAB` 与 `OPPOSITION_KINDS`。
- 想让相似度更严：改 `brief-check.mjs` 里的 `0.75`。
- 改完必须用 `_audit/w06/caps/runs/negatives/brief-bad.json` 复验脚本仍会拒绝。
