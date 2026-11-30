# Public release · W07 slice

**Status:** development candidate, not a stable release. Not published to npm.
**Date:** 2026-11-30. **Repository milestone:** `0.3.0-w07`.

This slice contains the parts of Research Mode that have been verified on a real Desktop host,
together with the verification code needed to re-check them. It deliberately does **not** claim
that every experimental capability is usable.

## What is verified here

| Area | State | Evidence kind |
|---|---|---|
| Nine research bundles install from local tarballs and mount | verified | real host, `w05test` profile |
| `research_*` tools are exposed (22 base + literature + state/intent/method) | verified | boot probe records the exact set |
| Model-driven tool use through a **real GUI** (click to pick the Research preset, type a request, tool cards appear) | verified | CDP-driven browser session, 2026-11-30 |
| Literature discovery → identity verification → legal download → ingest | verified, limited set | real network, public OA only |
| Restricted and failed acquisitions are reported as such | verified | publisher 403, DNS/TLS failures, HTML-instead-of-PDF |
| Evidence layer: CAS, torn payload/sidecar, export, path containment | verified | negative tests + real-host probes |
| Cross-process guarded write (Windows `Win32 1175` race) | verified with bounded retry | two real host processes |
| Multi-parent research state, handoff across sessions | verified | four OS processes, explicit merge |
| Skill loading from a repo `skills/` root | verified | model actually invoked a mounted skill |

## What is experimental or unsupported

- **headless preset support is not the default.** A two-line overlay can enable it; without the
  overlay, `preset-research` waits forever for the `agentPresets` service. Do not read this as
  "headless works".
- **Chinese full-title recall is not solved.** Known-item search reports `known_item_not_found`
  honestly instead of pretending; that is a reported failure, not a success.
- **Ranking is explainable but not authoritative.** Relevance is separated from availability, and
  high-relevance-but-closed items stay visible. The retained set still has failures.
- **OCR, double-column, vertical text, encrypted PDFs:** not built. Such files stop at an explicit
  status; nothing is fabricated.
- **Independent review is context-isolated, not human-independent.** A fresh agent with only the
  visible materials caught all planted errors, but the same base model is not an independent expert.
- **Liberty experiments are exploratory.** No real user session has been recorded yet.
- **No telemetry.** Nothing is collected in the background.

## Install (Windows, development candidate)

```powershell
# from this repository (no npm publish yet)
dsh plugin --profile <your-profile> add "file:<abs>/plugins/active/research-host"
# repeat for workspace, hub, connectors, phase2-litdb, phase2-notebook, phase2-replay,
# research-preset, research-preset-cn-social, research-literature
```

A local build helper and a recorded capability snapshot live under `tools/` and `docs/`.
`node tools/w06/verify-all.mjs --help` style invocation is not supported; run it without arguments
inside a checkout to record the current commit, artifact digests, host version and checks.

## Known issues (please report these, not work arounds)

1. `plugin add` sometimes exits 1 while `pnpm add` of the same tarball succeeds; the log shows only
   the pnpm command.
2. A fresh project with no `reviews/` directory used to fail export on the real host (`FS_NOT_FOUND`
   vs `ENOENT`); fixed in `0.2.6`, please report if you still see it.
3. Reusing a review `idempotencyKey` with a different body now refuses with
   `SCIENCE_IDEMPOTENCY_CONFLICT`; older artifacts replay silently.
4. Literature ranking regressed on the G1-A probe (relevant mean rank 5.0 → 7.4). Reported, not tuned.

## Feedback

Open an issue using the **Research Mode feedback** template. Please include:

- task and purpose (what you were trying to do);
- host version, profile, and the artifact versions;
- expected vs actual;
- whether it reproduces;
- how you worked around it, if you did;
- which rule you would change.

You may submit a short text only, anonymised. Do not attach private research materials, credentials,
session logs, or anything you do not have the right to share. Security issues: please use the
repository's private security advisory channel rather than a public issue.

Feedback may be a bug, an academic-quality objection, a refusal of the workflow, or a use we did not
anticipate. We record it as **C** (conflict), **E** (error), **U** (uncertainty) or **F** (feedback),
always with version/environment and reproduction state. A report is not automatically a defect, and
no response here is a promise of a fix within this round.

## Rights

The repository is MIT-licensed. Literature obtained through the tool remains under its own licence;
open access is **not** permission to redistribute. Review packs therefore come in two modes:
`portable` (only when the licence allows including the file) and `reference-only` (bibliography,
identifiers, hashes and access constraints, no payload).
