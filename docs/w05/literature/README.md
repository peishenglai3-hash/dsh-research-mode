# W05-D1 · 文献工程（D1c-L）

一个真实可用的学术文献闭环：**发现 → 核验 → 合规获取 → 文件校验 → 入库**。
纯 Node 内置模块（`node:https` / `node:http` / `node:fs` / `node:crypto` / `node:zlib`），**零运行时依赖**。

同一套核心两个入口：

- 插件 `plugins/active/research-literature`（5 个 Host 工具）
- CLI `tools/w05/literature/cli.mjs`（**不挂载也能用**）

## 为什么这样切

| 决定 | 理由 | 代价 |
|---|---|---|
| 核心放在插件 `lib/`，CLI 反向 import | 只有一份实现，挂载与否行为一致 | `tools/` 依赖 `plugins/` 的相对路径（已用 `import.meta.url` 固定） |
| 自己写 HTTP 层（`node:https`，不用全局 `fetch`） | 需要手控重定向链、断点前销毁、流式下载时同步算 sha256、统一超时与字节上限 | 约 300 行 |
| 自己写 PDF/OOXML 结构校验 | 不引第三方解析器；要判“是不是假文件/截断/登录页”，且要能从 PDF 里真的读到 DOI/标题 | 只做身份探测，不做版式还原 |
| 支持 DOCX | 中文社科全文常见 `.docx`（SocArXiv 多例）；只认 PDF 会把中文样本整体排除 | 需自实现 ZIP 中央目录解析（`node:zlib` 解压） |
| 增加 `landing` 渠道（`citation_*` 元数据） | 中文期刊平台（Magtech 等）几乎不进 Crossref，但普遍输出 Highwire 标签 | 依赖页面标签质量 |
| `RESTRICTED` 而非“尽力而为” | 授权不允许就不取；把“拿不到”如实记为结论 | 少拿一些文献 |

## 状态机

```
FOUND ─→ METADATA_VERIFIED ─→ FULLTEXT_AVAILABLE ─→ DOWNLOADED ─→ FILE_VERIFIED ─→ INGESTED
  │              │                     │                 │              │
  └──────────────┴─────────────────────┴─────────────────┴──────────────┴──→ RESTRICTED | FAILED
```

两个允许的“捷径”，都在代码注释与测试里写明：

1. `FOUND → FULLTEXT_AVAILABLE`：调用方直接给了一个 PDF URL，没有身份可核验，文件校验成为唯一证据（`metadata.status = SKIPPED`）。
2. `METADATA_VERIFIED → INGESTED`：命中已有记录的去重，**不下载、不写第二份载荷**，结果带 `dedupe.reusedRecordId`。

不变量：`INGESTED` 之前必经 `FILE_VERIFIED`（除上面第 2 条），`RESTRICTED` / `FAILED` 为终态。

## 命令

```bash
# 发现（只读，无下载、无落盘）
node tools/w05/literature/cli.mjs search "digital divide china"

# 身份核验（doi.org handle + Crossref 交叉核对）
node tools/w05/literature/cli.mjs verify --doi 10.15195/v4.a19

# 取全文并校验，不落盘
node tools/w05/literature/cli.mjs fetch --arxiv 2403.14702

# 全闭环并入库
node tools/w05/literature/cli.mjs ingest --doi 10.1371/journal.pone.0273334 --root D:\tmp\lit

# 库状态 / 单条记录
node tools/w05/literature/cli.mjs status --root D:\tmp\lit
node tools/w05/literature/cli.mjs status --record a3dcef4e2a02794c --root D:\tmp\lit

# 跑一份清单并出报告
node tools/w05/literature/cli.mjs run --manifest tools/w05/literature/samples.json \
  --root D:\tmp\lit --out report.json
```

其它选项：`--osf <id>`（SocArXiv）、`--url <落地页>`、`--pdf-url <直链>`（诊断/负样本）、`--json`、`--quiet`、`--mailto`、`--limit`。
退出码：`0` 达到预期状态，`1` 未达到（`RESTRICTED`/`FAILED` 都算如实未达到），`2` 用法错误。

## 逐项校验

**元数据**（`lib/verify.js`）：标题长度/年份/作者/稳定标识/年份合理区间/身份成立；DOI 另查 doi.org handle 与 Crossref 标题一致度（`similarity ≥ 0.5`）。
单一来源、无 DOI、无作者、无第二渠道佐证的记录**不算** `METADATA_VERIFIED`。

**文件**（`lib/formats.js` + `verifyFile`）：非空（>1 KiB）、格式可识别、`%PDF-` 魔数（或 `PK\x03\x04` + `word/document.xml`）、`%%EOF` / ZIP 中央目录完整、非 HTML 门页；再判身份证据：
`doi_in_text` / `title_in_document_metadata` / `title_tokens_in_text` / `arxiv_id_in_text` 任一成立才算 `FILE_VERIFIED`。
PDF 文本提取处理 `TJ` 数组内的字间 kerning（`[(Chatbot Tec)5(h)-3(n)…] TJ`），否则大量真实的 Word/LaTeX 论文会被误判为“读不到标题”。

## 重试与超时

- 每个网络调用统一走 `withRetry`：**至多 3 次尝试**（1 次初试 + 2 次重试），退避 400 / 1600 ms。
- 只重试：超时、连接类错误（`ECONNRESET`/`ETIMEDOUT`/`EAI_AGAIN`/`EPIPE`/`ECONNREFUSED`）、`408/425/429`、`5xx`。
- 不重试：`4xx`（含 403/404）、证书失败、`ENOTFOUND`（域名不存在）、重定向超限。
- 每次尝试的耗时与原因都进结果与事件日志；单次请求有 socket 超时与整轮截止。

## 存储布局与一致性

```
<root>/
  index.json            identity key → recordId / status / sha256
  events.jsonl          append-only 事件
  records/<id>/meta.json        身份 + 渠道 + 各步耗时 + 校验项 + 哈希
  records/<id>/payload.PDF|.DOCX 原始字节
```

- 载荷与侧车是**两个文件**，不是一次事务。提交顺序固定为“先载荷、后侧车”，中断留下的目录由 `status` 报 `ORPHAN_PAYLOAD`，不计入 `INGESTED`。
- 侧车与索引都用“临时文件 + rename”原子发布；非字符串路径直接抛 `TypeError`（防止 `[object Object].tmp` 落到 cwd），失败会清理临时文件。
- 去重键导出为 `recordId = sha256(identityKey)[0:16]`，因此同一作品在独立运行中得到**相同记录 id**。

## 与 DSH 宿主的关系

- 插件是 Host-only bundle，`inject = ['tools']`，不 import 任何 DSH 包（只依赖公开的 `ctx.tools.register` 与 `ctx.get('workingDirectory')`）。
- 写入路径固定在 `<workspace>/.research/literature`；`ctx.fs` 无二进制写能力，因此载荷写盘使用 `node:fs`——这一点在报告里作为**已知限制**记录，不是隐藏行为。
- `cordis.patch.yml` 里 `insert` 一个条目，文件保持 **无 BOM**（BOM 会让 overlay 解析失败）。

## 已知边界

- 不做全文解析、引文抽取、版面还原；`FILE_VERIFIED` 只保证“真实文件 + 身份对得上”。
- 不做二次分发；`payload.*` 是本地研究副本。
- 中文 PDF 若用 CID 字体且文本无法解码，会停在 `DOWNLOADED`（`file_identity_unverified`）——这是如实状态，不是 bug。
