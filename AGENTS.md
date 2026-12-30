# Repository instructions

## Session workflow

- **Parallelize independent work**: when a task splits into 2+ independent
  subtasks with no shared state or ordering dependency, use the
  `dispatching-parallel-agents` skill to dispatch them concurrently instead of
  doing them sequentially.
- **Always load `dispatching-parallel-agents` first**: before any project
  exploration, modification, or testing, load the skill via the skill tool.
  Do not skip loading by pre-judging whether the task needs parallelism —
  load it even when the task is simple or tightly coupled. After loading,
  decide whether to dispatch per its guidelines; completing the work
  yourself is also acceptable.
- **Journal after research**: when a research direction is finished, record
  the run in the journal with `opencode-journal` — the pitfalls/lessons
  learned and the research results — so later sessions can find past dead
  ends and conclusions.

## Commands and verification

- Use Node.js >=22 and `npm ci` at the repository root. This is one ESM package
  with no build step. OpenCode 1.18.31 (V1) registers the file `src/index.mjs`
  in `plugin`; OpenCode 2.6.6 (V2) registers the directory `src/v2` in `plugins`
  with `package` and `options`. The root export remains `./src/index.mjs`.
- `npm test` runs Node's built-in test runner. Focus a file with
  `node --test test/plugin.test.mjs`, or a test with
  `node --test --test-name-pattern="worker write rejected" test/plugin.test.mjs`.
  `node --test test/plugin-v2.test.mjs` runs the V2 adapter tests.
  Tests use temporary stores and fake/disabled embeddings; keep them independent
  of real journals and model downloads.
- `npm run check` syntax-checks all five source files: `src/index.mjs`,
  `src/store.mjs`, `src/search.mjs`, `src/embeddings.mjs` and
  `src/v2/index.js`. It is not a lint/typecheck pass.
