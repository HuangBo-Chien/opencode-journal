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
with `"*": "deny"` need explicit allows for `journal_search`, `journal_read`
and `journal_status`. The plugin does not rewrite agent permissions.

Disable/uninstall: remove this plugin-array entry and restart. Historical
files remain; the plugin never deletes them automatically.

## Tools

- `journal_write`: title, body, optional tags/files/artifacts and idempotencyKey.
  Appends to the current project. Uses host sessionID and agent, not caller
  metadata. Exact retries with the same key in the same session are idempotent;
  changed content under that key is rejected. Without a key each write is a
  new historical event. Store evidence references as text, not imported files.
- `journal_search`: optional query, scope (`project` default or explicit `all`),
  tags (all match), files (any exact match), after/before (ISO timestamps,
  inclusive), limit (1–50, default 5), offset. Without query, list newest entries.
  Results contain short snippets, projectKey and ID; full bodies require read.
- `journal_read`: id, optional projectKey returned by cross-project search.
- `journal_status`: projectKey, storage location, bounded entry count, index
  model, last search mode and degradation flag. Does not load an embedding model.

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
```

Entries are Markdown with JSON-compatible YAML frontmatter. New entries are
published atomically without replacing existing files (temporary file + hard
link); use a local filesystem supporting hard links, such as NTFS. Index files
are replaceable, disposable sidecars, keyed by content and embedding-space
fingerprints. Back up `entries`; indexes can be rebuilt lazily.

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
constant system context and bounded scans. The smoke script separately checks
real Chinese semantic ranking.

Initial validation on this machine: 11 automated tests passed; the pinned local
model ranked a related Chinese session-policy entry above an unrelated recipe
(cosine 0.439 versus 0.134). OpenCode 1.18.31 loaded the plugin and its live HTTP
tool registry exposed all four journal tools. The host smoke harness makes no
model calls and terminates its test server on completion. Actual future agent
choices about when to journal are prompt behavior, not guaranteed by these tests.

Design provenance is documented in NOTICE.md. This is a private local package;
no npm publication or GitHub upload is performed by installation.
