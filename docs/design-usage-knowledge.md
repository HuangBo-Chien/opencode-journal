# Usage tracking and knowledge layer, 2026-10-17

Status: usage tracking, rating, stats and explicit `journal_distill` are
implemented. Extends `docs/design.md`
(2026-09-28 baseline). The original direction (decisions 1–4) and the
follow-up policy decisions (5–11) are all owner-approved on 2026-10-17,
amended the same day after a failure-mode review (event ordering,
incomplete-scan status semantics, switch/data separation, partial rating
success).

Revised 2026-12-30: owner-declared knowledge and mixed default retrieval
(plan `.opencode/plans/knowledge-owner-declared.md`, `PLAN_REVIEW: PASS` on
review 2, then explicit owner approval). Knowledge records gain a `kind`
provenance (`owner-declared` | `distilled`), and a search that omits `layer`
now mixes entries with `owner-declared` knowledge in one ranked page while
`knowledgeLayer` is enabled. The revision supersedes only the "never mixed"
wording (decision 9's `includeSuperseded` scope, the `journal_search` tool
contract and invariant 2); everything else keeps the 2026-10-17 contract.
The full amended contract is the dated section
"Amendment 2026-12-30" below; the affected base passages carry a pointer to
it. This record states the contract only: it claims no test result,
verification outcome or acceptance verdict, which belong to the plan's own
steps.

## Motivation

Entries are immutable history: facts that recur across entries are never
consolidated into reusable knowledge. Two missing pieces:

1. Observational signals — which entries repeatedly appear in search results
   and which receive explicit usefulness ratings — to drive a future,
   explicit distillation step. Search exposure alone is not proof of usefulness.
2. A container for distilled knowledge that is stored, searched, and governed
   separately from raw history.

## Resolved decisions

1. **Rating scale: integer 1–5.** 1–10 was considered; 1–5 keeps noise low.
   Widening later is a validation-bound change, so it is fixed now.
2. **Knowledge writes get their own `distillerAgents` option** (default
   `['lead']`). Entry writers (`writerAgents`) and knowledge writers produce
   different content shapes and evolve independently.
3. **`journal_stats` is a standalone tool**, not folded into `journal_status`.
4. **No author/self-hit exclusion at record or aggregation time.** Same-session
   repeat hits are signal, not inflation: after context compaction a session
   may re-search and recover what it lost, which is exactly the usefulness the
   stats exist to capture. Raw events are kept whole; any filtering policy
   belongs to the distiller, not the recorder.
5. **Rating aggregation.** Opinion identity is `(sid, agent)`; the latest
   rating per identity supersedes earlier ones as an opinion update rather
   than a new data point. Precedence is the append order in the usage log
   (file generation, then line position) — a stable total order that
   tolerates clock skew and same-`ts` writes; `ts` is display metadata,
   never a tie-breaker. `count` is the number of contributing opinions and
   `avg` is computed over those. `ratings.last` carries the latest rating
   metadata `{score, agent, ts}`. No ratings yields `{count: 0, avg: null,
   last: null}`. A rating without a host session id stands as its own
   opinion. Raw events are retained regardless.
6. **Stats selection.** `top` defaults to 20. Ordering: `distinctSessions`
   desc, `hits` desc, `lastSeenAt` desc, then `layer` and `id` ascending —
   entries and knowledge can share an id, so `layer` must precede `id`.
   `lastSeenAt` is the `ts` of this record's last usage event of any kind
   (hit or rate) in append order within replay coverage, not the maximum
   timestamp across events. It may move backwards when the host clock does;
   this is expected and does not change event precedence. High exposure
   remains a promotion-candidate signal, not a quality verdict.
7. **Replay budget.** Bounded replay: read the current `usage.jsonl`
   first, then rotated logs from newest to oldest; within each file,
   process events from the newest complete line backwards. Cap at 20,000
   events or 4 MB of data actually inspected — corrupt or partial lines
   count against the budget so damaged data cannot bypass the limit.
   Report `{replayed, truncated, filesConsidered}`. `journal_stats` and
   `journal_status` share this coverage contract; a bounded subset is
   never presented as a lifetime total. This matches the existing
   bounded-scan philosophy.
8. **Feature switches.** `usageTracking=false` disables automatic hit
   recording and omits `journal_rate` and `journal_stats`;
   `knowledgeLayer=false` omits `journal_distill` and every `layer`
   argument. Disabled means the tools are not registered — the same
   precedent as `enabled=false` returning `{}` — never error-returning
   tools. Existing on-disk data is untouched. The NOTE is composed from
   the enabled feature set, so guidance never references unavailable
   tools, and remains constant for a given configuration. Disabling
   removes interfaces and their costs together, never data: with
   `usageTracking=false`, `journal_status` reports the tracker as disabled
   and does not replay usage logs; with `knowledgeLayer=false`,
   `journal_stats` returns entries-layer groups only and `journal_status`
   skips the knowledge scan. Existing files are preserved and become
   usable again on re-enable.
