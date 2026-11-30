# Changelog

All notable changes to this repository. Versions here are **repository milestones**; the
individual npm packages carry their own versions (see each `plugins/active/*/package.json`), and a
repository milestone does not imply every package moved.

## [0.3.0-w07] — 2026-11-30 — real use, reflexive research, open feedback (unreleased)

First milestone where a model drives the research tools through a **real GUI** on a real Desktop
host, and where the capability claim is bound to a recorded artifact/host/tool snapshot. Still a
development candidate; not published to npm.

### Added

- **Real GUI verification**: a CDP-driven browser session clicks the Research preset, sends a natural
  language request, and observes tool cards (including a genuine HTTP 429 failure) and the resulting
  project on disk. Session creation through the HTTP API is not accepted as a substitute.
- **Research State / Intent / Method tools** (`research_state_record|tips|merge|draft`,
  `research_intent`, `research_method`) with a multi-parent DAG: the live frontier is derived from
  the graph, never from timestamps; a reused idempotency key with a different body is refused;
  `op=stop` refuses further appends.
- **Literature V2.1**: known-item vs subject routing, separate relevance/availability facets,
  user-adjustable criteria that actually change the result (`criteria --from ...`), two review-pack
  modes that both run, delegated PDF extraction with an explicit fallback ladder.
- **Isolated independent review**: a fresh reviewer sees only eight visible files, locks a verdict
  by hash before unblinding, and catches all planted errors. It is called context-isolated, not
  human-independent.
- `tools/w06/verify-all.mjs` now records a docs-excluded `codeDigest`, so a report can identify its
  code without the self-reference problem.
- `tools/w07/release-check.mjs` and `tools/w07/make-public.mjs` for the public slice.

### Fixed (found on a real host, not by fixtures)

- A project with no `reviews/` directory could not be exported: the host reports `FS_NOT_FOUND`, the
  code checked only `ENOENT`. Both readdir sites now use `isMissing()`.
- `recordReview` replayed a stored round for a reused idempotency key without comparing the body, so
  a caller could adopt someone else's decision. It now refuses with
  `SCIENCE_IDEMPOTENCY_CONFLICT`; the same key with the same body still replays.
- Windows cross-process replace contention (`ReplaceFileW EIO`, Win32 1175) is retried only for a
  guarded write, bounded by the existing attempt budget; other IO errors stay terminal.

### Known limits

See `docs/w07/PUBLIC-RELEASE.md`. In short: headless preset support needs an overlay and is not the
default; Chinese full-title recall is unsolved and reported as failure; OCR/vertical/encrypted PDFs
are not built; Liberty has no real participant yet.

## [0.2.3] — 2026-11-25 — W05-D1a engineering baseline (unreleased)

The environment-recovery milestone: make the existing bundles installable and make the capability
numbers checkable. No evidence semantics changed.

### Fixed

- **`research-preset-cn-social` could not be installed.** Its `cordis.patch.yml` began with a UTF-8
  BOM, so the overlay parser failed on line 1 and the installer rejected the package. The BOM is
  stripped (five files carried one) and `tools/w05/check-packaging.mjs` now fails on a BOM or on a
  non-UTF-8 overlay.
- **The `engines.dsh` range was never the blocker.** `@deepseek-ai/dsh-app-boot`
  (`src/plugin-compatibility.ts`) evaluates ranges with `includePrerelease: true`, so
  `>=0.2.1-rc.2 <0.3.0` does admit `0.2.3-alpha.2`, and a genuine mismatch produces a warning plus an
  exact-version exemption rather than a hard refusal. The range is therefore unchanged.

### Added

- `tools/w05/capability-snapshot.mjs` and `docs/w05/CAPABILITY-SNAPSHOT.json`: host version, profile,
  preset, effective bundles, overlay digest and the exposed tool list, recorded together.
