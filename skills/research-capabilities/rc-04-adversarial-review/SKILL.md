---
name: rc-04-adversarial-review
description: "对一个 claim ledger 或论证做对抗性盲审：先锁盲判（含已声明暴露），再看被审结论，按七个可独立失败的维度逐一判定，并声明同一模型担任作者与评审时的相关性错误。调用 review-lock.mjs 的 lock/verify/compare。"
---

# RC-04 独立对抗审核

## 何时用

要判断一份台账、一个论证、一段结论「哪里不成立」；或者别人（包括自己）说"我审过了"而不满足独立性条件。

## 不适用

- 你要的是"这篇论文好不好"——那不是本能力，本能力只判**一条主张是否被它的来源支持**。
- 你想用本能力的输出冒充人类专家评审。**不允许**。见下面的声明义务。

## 七维（必须分开判，缺一维脚本就拒）

| 维度 | 问的是 | 典型失败 |
|---|---|---|
| `sourceAuthenticity` | 来源真实存在吗（DOI、SHA256、作者、刊名） | 引用不存在或版本不符 |
| `quoteFidelity` | 引文逐字在原文里吗 | 整理过的"可读版"引文 |
| `interpretationReliability` | 对来源变量的读法对吗 | 把控制变量读成因变量 |
| `claimSupport` | 这条主张被引文支持吗 | 引文真、结论假 |
| `causalStrength` | 因果解读有没有识别支撑 | 把相关当因果、跨样本搬估计 |
| `disciplineFit` | 这条证据在其学科外还成立吗 | 设计伦理当分层证据 |
| `overExpression` | 表达有没有超出证据（模态、量级、全称） | `could` 写成「会」 |

**一维失败不牵连其它维**。引文真而论点假是最常见、也最容易被合并掉的组合。

## 程序

1. **只拿 claim ledger + 来源原文**，先自己判。**同时把"我已经读过什么"写进 `exposure`**（这一条比判定本身更重要）。
2. 逐 claim 按七维判，`not-checked` 也写（它会被记成洞，不会被当 pass）。
3. 每条 claim 写 `severity`、`category[]`、`whatWouldMakeItPass`。
4. 必须写 `correlatedError`：同一基础模型承担作者与评审时，独立性不成立。
5. `lock` 锁定（写入时间戳 + 判定字节的 sha256）。
6. 之后才读被审方给出的 finding/修订 → 写 `disclosure.json` → `compare`。
7. 对修订后的版本（如 C6R）用**锁定前写好的标准**逐条检验，允许给出 `pass-with-caveat`。

## 强制检查

```powershell
node tools/w06/caps/review-lock.mjs lock    <blind-verdict.json> --out <lock.json>
node tools/w06/caps/review-lock.mjs verify  <lock.json> --verdict <blind-verdict.json>
node tools/w06/caps/review-lock.mjs compare <lock.json> --disclosure <disclosure.json> --out <compare.json>
```

`compare` 打印每个维度 `agree / disagree / not-disclosed / reviewer-silent`，以及 `COVERAGE comparable-dimensions=x/y`。**协议一致但覆盖率低，不是独立确认，只是没撞车。**

## 拒绝条件（lock 会 exit 1）

- `mode` 缺失；`strict-blind` 却声明了 `exposure`；`semi-blind` 却没有 `exposure`
- 未声明 `correlatedError`
- 七维缺任何一维（沉默不是 pass）
- 缺 `severity` / `category[]` / `whatWouldMakeItPass`
- `quoteFidelity: pass` 但没给 `machineCheck`（口头的"逐字"不是校验）
- `compare` 时披露时间早于锁定时间

## 声明义务（写在评审正文里，不是脚注）

> 若同一基础模型承担作者与评审两个角色，存在相关性错误；本评审**不构成**独立可靠性保证，也**不冒充**人类专家评审。锁只能证明文件顺序，不能证明我在锁定前没看过同一类结论。

真实案例：`_audit/w06/caps/runs/rc-04/`。本轮是 `semi-blind`——我在锁定前已读过 W05 回执（含 F1 与 C6R 描述），所以结论是"带已声明暴露的再推导"，不是 W05 §7-1 所缺的那份独立评审。比对结果：可比的 5 个维度全部一致，另外 8 个维度 W05 未分开判（记为 `not-disclosed`，不算同意）。

## 边界

- 不判"文献里是不是还有别的证据"（那是检索，属 RC-02 的上游）。
- 不判"作者的动机"。
- `agree` 与独立确认是两件事。同一个模型两次得出同样结论，是相关性，不是复现。

## 用户如何修改

- 加/减维度：改 `review-lock.mjs` 的 `DIMENSIONS` 与 `DIMENSION_ZH`。
- 想强制"锁定前必须机器跑过 anchor-check"：在 `lock` 里要求 `machineCheck` 指向一个存在的 result 文件并校验其 `ok === true`。
