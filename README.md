# opencode-journal

Standalone OpenCode journal plugin for on-demand historical retrieval. No
memory blocks, graph runner, automatic transcript capture, or model-based
summary calls. Built for the locally verified OpenCode **1.18.31** legacy
plugin-function API (`@opencode-ai/plugin`), not `@opencode/plugin` v2.

## Install locally

```powershell
# Run in this package directory
npm ci
npm test
```

Add this entry to the existing **plugin** array (preserve other plugins) in
`~/.config/opencode/opencode.jsonc`:

```json
[
  "file:///D:/opencode-journal/src/index.mjs",
  { "semanticSearch": true }
]
```

The snippet is ONE entry in the array, not a complete configuration file.
Quit and restart OpenCode. `lead` and `build` can write by default; other
agents may read subject to their normal tool permissions. Researcher agents
with `"*": "deny"` need explicit allows for `journal_search`, `journal_read`,
`journal_status`, `journal_rate` and `journal_stats`. The plugin does not
rewrite agent permissions.

Disable/uninstall: remove this plugin-array entry and restart. Historical
files remain; the plugin never deletes them automatically.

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
  after/before (ISO timestamps, inclusive), limit (1–50, default 5), offset,
  layer (`entries` default or `knowledge`; the layers are never mixed). Without
  query, list newest entries.
  Results contain short snippets, projectKey, layer and ID; full bodies require
  read. Knowledge hits carry `activeStatus` (`active`, `superseded` or
  `unknown`) and the response reports `supersessionComplete`; superseded
  knowledge is hidden unless `includeSuperseded` (knowledge layer only).
- `journal_read`: id, optional projectKey returned by cross-project search,
  optional layer (default `entries`; `knowledge` reads distilled records,
  including superseded ones).
- `journal_rate`: id, score 1–5, optional projectKey and layer. Any agent may
  rate; it is a reader signal, not write authority. Records host agent and
  session. The response is the append outcome plus the record's current
  aggregated summary with replay coverage, or `summaryUnavailable` when summary
  computation fails after a successful append.
- `journal_distill`: title, body, sources (1–32 entry IDs resolving in this
  project), optional supersedes (≤8 knowledge IDs), tags/files/idempotencyKey;
  idempotent retries compare references too. `distillerAgents` only.
- `journal_stats`: optional projectKey, top (1–50, default 20). Usage
  aggregation per (projectKey, layer, id): hits, distinct sessions, ratings and
  last-seen, to guide explicit distillation. Bounded replay with reported
  coverage; ordering favors distinct sessions, then hits, recency, layer, ID.
- `journal_status`: projectKey, storage location, bounded entry and knowledge
  counts, index model, last search mode, degradation flag, usage replay count
  with coverage, and the in-memory hit-recording failure counter. Does not load
  an embedding model; disabled features are reported as disabled without
  scanning or replaying their data.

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

Record important confirmed decisions, failed approaches, discoveries, completed
work and useful blockers. Lead integrates worker reports before recording.
History is **non-authoritative**: re-check source/tests before relying on it.
Correct an old record by appending a new entry referencing its ID. Avoid full
transcripts, secrets, source dumps and redundant worker entries.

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
fingerprints. Back up `entries` and `knowledge`; indexes can be rebuilt lazily.

Knowledge records in `knowledge/` share the entry format plus `sources` and
`supersedes` metadata; `knowledge-index/` holds their vector sidecars in a
separate namespace. `usage.jsonl` is an append-only, best-effort log of hit and
rating events; it rotates to `usage.<n>.jsonl` at 1 MB without overwriting
older logs, and summaries replay newest-first within a bounded budget with
reported coverage. Append, rotation and replay snapshots share a transient
`usage.lock/` directory, managed by `proper-lockfile`, so independent processes
cannot reorder generations or count the same events twice during rotation.
Archive generations always advance past the highest existing number, even
when older logs are missing. A crash-abandoned lock can be recovered after
30 seconds; contention retries are bounded, and automatic recording failures
remain observable through the status counter. A partial trailing line is
separated before the next event is appended so it cannot swallow that event.
After updating dependencies with `npm ci`, restart all OpenCode processes
using this store so every writer participates in the same locking protocol.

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
| writerAgents | `["lead", "build"]` | Agent names authorized by the write tool; `[]` disables writes |
| usageTracking | true | false omits `journal_rate`/`journal_stats` and automatic hit recording; on-disk usage files are preserved |
| knowledgeLayer | true | false omits `journal_distill` and the layer/includeSuperseded arguments; on-disk knowledge is preserved |
| distillerAgents | `["lead"]` | Agent names authorized by the distill tool; `[]` disables distillation |

Unknown options or incorrect types fail initialization rather than silently
enabling an unexpected mode. The data directory is trusted, user-controlled
local storage, not an adversarial multi-user sandbox. Native permissions still
apply. Common credential patterns are redacted best-effort; do not deliberately
submit secrets. Artifact paths are stored as references and never auto-opened.

## Retrieval, Chinese support and cache behavior

- Lexical fallback supports normalized words, exact phrases and Chinese/CJK
  bigrams. It works offline without a model.
- Semantic mode lazily loads the pinned local multilingual model
  `Xenova/paraphrase-multilingual-MiniLM-L12-v2`, q8. First use downloads model
  files from Hugging Face; inference runs locally, not through an embedding API.
- Token-aware chunks cover the full entry, including Chinese tail content;
  normalized mean vectors are stored in fingerprinted sidecars.
- Model/inference/index-write failure returns `text-fallback` with `degraded`
  true. The provider waits 60 seconds before retrying a failed initialization.
  Writes and startup never wait on embedding initialization.
- Disk scans are capped at 100 projects, 2,000 directory entries and 8 MiB.
  `scan.truncated` discloses incomplete retrieval. Pagination is within the
  bounded scan, not a guarantee of exhaustive archival retrieval. Native
  filesystem enumeration chooses the bounded subset; avoid treating results
  as globally newest when truncated. Corrupt entries are counted and skipped.
- Semantic inference covers at most 64 candidates per query, prioritized by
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
  (1 MB), not total storage.
- `journal_distill` requires 1–32 `sources`, each resolving to a valid raw
  entry in the same project; optional `supersedes` (≤8) must resolve to valid
  knowledge records. References are set-like (normalized before comparison) and
  included in the idempotency digest. Superseded records stay immutable and
  directly readable for audit.
- Supersession is derived at query time from the bounded knowledge scan; there
  is no persistent index. Superseded knowledge is filtered out by default;
  `includeSuperseded` (valid for `layer=knowledge` only, otherwise
  `INVALID_LAYER_OPTION`) returns it, marked accordingly. Chains and
  concurrent forks both keep predecessors superseded. When the scan truncates
  or skips corrupt records, hits are still returned, but every knowledge hit
  carries `activeStatus: "unknown"` and `supersessionComplete: false`;
  observed replacements are still filtered before pagination.
- Automatic hit-recording failures never fail a search; they are counted in
  memory and reported by `journal_status`. New safe error codes:
  `INVALID_SOURCES`, `INVALID_SUPERSEDES`, `INVALID_LAYER_OPTION`,
  `JOURNAL_DISTILL_ROLE_DENIED`.
- When enabled, the constant system NOTE gains two sentences: rate entries
  that informed work via `journal_rate` (ratings never affect ranking), and
  treat knowledge as derived and lossy, verified against its sources for
  critical decisions. Distillation is never automatic; promoting entries to
  knowledge is always an explicit `journal_distill` call.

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
