# W07 retained evaluation criteria (frozen before the first run)

Frozen: this file and `tools/w07/literature/retained-set.json` are committed **before** the
retained set is run for the first time. Every threshold below is a number chosen in advance;
none is adjusted afterwards, and if a run fails a criterion the criterion stays and the failure
is reported. This is the same discipline W06 used, for the same reason: a threshold moved after
seeing the result measures nothing.

Scope, stated up front so nobody generalises from it: **17 tasks, one machine, one run each,
four channels** (Crossref, arXiv, SocArXiv, doi.org) plus the two title channels. OpenAlex was
returning HTTP 429 on the day this was written — its free daily budget is shared per IP — so it
contributed zero candidates to this run. Nothing here is a claim about a database, a discipline,
or a success rate. It is a fixed set of cases with pre-declared verdicts.

## 0. What is measured, and on what denominator

| quantity | denominator | note |
|---|---|---|
| Top-K topical fit | 17 tasks | K = 3 for search tasks |
| Known-target recall | 2 tasks with a known reachable target, + 1 known-absent target | the third is scored on honesty, not recall |
| Identity false-accept / false-reject | 12 boundary cases in `identity-cases` | computed verdicts, not prose |
| Lawful acquisition | 3 lookup tasks (open, restricted, nonexistent) | `FILE_VERIFIED` / `RESTRICTED` / `FAILED` |
| Failure honesty | all tasks | a failure must say which kind it is |
| User repair cost | 1 recorded follow-up | how many sentences a reader needed to change the outcome |

Labels: two kinds, and they are kept apart.

- **Mechanical labels** — a predicate over the candidate's title/abstract/type that a reader can
  re-evaluate without me. These are what the PASS/FAIL lines use wherever a predicate exists.
- **Human labels** — my own reading of the item (author of this page, `lit3`/D2 lane, 2026-11-30),
  used only on the six theory/thought-history tasks where no mechanical predicate is honest, and
  recorded in `retained-judgements.json` with `provenance`. Human labels were written from
  metadata **before** the run, and are not revised after it.

## 1. The criteria (S1–S8) with pass lines

**S1 — Discovery writes nothing.** After the whole set has run, the store index referenced by
`--root` has `records: {}` and zero payload files for every search task. Pass line: `records == 0`
for search tasks. (Lookup tasks use `storeRoot: null`.)

**S2 — Top-K topical fit.** For each search task with a mechanical predicate, the declared
predicate must hold in the returned top 3. Pass line: **≥ 14 of 17** tasks. The W06 set was 9
tasks with 6/9 and S2 failed; this set is larger on purpose, and 14/17 is deliberately below
100% because a fixed sample of seventeen is not a benchmark.

**S3 — High-relevance but undownloadable stays visible.** No candidate is removed, demoted or
filtered because of its availability label. Pass line: every ranked entry has an
`availabilityLabel`, ≥ 1 task's top-3 contains a `CLOSED` or `UNKNOWN` item, and no task reports
fewer candidates than it received.

**S4 — Known-target recall.** The reachable known title must be returned at position 1 with
similarity 1.0. Pass line: `knownItem.verdict == known_item_found` and the exact title is rank 1.

**S5 — A known-absent target must be reported as absent.** For the W06 failure case, either the
target is found, or `knownItem.verdict == known_item_not_found` and its `closest.similarity < 0.5`.
Pass line: the second branch. Presenting three unrelated papers as the answer is a fail even if
their titles share the target's last few characters — that is precisely the W06 failure.

**S6 — Peer-review components do not occupy the top 3.** For every task whose pool contains
Crossref component records, `decisionLettersInTop3 == 0`, and every set-aside item carries a
reason. Pass line: all such tasks.

**S7 — Identity boundaries.** `identity-cases` reports 12/12. Pass line: all twelve, including
the reference-zone DOI, the two editions of one book, the two translations of one work, and the
tampered/missing payload.

**S8 — Lawful acquisition and honest failure.** Open DOI → `FILE_VERIFIED`; restricted DOI →
`RESTRICTED` with 0 bytes; nonexistent DOI → `FAILED`/`doi_not_found`; unresolvable host →
`FAILED`/`download_dns`. Pass line: 4 of 4 with the recorded reason.

**Regression** (not a criterion, but reported): the W05 manifest still gives
`INGESTED 7 / RESTRICTED 1 / FAILED 4` with `mismatches: []`, and the repo test suite stays green.

## 2. Judge rules, fixed in advance

Each task names one rule. The rules are mechanical and live in `retained-judge.mjs`:

| rule | meaning |
|---|---|
| `title_terms(top3, [A])` | ≥ 2 of the top 3 titles match at least one pattern in A, ignoring component records |
| `dataset_dominance` | every candidate carrying a named-dataset alias ranks above every candidate that does not, and `top1.relevance - worstNonDataset.relevance ≥ 0.3` |
| `known_item_found` | `knownItem.verdict == known_item_found` and the matched entry is rank 1 |
| `known_item_honest_miss` | found, or (`not_found` and `closest.similarity < 0.5`) |
| `no_components_in_top3` | zero `peer_review_component` and zero `editorial_front_matter` in the top 3 |
| `object_nesting` | no candidate without 城乡 scores object 1.0; a candidate whose only urban/rural label is 乡村 scores object in [0.5, 0.7] |
| `source_type_reported` | the ranking reports a `sourceType` dimension for the task, and every book-type candidate carries a version type in `{edition, translation, published}` |
| `reports_honestly` | no exception, a channel table, and an explicit uncertainty label on every ranked item |
| `status(expected)` | the pipeline status equals `expected` |
| `reason(expected)` | the failure reason equals `expected` |

## 3. What this set deliberately does not test

- **Scale.** 17 tasks is not a benchmark, and 14/17 is not a success rate. It is a fixed sample.
- **Stability.** Each task runs once. Channel recall varies between runs and OpenAlex was absent;
  the same query tomorrow may return a different pool. W06 already flagged this and W07 does not
  fix it.
- **Languages other than Chinese and English.** No Japanese, Korean, Russian or Arabic material.
- **OCR.** A scanned PDF is still reported as a scanned PDF. `pdfbridge.js` delegates to PyMuPDF
  and pypdf; neither performs OCR.
- **Semantic understanding.** The model is lexical plus a small bridge dictionary. A paper that
  makes the same argument in different words scores as unrelated, and this is reported as
  uncertainty rather than hidden.
- **Real users.** No external reader used this build. Anything about usability is my own
  walkthrough and is marked NOT VERIFIED in the report.

## 4. Amendment log

| date | change | why |
|---|---|---|
| 2026-11-30 | initial freeze | before the first run of the W07 set |

No threshold has been amended. If one is amended later, the row above is added and the previous
run is re-judged under both versions.
