# Usage tracking and knowledge layer, 2026-10-17

Status: usage tracking, rating, stats and explicit `journal_distill` are
implemented. Extends `docs/design.md`
(2026-09-28 baseline). The original direction (decisions 1–4) and the
follow-up policy decisions (5–11) are all owner-approved on 2026-10-17,
amended the same day after a failure-mode review (event ordering,
incomplete-scan status semantics, switch/data separation, partial rating
success).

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
   `includeSuperseded` (default false) is valid only for
   `layer=knowledge`; passing it for entries fails with
   `INVALID_LAYER_OPTION`. Replacement state is derived at query time from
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
10. **Validation bounds and errors.** `sources` max 32 (the existing
    bounded-list convention); `supersedes` max 8. New safe error
    `INVALID_SUPERSEDES` for unresolvable replacement targets. Rating a
    missing or corrupt target fails explicitly with the existing
    `JOURNAL_NOT_FOUND` / `CORRUPT_ENTRY` codes: an explicit rating is an
    intentional act. Automatic hit-recording failure stays non-fatal to
    search, is counted in memory, and is reported by `journal_status` so
    degradation is observable.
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
  "sources": ["<entryId>", "..."],
  "supersedes": ["<knowledgeId>"],
  "contentDigest": "..." }
```

- `sources` is required, non-empty, and bounded. Each id must resolve to a
  valid, readable raw entry in the same project, not merely an existing path
  or another knowledge record — enforced referential chain back to raw
  history. Maximum counts (decision 10): `sources` 32, `supersedes` 8.
- `supersedes` builds replacement chains. Superseded knowledge is excluded
  from search by default. This is a filter, not a ranking input. Targets must
  resolve to valid knowledge records in the same project. Superseded records
  remain immutable and directly readable for audit and source inspection.
- Vector sidecars live under `knowledge-index/`, a separate namespace from
  the entries' `index/` (both use 64-hex ids and would collide).
- Knowledge idempotency checks and `contentDigest` include `sources` and
  `supersedes` alongside content and provenance. Reusing an idempotency key
  with changed references is an `IDEMPOTENCY_CONFLICT`, even if title/body
  are unchanged. Reference arrays are set-like: validate, deduplicate, and
  sort them before digest calculation and retry comparison.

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
  `knowledge` reads the knowledge namespace, including superseded records.
  A knowledge search hit must be readable without guessing its namespace.
- `journal_distill { title, body, tags?, files?, sources: [id...],
  supersedes?, idempotencyKey? }` — `distillerAgents` only. Fails with
  `INVALID_SOURCES` if sources are empty or any source id fails to resolve to
  a valid raw entry in the current project. Reference validation completes
  before publishing knowledge or changing replacement state.
- `journal_search { ..., layer: 'entries' | 'knowledge',
  includeSuperseded? }` — default `entries`; the two layers are never mixed
  in one result set. Each hit includes `layer` alongside `projectKey` and
  `id` for subsequent read/rate calls. `includeSuperseded` (default false)
  is valid only with `layer=knowledge`; elsewhere it fails with
  `INVALID_LAYER_OPTION`. Every knowledge hit carries
  `activeStatus: 'active' | 'superseded' | 'unknown'` — `'superseded'`
  appears only under `includeSuperseded`, and `'unknown'` whenever
  supersession derivation is incomplete (decision 9).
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
`INVALID_SUPERSEDES`, `INVALID_LAYER_OPTION`, `JOURNAL_DISTILL_ROLE_DENIED`.

## System note addition

The NOTE is constant for a given configuration, independent of journal data.
`usageTracking` adds one sentence: after an entry informs work, rate it via
`journal_rate`; ratings never affect ranking. `knowledgeLayer` independently
adds two sentences. The first says knowledge (`layer=knowledge`) is derived
and lossy — verify it against its sources for critical decisions. The second
says only agents in `distillerAgents` may use `journal_distill`; on
`JOURNAL_DISTILL_ROLE_DENIED`, pass findings to the lead or an authorized
distiller instead of retrying.

## Implementation notes

- `store.mjs`: `appendUsage` (append-mode write, existing symlink guards),
  `readUsage` (tolerant line parse), `usageSummary` (raw hit count plus
  distinct-session count, rotation aware). Knowledge read/write/scan reuse
  entry logic with a different directory plus `sources`/`supersedes`
  validation. Existing entry digest/retry logic does not include these new
  reference fields and must be extended for knowledge writes.
- `search.mjs`: `layer` routes the scan target. Hit recording happens after
  ranking and pagination; failures are swallowed — statistics must never
  fail a search. Knowledge semantic search shares the pipeline with
  sidecars in `knowledge-index/`. Recording uses each result's project and
  layer. Supersession is resolved independently of candidate filtering;
  truncation or corrupt skips downgrade hit status to `unknown`.
- `index.mjs`: the `options()` allowlist includes `usageTracking` and
  `knowledgeLayer` (both default `true`) and `distillerAgents` (default
  `['lead']`, same shape/validation as `writerAgents`). `journal_search`
  forwards host context to `search.search(args, ctx)`, which passes it to
  `store.appendUsage` for hits. The store records `sessionID` as `sid` and
  `agent` as `agent` when the respective values are strings.
  Disabled features omit their tools and NOTE sentences rather than
  registering error-returning tools (decision 8).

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

## Invariants (tests)

1. Ranking purity: an identical query returns an identical hit order
   before and after any hits/ratings are recorded, with content, filters,
   embedding provider/mode, and scan coverage held constant.
2. Layer isolation: knowledge never appears in default search; entries
   never appear with `layer=knowledge`.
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

## Future work

- Offline distillation command consuming `journal_stats` to propose
  promotion candidates (high distinct-session hits, sustained ratings).
- Knowledge compaction: merging supersedes chains into stable curated facts.
- Usage-summary caching as an optimization of the decision-7 replay
  contract, not a substitute for its coverage reporting.
