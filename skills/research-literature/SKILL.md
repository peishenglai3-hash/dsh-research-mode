---
name: research-literature
description: Run a real literature loop — discover across OpenAlex/arXiv/Crossref/doi.org/SocArXiv/landing pages, verify identity, fetch only openly published full texts, validate the file bytes, and ingest into a deduplicating store. Use when a paper must actually be obtained and checked rather than merely looked up; never for paywalled content, never as a substitute for reading.
---

# research-literature — 拿得到、验得过、留得住

## 何时使用

- 需要**真正拿到全文**（PDF/DOCX），而不是只查到一条 DOI 记录。
- 需要把文献**落到工作区**，并要能回答“这份文件从哪来、多大、哈希多少、什么时候取的”。
- 需要核对一条引用的身份（标题/作者/年份/期刊/DOI 是否一致、DOI 在 doi.org 是否真的注册）。
- 需要判一份“下载到的东西”是真文件还是登录页、错误页、截断文件。

不适用：只想讨论某篇论文的内容（那是阅读，不是检索）；需要付费墙后的内容（本能力**不做**）。

## 两个入口，同一套核心

| 入口 | 用法 | 是否需要挂载 |
|---|---|---|
| Host 工具 | `research_literature_discover` / `_verify` / `_fetch` / `_ingest` / `_status` | 需要在 profile 中启用该 bundle |
| CLI（V2，推荐） | `node tools/w06/literature/cli.mjs <search\|rank\|verify\|fetch\|ingest\|status\|anchors\|audit-url\|scan\|pack\|retained>` | **不需要**挂载、不需要安装 |
| CLI（W05，保留） | `node tools/w05/literature/cli.mjs <search\|verify\|fetch\|ingest\|status\|run>` | 同上；按旧排序语义，仅用于 W05 回归 |

两个 CLI 与工具调用的是同一个 `plugins/active/research-literature/lib/pipeline.js`，行为一致；差别只在输出形态。

### 合题性与可得性是两个字段，不是一件事

`search` 的排序**只**看合题性：`topic` / `object` / `method` / `sourceType` / `time` 五维分列，每条带证据。
可得性单独一列（`OPEN_FULLTEXT_DECLARED` / `OA_FLAGGED_NO_DECLARED_FILE` / `CLOSED` / `UNKNOWN`），
**不参与**打分。所以：

- 一篇切题但闭源的文献**会排在前面**，需要你自己去解决访问；
- 一篇开放获取但与题无关的文献**不会**因为能下载而排在前面；
- 想要"能拿到什么"，用 `--sort availability`——那是一次明确的选择，不是默认。

网络语种不可比时（中文查询 vs 纯英文标题且桥没覆盖），返回 `relevance: null` 并单列，
**不当成 0 分**。不要把"不可比"读成"不相关"。

### 发现不下载

`search` / `rank` 只发现，不写库、不下载。要文件必须再走 `fetch` / `ingest`。
`ingest --local-file <绝对路径> --title "…"` 是 T4 用户本地材料，走同一套校验。

### 身份不是"文件里出现 DOI"

证据按位置分级：DOI / arXiv id / 标题词在**前 6000 字符**（front matter）才算强证据；
只在参考文献区出现是**弱证据**，只会得到 `DOWNLOADED` + `reviewRequired`，
必须人工核对后才能当成同一件作品。`anchors` 命令区分**页序**与**印刷页码**，印刷页码在人工确认前永远是候选。

## 状态语义（严格按证据升级，不跳级、不美化）

| 状态 | 含义 | 常见触发 |
|---|---|---|
| `FOUND` | 至少一个渠道返回了候选 | 元数据存在 |
| `METADATA_VERIFIED` | 标题+年份+作者+稳定标识通过核验；DOI 经 doi.org 确认或 arXiv/OSF 标识成立 | 核验通过 |
| `FULLTEXT_AVAILABLE` | 存在**公开**全文目标（arXiv PDF / OSF 文件 / 元数据声明的 OA PDF / DOI 直接返回 PDF） | 合规解析成功 |
| `DOWNLOADED` | 字节已取到，但**尚未**通过结构核验 | 下载成功 |
| `FILE_VERIFIED` | 格式真实、容器完整、且文件内**观察到**身份证据（DOI/标题/arXiv 号） | 校验通过 |
| `INGESTED` | 载荷 + 元数据侧车已提交入库 | 交付终点 |
| `RESTRICTED` | 没有公开全文；**没有**绕过访问控制 | 403/401、只有 HTML 落地页、闭源 |
| `FAILED` | 停住，原因在 `.reason` / `.detail` | 见下 |

