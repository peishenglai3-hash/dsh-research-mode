# Research State — candidate schema, **NOT FROZEN**

> Status: `research/state/0-candidate`. This document describes what the implementation does
> today. It is **not** a contract, and nothing may depend on it being stable. Field names,
> derivations and precedence may change in the next round; the schema label must change with
> them (`CONTEXT-W06.md` §7: no freezing this round).
>
> Implementation: `plugins/active/research-host/lib/state.js`.
> Tests: `plugins/active/research-host/test/state.test.mjs`, `state-cross-process.test.mjs`.
> Decisions this follows: W05-D0-03 §3 (candidate structure, no `phase`, derived `revision`,
> fork instead of auto-merge) and DEC-02 (the five capabilities are not a linear pipeline).

## 1. Where state lives

```
<workspace>/.research/projects/<projectId>/
  project.json                 # unchanged, owned by lib/store.js
  artifacts/<sha256>           # unchanged, immutable evidence
  reviews/                     # unchanged
  state/
    records/<stateId>.json     # append-only state records (this schema)
    drafts/<draftId>.json      # mutable scratch, evidenceLayer: false
```

* One record per file, written with the `createIfAbsent` guard. There is no index file and no
  mutable counter, so no read-modify-write race exists to lose.
* A record is never rewritten. Correcting a record means appending a new one.
* `.science` export does **not** include `state/` today (see the report, NOT INCLUDED).

## 2. Record fields

| field | type | meaning |
|---|---|---|
| `schema` | `"research/state/0-candidate"` | candidate label, checked on read |
| `stateId` | `s_` + 32 hex | identity, **derived** (§3); also the file name |
| `identity` | `"content"` \| `"idempotency-key"` | which derivation produced `stateId` |
| `contentHash` | 64 hex | sha256 of the semantic body, verified on every read |
| `projectId` | string | must be the project directory's own name |
| `kind` | `"state"` \| `"merge"` \| `"rollback"` | how the record came to exist |
| `parentStateIds` | `string[]` | 0, 1 or many; sorted and deduplicated |
| `createdAt` | ISO-8601 | stored for the reader; **never** used to order or select |
| `authoredBy` | string | REPORTED author, not verified |
| `idempotencyKey` | string \| null | caller's key, when one was supplied |
| `rollbackOf` | stateId \| null | the earlier state whose body this one restores |
| `inheritedFrom` | `{stateId, sections[]}` \| null | which sections a rollback copied |
| `questions` | item[] | `{id, text, status?}` (`status` is free text on purpose) |
| `constraints` | item[] | `{id, text, kind?, source?}` |
| `artifactRefs` | item[] | `{id, artifactId, kind?, note?}` — references only, never a copy |
| `unresolvedIssues` | item[] | `{id, text, raisedAt?, disposition?}` |
| `decisionRefs` | item[] | `{id, text, decidedBy?, decidedAt?}` |
| `notes` | string \| null | free text; **excluded** from identity |
| `mergeRequest` | `{resolutions[]}` \| null | the resolutions the caller asked for |
| `merge` | object \| null | derived conflict report (§5) |

Item arrays are normalized: every item needs a non-empty string `id`, ids must be unique
inside a section, and the array is sorted by id. Extra fields are preserved.

There is deliberately **no** `phase`, `step`, `stage`, `score`, `confidence` or `progress`
field. A stage enum would reimpose the linear pipeline at the data layer.

## 3. Identity derivation

```
semanticBody = {kind, parentStateIds, rollbackOf, questions, constraints, artifactRefs,
                unresolvedIssues, decisionRefs, mergeRequest}
contentHash  = sha256(stableJSON(semanticBody))

with a key:   stateId = "s_" + sha256("idem\0" + projectId + "\0" + key)[0..32]
without one:  stateId = "s_" + contentHash[0..32]
```

`createdAt`, `authoredBy` and `notes` are outside the body, so re-submitting the same intent
does not create a new identity.

Consequences, all intentional:

* Repeating the same request (same key) targets the same file. The second writer loses the
  create-if-absent guard, re-reads the winner, and returns `retry: true` with the fields that
  were **not** applied. A retry cannot become a fork.
* Two different bodies on the same parents produce two records with the same parent: a real
  fork, reported as one.
* The same body on different parents is a different state (parents are part of the body).

## 4. Frontier derivation

* `tips` = records that are a parent of nothing. Zero, one or several are all legal.
* `roots` = records with `parentStateIds: []`. Several roots are legal.
* `forks` = parents with more than one child. A fork is **open** unless every child's
  descendant tip sets intersect in exactly one shared tip — which is exactly what an explicit
  merge of all branches produces. `resolvedBy` names that merge, or is `null`.
* `openConflicts` = conflicts a live merge recorded as unresolved. Processing order is
  topological (parents before children), so a later live merge can close an earlier conflict;
  a merge on a dead branch contributes nothing.
* `ambiguous: true` whenever `tips.length > 1`. The payload says so and names both exits; it
  never selects a winner.

Ordering in the output is by id bytes, and the payload states that this is presentation, not
authority. No ranking, no "latest".

## 5. Merge semantics

* At least two parents, all of which must already exist.
* Non-conflicting items are unioned mechanically (`merge.autoFilled` counts them).
* A conflict is `changed` (same id, different content) or `removed` (present on one side only).
  A conflicted item enters the merged body only through an explicit resolution:
  `{id, disposition: "resolved", kept: <parentId>}` or `..., merged: {...}`.
* Anything else is **omitted** from the merged body and recorded in
  `merge.unresolvedConflicts` with `disposition: "undeclared"` or `"open"` — with both parents'
  values attached. `merge.result` is `partial` while anything is open, `complete` otherwise.
* `resolutions` may also close a conflict that an **earlier live merge** left open; that form
  must supply `merged` (no parent value is available).
* A resolution naming a conflict that does not exist is an error, not a silent no-op.

## 6. Rollback semantics

`rollbackOf: <stateId>` on an append means: new record, `kind: "rollback"`, parent = the
current tip (must be a tip — otherwise the caller has to say which branch they are on), body
inherited from `<stateId>` for every section the caller did not pass, `inheritedFrom` recording
which sections were copied. Nothing is deleted, moved or rewritten; the state that was rolled
back from stays readable and stays an ancestor.

## 7. Drafts

`state/drafts/<draftId>.json`, `{schema: research/state-draft/0-candidate, evidenceLayer:
false, mutable: true}`. Overwritten in place, never in the graph, never a tip, never exported
as evidence. `discard` removes a draft file and nothing else.

## 8. Read-time verification

Every read recomputes `contentHash` and, for content-addressed records, `stateId` from the
record's own fields. A mismatch is reported in `integrityProblems`; the record is **not**
repaired and **not** hidden. Unreadable or unknown-schema files are reported in
`integrityProblems`, non-record files in `strayRecords`, and a parent that is missing from the
directory in `danglingParents`.

## 9. Invariants that must not regress

| invariant | enforced by |
|---|---|
| the frontier never depends on a clock | `deriveGraph` has no time input; `state.test.mjs` "the live tip is the DAG leaf" |
| two tips are legal and visible | "a fork is two legal leaves" |
| a merge names its real parents and resolves nothing by itself | "a merge names its real parents…" |
| a retry is a retry, in one process and across processes | "the same request twice…", `state-cross-process.test.mjs` |
| a rollback appends and deletes nothing | "a rollback appends a record…" |
| drafts are outside the graph | "drafts are mutable…" |
| tampering is reported, not repaired | "a tampered record is reported…" |
| multi-parent writes must use the merge tool | "multi-parent input… is refused" |