9. **Replacement policy.** Concurrent branches are allowed: if B1 and B2
   both supersede A, both remain active and A remains superseded; banning
   forks would require global locking, contrary to the append-only model.
   `includeSuperseded` (default false) is valid only with an explicit
   `layer=knowledge`; passing it with `layer=entries` or with the layer
   omitted fails with `INVALID_LAYER_OPTION` (amended 2026-12-30, see
   "Amendment 2026-12-30"). Replacement state is derived at query time from
   the knowledge scan — no persistent index. Derivation is complete only
   when the scan neither truncates nor skips corrupt records; either can
   hide a replacement. When incomplete, results are still returned, but
   every knowledge hit carries `activeStatus: 'unknown'` rather than
   `'active'`, the response carries `supersessionComplete: false`, and
   nothing is claimed as confirmed active. A candidate may be returned
   from an incomplete scan; it must not be presented as confirmed. With
   `includeSuperseded=false`, records known to be superseded from observed
   replacement relationships are still excluded, even when the scan is
   incomplete. Remaining returned candidates carry the unknown status.
    Amended 2026-12-30: these rules apply to every search that scans
    knowledge — explicit `layer=knowledge` and the omitted-layer default
    alike, while `knowledgeLayer` is enabled. In the mixed default search
    only knowledge hits carry `activeStatus`, `supersessionComplete` is
    present even on an empty page, and only the knowledge scan's truncation
    or corruption makes statuses `unknown`; an entries-only truncation never
    does. Knowledge supersession never hides, demotes or filters a raw entry.
10. **Validation bounds and errors.** `sources` max 32 (the existing
    bounded-list convention); `supersedes` max 8. New safe error
    `INVALID_SUPERSEDES` for unresolvable replacement targets. Rating a
    missing or corrupt target fails explicitly with the existing
    `JOURNAL_NOT_FOUND` / `CORRUPT_ENTRY` codes: an explicit rating is an
    intentional act. Automatic hit-recording failure stays non-fatal to
    search, is counted in memory, and is reported by `journal_status` so
    degradation is observable. Amended 2026-12-30: `kind` accepts exactly
    `distilled` or `owner-declared`; an omitted input defaults to
    `distilled`, while any other value (including `null`) is the safe error
    `INVALID_KIND` and publishes nothing. An invalid stored `kind` is
    `CORRUPT_ENTRY` (counted and skipped by scans, failing reference
    resolution). A search given `layer: null` is `INVALID_LAYER`, never a
    silent broadening to both layers.
11. **`journal_rate` response.** Success is defined by the event append
    alone. A successful rating returns `{recorded: true}` plus the
    record's current aggregated summary with its replay coverage; the
    confirmation means the event was recorded, not that the summary will
    keep showing this score (a later same-identity update supersedes it).
    If the append succeeds but summary computation fails, return
    `{recorded: true, summary: null, summaryUnavailable: true}` rather
    than failing the call — a failed response would invite retries and
    duplicate events.

## Non-goals (this change)

- No automatic distillation pipeline. Distillation stays explicit and
  offline; this change provides only the data (stats) and the container
  (knowledge layer).
- No ranking changes of any kind. Usage statistics never enter search
  ranking; search stays a pure function of query and content.
- No changes to the existing entry format, storage layout, or tool contracts
  beyond the additions listed here.

## Data model

### Usage events — `projects/<key>/usage.jsonl`

Append-only JSONL, one event per line. Stats are best-effort observational
data: limited event loss is acceptable and summaries can be replayed from
retained events. Unlike vector sidecars, lost events cannot be reconstructed
from entry content.

```jsonl
{"t":"hit","id":"<64hex>","layer":"entries","q":true,"sid":"<sessionID>","ts":"<ISO8601>"}
{"t":"rate","id":"<64hex>","layer":"entries","score":5,"agent":"general","sid":"...","ts":"..."}
```

- `hit`: recorded when a query-driven search returns an entry; only the
  returned page (≤ 50 hits) is recorded. Metadata-only scans (no query) do
  not record hits. This measures search exposure/retrieval, not whether the
  agent read, used, or agreed with the content. No read tracking is added.
- `rate`: explicit agent rating, `score` integer 1–5. No free-text fields —
  nothing to redact.
- Aggregation identity is `(projectKey, layer, id)`, not `id` alone. Events
  belong to the target record's project; cross-project search results must
  not be attributed to the caller's current project.
- `hits` counts all hit events within replay coverage, including repeats
  in one session.
  `distinctSessions` counts distinct valid host session ids among hit events;
  only this metric deduplicates by `sid`. Missing session ids do not create a
  synthetic shared session or reduce the raw hit count.
- Session and agent metadata come from host context, not tool arguments.
- Rotation at 1 MB → `usage.<n>.jsonl`. Corrupt lines are skipped on read,
  never fatal. Rotation must account for concurrent appends/rotations from
  multiple processes and must not overwrite previously rotated logs.
- Rotation bounds individual file size, not total storage or replay cost.
  `top` bounds output only. Replay is bounded per decision 7: newest-first
  across rotated logs, 20,000 events / 4 MB, with explicit coverage
  reporting.

### Knowledge layer — `projects/<key>/knowledge/<id>.md`

Same frontmatter + body format as entries, with additional metadata:

```json
{ "version": 1, "id": "...", "projectKey": "...", "createdAt": "...",
  "title": "...", "tags": [], "files": [],
  "kind": "distilled",
  "sources": ["<entryId>", "..."],
  "supersedes": ["<knowledgeId>"],
  "contentDigest": "..." }
```

- `kind` (added 2026-12-30) is provenance: `distilled` (an agent's
  inference from history) or `owner-declared` (a user statement recorded
  with consent). It is descriptive metadata like `tags`, never authority: it
  grants no role, permission or exemption and is not an executable
  instruction. The record `version` stays **1** — a bump would make older
  readers reject every record. New records always persist the normalized
  `kind`; a record on disk without the key is read as `distilled` and is
  never rewritten; any other stored value is `CORRUPT_ENTRY`. Input accepts
  only the exact enum (omitted = `distilled`); `kind` is never inferred from
  tags and raw entries never carry it.
- `sources` is required, non-empty, and bounded. Each id must resolve to a
  valid, readable raw entry in the same project, not merely an existing path
  or another knowledge record — enforced referential chain back to raw
  history. Maximum counts (decision 10): `sources` 32, `supersedes` 8. For
  `owner-declared` knowledge the cited source is the entry that quotes the
  user verbatim.
