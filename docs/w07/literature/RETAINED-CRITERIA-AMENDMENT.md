# W07 retained criteria — amendment (appended after the run)

This file is an **append**, not an edit. `docs/w07/literature/RETAINED-CRITERIA.md` was committed
as `71bea83` **before** the retained set was first run, and it is not modified. Two of its lines
turned out to be defective. The defects are recorded here with the observed numbers, and the
original lines stay exactly as they were so that a reader can see what was promised before the
result was known.

The rule this follows: a threshold may be *added*, *clarified* or *retired in a new version* —
never quietly moved after seeing the result. Any later run is judged under both versions until
the owner of the criteria decides which one governs.

Date: 2026-11-30. Author of the run, the criteria and this amendment: `lit3` (W07 D2 lane).
Artifacts referenced below are in `_audit/w07/lit/`.

---

## Amendment 1 — S2's pass line is arithmetically unreachable (denominator defect)

### What the frozen text said

> **S2 — Top-K topical fit.** For each search task with a mechanical predicate, the declared
> predicate must hold in the returned top 3. Pass line: **≥ 14 of 17** tasks.

### What is wrong with it

S2's predicate applies only to tasks that *have* a mechanical predicate. The manifest has 17
tasks, of which 4 are lookups (`id-r13`, `id-r14`, `id-r15`, `net-r16`) that are judged by S8,
not S2. The scoreable set is therefore **13**, not 17:

| | count |
|---|---|
| tasks in the frozen manifest | 17 |
| lookup tasks (judged by S8) | 4 |
| **tasks that enter S2's predicate** | **13** |
| frozen pass line | 14 |

14 > 13, so the line as written **cannot be met by any outcome**, including 13/13. A threshold
that no result can satisfy is a defect in the threshold, not evidence about the software.

### Observed

Both runs are kept, and both were judged under the same frozen text:

| run | artifact | scoreable | passed | failing tasks |
|---|---|---|---|---|
| run 1 (`retained-results.json` → `run1-retained-results.json`) | `run1-retained-verdict.json` | 13 | 11 | cn-r04, cn-r05 |
| run 2 (`retained-results.json`) | `retained-verdict.json` | 13 | 11 | cn-r04, cn-r05 |

`retained-verdict.json` carries `"denominatorDefect": true` on S2 and records both readings.

### Verdict, stated both ways

- **Under the frozen literal wording (≥ 14 of 17): FAIL.** Not "fail because the software fell
  short" — fail because the line is unreachable. The distinction is in the object: `pass: false`
  with `denominatorDefect: true`.
- **Under the reachable denominator at the same proportion (⌈13 × 14/17⌉ = 11 of 13): PASS.**
  11/13 = 84.6%, against a frozen intent of 82.4%.

Neither reading is presented as *the* answer, because choosing one would hide the other. What
the evidence supports is exactly this: **the software met the criteria's evident intent
(11/13 ≈ 82%), and the criteria's own wording could not be evaluated at all.**

### What a future freeze must do

Write the denominator as "of the N tasks that enter this predicate", and list which tasks enter
which predicate. A pass line expressed against the total task count silently assumes every task
is scoreable by every predicate, and it is not.

---

## Amendment 2 — S8's network expectation is environment-dependent (`net-r16`)

### What the frozen text said

> **S8** — unresolvable host → `FAILED` / `download_dns`.

### What is wrong with it

Two defects, one of them mine and one of them environmental.

1. **Wrong branch (my design error).** `net-r16` was written with `"url"`, which exercises the
   *landing page* branch. That branch reports `landing_unavailable`. `download_dns` is a reason
   produced by the *download* branch, which requires `pdfUrl`.
2. **The expected reason does not occur on this network (environmental).** Probing both branches
   directly against `https://no-such-host-w07.invalid/paper.pdf`:

   ```
   fetch --pdf-url …   → status: FAILED | reason: download_network
                         detail: …network: Client network socket disconnected before secure TLS
                                 connection was established
   fetch --url …       → status: FAILED | reason: landing_unavailable
   ```

   No branch returns `ENOTFOUND` here: the name resolution failure surfaces as a TLS-layer
   disconnect. This is not a code property — the **unmodified W06 code** run today gives
   `neg-4 → FAILED/download_network` as well (see `8.1` of the report).

### Observed

```
net-r16  FAIL  expected download_dns, observed landing_unavailable
```

Both defects are real and neither is repaired here: the task stays in the frozen set as written,
because replacing a task after seeing its result is the exact manoeuvre this discipline forbids.

### Verdict, stated both ways

- **As written: FAIL.** The observed reason differs from the expected reason.
- **What it actually demonstrates:** `FAILED` was reported, with a concrete transport reason, and
  nothing was claimed to have been retrieved. On the property S8 exists to test — *a failure is
  reported as a specific failure and not as a success* — the run is consistent; on the literal
  string match it is not.

The expected value `download_dns` is recorded as **NOT VERIFIED on this network**, not as a code
failure.

---

## What this amendment does not do

- It does not change any threshold in the frozen file.
- It does not re-judge either run under a new threshold. Both verdict files stand as produced.
- It does not add, remove or replace a retained task. `net-r16` remains the wrong branch.
- It does not touch S1, S3, S4, S5, S6, S7. Those seven were evaluable and were evaluated.

## Change log

| date | entry |
|---|---|
| 2026-11-30 | initial amendment, appended after run 2; written at the integration lead's instruction, with the frozen file untouched |
