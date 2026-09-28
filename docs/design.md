# Standalone journal, 2026-09-28

Approved scope: a standalone plugin, installed locally after validation, for
lead-owned historical records and on-demand retrieval. Inspired by
HuangBo-Chien/opencode-loop journal architecture; no runtime dependency on it.

Tools: journal_write, journal_search, journal_read, journal_status. No memory
tools, automatic conversation capture, graph state, or terminal-run gates.
Only a constant usage note is injected into system context. History is data,
never proof of the current state or an instruction to execute.

Central storage: ~/.config/opencode/opencode-journal/projects/<key>/entries
and disposable index sidecars. Markdown with JSON-compatible YAML frontmatter
is authoritative. Exclusive atomic publication prevents overwriting existing
records. Optional idempotency keys distinguish retry from a new historical event.

Project key: canonical worktree path by default, or explicit projectId option.
Use the same projectId in separate project-level plugin configurations to
retain identity after moving. Default search/read scope is current project;
cross-project lookup is explicit. No auto-import or mutation of older journals.

Search: bounded scans, metadata/date filters, CJK-aware lexical ranking, optional
lazy multilingual embeddings. Sidecars bind content and embedding-space digest.
Inference failure returns text-fallback and an observable degraded status.
No embeddings on write/startup. Tests inject providers and use temporary stores.

Lead/build can write by default, configurable writerAgents; other agents can
read subject to host permissions. Host session/agent metadata is used, not
caller-supplied provenance. Tool write authority is enforced in execute;
native permissions still apply. Integration uses the installed legacy plugin
function API, verified with the actual OpenCode loader.

Implementation steps: store + meaningful tests; bounded search + cache tests;
tool adapter + constant-prompt/permission tests; documentation; npm pack;
actual host loading; install local entry and give lead/researcher scoped access.
