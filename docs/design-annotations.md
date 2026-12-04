# Annotations: warnings and links, 2026-12-01

Status: design approved 2026-12-01 (`PLAN_REVIEW: PASS`, then explicit owner
approval). The contract below is frozen; the implementation and `README.md`
follow it. Revised 2026-12-03: privileged override retraction — a `remove`
by a host-configured writer now withdraws every prior opinion for one exact
key, so a mistaken warning does not become permanent when its declaring
session ends (delta plan `.opencode/plans/annotations-privileged-retraction.md`,
`PLAN_REVIEW: PASS`, then explicit owner approval). The revision changes
only decision 4 (fold), 6–7 (attribution, the writer role and its error
precedence), 9 and 16 (validation and the `override: true` confirmation),
the note and contradiction interactions under decisions 5 and 11, the wire
shape, the store and tool contracts, the `INVALID_ANNOTATION` causes,
mixed-version rollout, the implementation map and invariants 2/3/9/10;
projection semantics are unchanged. Everything else keeps the 2026-12-01
contract. Extends `docs/design.md` (2026-09-28 baseline) and
`docs/design-usage-knowledge.md` (2026-10-17). Neither earlier decision
record is changed by this document.

## Motivation

Records are immutable history, so a record that turned out to be outdated,
incompatible with a later finding, or disputed cannot be fixed in place — yet
it keeps surfacing in search with nothing to warn the reader. Records also
stand alone: nothing declares that two records came from the same task, that
a later record replaces an earlier one, or that two records contradict each
other.

Owner requirements (2026-12-01): record bodies and their published tags stay
read-only. What is needed is a way to attach warning flags (`outdated`,
`contradictory`, `controversial`) marking content that needs extra
verification, and a network of relations between records (same task, repeated
similar tasks, related-but-contradicting). Warnings and relations must be
visible on reads and search hits, with explicit limits on what was replayed.

## Scope

Annotation truth is append-only events in the per-project usage log
(`projects/<key>/usage.jsonl`), sharing the lock, rotation and replay
machinery that hits and ratings already use. Records, their frontmatter and
their published `tags` are never edited, re-published or re-digested.
Warnings and links are reader **opinions** projected at read time: they are
displayed alongside records and never change what is retrieved or how it is
ordered.

## Resolved decisions

1. **Warning vocabulary (fixed, with output order).** `outdated` (recheck
   freshness), `contradictory` (observed incompatible claims), `controversial`
   (disputed or requires extra review). Projected warnings always use this
   order under the key `warnings`. No other marker is reserved or
   implemented: a positive `verified` attestation was considered and deferred
   because it would imply current verification, and `supersedes` is a link,
   not a marker, because it names the replacement. There is no `duplicate`
   marker.
2. **Link vocabulary (fixed, with display order).** `contradicts` (identify
   the conflicting record), `supersedes` (source replaces target; a
   declaration only), `related` (general relevance, including repeated
   similar tasks), `same-task` (one actual task, explicitly attested). Every
   stored edge keeps its source→target orientation. For types without an
   intrinsic direction either endpoint can see the same declaration; a
   reverse edge is never auto-created, and independently declared reverse
   edges are never merged.
3. **Endpoint identity.** A normalized `Endpoint` is exactly
   `{projectKey, layer, id}`: both ids match `/^[a-f0-9]{64}$/` and `layer`
   is `entries|knowledge`. Identity is the serialized tuple, never a bare id
   — entries and knowledge can share an id, and so can projects. One
   declaration per event; no arrays. A full-identity self-link (source tuple
   equal to the target tuple) is `INVALID_ANNOTATION`.
4. **Opinions: last-wins per actor in append order; writers override per
   key.** Every event is the opinion of one host `(sid, agent)` pair.
   Folding runs per source home, per marker key `(source, marker)` or
   directed edge key `(source, target, type)` — full endpoint identities,
   directed orientation — in retained append order across log rotation;
   ordinary events then fold per `JSON.stringify([sid, agent])` exactly as
   rating opinions do. An ordinary `remove` (no `override` field) cancels
   only the prior `add`s of the removing actor's `[sid, agent]`, even when
   other sessions or agents added the same warning or edge. An **override**
   `remove` (the `override: true` event of decision 7) clears the entire
   opinion map of that one exact key at its position in append order — every
   actor's prior `add` and `remove` — and nothing else: not another marker
   of the same record, not another `type` on the same pair, not another
   endpoint, and not an independently declared reverse edge. A later `add`
   from any actor, including one an override cleared, is live again. A
   `remove` with no active opinion (either kind) still appends but creates
   no visible state. At least one surviving `add` makes the warning or edge
   **observed-active**. `ts` never orders opinions, and all opinions of one
   key live in one home log, so no cross-log tie-break exists. Repeated
   identical appends are allowed (audit and race safety): they have one
   visible effect but still consume log bandwidth, and no read is performed
   to deduplicate them. There is no timestamp ordering and no retroactive
   log edit: a remove never rewrites or deletes an earlier line.
