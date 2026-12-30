# opencode-journal

Standalone OpenCode journal plugin for on-demand historical retrieval. No
memory blocks, graph runner, automatic transcript capture, or model-based
summary calls. Supports OpenCode 2 via a V2 adapter and OpenCode 1.18.31
through the legacy plugin entry.

## Install locally

```powershell
# Run in this package directory
npm ci
npm test
```

OpenCode **2.6.6** (V2) loads the adapter directory. Add this object to the
global `plugins` array in `~/.config/opencode/opencode.jsonc`:

```json
{
  "package": "file:///D:/opencode-journal/src/v2",
  "options": { "semanticSearch": true }
}
```

Carry over any existing journal options when upgrading. The adapter uses the
same data directory and worktree identity as the V1 entry. V1 hosts still
register the legacy file entry in the `plugin` array:

```json
[
  "file:///D:/opencode-journal/src/index.mjs",
  { "semanticSearch": true }
]
```

The snippet is ONE entry in the array, not a complete configuration file.
Quit and restart OpenCode after installing or updating the plugin — a journal
write never reloads it; later option changes (including enabling
`annotations`) also need a restart. `lead` and `build` can write by default;
other agents may read subject to their normal tool permissions. The same
`writerAgents` list decides whose `journal_annotate` removals withdraw
everyone's opinion on one warning, `verified` attestation or link (see
"Annotations: warnings and links"). Researcher agents with `"*": "deny"`
need explicit allows for
`journal_search`, `journal_read`, `journal_status`, `journal_rate` and
`journal_stats`, plus `journal_annotate` when `annotations` is enabled. The
plugin does not rewrite agent permissions.

Disable/uninstall: remove this plugin-array entry and restart. Historical
files remain; the plugin never deletes them automatically.

## Third-party orchestrator plugins