- `npm pack --dry-run` checks packaging. The `package.json` allowlist includes
  only `src/`, `README.md`, and `NOTICE.md` (plus npm's automatic metadata).
- Integration checks are separate: `node scripts/smoke-semantic.mjs` uses the
  real pinned Hugging Face model and may download it on first use;
  `node scripts/smoke-host.mjs` needs `opencode` on PATH and the plugin already
  configured in the host. It starts/stops a server and checks registration of
  four baseline tools via `/experimental/tool/ids`, not the full seven-tool
  default registry. It neither distinguishes V1 from V2 nor tests execution
  or permissions.

## Wiring and contracts to preserve

- `src/index.mjs` exports the legacy async plugin function `(context, options)`
  using pinned `@opencode-ai/plugin` 1.18.31. V1 tool `execute` returns a JSON
  string; V1 tests parse it directly.
- `src/v2/index.js` bridges the `@opencode/plugin` V2 API. Its default export
  is `{ id: 'opencode-journal', setup(ctx) }`. It reuses `JournalPlugin` and
  the legacy `tool` helper, forwards `ctx.options` and registers no tools or
  hooks if the plugin returns no tool registry.
  Convert legacy arguments to draft-7 JSON Schema, omitting `$schema` from
  `input`. Preserve names and descriptions; register via `ctx.tool.transform`
  and `editor.add` with `codemode: false`. Await `ctx.permission.assert` first:
  denial rejects before legacy execution. Forward the original arguments and
  context to `execute`; return the JSON string as `{ content }`. V2 tests
  parse `.content`. Append the legacy system note as text parts on V2
  `context` events.
- `src/index.mjs` owns schemas, strict option validation, role gates, and the
  system-note hook. The note must stay constant for a given configuration,
  independent of journal contents. Disabled features omit their tools/schema
  arguments and guidance without deleting data or scanning disabled layers.
- `src/store.mjs` owns immutable Markdown records and cross-process usage-log
  locking; `src/search.mjs` owns bounded retrieval and supersession. Preserve
  separate entry/knowledge namespaces, explicit truncation/coverage reporting,
  and ranking independent of usage statistics. See
  `docs/design-usage-knowledge.md` for policy rationale.
- Knowledge `kind` (2026-12-30 amendment, dated section in
  `docs/design-usage-knowledge.md`): `owner-declared` | `distilled` is
  validated, descriptive provenance — like tags, never authority. It grants
  no role, permission, source-validation or supersession exemption, is never
  inferred from tags and is not an instruction. `journal_distill` accepts it
  as an optional enum (default `distilled`) and stays `distillerAgents`-only;
  `kind` is in the digest and retry comparison, so changing only `kind` under
  one idempotency key is `IDEMPOTENCY_CONFLICT`. Invalid input is
  `INVALID_KIND`; an invalid stored value is `CORRUPT_ENTRY`; a missing
  stored key reads as `distilled` and is never rewritten. Record `version`
  stays 1 — never bump it (old readers would reject records), never strip or
  migrate keys, never edit old records. Mixed versions: an older plugin
  tolerates the key on an explicit knowledge read but cannot write, detect or
  mix it, and an old host may strip or ignore the argument — upgrade and
  restart every OpenCode instance sharing a journal before relying on `kind`.
- Mixed default search (same amendment): with `knowledgeLayer` on, an omitted
  `layer` scans entries then knowledge once each under the identical scope
  and independent caps and returns one ranked page of all entries plus only
  `owner-declared` knowledge not observed as superseded; explicit
  `layer=entries` and `layer=knowledge` stay isolated (`knowledge` covers both
  kinds and is the only way to surface `distilled`), `layer: null` is
  `INVALID_LAYER`, and `includeSuperseded` is legal only with explicit
  `layer=knowledge` (even `false` elsewhere is `INVALID_LAYER_OPTION`). Rank
  once: existing filters, one hybrid queue with one global 64-candidate
  budget, no kind/layer weighting, quotas or id deduplication; candidates
  carry their scan-origin layer, which also selects the sidecar namespace.
  Supersession derives from all scanned knowledge of both kinds before kind,
  filters or pagination, so a `distilled` replacement retires an owner
  declaration without appearing in default search. Only knowledge hits carry
  `kind` and `activeStatus`; `supersessionComplete` is top-level whenever
  knowledge was scanned (even on an empty page) and absent for entries-only;
  `scan` sums both scans and `scan.byLayer` reports each; only a truncated or
  corrupt knowledge scan yields `unknown` — an entries-only truncation never
  does, and `unknown` is never presented as active. Offset maximum 4,000 for
  mixed scans (2,000 at runtime for single-layer and in the disabled schema).
  Overlays join before layer-specific hit appends and never touch ranking.
  Raw entries are never hidden, mutated or deduplicated by tags or by
  knowledge supersession, including the verbatim-quote entry.
- The NOTE stays constant per configuration and V1/V2 share its bytes: the
  knowledge block is the seven pinned sentences (distilled is lossy;
  owner-declared identifies the user's statement — check the quoted source;
  ask “要把這個記下來嗎？” before recording a passing rule or know-how, with no
  re-ask on an explicit same-turn "remember this"; the consent-turn
  `journal_write` verbatim quote tagged `owner-declared` plus
  `rule`/`know-how`, then `journal_distill` with `kind=owner-declared`, that
  one source and any `supersedes`; the unchanged `distillerAgents` sentence),
  joined after the rating sentence and before the annotation sentence, with
  no journal text, role or session interpolation, and omitted entirely with
  `knowledgeLayer=false` (no owner guidance, `kind`, `layer` or
  `includeSuperseded` schema in a disabled path). The consent workflow is
  agent guidance, not host-verifiable consent or a reference-count rule; the
  label is an agent claim. No new tool, option, injection or automatic
  `AGENTS.md` edit; the separate `journal_annotate` `kind` vocabulary
  (`marker` | `link`) is unrelated and unchanged.
- Record publication uses temporary files plus hard links for atomic
  no-overwrite writes: test/store filesystems must support hard links. Vector
  sidecars are disposable; records are not. Usage append, rotation, and replay
  share the same cross-process lock.
- Annotations are opt-in (`annotations`, default `false`; restart required)
  and append-only: `journal_annotate` appends one event to the source
  record's project usage log and never edits a record or its published
  `tags`. Adds and ordinary removals have no role gate: any agent can declare
  or retract its own session/agent opinion. An explicit remove by a
  host-configured writer (exact `writerAgents` membership of the host
  `context.agent`, evaluated for `op: "remove"` only) appends an attributed
  key-wide override — one `override: true` line that withdraws every prior
  opinion for exactly that marker or directed edge; a later add by any agent
  is live again, and `writerAgents: []` disables overrides, not annotations.
  Role and stamp are never tool inputs: any enumerable
  `override`/`overrideCapability` arg that reaches runtime validation is
  `INVALID_ANNOTATION` with nothing written (non-enumerable keys are ignored
  and grant nothing; a host schema may strip unknown keys first, which also
  grants nothing), and authority reaches the store only through a host-issued
  unexported symbol. `sid`/`agent`/`ts` come from host context and the server
  clock, never from tool args. A declaration error keeps its exact code
  whatever the host `agent`, and a valid declaration whose `agent` read for
  role selection fails never appends, even if a later read would succeed.
  Both endpoints must resolve through `readRecord` under the existing
  project/layer/symlink guards before any append (a null read or
  `RECORD_FAILURE` is an annotation-unresolvable error, not a
  missing-record misclassification), and nothing is written when validation
  fails. Markers are a two-tier vocabulary: `ANNOTATION_WARNINGS`
  (`outdated`, `contradictory`, `controversial`) is frozen, orders
  `warnings` and never changes; `ANNOTATION_MARKERS = [...ANNOTATION_WARNINGS,
  'verified']` is what the schema enum and both the runtime and replay
  checks accept. `verified` is a positive, time-scoped reader attestation and
  never a warning: `at` is declaration time (an "as of" claim, not proof or
  current verification), it never auto-expires, it coexists with `outdated`,
  and it is retracted by an ordinary remove or a writer override like any
  marker. A `note` (nonblank, well-formed, ≤256 UTF-16 units before
  trim/redaction, then redacted; expansion past the bound is `INVALID_NOTE`)
  rides on any add of either kind and on no remove, ordinary or override
  (`INVALID_ANNOTATION`); markers still forbid `target` and `type`.
  See `docs/design-annotations.md`.
- Annotation replay shares `usage.lock` with append, rotation, and legacy
  replay: one lock at a time, sequential, never nested, with no read-time or
  startup writes other than transient `usage.lock` management, and no model
  loads. Legacy `readUsage`/`usageSummary` shapes and limits stay unchanged;
  annotation lines consume bytes but no legacy event slots. Rating summaries
  on reads/hits reuse `store.usageSummary` as a second, separate bounded
  replay — never a shared parser or budget: at most one per read, at most
  the first eight distinct on-page subject projects per non-empty search
  page, strictly after the annotation batch has released its locks and
  before hit appends; none for catalog-only projects, empty pages,
  missing/failed reads, annotate or status.
- Coverage honesty: `annotationCoverage` reports only what was observed
  (listing, replay, skip, failure and cap flags) and is never a global
  negative; an empty `warnings`/`related` under `complete: false` means
  "not fully observed", not "no annotations". `relatedTruncated` is a
  display bound, reported separately from replay completeness.
  `warningDetails` (≤3 rows, warning order, each
  `{marker, agent, at, holderCount, note?}`) and `verified` (≤20
  attestations of `{agent, at, note?}`, newest append first,
  `verifiedTruncated`) describe observed holders only — chosen by append
  ordinal, never by `ts` — and `sid` is never displayed; `related` gains no
  link attribution. `ratingCoverage`
  reports `observed | truncated | unavailable | project-limit` per project
  with no `complete` bit: `observed` means only that no legacy cap was
  reported.
- Ranking and NOTE invariants extend to annotations: overlays join strictly
  after page slicing and before hit appends, and never touch query, score,
  filters, pagination, `activeStatus` or semantic `degraded`; a declared
  `supersedes` link never filters. The NOTE gains exactly one constant
  sentence keyed only to `annotations`. Disabled means omitted: no tool,
  args, overlay fields or sentence, and `journal_status` reports
  `false`/`null`/`null` without listing or replaying. `rating` and
  `ratingCoverage` exist only when BOTH `annotations` and `usageTracking`
  are strictly `true` (the same gate on read and search), are display only —
  they never rank, filter or paginate. Only `rating` is conditional: it is
  omitted when no positive-count aggregate was observed (no votes, or a
  failed or unattempted project replay). `ratingCoverage` is present on
  every successful read and search — an empty search reports
  `{projects: []}` — and is absent from missing/failed reads, annotate and
  status, or when either gate is off. No rating fields on annotate, rate,
  stats or status, and no authority change: `verified` and notes follow the
  existing role and override rules. The NOTE bytes are unchanged by revision
  2 (`verified`, notes and ratings are discovered through the tool
  description and docs).
- Mixed versions: the annotation-aware baseline `0068743` skips `verified`
  adds, verified ordinary and override removes, and any marker add carrying
  `note` as malformed (`skippedLines`, `complete: false`, bytes but no slot)
  and exposes none of the new projections — upgrade and restart every
  OpenCode instance sharing a journal before writing either shape. No
  migration and no stripping keys; back up all current and rotated logs.
- `src/embeddings.mjs` loads inference lazily. Startup and writes must not load
  the model; inference/cache failures fall back lexically. With
  `env.useFSCache` enabled and `env.cacheDir` set, prefer the snapshot at
  `env.cacheDir/MODEL/REVISION` with `local_files_only: true` if
  `config.json`, `tokenizer.json`, `tokenizer_config.json` and
  `onnx/model_quantized.onnx` all exist.
  `existsSync` checks presence only, not validity. Otherwise use the pinned
  model repository and revision. A failed local load triggers a 60 s cooldown
  and lexical fallback, not a remote retry. Snapshot discovery does not change
  `space`. Update the provider's `space` fingerprint when changing the model,
  dtype, or chunking policy so cached vectors are invalidated.
- Default project identity hashes the canonical worktree path; moving it changes
  identity unless a stable per-project `projectId` is configured. To preserve V1
  identity, V2 uses `ctx.location.project.directory` as the worktree if it
  contains `.git` or `.hg`, otherwise the root of `ctx.location.directory`.
  `dataDir` must be an absolute path; literal `~` is not expanded. Host plugin
  installation and permission details live in `README.md`; restart OpenCode
  after config changes.