5. **Notes.** An optional `note` exists only on a link `add`. Input must be a
   well-formed, nonblank string of at most 256 UTF-16 code units, validated
   with `text(note, 'NOTE', 256)` and passed through `redact`; the persisted
   text is the trimmed redacted result, and a result that redaction expands
   past 256 is rejected (`INVALID_NOTE`). Replay accepts only trimmed,
   well-formed, nonblank notes within the bound and redacts again on
   projection as defense in depth, omitting the note if that pass expands it.
   A visible edge carries the most recent surviving `add`'s note, or none; a
   `remove` never inherits an older note for the same actor. Neither kind of
   `remove` carries a note, and an override is a `remove`: the `add`s it
   clears are no longer surviving, so their notes can never resurface —
   after an override the note, if any, comes from a later `add`. Notes are
   historical data, never instructions. The overlay never includes a
   target's title or record body.
6. **Attribution comes from the host only.** `sid` is the exact nonblank,
   well-formed `context.sessionID` (≤256 code units), required for every
   declaration so that retraction has a stable owner; `agent` is the exact
   nonblank, well-formed `context.agent` (≤128) or `null` when absent or
   null. Identity keys are validated, never trimmed. A missing or invalid
   session, or an invalid supplied agent, is `INVALID_ANNOTATION_CONTEXT`.
   `ts` is server-generated (`new Date().toISOString()`); replay requires a
   parseable timestamp that round-trips to that canonical form.
   Caller-supplied attribution is never accepted, even in direct tool
   executes. An override event carries the **removing** actor's host
   `sid`/`agent` and the server `ts`; the `add`s it clears keep their own
   attribution in their earlier, unchanged lines. No victim list or
   caller attribution is recorded: the exact key plus append order identify
   every affected opinion. Legacy `hit`/`rate` event shapes and attribution
   are unchanged.
7. **One tool; the writer role selects override on `remove` only.**
   `journal_annotate` is the only new tool. Any agent may annotate — a
   reader signal like `journal_rate`, not write authority — subject to the
   host's normal tool permissions, which the plugin never rewrites. `add`
    and non-writer `remove` have no role gate. For `op: 'remove'` only, the
    host evaluates exact `config.writerAgents.includes(ctx?.agent)`
    membership exactly as `journal_write` does (`writerAgents` defaults to
    `['lead', 'build']`, at most 32 nonblank names). Role selection never
    masks a declaration error: any invalid declaration — bad id, project or
    layer, a bad note, an unknown enum, a self-link — and any enumerable
    `override` or `overrideCapability` argument that reaches runtime
    validation is reported with its exact `INVALID_*` code and nothing is
    appended, whatever the host agent is and whether or not it can be read.
    If reading the host `agent` for role selection fails, that failure is
    preserved and re-raised when the store reads the host attribution: a
    valid declaration never appends — the call fails even if a later read
    of the agent would succeed — and nothing is written. The read failure
    is reported through the existing wrapper policy shared by every tool:
    `JOURNAL_OPERATION_FAILED` unless the thrown error's message is itself
    a safe code, in which case that code is reported. Every valid remove by
    a listed writer is a key-wide **override**, even when no opinion is
    active or the writer is retracting only its own declaration: there is no
    actor-only switch for writers at the tool boundary. An empty
    `writerAgents` list disables overrides, not annotations. The role is
    evaluated once, at append; the stored event never depends on later role
    configuration. No new config option, tool, error code, schema argument or
    NOTE change is introduced. No other tool gains annotation arguments,
    filters or query surface.

    **Authority boundary.** The override is reachable only through a fresh
    unexported `Symbol('annotation override')` that host setup creates when
    `annotations` is enabled, passes to `createStore({ ...,
    annotationOverrideCapability })`, and supplies per call only after the
    role check. It is never a tool argument. Any **enumerable** `override`
    or `overrideCapability` argument that reaches runtime validation — even
    one whose value is `undefined` — is rejected with `INVALID_ANNOTATION`
    and nothing is appended. The argument boundary is enumerable keys: a
    non-enumerable own key in programmatic args is ignored and grants
    nothing (it cannot arrive through the host, whose arguments are JSON),
    and a hidden extra key on a nested endpoint object is dropped when the
    endpoint is rebuilt from exactly `id`, `projectKey` and `layer`. A host
    schema layer may likewise strip unknown argument keys before the plugin
    sees them, which grants no authority: the remove is then ordinary or
    key-wide solely by host role membership, and a spoofed request that
    does arrive is never silently downgraded to an ordinary remove. Raw
    events are stricter (see "Store interface"): any own `override`
    property, enumerable or not, is rejected, and an inherited one is
    neither copied nor stamped. No boolean, symbol description, context
    field or imported constant grants authority. This blocks argument and
    raw-append spoofing inside the host instance; trusted Node code that
    constructs its own store, and write access to the owner-controlled data
    root, are not security boundaries. An override is one explicit call:
    there is no confirmation protocol, reason field, per-actor targeting,
    bulk operation, persistent ban or undo mechanism.
8. **Source-home ownership.** The marker's record, and every link's
   **source**, own the single event, in that record's own project log — for
   same-project, cross-layer and cross-project declarations alike. A link
   whose source is in project Q and whose target is in project P lives only
   in Q's log, even when the plugin was opened in P. No duplicate backlink is
   written to the target's log and no lock is nested.