- `supersedes` builds replacement chains. Superseded knowledge is excluded
  from search by default. This is a filter, not a ranking input. Targets must
  resolve to valid knowledge records in the same project. Superseded records
  remain immutable and directly readable for audit and source inspection.
- Vector sidecars live under `knowledge-index/`, a separate namespace from
  the entries' `index/` (both use 64-hex ids and would collide).
- Knowledge idempotency checks and `contentDigest` include `sources`,
  `supersedes` and `kind` alongside content and provenance (one canonical
  ordered payload: title, body, tags, files, kind, sources, supersedes,
  projectKey, sessionId, agent). Reusing an idempotency key with changed
  references — or with only `kind` changed — is an `IDEMPOTENCY_CONFLICT`,
  even if title/body are unchanged. Reference arrays are set-like: validate,
  deduplicate, and sort them before digest calculation and retry comparison.
  A collision reconstructs the payload from the stored record's actual
  normalized fields, never from the stored digest.

### Supersession and bounded search

Replacement state must be resolved independently of query filters and the
bounded candidate scan. If B supersedes A, excluding B through tags, dates,
pagination, or scan truncation must not cause A to appear as active knowledge.
Replacement chains must likewise keep older records superseded after their
replacement is itself superseded.

Replacement state is derived at query time from the bounded knowledge scan;
no persistent index is built or recovered. Derivation is incomplete when
the scan truncates or skips corrupt records — either can hide a
replacement. Incomplete derivation never blocks results: hits are returned
with `activeStatus: 'unknown'` and `supersessionComplete: false`, and the
response never claims the returned records are confirmed active.
An incomplete scan does not undo observed replacement relationships: with
`includeSuperseded=false`, known superseded records are filtered out before
pagination. For example, if B supersedes A and both are scanned, an unrelated
corrupt record must not bring A back into the default results. Remaining
candidates are returned with unknown status; with `includeSuperseded=true`,
known superseded records may also be returned, still marked unknown under
the incomplete-scan status policy.
Concurrent branches and historical access are settled in decision 9.

Amended 2026-12-30 — mixed default retrieval. A search that omits `layer`
(while `knowledgeLayer` is enabled) scans entries and then knowledge once
each under the identical scope and the existing independent per-scan caps
(2,000 items, 8 MiB, 100-project catalog), and admits every entry plus only
`owner-declared` knowledge that is not observed as superseded. It is one
ranked page: existing metadata/date filters, lexical scoring and a single
hybrid queue with one global 64-candidate budget and all-lexical fallback,
no kind or layer weighting, no quotas and no id deduplication. Replacement
state is derived from **all** scanned knowledge — both kinds, before any
kind, filter or pagination step — so a `distilled` replacement that can
never appear in default search still retires the `owner-declared` record it
supersedes. The two scans are not an atomic snapshot and can double the
bounded work. Coverage is reported per layer: the top-level `scan` counters
are the sums, `scan.truncated` is the OR, and `scan.byLayer` carries each
scan's own `{ inspected, bytes, corrupt, truncated }`. Only knowledge-scan
truncation or corruption makes every returned knowledge status `unknown`
(`supersessionComplete: false`); an entries-only truncation does not.
Discovery means eligibility, not guaranteed placement or automatic recall.
Explicit `layer=entries` and `layer=knowledge` searches keep the original
single-scan shape, isolation and 2,000 offset bound; the mixed page accepts
offsets through 4,000 so every emitted `nextOffset` is reachable.

## Tool contracts

- `journal_rate { id, score: 1|2|3|4|5, projectKey?, layer? }` — any agent may
  rate (reader signal, not write authority). `layer` is `entries` or
  `knowledge`, defaulting to `entries`. Records host agent and session id.
  Missing or corrupt targets fail explicitly with `JOURNAL_NOT_FOUND` /
  `CORRUPT_ENTRY`. Success is defined by the event append: a successful
  call returns `{recorded: true}` plus the record's current aggregated
  summary with replay coverage, or `{recorded: true, summary: null,
  summaryUnavailable: true}` when the append succeeds but summary
  computation fails (decision 11).
- `journal_read { id, projectKey?, layer? }` — `layer` defaults to `entries`;
  `knowledge` reads the knowledge namespace (both kinds), including
  superseded records, and a knowledge read returns `kind` alongside the
  record. A knowledge search hit must be readable without guessing its
  namespace: pass the hit's `layer`.
- `journal_distill { title, body, tags?, files?, sources: [id...],
  supersedes?, kind?, idempotencyKey? }` — `distillerAgents` only, unchanged
  by the 2026-12-30 amendment. Fails with `INVALID_SOURCES` if sources are
  empty or any source id fails to resolve to a valid raw entry in the
  current project, and with `INVALID_KIND` for a `kind` outside the enum.
  Reference validation completes before publishing knowledge or changing
  replacement state. `kind` (optional, default `distilled`) is part of the
  digest and retry comparison, so changing only `kind` under a reused
  idempotency key is `IDEMPOTENCY_CONFLICT`. Exact description (pinned):
  "Create a durable knowledge record for the current project. Only agents in
  distillerAgents may use this tool. Set kind to distilled (default) for an
  inference from history or owner-declared for a user statement recorded
  with consent. Kind describes provenance, not authority. Every source must
  resolve to a raw entry in this project; for owner-declared knowledge, cite
  the entry quoting the user verbatim. Every supersedes target must resolve
  to knowledge in this project. Superseded records remain readable. Reuse
  idempotencyKey for an exact retry in the same session."
