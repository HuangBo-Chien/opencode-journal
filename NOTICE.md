# Design provenance

This independent implementation follows the append-only journal, disposable
embedding sidecar, compact retrieval and non-authoritative-history patterns
in HuangBo-Chien/opencode-loop (journal-store, journal-search, journal-tools
and the run-journal-memory design). It does not import or require that plugin,
copy its graph runner, or depend on a graph session.

opencode-agent-memory provided additional inspiration for tool-oriented
journaling. Its implementation is not bundled here.

This package is private and locally installed; no publication or license
decision is made on the user's behalf. Third-party dependencies retain their
respective licenses.