9. **Validate everything before any write.** The whole declaration and the
   host context are normalized and validated first. The argument keys stay
   exactly `kind, op, source, target, marker, type, note` — there is no
   `override` argument, and an enumerable one that reaches this validation
   is `INVALID_ANNOTATION` (decision 7). A declaration error at the tool
   boundary therefore always keeps its exact code and appends nothing,
   whatever the host `agent` and whether or not it can be read; a valid
   declaration whose `agent` read for role selection fails never appends
   either (decision 7). A `marker` requires `marker` only (no `target`,
   `type` or `note`); a `link` requires `target` and `type` (no `marker`);
   no `remove` of either kind carries a `note`.
   For a `remove`, the store's capability check follows (decision 7), still
   before any filesystem access: a supplied capability must accompany a
   `remove` and be strictly the store's configured symbol, otherwise
   `INVALID_ANNOTATION`. Then, for `add` and `remove` alike, the source and
   (for links) the target resolve in that order through
   `readRecord(id, projectKey, layer)` under the existing project, layer and
   symlink guards — never path strings from the caller. A null read or
   exactly `RECORD_FAILURE` maps to `ANNOTATION_SOURCE_UNRESOLVABLE` /
   `ANNOTATION_TARGET_UNRESOLVABLE`; unexpected exceptions propagate to
   `JOURNAL_OPERATION_FAILED` and are not misreported as a missing record.
   An override is a `remove`: an unresolvable source or target fails it like
   any other, before anything is written. When validation fails nothing is
   created, appended, cached or loaded.
10. **Projection is an overlay, computed once per result.** One batch
    projection runs per non-empty page, read or annotation result: never once
    per hit, never for an empty page, never re-validating neighbor records.
    Only declarations incident to the requested subjects are folded.
    `states` lists one entry per supplied subject, in subject order:
    `{projectKey, layer, id, warnings, related, relatedTruncated}`. A
    `Relation` is `{projectKey, layer, id, type, direction, note?}` carrying
    the *other* endpoint's identity, with `direction` `outgoing` (subject →
    other) or `incoming` (other → subject). Warnings sort by the fixed enum
    order. Relations sort by fixed type order, outgoing before incoming, then
    code-point order on the other endpoint's `(projectKey, layer, id)`. The
    first 20 distinct directed relations are kept per subject and
    `relatedTruncated` is true iff more were observed — a display bound,
    reported separately from replay completeness.
11. **`contradictory` follows observed contradiction links in both
    directions.** `contradictory` is projected onto either endpoint of any
    observed-active `contradicts` edge, unioned and deduplicated with
    explicit warnings *before* relation clipping, so a clipped-away edge can
    still warn. Removing the last edge opinion never removes an independent
    explicit warning. The edge-derived warning and an explicit
    `contradictory` marker are independent opinions on different keys
    (`(source, target, 'contradicts')` versus `(source, 'contradictory')`),
    so this holds for an override too: overriding the edge drops only the
    edge-derived warning, and overriding the marker drops only the explicit
    one. Projection semantics are unchanged by the revision.
12. **`supersedes` is a declaration, not retrieval state.** A declared
    `supersedes` edge never adds `outdated`, never changes `activeStatus`,
    and never filters or demotes anything, across any layers. Knowledge
    frontmatter `supersedes`/`sources` are **not** translated into declared
    edges; an independently declared knowledge edge may coexist with
    frontmatter without either being counted twice. Frontmatter supersession
    keeps its existing, unchanged filter semantics
    (`docs/design-usage-knowledge.md`, decision 9).
13. **Replay bounds.** Replay is bounded work, not a wall-clock promise:
    see "Replay bounds" below. Legacy `readUsage`/`usageSummary` keep their
    results, shape and limits; annotation lines are not valid legacy usage
    events, never create usage groups, and consume physical bytes but no
    legacy accepted-event slots. The legacy parser's permissiveness and cap
    boundary are unchanged.
14. **Coverage honesty.** Every projection reports exactly what was observed
    through `annotationCoverage` (see below). It is never a global negative,
    a cross-log atomic snapshot, or a detection of manually deleted history.
    An empty `warnings`/`related` under `complete:false` means "not fully
    observed", never "no annotations".
15. **Feature switch `annotations` (default `false`).** A strict optional
    boolean, independent of `usageTracking` and `knowledgeLayer`. Opt-in
    preserves the default registry and NOTE and avoids global replay cost
    until the owner asks for it. Enabling requires restarting OpenCode.
    Disabled means omitted, never error-returning (the decision-8 precedent):
    `journal_annotate`, its args, every overlay field and the NOTE sentence
    disappear, and `journal_status` reports `false`/`null`/`null` without any
    annotation listing or replay. On-disk events are preserved and become
    usable again on re-enable.
16. **Success means the event was appended.** A successful
    `journal_annotate` returns `{ok: true, recorded: true, source, target?,
    states, annotationCoverage, override?}` in subject order (source first,
    then target); `target` is link-only as before. `override: true` is
    present only for a successfully appended override and reports what was
    appended, not who was active: it is still `true` when the override
    cleared nothing visible, and still `true` when the post-append
    projection fails. It is absent from `add`s and ordinary removes, and no
    override field exists on read, search or status, in `states` or in
    projected relations. `recorded` acknowledges the append, not the
    permanence of its visible result: concurrent declarations or rotation
    can change what is observed, and a later `add` can make the key active
    again, so the result is not a promise about subsequent state. Any
    projection failure after a successful append degrades to the coverage
    fallback — never a write failure and never a retry instruction (the
    decision-11 precedent). An error before a successful append remains
    `{ok: false, code}` with nothing written.