判读规则：

- **`METADATA_VERIFIED` 不等于有全文**。查到 DOI 只是核验了一半。
- **`DOWNLOADED` 不等于拿到了论文**。可能是登录页、错误页、截断文件。
- 只有 `INGESTED`（或 `fetch` 的 `FILE_VERIFIED`）才可以说“文件已取得并校验”。
- `RESTRICTED` 是**结论**，不是失败：授权不允许，就不取。
- 失败原因常量：`doi_not_found` / `invalid_doi` / `metadata_*` / `no_fulltext_route` / `download_<kind>` / `downloaded_not_a_document` / `file_*` / `internal_error`。

## 硬约束（不可协商）

1. **不绕过访问控制**：不登录、不用机构代理、不带 cookie/凭据、不猜内网路径、不重试付费墙。只取发布方或仓储方自己公开的地址。
2. **不伪造**：不编 DOI、不编文件、不把“找到 DOI”写成“取得全文”、不把 HTML 落地页存成 `payload.pdf`。
3. **不静默降级**：失败就写失败与真实原因；不换样本掩盖不稳定；重试有上限（≤3 次尝试，指数退避），且尝试记录必须保留。
4. **去重按 DOI 优先**：DOI → arXiv/OSF 稳定 id → 规范化标题+年份。同标题不同年份只报 `nearDuplicate`，**不自动合并**（可能是预印本/正式版或更正）。
5. **许可与再分发**：入库的是本地研究副本；不要把受限内容再分发、不要上传云端、不要训练用。
6. **`RESTRICTED` 不做二次尝试**：不要换个 URL 再试、不要用“通用网页工具”绕过去。

## 推荐流程

1. **发现**：`search`（关键词）或直接给 `--doi` / `--arxiv` / `--osf` / `--url`。
   中文社科优先 `--url`（落地页 `citation_*` 元数据）或 SocArXiv；外文优先 DOI/OpenAlex。
2. **核验**：`verify` 看逐条 `checks`；`FAIL` 的那条就是缺什么。
3. **取全文**：`ingest`（要留档）或 `fetch`（只要看一眼，不落盘）。
4. **复核**：`status` 看 `byStatus`、`orphanCount`、`payloadBytes`、`indexSha256`；单条用 `status --record <id>`。
5. **引用**：写文献表时引用 `record.sha256` + `download.url` + `fetchedAt`，并把 `versionType`（preprint/accepted/published）一并写明。

## 记录长什么样

默认根目录 `<workspace>/.research/literature`（`.research/` 已被 git 忽略；CLI 用 `--root` 可改）：

```
index.json          identity key → recordId / status / sha256
events.jsonl        追加式事件（每次尝试、每次提交）
records/<id>/meta.json     身份、渠道、每一步耗时、校验项、哈希
records/<id>/payload.PDF|.DOCX  原始字节
```

`status` 会把“有载荷但没有已提交侧车”的目录报成 `ORPHAN_PAYLOAD`——这是提交中断的痕迹，不是脏数据，也**不计入** `INGESTED`。

## 常见失败与处置

| 现象 | 处置 |
|---|---|
| `doi_not_found` | DOI 不存在（doi.org 无 handle）。核对来源，不要臆造。 |
| `RESTRICTED` / `closed_access_landing_page` | 记下“仅元数据可得”。不要尝试获取全文。 |
| `download_timeout` / `download_dns` | 已按上限重试。报告真实原因；换来源要明说换了什么。 |
| `downloaded_not_a_document` | 对方给了 HTML（登录/反爬/错误页）。标失败，不落库。 |
| `file_identity_unverified` | 文件结构正常但**读不到**身份证据（如中文 CID 字体 PDF）。状态停在 `DOWNLOADED`，不要写成已验证。 |
| `metadata_authors_missing_from_all_sources` | 该来源确实没有作者字段。补一个来源或如实标注缺失。 |

## 边界

- **不做全文解析/引用抽取**：那是阅读与证据层的事（见 `litdb`、`research-review`）。本能力只保证“文件是真的、身份对得上”。
- **不做二次分发**：`payload.*` 是本地研究副本。
- **未验证项**：Host 工具在隔离 profile 中的挂载与真实调用轮次需另行验证；CLI 路径已实测两次独立运行（见 `_audit/w05-d1/reports/D1C-L-LITERATURE-REPORT.md`）。
- 如果只需要“聊聊这几篇讲了什么”，**不要**用本 skill 落盘：`persistent_output: none` 是合法结果。