- Isolated-profile verification: nine locally packed bundles install into a fresh `w05test` profile,
  compose into the profile tree, and expose 22 `research_*` tools on boot (probe bundle under
  `_audit/w05-d1/probe-bundle`).

### Corrected, not deleted

- `docs/w04/W04-PLAN.md` lists `accounts.claimLedger` as part of E2. The field is **not** present in
  source (no `claimLedger` occurrence under `plugins/`). The original record is kept; this entry is
  the correction, and the decision to implement or drop the field is still open.

## [0.2.2] — 2026-11-16 — claim ledger + accounting

The first increment after the W04 vision review. Two ideas survived the eight critiques and the
three-criterion arbitration: **claims must be checkable against their source**, and **an artifact
must be able to carry its own rights/credit** without any of it being inferred.

> **Not yet published to npm.** The code is in the repository and CI; publishing needs an
> interactive WebAuthn window (see 0.1.2's note).

### Added

- **Claim ledger** (`research/claim-ledger/1`): a plain JSON artifact carrying
  `claims[]{text, anchor, quote, strength, scope, falsifier}`. No new tool — it is recorded with
  the existing `research_artifact_record`.
- `tools/w04/verify-claims.mjs`: every claim must cite an existing anchor and a quote that occurs
  **verbatim** in it; a fabricated quote is rejected by a negative control. It proves the citation
  can be checked, not that the claim is true.
- **`accounts` on artifacts**: `research_artifact_record` accepts optional `rights`,
  `producedBy` and `contributors`. `research_provenance_get` echoes them as
  `accounts{status, rights, producedBy, contributors, note}`, each marked `mode: 'reported'`.
  Missing fields stay `unavailable` — **absence of a rights statement is not permission**, and
  there is a test asserting no default `"free"` appears.

### Changed

- `research_artifact_record` gains three optional parameters; everything else is unchanged. This is
  an addition to the public tool surface, so it is a minor bump rather than a patch.
- **The hub no longer shows `/7`.** That fraction counted seven heterogeneous faces and read as a
  quality score; the W04 review found it to be a pseudo-metric. Each artifact now shows three
  separate states — **记录 / 可核对 / 已判定** — and says which review check the panel cannot run.
- CI now runs the claim-ledger check.

### Documentation

- `docs/w04/`: eight vision critiques (political economy, epistemology, cognitive science, HCI,
  architecture, sociology of science, equity, AI limits), the open-source landscape, the
  normalization receipt (including an incident where a cross-volume move followed junctions and
  deleted both repositories' plugin trees — restored from git, 83 tests green), and the plan.

## [0.1.2] — 2026-11-11

Follow-up to an independent second-round review. Two bypasses it found are closed, and the
reading-evidence verifier is now actually bound to its source.

### Security

- **The export guard could be skipped by renaming.** It matched `artifacts/<lowercase-hex>` only,
  so renaming a tampered payload to uppercase hex exported and re-imported cleanly while the
  sidecar still showed the original checksum. The name is now matched case-insensitively and
  compared to the digest — the filename is never trusted as the identity.
- **Export refuses an inconsistent artifact set.** A payload with no sidecar (or the reverse) is a
  half-consistent archive waiting to be trusted; it now throws instead of packing.
- **The litdb cache write path follows the same containment rule as the reads.** A junction at
  `.research/projects/<id>` could put `.litdb/last-search.json` outside the workspace.

### Fixed

- **`verify-reading-loop.mjs` could be fooled by replacing the PDF.** It only hashed the source and
  checked quotes against the parse fixture, so unrelated bytes passed. The fixture now declares
  `sourceSha256`, each anchor's `ANCHOR-*` marker must occur in the source bytes, and the note
  records the parse digest. 15 checks, up from 12.
- **`registry-matches-sources` never ran** in the published layout: it sat inside the `else` branch
  of the skill-mirror check, and this checkout has no `.agents/skills`. Moved out; it now reports
  `all 24 names appear in plugins/active` on every run. Its remaining limitation (it checks that a
  name is *mentioned*, not that it is *registered*) is stated in the script.
- Added a containment regression test that fails if the notebook path check is removed — deleting
  it previously left every notebook test green.

### Documentation

- `docs/w03/W03-QA.md` appendices B and C dispose of every finding from both independent rounds.
  The reading-loop claim is downgraded to PARTIAL: it proves quote↔parse and parse↔source
  agreement, not that the parser is right.

### Published

Five packages were published to npm on 2026-11-12 after the fixes above, and each was verified
against the registry (version, `dsh.bundle`, `repository.url`, MIT):

```text
@peisheng_lai/dsh-research-host             0.2.1
@peisheng_lai/dsh-research-hub              0.1.1
@peisheng_lai/dsh-research-phase2-litdb     0.1.1
@peisheng_lai/dsh-research-phase2-notebook  0.1.1
@peisheng_lai/dsh-research-phase2-replay    0.1.1
```

Direct publishing required an interactive WebAuthn challenge: the account has 2FA on writes, and
npm restricts 2FA-bypass tokens for direct publishing, so a granular token could not publish even
with `--otp` unset. This is a registry policy, not a packaging defect.

## [0.1.1] — 2026-11-11

Read-path integrity, project-id validation, and self-verification. No new tools, no schema
changes, no changes to provenance field semantics.

### Security

- **Project ids can no longer traverse.** `research_notebook_inspect`, `research_replay_plan` and
  the litdb cache writer accepted `.` and `..` as a project id, because the validator's character
  class allows a dot. With `..`, the project root resolved to `<workspace>/.research` and a
  relative notebook path could read a **sibling project's** notebook (reproduced before the fix).
  The three call sites now refuse the two navigational names explicitly.
- **Export refuses a payload that no longer matches its id.** Previously the manifest was rebuilt
  from whatever bytes were on disk, so a tampered artifact exported into an archive that verified
  perfectly on import — the change was laundered rather than reported.

### Added

- `research_provenance_get` now returns **`payloadVerified`** and **`payloadBytes`**, computed by
  re-reading the payload and re-hashing it. A deleted payload reports `false` instead of throwing.
  An untouched sidecar still reports the recorded checksum; the two answers are deliberately
  separate.
- **CI** (`.github/workflows/verify.yml`): tests, path-containment probes, skill/tool contract,
  offline npm metadata preflight, and the reading-evidence loop now run on every push.
- `tools/w03/run-tests.mjs` — a cross-platform test entry that enumerates test files itself
  (the Windows runner's shell does not expand globs).
- `tools/w03/verify-reading-loop.mjs` — proves that a reading note's quotes are verbatim present at
  the anchors they cite (with a fabricated-quote negative control), that the note records as a
  content-addressed artifact, and that read-back verifies the bytes. It runs without the PDF
  parser on purpose.

### Fixed

- **The hub's provenance count now means the same thing as the tool's.** The panel said the review
  face was derived at read time but counted only the immutable sidecar, so an artifact with a
  recorded review showed a lower number than `research_provenance_get`. Extracted as a pure
  `faceSummary` with tests; the label now says "recorded", not "verified".
- README taught an install path that did not exist: it said npm publication was "in preparation"
  in the same tree that recorded nine published packages, and its relative `link:` resolves
  against the profile directory rather than the clone.

### Documentation

- `docs/w03/` — ten read-only diagnosis and destructive-critique reports, the six binary
  oppositions they produced, the three-criterion arbitration, the reading-loop receipt, and the
  next-round plan. Two of the author's own earlier claims are corrected in place.

### Known limits (unchanged)

- Reading through the Docling MCP path needs `toolCallTimeoutMs` raised; measured conversions of
  the same two-page fixture took **115 s and 317 s**, and the MCP surface exposes **anchors, not
  page numbers**.
- `provenance.reproducibility.available` still means "a checksum was recorded", not "reproduced".
- There is still no per-tool authorization gate, and `research-phase2-exec` remains unpublished.