## Data model

### Annotation events — `projects/<key>/usage.jsonl`

Append-only JSONL, one event per line, interleaved with `hit`/`rate` events
in the same log. Exact keys — `note` (link `add` only) and `override`
(`remove` only, literal `true`) are the only optional keys:

```text
{t:'marker', op:'add'|'remove', source:Endpoint,
 marker:'outdated'|'contradictory'|'controversial', sid, agent, ts, override?}
{t:'link', op:'add'|'remove', source:Endpoint, target:Endpoint,
 type:'contradicts'|'supersedes'|'related'|'same-task', note?, sid, agent, ts, override?}
```

Illustrative lines (placeholder values) in the order the store serializes
them — `t, op, source, [target,] marker|type, [note,] sid, agent, ts,
[override]`: `override`, when present, is always written **last**, after
`ts`, and no `remove` carries a `note`:

```jsonl
{"t":"marker","op":"add","source":{"projectKey":"<64hex>","layer":"entries","id":"<64hex>"},"marker":"outdated","sid":"<sessionID>","agent":"general","ts":"<ISO8601>"}
{"t":"link","op":"add","source":{"projectKey":"<64hex>","layer":"entries","id":"<64hex>"},"target":{"projectKey":"<64hex>","layer":"knowledge","id":"<64hex>"},"type":"supersedes","note":"replaced by the 2026-11 session-policy decision","sid":"<sessionID>","agent":"lead","ts":"<ISO8601>"}
{"t":"link","op":"remove","source":{"projectKey":"<64hex>","layer":"entries","id":"<64hex>"},"target":{"projectKey":"<64hex>","layer":"entries","id":"<64hex>"},"type":"related","sid":"<sessionID>","agent":"lead","ts":"<ISO8601>"}
{"t":"marker","op":"remove","source":{"projectKey":"<64hex>","layer":"entries","id":"<64hex>"},"marker":"outdated","sid":"<sessionID>","agent":"lead","ts":"<ISO8601>","override":true}
{"t":"link","op":"remove","source":{"projectKey":"<64hex>","layer":"entries","id":"<64hex>"},"target":{"projectKey":"<64hex>","layer":"entries","id":"<64hex>"},"type":"supersedes","sid":"<sessionID>","agent":"lead","ts":"<ISO8601>","override":true}
```

- `Endpoint` is `{projectKey, layer, id}` (decision 3). `sid`, `agent`, `ts`
  come from host context and the server clock (decision 6); the store
  constructs them on append and rejects caller-supplied values. `override`
  is likewise stamped only by the store, on the authorized route of
  decision 7. It is legal only on a `remove` and only as the literal `true`;
  the key is forbidden on an `add` regardless of value. An event that
  reaches replay with `override` set to `false`, `null`, a string, a number
  or anything else but `true`, or carrying the key on an `add`, is
  malformed.
- One serialized annotation line is capped at **4,608 UTF-8 bytes excluding
  the newline**. The given field bounds fit below this ceiling even with
  six-byte JSON escapes per code unit (the worst-case link `add` is about
  4,314 bytes); typical lines are far smaller. `override` adds at most 16
  serialized bytes (`,"override":true`) to a `remove`, which never carries a
  `note`, so the ceiling is unchanged.
- Malformed lines — unknown `t`, `type` or `marker`, bad home, invalid
  shape (including a misplaced or non-literal `override`) — are never fatal
  to replay. They are counted (`skippedLines`) and consume physical bytes
  but no accepted-event slot.
- A **valid** legacy `hit`/`rate` line is irrelevant to annotation replay:
  it is skipped without consuming a slot or being counted as malformed. A
  legacy-*shaped* line that fails the legacy parser (e.g. malformed UTF-8, or
  anything `parseUsageLine` rejects) is simply a malformed line — counted in
  `skippedLines`, consuming bytes but no slot — like any other corruption.
- Unlike vector sidecars, lost events cannot be reconstructed from record
  content: the logs are authoritative for declarations.

### Store interface

- Exports the frozen, ordered enum arrays `ANNOTATION_WARNINGS` and
  `ANNOTATION_LINK_TYPES` (decisions 1–2).
- `createStore({ ..., annotationOverrideCapability })` optionally captures a
  host-issued override symbol for that store (decision 7). It is not a
  public plugin option; a store constructed without one has no override
  route.
- `store.annotate(args, context,
  {knowledgeLayer = true, overrideCapability} = {})` validates, checks the
  capability, resolves, appends and returns the confirmation of decision 16.
  The tool wrapper adds `ok`; the store does not, and it adds
  `override: true` only to the confirmation of an appended override. An
  omitted or `undefined` per-call capability is ordinary behavior, even for
  a writer-named context on a raw store call. A supplied capability must
  accompany a `remove` and be strictly identical to the symbol captured at
  construction, otherwise `INVALID_ANNOTATION` is thrown before any I/O.
  Its argument boundary is enumerable keys (decision 7): any enumerable
  `override` or `overrideCapability` argument is `INVALID_ANNOTATION`, while
  a non-enumerable own key in programmatic args is ignored and grants
  nothing. Ordinary removes keep the `appendUsage` path; an authorized
  override takes the same private append (source-home validation, a second
  resolution of both endpoints, generated `sid`/`agent`/`ts`, the final
  parser self-check and the shared `appendUsageRecord`) with stamping
  enabled.