- `journal_search { ..., layer: 'entries' | 'knowledge',
  includeSuperseded?, offset? }` — amended 2026-12-30: an omitted `layer`
  (while `knowledgeLayer` is enabled) mixes entries with `owner-declared`
  knowledge in one ranked page; `layer=entries` and `layer=knowledge` stay
  isolated from each other (explicit `knowledge` covers both kinds and is
  the only way to surface `distilled` records). `layer: null` is
  `INVALID_LAYER`. Each hit includes `layer` alongside `projectKey` and
  `id` for subsequent read/rate calls, and only knowledge hits carry `kind`
  and `activeStatus: 'active' | 'superseded' | 'unknown'` — `'superseded'`
  appears only under `includeSuperseded`, and `'unknown'` whenever
  supersession derivation is incomplete (decision 9). `includeSuperseded`
  (default false) is valid only with explicit `layer=knowledge`; elsewhere —
  `entries` or omitted — it fails with `INVALID_LAYER_OPTION`. The response
  carries `supersessionComplete` whenever knowledge was scanned (default and
  explicit `knowledge`, even on an empty page) and never for an entries-only
  scan. `offset` is capped at 4,000 for mixed scans and 2,000 otherwise
  (including the disabled schema).
- `journal_stats { projectKey?, top?: 1..50 }` — aggregation for the
  distiller, grouped by `(projectKey, layer, id)`. Each item includes that
  identity and `{ hits, distinctSessions, ratings: { count, avg, last },
  lastSeenAt }`. Rating aggregation, ordering, and replay coverage follow
  decisions 5–7: `top` defaults to 20; ordering is `distinctSessions`
  desc, `hits` desc, `lastSeenAt` desc, then `layer` and `id` ascending;
  replay is bounded with
  explicit coverage.
- `journal_status` additionally reports `usageEvents`,
  `knowledgeWithinScan`, and the in-memory automatic hit-recording failure
  counter (decision 10). Counts must state their scan/replay coverage rather
  than imply an exact lifetime total when inspection is bounded. A disabled
  feature is reported as disabled without scanning or replaying its data
  (decision 8).

New error codes join the safe list: `INVALID_SOURCES`,
`INVALID_SUPERSEDES`, `INVALID_LAYER_OPTION`, `JOURNAL_DISTILL_ROLE_DENIED`;
the 2026-12-30 amendment adds `INVALID_KIND` (already covered by the
`INVALID_*` safe-error pattern) and makes `layer: null` an `INVALID_LAYER`.

## System note addition

The NOTE is constant for a given configuration, independent of journal data.
`usageTracking` adds one sentence: after an entry informs work, rate it via
`journal_rate`; ratings never affect ranking. Amended 2026-12-30:
`knowledgeLayer` independently adds **seven** sentences — four literal
fragments, in this order and joined with one ASCII space (not
newline-separated in the output):

```text
Distilled knowledge (kind=distilled) is derived and lossy — verify critical decisions against its sources. An owner-declared record (kind=owner-declared) identifies the user’s own statement — check the quoted source entry, not just the label.
Before recording a rule or know-how the user mentions in passing, ask “要把這個記下來嗎？” and wait for consent. If the user explicitly asks you to remember this in the same turn, do not ask again.
In the consent turn, the authorized lead must first use journal_write to quote the user verbatim, tagging the entry owner-declared plus rule or know-how. Then use journal_distill with kind=owner-declared, the same tags, only that entry ID in sources, and any knowledge IDs it replaces in supersedes.
Only agents in distillerAgents may use journal_distill; on JOURNAL_DISTILL_ROLE_DENIED, pass findings to the lead or an authorized distiller instead of retrying.
```

Join order: `NOTE_BODY` → the unchanged rating sentence if `usageTracking` →
the four fragments above if `knowledgeLayer` → the unchanged annotation
sentence if `annotations`; disabled fragments are dropped and the rest are
joined with one ASCII space, with no extra whitespace and no content, role or
session interpolation. The literal `layer=knowledge` hint no longer lives in
the NOTE; the `journal_search` description and `README.md` carry it instead.
With `knowledgeLayer=false` the entire block is omitted together with
`journal_distill` and its `kind` argument; the separate `journal_annotate`
`kind` vocabulary (`marker` | `link`) is unrelated and unchanged. The
consent workflow is agent guidance: the host cannot verify that a user
consented, and the label is an agent's claim, not a host-issued stamp.

## Implementation notes

- `store.mjs`: `appendUsage` (append-mode write, existing symlink guards),
  `readUsage` (tolerant line parse), `usageSummary` (raw hit count plus
  distinct-session count, rotation aware). Knowledge read/write/scan reuse
  entry logic with a different directory plus `sources`/`supersedes`
  validation. Existing entry digest/retry logic does not include these new
  reference fields and must be extended for knowledge writes. Amended
  2026-12-30: `knowledgeContent` validates `kind` (exact enum, omitted =
  `distilled`), `readRecord` defaults only a missing stored `kind` to
  `distilled` while spreading other unknown frontmatter through, and `distill`
  hashes one canonical ordered payload including `kind` and reconstructs a
  colliding retry from the normalized fields on disk, not the stored digest.
  The scan shape is unchanged (a record with an invalid stored `kind` counts
  as corrupt).
- `search.mjs`: `layer` routes the scan target. Hit recording happens after
  ranking and pagination; failures are swallowed — statistics must never
  fail a search. Knowledge semantic search shares the pipeline with
  sidecars in `knowledge-index/`. Recording uses each result's project and
  layer. Supersession is resolved independently of candidate filtering;
  truncation or corrupt skips downgrade hit status to `unknown`. Amended
  2026-12-30: an omitted layer with knowledge enabled scans entries then
  knowledge once each under the identical scope, derives supersession from
  all scanned knowledge before kind/filter/pagination, ranks the union once
  (candidates carry their trusted scan-origin layer; sidecars use that
  layer), slices once, appends hits with `hit.layer` after the page-wide
  annotation and rating joins, and accepts offsets through 4,000. A fatal
  scan error propagates rather than implying emptiness.