The journal checks names, not primary or subagent mode. An agent can write
only if OpenCode lets it call `journal_write` and its host-reported name
matches a `writerAgents` entry exactly (see [Options](#options)).
`journal_distill` checks `distillerAgents` separately.

Check OpenCode's agent list for the registered name. It may differ from
the other plugin's configuration key.

These examples are based on source review on 2026-12-24, not live tests
of the plugins together. Other versions may differ. In the journal entry
shown under [Install locally](#install-locally), merge the relevant fragment
without discarding other options. Each list replaces the default; keep only
the writers you trust. Restart OpenCode after editing.

**oh-my-opencode-slim 3.0.10** (Slim) registers `orchestrator` on OpenCode
2.6.0 or later in the 2.x series. In V2, merge this into the `plugins` entry:

    { "options": { "writerAgents": ["lead", "build", "orchestrator"] } }

**oh-my-openagent 5.1.189** (npm: `oh-my-opencode`) registers agents on
OpenCode 1, not 2. The key `sisyphus` maps to `Sisyphus - ultraworker`
by default. If you changed `displayName`, use that name instead. In V1,
merge this into the second element of the journal's `plugin` array entry:

    { "writerAgents": ["lead", "Sisyphus - ultraworker"] }

With Sisyphus enabled, `build` becomes a hidden subagent. The journal
still lists `build` by default, so the V1 example omits it deliberately.

Agents with a tool allowlist need explicit grants for `journal_search`
and `journal_read`. For Slim's `observer`, `council` and `councillor`,
use OpenCode's native permissions, not Slim's configuration.

To encourage proactive searches, tell the orchestrator when to search in
Slim's `orchestrator_append.md` or oh-my-openagent's `prompt_append`.

## Tools

- `journal_write`: title, body, optional tags/files/artifacts and idempotencyKey.
  Appends to the current project. Uses host sessionID and agent, not caller
  metadata. Exact retries with the same key in the same session are idempotent;
  changed content under that key is rejected. Without a key each write is a
  new historical event. Store evidence references as text, not imported files.
- `journal_search`: optional query, scope (`project` default or explicit `all`),
  tags and files (metadata match, not a filesystem lookup: all requested tags
  and any requested file must each equal a whole stored string, never a
  substring, compared case-insensitively after Unicode NFKC normalization),
  after/before (ISO timestamps, inclusive), limit (1–50, default 5), offset
  (0–4,000; 0–2,000 for a single-layer search or when `knowledgeLayer` is
  off), and layer. With the knowledge layer on, an omitted layer searches
  entries **and** `owner-declared` knowledge together in one ranked page —
  `distilled` records stay opt-in via `layer=knowledge`. Explicit
  `layer=entries` and `layer=knowledge` are isolated from each other
  (`knowledge` covers both kinds); `layer: null` is `INVALID_LAYER`. Without
  query, list newest records.
  Free-text lexical matching ignores letter case: it normalizes the query
  and each record's stored title and body to Unicode NFKC, then lowercases
  both sides. Queries that are identical after these steps return the same
  hits in the same order with the same scores in `text-fallback` mode.
  In `hybrid` mode, the semantic model receives the same query with its
  original capitalization, so changing case can affect scores, ranking and
  even which records appear.
  Results contain short snippets, projectKey, layer and ID; pass a hit's
  `layer` to read or rate it — full bodies require read. Knowledge hits, and
  only they, carry `kind` (`distilled` or `owner-declared`) and
  `activeStatus` (`active`, `superseded` or `unknown`); the response reports
  `supersessionComplete` whenever knowledge was scanned, even on an empty
  page. Superseded knowledge is hidden unless `includeSuperseded` (explicit
  `layer=knowledge` only; `INVALID_LAYER_OPTION` elsewhere, including an
  omitted layer). A default search runs one entries scan and one knowledge
  scan under the same scope and independent caps: `scan` sums the counters
  and reports each scan in `scan.byLayer` (`entries`, `knowledge`); only a
  truncated or corrupt knowledge scan makes statuses `unknown`. With
  `annotations` enabled, each hit also carries `warnings`, `related`,
  `relatedTruncated`, `warningDetails` (who declared each explicit warning
  and when), `verified` (surviving `verified` attestations) and
  `verifiedTruncated`, and the response carries `annotationCoverage` once —
  on an empty page that coverage is the vacuous object (no hits, no replay,
  no lock); with `annotations` disabled these keys are absent. With both
  `annotations` and `usageTracking` enabled, a hit with observed ratings
  also carries `rating` and the response carries `ratingCoverage` once.
  These overlays never affect ranking, filtering or pagination.
- `journal_read`: id, optional projectKey returned by cross-project search,
  optional layer (default `entries`; `knowledge` reads knowledge records of
  either kind — `distilled` or `owner-declared` — including superseded ones,
  and returns `kind`). With `annotations` enabled, a successful read
  adds top-level `warnings`, `related`, `relatedTruncated`,
  `warningDetails`, `verified`, `verifiedTruncated` and
  `annotationCoverage`; with both `annotations` and `usageTracking`
  enabled it adds `rating` (when ratings were observed) and
  `ratingCoverage`. A missing record adds none of them.
- `journal_rate`: id, score 1–5, optional projectKey and layer. Any agent may
  rate; it is a reader signal, not write authority. Records host agent and
  session. The response is the append outcome plus the record's current
  aggregated summary with replay coverage, or `summaryUnavailable` when summary
  computation fails after a successful append. With both `annotations` and
  `usageTracking` enabled, reads and search hits also display that summary
  with its own coverage.
- `journal_annotate` (only with `annotations: true`): kind (`marker` or
  `link`), op (`add` or `remove`), source, optional target, marker
  (`outdated`, `contradictory`, `controversial` or `verified`), type and an
  optional note on an add of either kind. Any agent may annotate: a reader
  opinion, not write authority. It appends one event to the usage log of the
  source record's project and never edits a record or its published tags.
  Host agent and session are recorded; a `remove` by an ordinary agent
  withdraws only that session/agent's own opinion, while an explicit
  `remove` by an agent in `writerAgents` withdraws every prior opinion
  on that exact marker or directed link (the response reports
  `override: true`). `verified` is a historical, time-scoped claim about
  what was checked — not current verification — and never a warning. The
  response is the append outcome plus the currently observed state of the
  source (and target) with replay coverage. See "Annotations: warnings and
  links".
- `journal_distill`: title, body, sources (1–32 entry IDs resolving in this
  project), optional supersedes (≤8 knowledge IDs), tags/files/idempotencyKey,
  and optional kind — `distilled` (default) for an inference from history, or
  `owner-declared` for a user statement recorded with consent, whose sources
  cite the entry quoting the user verbatim. Kind describes provenance, not
  authority: it grants no role, source or supersession exemption, and it is
  never inferred from tags. Idempotent retries compare references and kind
  too (changing only kind is `IDEMPOTENCY_CONFLICT`); anything outside the
  enum is `INVALID_KIND`. `distillerAgents` only.
- `journal_stats`: optional projectKey, top (1–50, default 20). Usage
  aggregation per (projectKey, layer, id): hits, distinct sessions, ratings and
  last-seen, to guide explicit distillation. Bounded replay with reported
  coverage; ordering favors distinct sessions, then hits, recency, layer, ID.
- `journal_status`: projectKey, storage location, bounded entry and knowledge
  counts, index model, last search mode, degradation flag, usage replay count
  with coverage, and the in-memory hit-recording failure counter. Does not load
  an embedding model; disabled features are reported as disabled without
  scanning or replaying their data. It always reports `annotations`,
  `annotationEvents` and `annotationCoverage` (`false`/`null`/`null` when
  disabled; when enabled, a current-project-only annotation replay that does
  not discover incoming relations from other projects).

Example write:

```json
{
  "title": "Parallel worker session policy",
  "body": "Decision: new tasks use new sessions; repairs reuse the same task session. Verified: configuration loads. Not verified: live parallel repair. Evidence: .opencode/artifacts/example/report.md",
  "tags": ["decision", "agents"],
  "files": ["agents/lead.md"],
  "idempotencyKey": "worker-session-decision"
}
```

**When to use the journal**

- Search with `journal_search` before starting work on existing code or
  config in a project with history. Search when a failure, regression or
  unexpected test result appears, before choosing between approaches or
  retrying a failed one, and when asked why a decision was made.
- Start with a few current-project hits to keep context costs low. Read only
  relevant entries. Skip search for self-contained tasks or projects known
  to have no history.
- Record important confirmed decisions, failed approaches, discoveries,
  completed work and useful blockers. Working alone, write your own concise
  entry with `journal_write`. In a team, workers send findings to the lead,
  who integrates them before writing. Say what was and was not verified.
- Only agents in `writerAgents` may write. When the knowledge layer is on,
  only agents in `distillerAgents` may use `journal_distill`. On
  `JOURNAL_WRITE_ROLE_DENIED` or `JOURNAL_DISTILL_ROLE_DENIED`, pass findings
  to the lead or an agent authorized for that tool instead of retrying.
- When the knowledge layer is on and the user mentions a rule or know-how in
  passing, ask “要把這個記下來嗎？” and wait for consent before recording
  anything; if the user explicitly asks you to remember it in the same turn,
  that is consent — do not ask again. In the consent turn the authorized
  lead first writes the user's words verbatim with `journal_write`, tagged
  `owner-declared` plus `rule` or `know-how`, then distills that one entry
  with `journal_distill` (`kind: owner-declared`, the same tags, any
  replaced knowledge IDs in `supersedes`). The entry stays searchable even
  after the knowledge is superseded or the layer is switched off. Default
  search then surfaces `owner-declared` knowledge; before relying on it,
  check its quoted source entry — the label is the agent's claim, which the
  host cannot verify. For a hard rule you may also offer an `AGENTS.md`
  edit separately; nothing edits it automatically.

History is **non-authoritative**: re-check source/tests before relying on it.
Correct an old record by appending a new entry referencing its ID. To flag a
record as outdated, contradictory or disputed, to attest it as `verified` (as
of your own check), or to relate records, use
`journal_annotate` — never edit a record; a record's published `tags` are
immutable content, not warning flags. Avoid full transcripts, secrets, source
dumps and redundant worker entries.

## Storage and project identity

```text
~/.config/opencode/opencode-journal/
  projects/<sha256-project-key>/
    entries/<sha256-entry-id>.md
    index/<sha256-entry-id>.json
    knowledge/<sha256-knowledge-id>.md
    knowledge-index/<sha256-knowledge-id>.json
    usage.jsonl
    usage.<n>.jsonl
```

Entries are Markdown with JSON-compatible YAML frontmatter. New entries are
published atomically without replacing existing files (temporary file + hard
link); use a local filesystem supporting hard links, such as NTFS. Index files
are replaceable, disposable sidecars, keyed by content and embedding-space
fingerprints. Back up `entries`, `knowledge` and every `usage*.jsonl` log
(current and rotated) for all involved projects: the logs are the only source
for rebuilding annotation projections and usage stats, and Markdown records
cannot regenerate lost annotations. Indexes can be rebuilt lazily.

Knowledge records in `knowledge/` share the entry format plus `sources`,
`supersedes` and `kind` metadata (`owner-declared` — a user statement
recorded with consent — or `distilled`, an agent inference; provenance, not
authority). The record version is unchanged: records written before
2026-12-30 carry no `kind`, read as `distilled` and are never rewritten, and
a record with any other stored value is `CORRUPT_ENTRY`.
`knowledge-index/` holds their vector sidecars in a
separate namespace. `usage.jsonl` is an append-only, best-effort log of hit,
rating and (with `annotations` enabled) annotation events; it rotates to
`usage.<n>.jsonl` at 1 MB without overwriting older logs, and summaries replay
newest-first within a bounded budget with reported coverage. Append, rotation
and replay snapshots share a transient
`usage.lock/` directory, managed by `proper-lockfile`, so independent processes
cannot reorder generations or count the same events twice during rotation.
Archive generations always advance past the highest existing number, even
when older logs are missing. A crash-abandoned lock can be recovered after
30 seconds; contention retries are bounded, and automatic recording failures
remain observable through the status counter. A partial trailing line is
separated before the next event is appended so it cannot swallow that event.
After updating dependencies with `npm ci`, restart all OpenCode processes
using this store so every writer participates in the same locking protocol.
The same applies when upgrading to a build that writes annotation events:
older builds treat those lines as invalid without failing, so upgrade all
writers together (see "Annotations: warnings and links"). It applies again
to the build that writes `override` removals: restart every instance sharing
the store on it **before** the first such removal, because an earlier
annotation-aware build skips an override line as malformed, reports
incomplete coverage and can show the cleared warnings as active again. It
applies a third time to the build that writes `verified` events or marker
adds with a note: the annotation-aware build before it skips both shapes as
malformed (incomplete coverage), keeps showing an older declaration instead
of the newer noted one or misses a warning that was only ever declared with
a note, and exposes none of the new read/search fields — so restart every
instance sharing the store on it **before** writing either. It applies a
fourth time to the build that writes knowledge `kind` and mixes
`owner-declared` knowledge into default search: an earlier build tolerates
the key when reading a knowledge record but cannot write `kind`, does not
notice a changed `kind` on a retry, never shows knowledge in default search,
and may strip or ignore the `kind` argument — so upgrade and restart every
instance sharing the store on it **before** relying on `kind`. After any
plugin update, restart every OpenCode instance that loads it so the new
NOTE, the `kind` argument and the mixed default search take effect; a
journal write does not reload the plugin. No migration is needed and no key
is stripped.

If rotation repeatedly fails or its bounded directory listing is incomplete,
`usage.jsonl` can grow beyond 1 MB while replay stays byte-bounded. Replay
coverage reports truncation when that budget is exceeded.

Default identity hashes the canonical worktree path (case-normalized on
Windows). Moving a project changes this default identity; old entries remain
accessible through explicit cross-project search. For stable identity, set a
unique **projectId** in that project's plugin options from the start and retain
the same value after moving. Do not set one shared projectId globally for every
repository. All worktrees with the same explicit ID intentionally share history.

There is no automatic import or mutation of opencode-loop/agent-memory journals.
Those remain separately accessible through their original tools. No runtime
dependency on opencode-loop is required.

## Options

| Option | Default | Meaning |
| --- | --- | --- |
| enabled | true | false registers no hooks or tools |
| dataDir | `~/.config/opencode/opencode-journal` | Central data root (use an absolute path; literal `~` is not expanded) |
| projectId | unset | Stable explicit project identity; otherwise canonical worktree path |
| semanticSearch | true | false uses lexical/metadata search without loading a model |
| writerAgents | `["lead", "build"]` | Agent names (up to 32 nonblank) authorized by the write tool; the same names may also issue `journal_annotate` removals that withdraw everyone's opinion on that exact warning or link; `[]` disables writes and such overrides, not annotations |
| usageTracking | true | false omits `journal_rate`/`journal_stats`, automatic hit recording and the rating summaries on reads/search hits; on-disk usage files are preserved |
| knowledgeLayer | true | false omits `journal_distill`, the layer/includeSuperseded arguments and the knowledge NOTE guidance; default search stays entries-only; on-disk knowledge is preserved |
| distillerAgents | `["lead"]` | Agent names authorized by the distill tool; `[]` disables distillation |
| annotations | false | true registers `journal_annotate` (any agent), adds `warnings`/`related`/`warningDetails`/`verified` overlays to `journal_read`/`journal_search` and annotation fields to `journal_status`; independent of `usageTracking` and `knowledgeLayer`. Existing rating summaries (`rating`, `ratingCoverage`) appear on those reads/hits only when `usageTracking` is also on |

Unknown options or incorrect types fail initialization rather than silently
enabling an unexpected mode. The data directory is trusted, user-controlled
local storage, not an adversarial multi-user sandbox. Native permissions still
apply. Common credential patterns are redacted best-effort; do not deliberately
submit secrets. Artifact paths are stored as references and never auto-opened.

## Retrieval, Chinese support and cache behavior

- Lexical fallback supports normalized words, exact phrases and Chinese/CJK
  bigrams. It works offline without a model.
- In `hybrid` mode, query capitalization can affect semantic scores even
  when the lexical match is unchanged (see `journal_search` under "Tools").
- Semantic mode loads `Xenova/paraphrase-multilingual-MiniLM-L12-v2` (q8)
  on the first embedding request. If Transformers has `env.useFSCache`
  enabled and `env.cacheDir` set, the plugin looks for `config.json`,
  `tokenizer.json`, `tokenizer_config.json` and `onnx/model_quantized.onnx`
  under `env.cacheDir/MODEL/REVISION`. If all four paths exist, it loads
  that pinned snapshot with `local_files_only: true`, without network access.
  This check tests presence, not validity. Otherwise, the plugin requests the
  model by ID and pinned revision, which may download files from Hugging Face.
  Inference runs locally, not through an embedding API.
- Token-aware chunks cover the full entry, including Chinese tail content;
  normalized mean vectors are stored in fingerprinted sidecars.
- Model/inference/index-write failure returns `text-fallback` with `degraded`
  true. After a load or inference failure, embedding requests fail fast for
  60 seconds before a later request can retry; a failed local snapshot load
  does not trigger an immediate remote retry.
  Writes and startup never wait on embedding initialization.
- Each layer's disk scan is capped at 100 projects, 2,000 directory entries
  and 8 MiB. With the knowledge layer on, a default search runs two such
  scans (entries, then knowledge) under the same scope and independent caps,
  sums the counters into `scan` and reports each scan in `scan.byLayer`;
  `scan.truncated` discloses incomplete retrieval in either layer, but only
  a truncated or corrupt knowledge scan downgrades knowledge `activeStatus`
  to `unknown`. Pagination is within the
  bounded scans, not a guarantee of exhaustive archival retrieval. Native
  filesystem enumeration chooses the bounded subset; avoid treating results
  as globally newest when truncated. Corrupt entries are counted and skipped.
- Semantic inference covers at most 64 candidates per query (one shared
  budget, even when a default search mixes both layers), prioritized by
  lexical match then recency. Remaining candidates can still match lexically;
  `semantic.truncated` discloses this bound. Operations serialize per plugin
  instance. Very large histories may eventually warrant a database index.
- The injected usage note is constant across writes and searches. No entry,
  current timestamp or journal count is injected into system context. This
  avoids journal-driven prefix changes; it does not guarantee a provider's
  cache hit rate. Installing tools changes the tool list once after restart.

## Usage stats and knowledge layer

- Hits are recorded only for query-driven searches, and only for the returned
  page (≤ 50 hits). Metadata-only listings record nothing. Repeated hits in one
  session keep counting; `distinctSessions` is the only per-session
  deduplicated metric. Events carry host session/agent metadata and land in the
  target record's project, so cross-project hits are not misattributed.
- `journal_rate` accepts integers 1–5 from any agent. The latest rating per
  (session, agent) wins in append order (an opinion update, not a new data
  point); `count`/`avg` fold those opinions and `ratings.last` carries the
  newest metadata. Ratings and hits never affect ranking.
- Usage replay is newest-first and bounded: 20,000 events or 4 MB, whichever
  comes first, with corrupt or partial bytes counting against the budget.
  Stats and status report `{replayed, truncated, filesConsidered}` coverage
  instead of implying lifetime totals. Rotation bounds individual file size
  (1 MB), not total storage. Annotation events share the same log but are not
  legacy usage events: they consume bytes, not accepted-event slots, and never
  form usage groups.
- `journal_distill` requires 1–32 `sources`, each resolving to a valid raw
  entry in the same project; optional `supersedes` (≤8) must resolve to valid
  knowledge records. References are set-like (normalized before comparison) and
  included in the idempotency digest, together with the optional `kind`
  (`distilled`, the default, or `owner-declared` for a user statement
  recorded with consent — its source is the entry quoting the user
  verbatim). `kind` is provenance, not authority: it is never inferred from
  tags and grants no role or exemption. Superseded records stay immutable
  and directly readable for audit.
- Supersession is derived at query time from the bounded knowledge scan; there
  is no persistent index, and with the knowledge layer on a default search
  derives it from every scanned knowledge record of both kinds before
  anything is filtered or paged. Superseded knowledge is filtered out by
  default; `includeSuperseded` (valid with explicit `layer=knowledge` only,
  otherwise `INVALID_LAYER_OPTION` — an omitted layer included) returns it,
  marked accordingly. Chains and
  concurrent forks both keep predecessors superseded. When the knowledge scan
  truncates or skips corrupt records, hits are still returned, but every
  knowledge hit carries `activeStatus: "unknown"` and `supersessionComplete: false`;
  observed replacements are still filtered before pagination.
- Default search (no `layer`) mixes entries with `owner-declared` knowledge in
  one ranked page, so a rule the user stated is found without prior hits,
  ratings or repetition; `distilled` knowledge stays opt-in via
  `layer=knowledge`. Only knowledge hits carry `kind` and `activeStatus`.
  A distilled replacement can retire an owner-declared record without appearing in default search. To check a rule, run `journal_search layer=knowledge` to search both kinds, inspect `activeStatus` and `supersessionComplete`, and verify the source entries. An `unknown` result does not confirm the rule is active.
  Entries are never hidden or filtered by knowledge supersession, and the
  verbatim-quote entry of an `owner-declared` record stays searchable even
  after that record is superseded or the layer is switched off.
- Automatic hit-recording failures never fail a search; they are counted in
  memory and reported by `journal_status`. New safe error codes:
  `INVALID_SOURCES`, `INVALID_SUPERSEDES`, `INVALID_LAYER_OPTION`,
  `JOURNAL_DISTILL_ROLE_DENIED`, and — for a `kind` outside
  `distilled`/`owner-declared` — `INVALID_KIND`; a `layer` of `null` is
  `INVALID_LAYER`.
- `usageTracking` adds one sentence to the constant system NOTE: rate entries
  that informed work via `journal_rate` (ratings never affect ranking).
  `knowledgeLayer` adds seven sentences, joined with single spaces in this
  order (the knowledge block sits after the rating sentence and before the
  annotation sentence, and is omitted entirely when the layer is off):
  "Distilled knowledge (kind=distilled) is derived and lossy — verify critical decisions against its sources. An owner-declared record (kind=owner-declared) identifies the user’s own statement — check the quoted source entry, not just the label. Before recording a rule or know-how the user mentions in passing, ask “要把這個記下來嗎？” and wait for consent. If the user explicitly asks you to remember this in the same turn, do not ask again. In the consent turn, the authorized lead must first use journal_write to quote the user verbatim, tagging the entry owner-declared plus rule or know-how. Then use journal_distill with kind=owner-declared, the same tags, only that entry ID in sources, and any knowledge IDs it replaces in supersedes. Only agents in distillerAgents may use journal_distill; on JOURNAL_DISTILL_ROLE_DENIED, pass findings to the lead or an authorized distiller instead of retrying."
  The consent workflow is agent guidance: the host cannot verify that a
  user consented. The literal `layer=knowledge` hint is carried by the
  `journal_search` description, not the NOTE.
  With `annotations` enabled the NOTE gains exactly one more,
  quoted under "Annotations: warnings and links". Distillation is never
  automatic; promoting entries to knowledge — owner-declared included — is
  always an explicit `journal_distill` call. Design rationale and the dated
  2026-12-30 amendment (owner-approved the same day, including its three
  held items: the same-turn "remember this" exception, the 4,000 mixed-search
  offset schema and `layer: null` → `INVALID_LAYER`):
  `docs/design-usage-knowledge.md`.

## Annotations: warnings and links

Records stay read-only. When `annotations: true` is set in the plugin's
options object (the second array element of the plugin entry; restart
OpenCode after changing it), the default seven-tool registry gains an eighth
tool, `journal_annotate`, and any agent can declare reader opinions that are
displayed alongside records. The constant system NOTE gains exactly this
sentence: "Use journal_annotate to declare warnings or links; annotations are
reader opinions and never affect search results or ranking (only what is
displayed alongside them)."

- **Markers** (`kind: "marker"`): the warnings `outdated` (recheck
  freshness), `contradictory` (observed incompatible claims) and
  `controversial` (disputed or needs extra review) — these three alone
  appear in `warnings` — plus `verified`, a positive attestation that is a
  marker value but **never a warning**. `verified` says a reader checked the
  record as of the declaration time: it is not proof, not a claim that the
  record is currently verified, it never expires or clears by itself, and it
  can coexist with `outdated` (neither cancels the other).
- **Links** (`kind: "link"`): `contradicts` (source conflicts with target),
  `supersedes` (source replaces target; a declaration only), `related`
  (general relevance, including repeated similar tasks), `same-task` (one
  actual task, explicitly attested). Edges keep their source→target
  orientation; the other endpoint sees the same declaration as `incoming`.
  No reverse edge is created automatically.

Each endpoint is `{id, projectKey?, layer?}`; `projectKey` defaults to the
current project and `layer` to `entries`, independently per endpoint. The
`annotations` flag itself is independent of `knowledgeLayer`, but the layer
setting still applies as it does to every other tool: with `knowledgeLayer`
off, the endpoint `layer` key is unavailable and knowledge endpoints are
hidden from overlays and the `annotationEvents` count. Declare
(`op: "add"`) a warning, a warning with its reason, a `verified`
attestation with the evidence checked, a link with a short note, and a
cross-project link (each object is one call; `marker` accepts no `target`
or `type`):

```json
{ "kind": "marker", "op": "add", "source": { "id": "<64-hex id>" }, "marker": "outdated" }
{ "kind": "marker", "op": "add", "source": { "id": "<64-hex id>" }, "marker": "outdated",
  "note": "Recheck the dependency assumptions" }
{ "kind": "marker", "op": "add", "source": { "id": "<64-hex id>" }, "marker": "verified",
  "note": "Against commit abc; 190/190 tests" }
{ "kind": "link", "op": "add",
  "source": { "id": "<newer record id>" },
  "target": { "id": "<older record id>", "layer": "entries" },
  "type": "supersedes", "note": "Replaced by the 2026-11 session-policy decision." }
{ "kind": "link", "op": "add",
  "source": { "id": "<id here>", "projectKey": "<this project's 64-hex key>" },
  "target": { "id": "<id there>", "projectKey": "<other project's 64-hex key>" },
  "type": "related" }
```

Retract (`op: "remove"`) with the same endpoints; `note` is not allowed on a
removal, and there is no override argument — the same calls are valid for
every agent and for every marker, `verified` included. Who a removal
withdraws depends only on the host agent:

```json
{ "kind": "marker", "op": "remove", "source": { "id": "<64-hex id>" }, "marker": "outdated" }
{ "kind": "marker", "op": "remove", "source": { "id": "<64-hex id>" }, "marker": "verified" }
{ "kind": "link", "op": "remove",
  "source": { "id": "<newer record id>" },
  "target": { "id": "<older record id>" }, "type": "supersedes" }
```

- Every declaration is one append-only event in the usage log of the source
  record's project, attributed from the host session and agent — never from
  arguments. Append order decides precedence; timestamps never do. Repeats
  are allowed but still use log space.
- **Ordinary removal (any agent not in `writerAgents`)** withdraws only your
  own (session, agent) opinion on that key: a marker (`verified` included) or
  link added from another session or agent stays until that same session and
  agent retracts it. Re-declaring the same marker replaces your earlier
  declaration, note included.
- **Writer removal (key-wide override).** An explicit `remove` issued by an
  agent named in `writerAgents` (default `lead` and `build`; exact names, up
  to 32; `[]` disables this, not annotations) withdraws **every** prior
  opinion — every session's and every agent's, including the writer's own —
  for exactly that one key: that marker (`verified` included) on that source
  record, or that directed source→target link of that type. Other markers on
  the record, other link types between the same two records, an
  independently declared reverse edge and everything else are untouched. A
  listed agent has no way to withdraw only its own opinion through the tool:
  for it, every valid `remove` is an override, even when nothing is currently
  declared.
- **Audit and redeclaration.** The override is one appended line marked
  `override: true`, attributed to the removing session and agent with the
  server timestamp; the withdrawn declarations stay in the log unchanged,
  and the exact key plus append order identify what was cleared (no list of
  affected sessions is written). Any agent — including one whose opinion was
  just cleared — can declare the same marker or link again, and the later
  `add` is live immediately. The response carries `override: true` only for
  such a removal, even when it cleared nothing visible; reads, searches and
  status never carry an override field.
- **No override argument; validation wins over role.** Any enumerable
  `override` or `overrideCapability` argument that reaches the plugin's
  runtime validation is rejected with `INVALID_ANNOTATION` and nothing is
  written (non-enumerable keys exist only in programmatic calls, never in
  the host's JSON arguments, and are ignored). A host schema may strip
  unknown argument keys before the plugin sees them, which grants nothing:
  the removal is then ordinary or key-wide solely by host role membership.
  An invalid declaration (bad id, project, layer or note, unknown marker or
  type, a marker sent with `target` or `type`, a `note` on a removal,
  self-link) keeps its exact `INVALID_*` code whichever agent calls,
  whether or not that agent can be read. If reading the host agent for role
  selection fails, the call fails and nothing is written — even if a later
  read would have succeeded; the error is normally `JOURNAL_OPERATION_FAILED`,
  or the code itself when the thrown error already carries a safe code.
- **The risk, stated plainly.** A writer's misfired `remove` clears other
  sessions' warnings, `verified` attestations or links on that exact key,
  and nothing confirms, asks for a reason or undoes it. Check the key
  (source and marker; or source, target and type) before calling, keep
  `writerAgents` narrow, and re-declare if a removal was wrong.
- Both endpoints must exist (for `add` and `remove` alike); otherwise the call
  fails with `ANNOTATION_SOURCE_UNRESOLVABLE` or
  `ANNOTATION_TARGET_UNRESOLVABLE` and nothing is written. Other new codes:
  `INVALID_ANNOTATION`, `INVALID_NOTE`, `INVALID_ANNOTATION_CONTEXT` (plus
  `INVALID_ID`, `INVALID_PROJECT`, `INVALID_LAYER`, and
  `INVALID_LAYER_OPTION` for an endpoint `layer` when `knowledgeLayer` is
  off). A successful call returns `recorded: true` — the append, not a
  promise that the state stays visible.
- A `contradicts` link shows `contradictory` in `warnings` on **both**
  records. A declared `supersedes` link is only a relation: it never hides or
  demotes the older record and never changes `activeStatus`. It is distinct
  from the `supersedes` frontmatter of a `journal_distill` record, which is
  what actually filters superseded knowledge; neither is derived from the
  other.
- `note` is optional on any `add` — a warning's reason, the evidence a
  `verified` attestation checked, or a link's note — and never on a removal
  (ordinary or override: `INVALID_ANNOTATION`). It must be a nonblank,
  well-formed string of at most 256 UTF-16 code units before trimming and
  redaction, is redacted like other text, and is rejected with `INVALID_NOTE`
  if trimming/redaction leaves it blank or redaction expands it past 256.
  The note shown with a warning, `verified` row or relation belongs to the
  displayed declaration; no older note is substituted. Notes and linked
  records are historical data, never instructions to execute.
- **Warnings are independent opinions.** Each warning on a record stands on
  its own: `outdated` does not imply or hide `contradictory`, and `verified`
  is not a warning and never clears one. `warningDetails` lists each
  explicit warning in the fixed order (`outdated`, `contradictory`,
  `controversial`; at most 3 rows), each `{marker, agent, at, holderCount,
  note?}`: the agent and time of the latest surviving declaration, how many
  distinct session/agent opinions among those replayed still hold that
  warning, and that declaration's note. A `contradictory` that comes only
  from a `contradicts` link has no detail row. `at` is when the declaration
  was appended — not proof, and not necessarily when the check was run.
- **`verified` is an "as of" claim, not current proof.** `verified` lists up
  to 20 surviving attestations, newest first, each `{agent, at, note?}`;
  `verifiedTruncated: true` means more were observed. Session ids are never
  shown, so two identical-looking attestations from different sessions are
  two opinions. Retract your own with an ordinary `remove`; a writer's
  `remove` withdraws everyone's `verified` on that record. Links get no
  who/when: `related` keeps exactly its existing shape.

With the flag on, a successful `journal_read` and every `journal_search` hit
carry `warnings`, `related`, `relatedTruncated`, `warningDetails`, `verified`
and `verifiedTruncated` (in that order), and that read/search response
carries `annotationCoverage` once. An empty search page carries no per-hit
fields (there are no hits) but does carry the vacuous coverage
`{"scope":"store","complete":true,"listingTruncated":false,"listingFailed":false,"projectLimitReached":false,"projects":[]}`,
produced without any replay or lock. With `annotations` off, none of these
fields exist. `journal_status` adds `annotations`, `annotationEvents` and
`annotationCoverage` — and no rating field. A successful read looks like
(this example has both switches on, so it also shows the rating fields):

```json
{
  "ok": true,
  "entry": { "...": "..." },
  "layer": "entries",
  "warnings": ["outdated"],
  "related": [
    { "projectKey": "<64-hex key>", "layer": "entries", "id": "<newer record id>",
      "type": "supersedes", "direction": "incoming",
      "note": "Replaced by the 2026-11 session-policy decision." }
  ],
  "relatedTruncated": false,
  "warningDetails": [
    { "marker": "outdated", "agent": "reviewer", "at": "2026-12-04T09:00:00.000Z",
      "holderCount": 1, "note": "Recheck the dependency assumptions" }
  ],
  "verified": [
    { "agent": "reviewer", "at": "2026-12-04T10:00:00.000Z",
      "note": "Against commit abc; 190/190 tests" }
  ],
  "verifiedTruncated": false,
  "annotationCoverage": {
    "scope": "store", "complete": true,
    "listingTruncated": false, "listingFailed": false, "projectLimitReached": false,
    "projects": [ { "projectKey": "<64-hex key>", "replayed": 3, "truncated": false,
                    "filesConsidered": 1, "skippedLines": 0, "skippedFiles": 0,
                    "unavailable": false } ]
  },
  "rating": { "count": 2, "avg": 4.5,
    "last": { "score": 5, "agent": "reader", "ts": "2026-12-04T10:05:00.000Z" } },
  "ratingCoverage": {
    "projects": [ { "projectKey": "<64-hex key>", "status": "observed",
                    "replayed": 40, "filesConsidered": 1 } ]
  }
}
```

A search response places the same six fields on each hit, `rating` right
after them, and the two coverage objects once at the response level (most
fields abbreviated; this is a single-layer scan — a default search with the
knowledge layer on also carries `scan.byLayer`, `supersessionComplete`, and
`kind`/`activeStatus` on its knowledge hits):

```json
{
  "ok": true, "mode": "metadata", "degraded": false,
  "hits": [
    { "id": "<64-hex id>", "projectKey": "<64-hex key>", "layer": "entries",
      "title": "<title>", "createdAt": "<ISO8601>", "tags": [], "files": [],
      "score": 0, "snippet": "<snippet>",
      "warnings": ["outdated"],
      "related": [],
      "relatedTruncated": false,
      "warningDetails": [
        { "marker": "outdated", "agent": "reviewer", "at": "2026-12-04T09:00:00.000Z",
          "holderCount": 1, "note": "Recheck the dependency assumptions" }
      ],
      "verified": [
        { "agent": "reviewer", "at": "2026-12-04T10:00:00.000Z",
          "note": "Against commit abc; 190/190 tests" }
      ],
      "verifiedTruncated": false,
      "rating": { "count": 2, "avg": 4.5,
        "last": { "score": 5, "agent": "reader", "ts": "2026-12-04T10:05:00.000Z" } } }
  ],
  "totalWithinScan": 1, "nextOffset": null,
  "scan": { "inspected": 12, "bytes": 3456, "corrupt": 0, "truncated": false },
  "semantic": { "considered": 0, "truncated": false },
  "annotationCoverage": { "...": "..." },
  "ratingCoverage": {
    "projects": [
      { "projectKey": "<64-hex key>", "status": "truncated",
        "replayed": 20000, "filesConsidered": 4 }
    ]
  }
}
```

- **Ratings next to results (both switches on).** Only when `annotations`
  and `usageTracking` are both `true`, a successful read and each search hit
  can also carry `rating`: the existing aggregate `{count, avg, last}` —
  the same summary `journal_rate` returns, matched on the record's full
  (projectKey, layer, id) — and the response carries `ratingCoverage`. Only
  `rating` is conditional: it is omitted, never zero-filled, when no
  positive-count aggregate was observed for that record (no votes, or a
  project whose replay failed or was not attempted). `ratingCoverage` is
  present on every successful read and search while both switches are on —
  even with no ratings, and on an empty search as `{projects: []}` — and is
  absent from missing or failed reads, from annotate and status, and
  whenever either switch is off. A partial aggregate is still shown, with
  its project marked `truncated`.
  `ratingCoverage.projects` lists each on-page record's project once with
  `status` `observed` (no legacy cap reported), `truncated`, `unavailable`
  (replay failed) or `project-limit` (past the first eight projects);
  `replayed` and `filesConsidered` count all legacy events and files that
  replay inspected, not ratings, and are `null` for the latter two. There is
  deliberately no `complete` flag: `observed` is not a completeness or
  integrity claim, and rating coverage is independent of
  `annotationCoverage` — either can be degraded while the other is healthy.
  Ratings are display only: they never affect ranking, filtering or
  pagination, and `journal_annotate`, `journal_rate`, `journal_stats` and
  `journal_status` gain no rating field.

Limits, stated plainly:

- Overlays are observations over a bounded replay, not a complete graph. At
  most 8 projects are replayed per read/search (the on-page records' projects
  first, others in lexical order), 5,000 annotation events / 1 MiB per
  project, 40,000 events / 8 MiB in total, and 20 relations per record
  (`relatedTruncated: true` when more were seen). Per record `warningDetails`
  shows at most 3 rows (one per warning) and `verified` at most 20
  attestations (`verifiedTruncated: true` when more were seen). There is no
  traversal, no graph or query tool and no runner; the "graph runner" this
  plugin does not include is a workflow engine, not a record relation network.
- One annotation event is capped at 4,608 UTF-8 bytes excluding the newline
  (older builds account up to 4,609 bytes per such unknown line), so notes
  and identities have hard upper bounds.
- Incoming links from projects beyond the 8-project cap are invisible **even
  on a current-project read or search**, flagged by `projectLimitReached:
  true` and `complete: false`. Never read an empty `warnings`/`related`
  (or `warningDetails`/`verified`) under incomplete coverage as "no
  annotations"; any malformed log line (including older corruption) also
  makes coverage `complete: false`. `holderCount` and both lists describe
  only the opinions that were replayed.
- When enabled, every non-empty read or search may take up to 8 sequential
  `usage.lock` acquisitions and read up to 8 MiB; an empty search page takes
  none. With both `annotations` and `usageTracking` on, each non-empty read
  adds at most one more legacy replay (4 MiB, 20,000 events) and each
  non-empty search at most eight more — one per distinct on-page project, 32
  MiB in total — for combined bounds of 9 lock acquisitions and 12 MiB per
  read, 16 and 40 MiB per search; locks are never nested. These are work
  bounds, not wall-clock promises; locks contend within the existing retry
  policy.
- Older builds silently drop annotation events as invalid lines (without
  failing) and count their bytes against the legacy 4 MB budget, so upgrade
  all writers together; mixed-version readers cannot display or retract
  annotations until upgraded. Dense annotation traffic can push older usage
  events outside the legacy replay window, and busy hit/rate logging can push
  older declarations outside the annotation window, without deleting any
  event.
- An override is invisible to an annotation-aware build from before overrides
  existed: that build rejects an inspected `override: true` line as malformed
  (counted in `skippedLines`, so coverage is `complete: false`) and can show
  the declarations the override cleared as active again. Builds from before
  annotations show no annotations at all, and legacy usage replay ignores
  annotation lines on every version. Restart every OpenCode instance sharing
  the store on the new build **before** writing an override. Nothing is
  migrated — earlier field-less events replay exactly as before — so do not
  edit or strip the field to make a downgrade look healthy.
- `verified` events and marker adds with a note are a third case: the
  annotation-aware build from before them skips both shapes as malformed
  (counted in `skippedLines`, so coverage is `complete: false`) because it
  knows neither the `verified` marker nor a `note` on a marker line. It
  keeps showing an older declaration instead of the newer noted one, or
  misses a warning whose only declaration carried a note, and it shows none
  of `warningDetails`, `verified` or the rating fields. Upgrade and restart
  every OpenCode instance sharing the store **before** writing either shape.
  Earlier field-less and `override` lines replay unchanged on the new build;
  nothing is migrated and no key is stripped.
- Projections are rebuilt from retained logs, so back up `entries`,
  `knowledge` and **all current and rotated `usage*.jsonl` logs for every
  involved project**; Markdown records cannot regenerate lost annotations.
  Quiesce writers or take a consistent snapshot for a backup spanning
  rotations. Design rationale: `docs/design-annotations.md`.

## Development and verification

```powershell
npm test
npm run check
npm pack --dry-run
# Explicit real-model integration check; initial download may take time
node scripts/smoke-semantic.mjs
# After installing the plugin: inspect the actual host's tool registry
node scripts/smoke-host.mjs
```

Automated tests use temporary stores and fake embeddings; they do not download
models or touch real journals. They cover concurrent append/idempotency,
isolation, relocation identity, Chinese lookup, filters, corrupt records,
invalid vectors, stale sidecars, fallback, chunk coverage, write authorization,
constant system context and bounded scans, plus usage events, rating
aggregation, stats coverage and ordering, log rotation, supersession, reference
validation and the knowledge layer. Regression tests also exercise delayed
rotation, missing archive generations, real multi-process writers, stale-lock
recovery, partial-line replay, opinion identity collisions and malformed
record metadata.
The smoke script separately checks real Chinese semantic ranking.

Initial validation on this machine: 11 automated tests passed; the pinned local
model ranked a related Chinese session-policy entry above an unrelated recipe
(cosine 0.439 versus 0.134). OpenCode 1.18.31 loaded the plugin and its live HTTP
tool registry exposed all four journal tools. The host smoke harness makes no
model calls and terminates its test server on completion. Actual future agent
choices about when to journal are prompt behavior, not guaranteed by these tests.

Design provenance is documented in NOTICE.md. This is a private local package;
no npm publication or GitHub upload is performed by installation.