- The raw `store.appendUsage` marker/link branch always rejects an event
  carrying any own `override` property — enumerable or not, whatever the
  value — with `INVALID_ANNOTATION` before endpoint I/O or append, leaving
  log bytes unchanged: only the capability-checked `annotate` route may
  stamp the field. An inherited (prototype) `override` on a raw event is
  neither copied nor stamped: the normalized event is rebuilt from its own
  declared keys. Replay accepts and preserves a legal field; it never
  trusts a pre-stamped event from a caller.
- `store.projectAnnotations(subjects, {knowledgeLayer = true} = {})` returns
  `{states, annotationCoverage}` for the store-wide projection (decisions
  10 and 14). An empty subject list returns `states: []` with the vacuous
  coverage (see "Coverage object") and does no filesystem work. The search
  module does not call it for an empty page: it attaches the same vacuous
  coverage directly, so both paths report one shape.
- `store.annotationStatus({knowledgeLayer = true} = {})` returns
  `{annotationEvents, annotationCoverage}` for the current project only:
  coverage `scope: 'project'`, listing and cap flags false, one project row.
  `annotationEvents` counts retained valid declaration events including
  removes and overrides, visible under the enabled layers (not
  active-state or lifetime counts), and is `null` on failed replay. A
  not-yet-created local project is a normal empty status with no lock or
  directory creation. Status does not discover incoming relations from other
  projects.
- `readAnnotationUsage(key, {maxEvents = 5000, maxBytes = 1024*1024} = {})`
  is the internal per-project replay mode; it is not a public tool surface.

## Tool contracts

- `journal_annotate { kind: 'marker'|'link', op: 'add'|'remove', source,
  target?, marker?, type?, note? }` — registered only with
  `annotations: true`. `marker` and `type` use the frozen enums; `note` is
  `z.string().min(1).max(256)`. The schema is unchanged by the revision and
  has **no `override` argument**: the role that selects an override is the
  host's exact `config.writerAgents.includes(ctx?.agent)` membership,
  evaluated for `op: 'remove'` only, and reaches the store as the per-call
  capability of decision 7 — never as an argument or context field. Both
  endpoint arguments are strict objects `{id, projectKey?, layer?}`. Each
  endpoint independently defaults its project to the current plugin project
  and its layer to `entries` — never to the other endpoint's project. With
  `knowledgeLayer: false` the nested `layer` key is omitted exactly as for
  existing tool args, and an explicitly supplied endpoint `layer` in a
  direct execute fails with `INVALID_LAYER_OPTION`. The runtime rejects
  enumerable extraneous keys that reach it — including any enumerable
  `override` or `overrideCapability` argument — and enforces the
  conditional combinations of decision 9 even when a direct `execute`
  bypasses schema validation; non-enumerable keys in programmatic args are
  ignored and grant nothing, and a host schema layer may strip unknown keys
  first, which grants no authority. For `op: 'remove'`, a declaration error
  keeps its exact code — role selection never masks it, whatever the host
  `agent` — and a valid declaration whose `agent` read fails never appends
  (decision 7).
- `journal_read { id, projectKey?, layer? }` — with `annotations: true` a
  successful read adds top-level `warnings`, `related`, `relatedTruncated`
  and `annotationCoverage` beside the existing `{ok, entry, layer}`. A
  not-found or failed read keeps its existing shape and performs no replay.
- `journal_search { ... }` — with `annotations: true` every hit gains
  `warnings`, `related`, `relatedTruncated`, and the response carries
  `annotationCoverage` once. A response whose page is **empty** carries no
  per-hit overlay fields (there are no hits) but still carries the vacuous
  `annotationCoverage` (store scope, all flags false, `complete: true`,
  `projects: []`), produced without any project listing, replay or lock —
  no filesystem work — as a fresh object per response. With
  `annotations: false` the key is absent. The overlay is joined strictly
  **after** page slicing and **before** this request's hit appends; it never
  touches query, score, scan, filters, pagination or semantic status, and an
  annotation failure never sets semantic `degraded` or increments
  hit-recording failures. Neither read, search nor status gains an
  annotation argument or an `override` field in either configuration.
- `journal_status` — always reports `annotations: boolean`,
  `annotationEvents: number|null` and `annotationCoverage: object|null`:
  `false`/`null`/`null` when disabled (no listing, replay or projection).
  Usage and annotation status each take their own bounded, sequential local
  snapshot; locks are never nested, and the usage-disabled early return
  must not skip enabled annotation status.