- `index.mjs`: the `options()` allowlist includes `usageTracking` and
  `knowledgeLayer` (both default `true`) and `distillerAgents` (default
  `['lead']`, same shape/validation as `writerAgents`). `journal_search`
  forwards host context to `search.search(args, ctx)`, which passes it to
  `store.appendUsage` for hits. The store records `sessionID` as `sid` and
  `agent` as `agent` when the respective values are strings.
  Disabled features omit their tools and NOTE sentences rather than
  registering error-returning tools (decision 8). Amended 2026-12-30: the
  distill schema gains the optional `kind` enum
  (`['distilled', 'owner-declared']`), the search offset schema maximum is
  4,000 with knowledge enabled (runtime stays 2,000 for single-layer
  searches) and 2,000 in the disabled schema, and the descriptions explain
  default versus explicit search and passing the hit `layer` to read/rate.
  No new tool, option or adapter change; V1 and V2 share one NOTE.

## Suggested delivery sequence

1. **Usage tracking, rating, and stats.** Signal semantics, host context
   propagation, cross-project attribution, and replay limits are settled
   (decisions 5–7, 10, 11); implement them with layer-aware identity from
   the start, including concurrent log rotation safety.
2. **Knowledge storage and retrieval.** Deliver distill together with
   layer-aware read/search/rate, source validation, reference-aware
   idempotency, and correct replacement-state handling. Do not expose
   searchable knowledge without a corresponding full-record read path.

Automatic distillation remains future work after both increments.

## Amendment 2026-12-30: owner-declared knowledge and mixed default retrieval

Status: owner decisions of 2026-12-30, planned in
`.opencode/plans/knowledge-owner-declared.md` (`PLAN_REVIEW: PASS` on review
2, then explicit owner approval to implement). The three items the plan held
for owner approval were approved on 2026-12-30: the same-turn "remember
this" exception (no second ask), raising the search offset schema maximum to
4,000 when knowledge is enabled (runtime stays 2,000 for single-layer
searches and in the disabled schema), and rejecting `layer: null` with
`INVALID_LAYER` instead of treating it as omitted. The same-turn "remember
this" exception originated as an explicit orchestrator assumption, not a
separate owner decision, and was subsequently approved as part of the
implementation plan.

### Scope of the supersession

