# @peisheng_lai/dsh-research-literature

Real academic-literature loop for DeepSeek Harness Research Mode: discover → verify identity →
fetch an openly published full text → validate the bytes → ingest into a deduplicating store.

Five Host tools, no runtime dependencies, pure Node builtins:

| Tool | What it does | Writes |
|---|---|---|
| `research_literature_discover` | OpenAlex · arXiv · Crossref · doi.org · SocArXiv · landing-page `citation_*` | nothing |
| `research_literature_verify` | title/year/authors/stable id, doi.org handle, Crossref cross-check | nothing |
| `research_literature_fetch` | resolve + download + structural validation | nothing |
| `research_literature_ingest` | the whole loop, committed under `.research/literature` | payload + sidecar |
| `research_literature_status` | counts by status, bytes, index hash, events, orphan payloads | nothing |

Statuses: `FOUND` → `METADATA_VERIFIED` → `FULLTEXT_AVAILABLE` → `DOWNLOADED` → `FILE_VERIFIED` →
`INGESTED`, with `RESTRICTED` and `FAILED` as honest stopping points. A DOI is not a full text;
an HTTP 200 is not a verified file.

Compliance: only URLs the publisher or repository already publishes as open. No credentials, no
institutional proxy, no cookies, no retry against a paywall. Closed access ends at `RESTRICTED`.

The identical core is reachable without mounting this bundle:

```bash
node tools/w05/literature/cli.mjs search "digital divide china"
node tools/w05/literature/cli.mjs verify --doi 10.15195/v4.a19
node tools/w05/literature/cli.mjs ingest --doi 10.1371/journal.pone.0273334 --root D:\tmp\lit
node tools/w05/literature/cli.mjs status --root D:\tmp\lit
```

Design notes, state machine and known limits: `docs/w05/literature/README.md`.
Evidence from two independent runs: `_audit/w05-d1/reports/D1C-L-LITERATURE-REPORT.md`.

MIT.