New safe error codes join the safe list: `INVALID_ANNOTATION`
(non-object, unexpected or mismatched fields, unknown enum, self-link, bad
endpoint object shape; and, since the 2026-12-03 revision, override misuse —
an enumerable `override` or `overrideCapability` argument that reaches
runtime validation, even `undefined`; a raw `appendUsage` event carrying any
own `override` property, enumerable or not; a per-call capability that is
not the store's configured symbol or that accompanies an `add`; and, as
malformed lines on replay rather than tool errors, a non-literal `override`
value or the key on an `add`), `INVALID_ID`, `INVALID_PROJECT`,
`INVALID_LAYER`, `INVALID_NOTE`, `INVALID_ANNOTATION_CONTEXT`,
`ANNOTATION_SOURCE_UNRESOLVABLE`, `ANNOTATION_TARGET_UNRESOLVABLE`. For
`op: 'remove'`, a declaration error keeps its exact code and nothing is
appended, whatever the host `agent` and whether or not it can be read. A
valid declaration whose `agent` read for role selection fails never appends
either, even if a later read would succeed; that failure surfaces through
the existing wrapper policy — `JOURNAL_OPERATION_FAILED` unless the thrown
error's message is itself a safe code, which is then reported. Any other
failure is `JOURNAL_OPERATION_FAILED`.

## Projection details

- **Priority and order of replay.** Subject project keys, deduplicated in
  caller order, come first; then the remaining valid 64-hex project
  directory names in lexical order from a bounded listing. Projects with no
  hit on the page — and projects other than the invoking one — are
  replayed, because incoming edges from them would otherwise be invisible.
  A valid-key symlinked project home is a catalog candidate like any other
  name — listed, never followed; when it is selected it yields an
  `unavailable: true` row, which makes coverage `complete: false`.
- **Layer semantics.** Relations may span layers and projects. A linked
  record's identity is not excluded for being off-page, outside the current
  search scope, or superseded; but no knowledge endpoint is rendered when
  the knowledge layer is disabled, and such events are also suppressed from
  the status count while their replayed bytes still count toward coverage.
- **Dangling links.** Archived targets are not revalidated at read time. A
  manually deleted record can leave a dangling link; a normal `journal_read`
  resolves it or reports not found.
- **Override lines.** Replay folds an `override: true` `remove` as a full
  clear of its one exact key at its append position (decision 4). It trusts
  retained log contents like any other declaration: it checks neither the
  current `writerAgents` list nor any endpoint record, so a later change to
  the role list never re-evaluates a stored override, and a field-less
  `remove` stays actor-only on replay even when its actor is now a writer.
  Only a new append consults the role.
- **Fallbacks.** Per-project replay failures are caught at the projection
  boundary: that project is reported `unavailable` and healthy observations
  are retained. Only a failure of the whole projection returns empty arrays,
  `relatedTruncated: false`, and store coverage `{complete: false,
  listingFailed: true, listingTruncated: false, projectLimitReached: false,
  projects: []}` — shared by read, search and annotate alike. An appended
  override is still confirmed with `override: true` when that fallback is
  used.

## Replay bounds

| Bound | Value | Scope |
| --- | --- | --- |
| Serialized annotation line | 4,608 UTF-8 bytes excluding newline | per line, on write |
| Annotation replay | 5,000 accepted annotation events | per project |
| Annotation replay | 1 MiB physical log reads | per project |
| Projects replayed per projection | 8 in total, subjects first | per non-empty read/search/annotate |
| Accepted annotations per projection | 40,000 | store-wide |
| Physical log reads per projection | 8 MiB | store-wide |
| Project directory listing | 100 entries plus probe | store-wide |
| Archive directory listing | 4,096 entries plus probe | per project (8 × 4,096 plus probes) |
| Relations per subject | 20 distinct directed relations | per record (`relatedTruncated`) |
| Legacy usage replay (unchanged) | 20,000 events / 4 MiB / 4,096 entries | per project |

- Replays run sequentially, one existing `usage.lock` at a time, with no
  read-time writes other than transient lock management, and no reads of
  neighbor records. Each lock can contend within its existing retry policy.
- `truncated` is set on a byte cut, a listing cut, or a further valid
  annotation beyond the event cap. A known malformed partial tail counts as
  one skipped line unless it is the byte-cut head already covered by
  truncation; a cut head is never parsed.
- Unsafe or missing **log-file** candidates are omissions, never errors: a
  log file that is a symlink or not safely readable as a regular file
  (including one that disappears after enumeration) is counted in
  `skippedFiles` and never followed. (A symlinked *project home* is not a
  skipped file: it is an unavailable replay row, as above.) Annotation
  replay accepts only positive safe-integer canonical decimal archive names
  (`usage.1.jsonl`, not `usage.01.jsonl`); numeric archive-shaped but
  non-canonical names count as skipped files. Missing `usage.jsonl` when not
  enumerated is normal (e.g. after rotation); empty archive reservations
  are harmless.
- Unclassified I/O or lock failures make that project's replay
  unavailable (`unavailable: true`, `truncated: true`, zero counters)
  without aborting successful sibling replays. A symlinked or
  non-directory project home, or a selected home that disappears, yields
  the same unavailable row. The project home is checked to be a directory
  before replay; none is ever created.

## Coverage object

`annotationCoverage` is exactly:

```text
{scope:'store'|'project', complete:boolean, listingTruncated:boolean,
 listingFailed:boolean, projectLimitReached:boolean,
 projects:[{projectKey, replayed, truncated, filesConsidered,
            skippedLines, skippedFiles, unavailable}]}
```