Superseded, explicitly and only: the "never mixed" wording — decision 9's
`includeSuperseded` scope, the `journal_search` contract ("the two layers
are never mixed in one result set") and invariant 2 ("knowledge never
appears in default search"). The passages above carry the amended text.

**New rule.** An omitted `layer`, while `knowledgeLayer` is enabled, mixes
entries with `owner-declared` knowledge in one ranked page. Explicit
`layer=entries` and `layer=knowledge` stay isolated from each other
(explicit `knowledge` covers both kinds and is the only way to surface
`distilled` records). `includeSuperseded` remains explicit-knowledge-only —
even `false` elsewhere is `INVALID_LAYER_OPTION`, so an obsolete rule cannot
resurface by accident.

Kept unchanged: reference integrity (decisions 4 and 10; invariants 4–5),
ranking purity (invariant 1), namespace isolation (invariant 9), replacement
correctness and the unknown-status policy (decision 9; invariant 11), usage
and rating rules (decisions 5–7, 10–11), disabled-feature behavior
(decision 8) and the separate `journal_annotate` vocabulary. With
`knowledgeLayer=false` nothing changes: the default search scans entries
only, `journal_distill`, every `layer`/`includeSuperseded` argument and the
knowledge NOTE block are omitted, and on-disk knowledge is untouched.

### Motivation

A user's one-time rule or know-how became an orphan entry: promotion into
knowledge was stats-driven, stats require being found first, and default
search never surfaced knowledge at all. Knowledge is the only layer with
supersession — entries are immutable, so a changed rule would otherwise
leave contradicting entries — so it is the right container. A provenance
label lets default search admit exactly the records the user stated while
agent inferences stay opt-in.

### Provenance: `kind`

- Frontmatter gains `kind`: `distilled` (an agent's inference from history)
  or `owner-declared` (a user statement recorded with consent). It is
  provenance, not content type — rule versus know-how is only a tag.
- Record `version` stays **1**; no bump, because older readers would reject
  every record. New records persist the normalized `kind`. A stored record
  without the key reads as `distilled` and is never rewritten; any other
  stored value is `CORRUPT_ENTRY` (counted and skipped by scans, failing
  reference resolution). Other unknown frontmatter keys still pass through.
- Input accepts only the exact enum; omitted means `distilled`; anything
  else, including `null`, is `INVALID_KIND` and publishes nothing. `kind`
  is never inferred from tags; raw entries never carry it.
- `kind` is part of the digest and the retry comparison, so changing only
  `kind` under a reused idempotency key is `IDEMPOTENCY_CONFLICT` in both
  directions. Reference normalization, the ID formula, source-before-
  supersedes resolution, publication and host stamps are unchanged.
- **Trust limits.** The label is an agent's claim that the host cannot
  verify: descriptive metadata like `tags`, never an authority stamp,
  permission, role or executable instruction, and it grants no exemption
  from the `distillerAgents` gate, source validation or supersession. The
  verbatim quote is the primary evidence of what the user said — check the
  quoted source entry, not just the label. Verify against the source;
  correct by supersession, or flag by `journal_annotate`. `activeStatus:
  'unknown'` does not confirm a rule is active.

### Mixed default retrieval

- Routing: omitted layer + knowledge enabled scans entries, then knowledge,
  once each under the identical scope and the existing independent
  per-scan caps (2,000 items, 8 MiB, 100-project catalog). Explicit
  `entries`, the disabled default and `knowledge` keep one scan. A fatal
  scan error propagates rather than implying emptiness.
- Eligibility: every entry, plus only `owner-declared` knowledge not
  observed as superseded. Existing metadata/date filters apply to both.
- One ranking: lexical scoring and a single hybrid queue with one global
  64-candidate budget and all-lexical fallback; existing score/date/ID
  order with stable input order on exact ties; no kind or layer weighting,
  no quotas, no id deduplication. Candidates carry their trusted
  scan-origin layer (never disk-supplied metadata), which also selects the
  sidecar namespace, so the same id in both layers caches separately.
- Supersession: derived from **all** scanned knowledge of both kinds before
  any kind, filter or pagination step, so a `distilled` replacement — which
  can never appear in default search — still retires the owner declaration
  it supersedes; chains and forks keep predecessors superseded.
- Coverage: top-level `scan` counters are the sums, `scan.truncated` is the
  OR, and `scan.byLayer` carries each scan's own `{ inspected, bytes,
  corrupt, truncated }`. `supersessionComplete` is present whenever
  knowledge was scanned — default or explicit, even on an empty page — and
  absent for entries-only scans. Only knowledge-scan truncation or
  corruption makes every returned knowledge status `unknown`; an
  entries-only truncation never does. The two scans are not an atomic
  snapshot and can double the bounded work.
- Hits: only knowledge hits carry `kind` and `activeStatus`. Every hit
  carries `layer`; pass it to `journal_read`/`journal_rate`. Hit appends
  use `hit.layer` and the target project, after the page-wide annotation
  and rating joins.
- Bounds: mixed offset 0–4,000 so every emitted `nextOffset` is reachable;
  0–2,000 at runtime for single-layer searches and in the disabled schema.
  `layer: null` is `INVALID_LAYER`.
- Discovery means eligibility, not guaranteed top placement or automatic
  recall.

### Tool contracts (delta)

- `journal_distill` gains optional `kind` (default `distilled`) and is
  still `distillerAgents`-only (`JOURNAL_DISTILL_ROLE_DENIED`); for
  `owner-declared`, cite the entry quoting the user verbatim. The exact
  description is quoted under "Tool contracts" above.
- `journal_search`: default = entries + `owner-declared` knowledge; mixed
  `scan.byLayer`; top-level `supersessionComplete` whenever knowledge is
  scanned; `kind`/`activeStatus` only on knowledge hits; offset bounds as
  above; `layer: null` → `INVALID_LAYER`; `includeSuperseded` explicit-
  knowledge-only.
- `journal_read` returns `kind` for knowledge (both kinds, including
  superseded records). `journal_rate`, `journal_stats`, `journal_status`
  and `journal_annotate` are unchanged; `journal_status` still skips the
  knowledge scan when `knowledgeLayer=false`.

### System NOTE (delta)

The knowledge block is the seven pinned sentences quoted under "System note
addition": `kind=distilled` is derived and lossy (verify critical decisions
against its sources), `kind=owner-declared` identifies the user's own
statement (check the quoted source entry), ask “要把這個記下來嗎？” before
recording a rule or know-how the user mentions in passing and do not ask
again when the user explicitly asks to remember it in the same turn, the
consent-turn two-call sequence, and the unchanged `distillerAgents`
sentence. It joins after the rating sentence and before the annotation
sentence, with no content, role or session interpolation, and is omitted
entirely when `knowledgeLayer=false` — so no owner guidance exists in a
plugin-disabled path. The literal `layer=knowledge` hint moves from the NOTE
into the `journal_search` description and `README.md`. The workflow is
agent guidance: the host cannot verify that a user consented.

### Owner workflow: ask first, then source and replace

1. **Ask first.** For a rule or know-how the user mentions in passing, ask
   “要把這個記下來嗎？” and wait for affirmative consent before either
   write. An explicit "remember this" in the same turn is consent — do not
   ask twice (an orchestrator assumption the owner later approved; see
   Status). Without consent, write nothing.
2. **Consent turn, call 1.** The authorized lead (`writerAgents`) uses
   `journal_write` to quote the user verbatim, tagging the entry
   `owner-declared` plus `rule` or `know-how`. Respect redaction and size
   limits; if a safe verbatim quote is impossible, clarify before writing
   and never bypass protections.
3. **Consent turn, call 2.** Use `journal_distill` with
   `kind: 'owner-declared'`, the same tags, only that entry ID in
   `sources`, and any knowledge IDs it replaces in `supersedes`. Only
   `distillerAgents` may call it; on `JOURNAL_DISTILL_ROLE_DENIED` pass the
   findings to the lead or an authorized distiller instead of retrying.
4. **Not transactional.** If distillation fails, report the surviving entry
   ID and hand off or retry only the appropriate operation under the
   existing role and idempotency rules. No automatic rollback, no role
   escalation.
5. **Afterwards.** Default search is eligible to surface the record
   (eligibility, not guaranteed placement). To audit it, follow `sources`
   to the quoted entry. To change a rule, distill a replacement with
   `supersedes`; to flag one, `journal_annotate`. The agent may separately
   offer an `AGENTS.md` edit for a hard rule — `AGENTS.md` remains the
   always-loaded rules channel — but nothing edits it automatically and the
   storage stays unified in knowledge.

### Residual raw hits

The verbatim-quote entry is an ordinary immutable entry. It stays
searchable — in default and `layer=entries` search — after its knowledge
record is superseded, and even when knowledge is disabled. Entries are
never hidden, mutated or deduplicated because of their tags (including
`owner-declared`), and knowledge supersession never filters an entry.
Disabled omission applies to plugin functionality, never to censoring user
content. Tagging an entry `owner-declared` alone promotes nothing: only
`journal_distill` with `kind: 'owner-declared'` creates knowledge. The
practical consequence, as `README.md` states it: "A distilled replacement
can retire an owner-declared record without appearing in default search. To
check a rule, run `journal_search layer=knowledge` to search both kinds,
inspect `activeStatus` and `supersessionComplete`, and verify the source
entries. An `unknown` result does not confirm the rule is active."

### Mixed versions

- **New record, old plugin.** Older plugins tolerate the `kind` key on an
  explicit knowledge read (unknown frontmatter passes through) but cannot
  write it, cannot detect a changed `kind` in retries (their digest and
  retry logic exclude it), do not project it in search, and never mix
  layers: their default search is entries-only.
- **Old record, new plugin.** A knowledge record without `kind` is read,
  searched and retried as `distilled`. Nothing is rewritten.
- **Old host, new argument.** An old host may strip or ignore the `kind`
  argument, or accept a retry whose `kind` differs.
- **No shim.** No compatibility shim, no key removal, no stripping, no
  migration and no edits to old records. Upgrade and restart every
  OpenCode instance sharing the journal **before** relying on `kind`; after
  the upgrade, restart every instance that loads the plugin so the new
  NOTE, the `kind` argument and the mixed default search take effect — a
  journal write does not reload the plugin.

### Non-goals (unchanged by this amendment)

No new tool, option, migration, background or automatic promotion,
automatic injection into context, or automatic `AGENTS.md` edit. The
explicit `journal_distill` call remains the only path into knowledge; the
offline stats-driven distillation command stays future work.

### Validation trace

The plan pins these invariant titles and test titles (reproduced from its
validation table; the evidence column names the plan's work packages):

| Invariant | Test titles | Acceptance evidence |
|---|---|---|
| 17. Provenance is validated metadata, never authority | `test/knowledge.test.mjs` — `knowledge kind validates input and stored provenance`; `test/plugin.test.mjs` — `owner-declared kind grants no role or source exemption` | WP-1 malformed fixtures; WP-3 role, source, spoof and tag-only cases |
| 18. V1 disk compatibility and kind-sensitive retries | `test/knowledge.test.mjs` — `legacy knowledge retries as distilled and changing only kind conflicts` | WP-1 historical digest, immutable bytes, extensions and both conflict directions |
| 19. Default union and explicit isolation | `test/supersession.test.mjs` — `only omitted layer mixes entries with owner declarations`; `test/plugin.test.mjs` — `owner hits round-trip to their source and disabled knowledge is never scanned` | WP-2 routing, null and includeSuperseded matrix; WP-3 read round trip and disabled schema |
| 20. Full knowledge graph and honest coverage | `test/supersession.test.mjs` — `filtered and cross-kind replacements still retire owner declarations`; `test/bounds.test.mjs` — `mixed scans report independent coverage and knowledge uncertainty` | WP-2 chains, forks, corrupt/truncated independent scans, unknown not active |
| 21. One ranking and pagination budget | `test/bounds.test.mjs` — `mixed pagination follows nextOffset beyond 2000`; `test/supersession.test.mjs` — `mixed hybrid ranking shares one semantic budget but separates sidecars` | WP-2 fake hybrid, cache collision, deep pages and single-layer limits |
| 22. Per-hit identity and post-slice observability | `test/annotations.test.mjs` — `mixed pages join annotations and ratings before layer-specific hit appends`; `test/plugin.test.mjs` — `same-ID mixed hits retain separate usage and read overlays` | WP-2 replay order, caps and identity; WP-3 usage/read round trip |
| 23. Constant consent guidance and host parity | `test/plugin.test.mjs` — `owner consent NOTE and distill description match the exact feature matrix`; `test/plugin-v2.test.mjs` — `V2 forwards owner guidance and optional kind with permission-first execution` | WP-3 pinned bytes, schema and V2 parity; WP-4 review example and assumption against Goal |

This record states the contract only; the plan's steps own test results and
acceptance.

## Invariants (tests)

1. Ranking purity: an identical query returns an identical hit order
   before and after any hits/ratings are recorded, with content, filters,
   embedding provider/mode, and scan coverage held constant.
2. Layer isolation (narrowed 2026-12-30): `distilled` knowledge never
   appears in default search, and no knowledge appears in it while
   `knowledgeLayer` is disabled; explicit `layer=entries` never returns
   knowledge; entries never appear with `layer=knowledge`. The default's
   one deliberate exception — `owner-declared` knowledge mixed with entries
   while knowledge is enabled — is specified in "Amendment 2026-12-30" and
   tested by invariant 19.
3. Immutability: recording a hit or rating leaves the entry `.md` file
   byte-identical.
4. Referential integrity: `journal_distill` with a missing source fails and
   writes nothing.
5. Source chain: every `sources` id of a knowledge entry resolves via
   `journal_read` with `layer=entries` in the same project. Empty sources and
   corrupt or wrong-layer source records fail validation without publication.
6. A corrupt `usage.jsonl` line is skipped without failing summary or
   search.
7. Role gates: a non-distiller agent gets `JOURNAL_DISTILL_ROLE_DENIED`;
   any agent may rate when rating is enabled.
8. Retrieval round trip: a knowledge search hit can be read in full using its
   returned project, layer, and id. Superseded records remain directly readable.
9. Namespace isolation: identical ids in entries and knowledge read, rate,
   aggregate, and cache independently. Cross-project hits are recorded under
   the target project rather than the caller's project.
10. Hit semantics: repeated same-session hits increase `hits` but not
    `distinctSessions`; metadata scans and off-page results create no hits.
    Missing session ids do not count as one shared distinct session.
11. Replacement correctness: with a complete scan, filtering out a
    replacement or omitting it from a bounded candidate scan never silently
    exposes its predecessor as active, and multi-step replacement chains
    preserve the property. With an incomplete scan (truncation or corrupt
    skips), candidates may be returned, but every hit carries
    `activeStatus: 'unknown'` with `supersessionComplete: false`; nothing
    claims confirmed-active status. With `includeSuperseded=false`, observed
    replacement relationships still exclude known superseded records before
    pagination; an unrelated corrupt record or scan truncation must not
    reintroduce them into the default results.
12. Reference-aware retries: an exact normalized retry creates no duplicate;
    changing sources or supersedes under the same idempotency key conflicts.
13. Usage resilience: automatic recording failure leaves search successful;
    concurrent append/rotation does not overwrite existing rotated logs.
    Bounded summaries/status disclose incomplete coverage, and the replay
    budget counts corrupt bytes so damaged lines cannot bypass the cap.
14. Policy coverage: repeated ratings aggregate last-wins per `(sid, agent)`;
    stats ordering and the `top` default match decision 6; disabled switches
    omit tools and NOTE guidance; `includeSuperseded` works for knowledge
    and is rejected for entries; `INVALID_SUPERSEDES` fires for unresolvable
    replacement targets.
15. Rating atomicity: success is judged by the event append; a summary
    failure after a successful append still returns `recorded: true` with
    `summaryUnavailable: true`, and a returned summary always carries its
    replay coverage.
16. Last-seen ordering: within replay coverage, `lastSeenAt` uses the `ts` of
    the record's last event in append order, including across log rotation.
    If a later-appended event has an earlier timestamp, that earlier value
    is returned rather than the maximum timestamp; equal timestamps do not
    change append-order precedence.

17. Provenance is validated metadata, never authority: `kind` accepts only
    `distilled` or `owner-declared` (omitted input = `distilled`); an
    invalid input is `INVALID_KIND` and publishes nothing; an invalid
    stored value is `CORRUPT_ENTRY`; a missing stored key reads as
    `distilled` without rewriting the file. `owner-declared` grants no
    role, source-validation or supersession exemption: the
    `distillerAgents` gate, source resolution and reference checks apply
    identically, `kind` is never inferred from tags, and a tag-only
    `journal_write` promotes nothing.
18. V1 disk compatibility and kind-sensitive retries: the record version
    stays 1 and older readers tolerate the key; a handcrafted pre-change
    v1 record with its old digest retries as `distilled` (omitted or
    explicit) with no byte change; changing only `kind` under the same
    idempotency key conflicts in both directions; normalized references
    retry and changed references still conflict; unrelated extra keys
    survive.
19. Default union and explicit isolation: only an omitted layer mixes
    entries with owner declarations (while knowledge is enabled);
    `layer=entries` never returns knowledge and `layer=knowledge` never
    returns entries; `layer: null` and `includeSuperseded` without explicit
    knowledge are rejected; a default-search knowledge hit round-trips to
    its source entry through the returned identity; with
    `knowledgeLayer=false` the default does no knowledge I/O and the schema
    carries no `kind`, `layer` or `includeSuperseded`.
20. Full knowledge graph and honest coverage: supersession derives from
    all scanned knowledge of both kinds before kind, filters or
    pagination, so a filtered or cross-kind replacement still retires an
    owner declaration; chains and forks keep predecessors superseded;
    mixed scans report independent per-layer coverage; only knowledge-scan
    truncation or corruption yields `unknown`, never an entries-only one;
    `unknown` is never presented as active; `supersessionComplete` is
    reported even on an empty mixed page and is absent for entries-only
    scans.
21. One ranking and pagination budget: the union is ranked once with the
    existing filters, lexical scoring, one hybrid queue with one global
    64-candidate budget and all-lexical fallback, no kind or layer
    weighting, quotas or id deduplication, score/date/ID order with stable
    input order on exact ties; sidecars use each candidate's scan-origin
    layer so same-id records cache separately; `kind` and `activeStatus`
    appear only on knowledge hits; mixed pagination follows every emitted
    `nextOffset` through 4,000 while single-layer and disabled searches
    stay at 2,000.
22. Per-hit identity and post-slice observability: one final slice precedes
    the page-wide annotation and rating joins, then hits are appended with
    `hit.layer` and the target project only; the same project and id in
    both layers keep distinct annotations, ratings and hit events; replay
    caps, gates, lock order, empty-page behavior and failure counters are
    unchanged; overlays never reorder pages; no hits for metadata scans,
    off-page results or disabled tracking.
23. Constant consent guidance and host parity: the NOTE bytes for all eight
    flag combinations equal the pinned literals (the knowledge block is
    seven sentences after the rating sentence and before the annotation
    sentence, omitted with `knowledgeLayer=false`), independent of journal
    contents, role lists, writes and restarts; the `journal_distill`
    description matches the pinned text; the optional `kind` enum and the
    4,000/2,000 offset schema are identical on V1 and V2 (V2: draft-7
    without `$schema`, permission asserted first, wrapped `{content}`,
    NOTE as context text parts); registry counts and unknown-option
    rejection are unchanged. Guidance tests check words, not actual human
    consent.

## Future work

- Offline distillation command consuming `journal_stats` to propose
  promotion candidates (high distinct-session hits, sustained ratings).
- Knowledge compaction: merging supersedes chains into stable curated facts.
- Usage-summary caching as an optimization of the decision-7 replay
  contract, not a substitute for its coverage reporting.