- `replayed` is the number of accepted annotation events observed in that
  project's logs before subject or layer filtering; `filesConsidered`,
  `skippedLines`, `skippedFiles` are counters; `truncated` and
  `unavailable` are booleans.
- `listingTruncated` reports a cut project listing; `listingFailed` a
  failed listing (the priority projects are still attempted);
  `projectLimitReached` means known candidate projects were **omitted**
  because more than 8 exist — not merely that 8 were replayed.
- Store coverage is `complete` only if all three top-level flags are false
  and every selected replay is available, untruncated and has zero skipped
  lines and files. Any malformed line — including legacy corruption —
  therefore makes coverage `complete: false`: honest, but potentially noisy.
- An empty page gets **vacuous coverage**: `annotationCoverage` is store
  scope, all flags false, `complete: true`, `projects: []`. An enabled
  search response with an empty page still carries that object (and no
  per-hit fields, since there are no hits), produced without any project
  listing, replay or lock. The store API's `projectAnnotations([])` returns
  the same shape with `states: []`; the search module does not call it for an
  empty page but attaches the vacuous coverage directly. With
  `annotations: false` the key is absent. A read is never an empty subject
  list: a found record is one subject (a real projection), and a not-found
  read keeps its existing shape without replay.
- This reports retained data observed, not a cross-log atomic snapshot and
  not a detection of manually deleted history.

## System note addition

With `annotations: true` exactly one constant sentence is appended after the
existing conditional sentences (one-space join, hook deduplication), keyed
only to that flag:

```text
Use journal_annotate to declare warnings or links; annotations are reader opinions and never affect search results or ranking (only what is displayed alongside them).
```

The NOTE stays constant for a given configuration and independent of journal
contents.

## Rollout, mixed versions and backup

No migration, startup writes, persistent index or pruning policy is
introduced. The limits below are stated plainly because they are real:

- **Upgrade all writers together.** Older builds drop annotation events as
  invalid lines without failing, but they account for each unknown line as
  its serialized byte length plus newline (up to 4,609 bytes with this cap;
  about 910 maximum-sized lines can consume a full 4 MiB legacy budget,
  typical small lines far less), give it zero accepted-event slots, and
  subject it to the same physical rotation pressure. A sufficiently dense
  annotation stream can therefore push older usage events outside the
  legacy replay window; conversely, busy hit/rate logs can push older
  declarations outside the annotation replay window without deleting any
  event. Mixed-version readers cannot display or retract annotations until
  upgraded. New builds preserve old usage result shapes, not lifetime counts.
- **Upgrade every reader before the first override.** The annotation-aware
  build from before the 2026-12-03 revision accepts only the field-less
  event shape. When it inspects an `override: true` line it rejects it as a
  malformed line (`skippedLines`: physical bytes, no accepted slot) and
  reports that store or project coverage `complete: false`. The override is
  **invisible** there, so the `add`s it cleared can look active again.
  Builds from before annotations show no annotations at all. Legacy
  hit/rate replay ignores annotation lines on every version, old or new,
  with only physical-byte and rotation pressure and no accepted legacy
  slots. Therefore restart or upgrade **all** OpenCode instances sharing a
  journal on the new build *before* writing an override. There is no
  migration: field-less events replay exactly as before and existing events
  are not rewritten. Never edit or strip the field to make a downgrade look
  healthy, and keep backups covering every `usage*.jsonl` generation — the
  scope below is unchanged.
- **Partial visibility is normal.** Incoming edges from homes beyond the
  8-project cap are invisible even on a current-project read or search,
  flagged by `projectLimitReached: true` / `complete: false`. An empty
  `related` or `warnings` array under incomplete coverage is not "no
  annotations".
- **Cost when enabled.** Every non-empty `journal_read`/`journal_search`
  may take up to 8 sequential `usage.lock` acquisitions and read up to
  8 MiB of logs; an empty search page takes none (its vacuous coverage needs
  no filesystem work). These are work bounds, not wall-clock promises.
- **Backup scope.** Back up `entries/`, `knowledge/` and **all current and
  rotated usage logs for all involved projects** (`usage.jsonl` and every
  `usage.<n>.jsonl`). Logs are authoritative for declarations and the only
  source for rebuilding annotation projections: projections are recoverable
  from retained logs, Markdown records cannot regenerate lost annotations,
  and embedding sidecars remain disposable. Quiesce writers or take a
  consistent filesystem snapshot for a backup that spans rotations.

## Clarification: the earlier "graph" non-goals

`docs/design.md` ("graph state"), `README.md` ("graph runner") and
`NOTICE.md` ("graph runner", "graph session") decline an engine that
*executes agent workflows* — the workflow/graph-session runner of the kind
`NOTICE.md` says this plugin deliberately does not copy. They are not about
a network of relations among stored records. Annotation links are a bounded,
**declared** relation network over records: there is no traversal, no graph
or query tool, no runner, no ingestion and no automatic graph state. The
relation network is visible only as the `warnings`/`related` overlay on
records that were already read or returned, within the coverage above.

## Non-goals (this change)

- No record or published-tag edits; no format, ID, digest or publication
  change; no Markdown updates.
- No annotation-based search ranking, demotion, filtering or pagination
  changes. Search stays a pure function of query and content.
- No relations inferred from sessions, tags, body references or semantic
  similarity; `same-task` is an explicit attestation, never a derivation.
- No graph/query tool, traversal, runner, ingestion, migration, durable
  index or pruning policy; no embeddings change.
- No exhaustive graph: the relation network is bounded by the replay and
  display limits above, and events lost from the logs cannot be recovered
  from records.
- Existing knowledge supersession behavior is unchanged.

## Implementation map

- `store.mjs`: wire constants and shared validation (the replay-accepted
  shape admits `override` only as the literal `true` on a `remove`; the raw
  append shape never does), the `annotationOverrideCapability` captured by
  `createStore`, `annotate` (validate → capability check → resolve → append
  via the existing `appendUsage` lock/rotation, or the private append with
  stamping for an authorized override → batch projection), annotation replay
  mode, the fold (per-key override clear), `projectAnnotations`,
  `annotationStatus`.
- `index.mjs`: the `annotations` option (`input.annotations ?? false` after
  the options spread), the unexported override symbol created only when
  annotations are enabled and handed to the store, the `writerAgents`
  membership check that passes the per-call capability for a writer's
  `remove` only, the unchanged `journal_annotate` schema and registration,
  the read-success join, the status branches and the NOTE sentence;
  `createSearch({..., annotations = false, knowledgeLayer = true})`.
- `search.mjs`: one optional batch overlay between page construction and hit
  append, calling the store projection only when enabled.

## Invariants (tests)

1. Immutability: any declaration leaves every record `.md` byte-identical
   (raw and knowledge), publishes nothing, and changes no legacy digest.
2. Single-home append: a valid declaration appends exactly one event to the
   source's project log, writes nothing to the target's log, and writes no
   bytes at all when validation fails. An override appends exactly one
   source-home event marked `override: true` (no target-home event) and
   writes nothing when the role or capability check fails.
3. Host attribution: a direct execute cannot supply `sid`, `agent` or `ts`;
   an invalid or missing session is `INVALID_ANNOTATION_CONTEXT`. Nor can it
   supply `override` or `overrideCapability`: either enumerable argument
   that reaches runtime validation is `INVALID_ANNOTATION` with no write (a
   non-enumerable key is ignored and grants nothing), a raw `appendUsage`
   event carrying any own `override` property (enumerable or not) is
   rejected the same way before any I/O while an inherited one is neither
   copied nor stamped, and only the host-issued symbol passed after the
    `writerAgents` check can authorize the stamp. For a `remove`, a
    declaration error keeps its exact code whatever the host `agent`; a
    valid declaration whose `agent` read fails never appends, even if a
    later read would succeed, and the failure is reported through the
    wrapper policy (`JOURNAL_OPERATION_FAILED`, or the thrown error's own
    safe code).
4. Ranking purity: with content, filters, provider/mode and scan coverage
   held constant, an identical query returns identical ordered ids, scores,
   `totalWithinScan`, `nextOffset`, `mode` and semantic flags before and
   after annotations — only the overlay fields differ.
5. NOTE constancy: the NOTE is byte-identical to the baseline when
   `annotations` is false, gains exactly one constant sentence when true,
   and never references journal contents.
6. No model load: enabling annotations triggers no embedding import,
   inference, sidecar write, directory creation or startup write.
7. Sequential locks: append, rotation, legacy replay and annotation replay
   take one `usage.lock` at a time and never nest.
8. Coverage honesty: each omission cause is reported by its own flag; an
   empty overlay under `complete: false` is never presented as absence;
   `relatedTruncated` is independent of replay completeness.
9. Opinion fold: last-wins per `(sid, agent)` in append order across log
   rotation; actor-only removal for an ordinary `remove`; an override clears
   every prior opinion for exactly its marker or directed edge key (other
   markers, types, endpoints and reverse edges survive) and a later add by
   any actor is live again; a duplicate add has one visible effect; a
   remove without a prior add is invisible (an override still confirms
   `override: true`); the surviving note follows the most recent surviving
   add and never resurfaces from an add an override cleared.
10. Contradiction projection: `contradictory` appears on both endpoints of
    an observed-active `contradicts` edge, including one clipped from
    `related`; removing the last edge opinion cannot remove an independent
    explicit warning — and an override of the edge or of the explicit
    marker clears only that one, leaving the other's warning intact.
11. `supersedes` neutrality: a declared `supersedes` edge alone never
    filters, never changes `activeStatus` and never adds `outdated`;
    frontmatter supersession still filters exactly as before.
12. Layer semantics: with `knowledgeLayer: false`, nested `layer` args are
    absent (an explicit key is `INVALID_LAYER_OPTION`) and knowledge
    endpoints are hidden from overlays and counts; otherwise `related` may
    span layers and projects without mixing hit layers.
13. Default off: the seven-tool registry, the baseline NOTE, and the
    existing read and search shapes are unchanged (no overlay fields), and
    no annotation listing or replay happens. `journal_status` keeps every
    pre-existing field and **adds** `annotations: false`,
    `annotationEvents: null` and `annotationCoverage: null`.
