import { hash, text, annotationFields } from './store.mjs';
import { createProvider, vector, similarity } from './embeddings.mjs';

// Fail-open coverage for a failed global annotation snapshot (plan §4). The store owns this
// fallback at its projection boundary; the read and search presentation paths repeat it only
// so an unexpected throw can never hide a record, degrade semantics or count a hit failure.
export const ANNOTATION_SNAPSHOT_FAILED = Object.freeze({ scope: 'store', complete: false, listingTruncated: false, listingFailed: true, projectLimitReached: false, projects: [] });

// Vacuous coverage for an empty page with annotations enabled (plan §3): the same store-scope
// object the store returns for no subjects — every flag false, complete, no projects. It is
// built here so an empty page costs no catalog listing, replay, lock or any other filesystem
// work, and it is built per response so no two responses ever share a mutable instance.
function emptyAnnotationCoverage() {
  return { scope: 'store', complete: true, listingTruncated: false, listingFailed: false, projectLimitReached: false, projects: [] };
}

// Rating summaries display the EXISTING usefulness aggregate next to already-returned subjects.
// They are not retrieval: nothing here feeds a query, score, filter, page or status, and a failed
// replay never hides a read or hit. Each project costs at most one legacy replay through the
// unchanged store.usageSummary (its own byte/slot caps and coverage are reported untouched), only
// the first eight distinct subject projects in page order are attempted, strictly one at a time,
// and only after the annotation batch has fully released its locks — locks are never nested.
const MAX_RATING_PROJECTS = 8;
const ratingRow = (projectKey, status, replayed, filesConsidered) => ({ projectKey, status, replayed, filesConsidered });
// Per-subject summaries for `subjects` (already-returned records, in page order): `ratings` is an
// input-order array whose entry is the legacy aggregate {count, avg, last} when a positive-count
// aggregate was observed for the full (projectKey, layer, id) identity, else null — including a
// failed or unattempted project. `ratingCoverage.projects` lists every distinct subject project in
// first-subject order as observed | truncated (legacy coverage.truncated) | unavailable (replay
// or summary failure, null counters) | project-limit (past the cap, null counters). `observed`
// means only that no legacy cap was reported; it is not an integrity or completeness claim, and
// annotation coverage is not borrowed. Each failed project is handled on its own, so one bad
// replay never suppresses a healthy sibling.
// A RESOLVED summary is a successful observation only when it has the exact legacy shape the real
// store returns (readUsage/usageSummary): an `items` array and a `coverage` object with
// nonnegative integer `replayed`/`filesConsidered` and a boolean `truncated`. Anything else — a
// missing or partial coverage object, a negative or fractional counter — is that project's summary
// failure, exactly like a replay that threw: never an `observed` row with dropped or negative
// counters. This validates the helper's own boundary only; no legacy shape or cap changes.
const wellFormedSummary = summary => {
  const coverage = summary?.coverage;
  return !!summary && typeof summary === 'object' && Array.isArray(summary.items)
    && !!coverage && typeof coverage === 'object'
    && Number.isInteger(coverage.replayed) && coverage.replayed >= 0
    && Number.isInteger(coverage.filesConsidered) && coverage.filesConsidered >= 0
    && typeof coverage.truncated === 'boolean';
};
export async function projectRatingOverlay(store, subjects) {
  const groups = new Map(); // projectKey → input positions, in first-subject order
  subjects.forEach((subject, position) => {
    let positions = groups.get(subject.projectKey);
    if (!positions) groups.set(subject.projectKey, positions = []);
    positions.push(position);
  });
  const ratings = subjects.map(() => null);
  const projects = [];
  for (const [ordinal, [key, positions]] of [...groups].entries()) {
    if (ordinal >= MAX_RATING_PROJECTS) {
      projects.push(ratingRow(key, 'project-limit', null, null));
      continue;
    }
    // The whole group commits or fails together: a summary that cannot be read or shaped leaves
    // every subject of this project without a rating, never a partial one.
    let row, found;
    try {
      const summary = await store.usageSummary(key);
      // Malformed is a summary failure, not an observation: it takes the same path as a thrown replay.
      if (!wellFormedSummary(summary)) throw Error('INVALID_USAGE_SUMMARY');
      const { items, coverage } = summary;
      row = ratingRow(key, coverage.truncated ? 'truncated' : 'observed', coverage.replayed, coverage.filesConsidered);
      // The group is this project's own, so (layer, id) completes the full identity match.
      found = positions.map(position => {
        const subject = subjects[position];
        const aggregate = items.find(item => item.layer === subject.layer && item.id === subject.id)?.ratings;
        return aggregate?.count > 0 ? { count: aggregate.count, avg: aggregate.avg, last: aggregate.last } : null;
      });
    } catch { row = ratingRow(key, 'unavailable', null, null); found = null; }
    projects.push(row);
    if (found) for (const [i, position] of positions.entries()) ratings[position] = found[i];
  }
  return { ratings, ratingCoverage: { projects } };
}

// Shared fold for lexical comparison and metadata filters: NFKC, then locale-independent
// lowercasing. The semantic query is deliberately NOT folded (it goes raw to provider.embed).
function fold(value) {
  return value.normalize('NFKC').toLowerCase();
}
function tokens(value) {
  const normalized = fold(value);
  const result = normalized.match(/[\p{L}\p{N}_-]+/gu) ?? [];
  for (const run of normalized.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+/gu) ?? []) {
    const chars = Array.from(run);
    for (let i = 0; i < chars.length - 1; i++) result.push(chars[i] + chars[i + 1]);
  }
  return new Set(result);
}
function lexical(entry, query) {
  const haystack = fold(`${entry.title}\n${entry.body}`);
  const q = fold(query);
  if (haystack.includes(q)) return 1;
  const terms = tokens(q), words = tokens(haystack);
  return terms.size ? [...terms].filter(t => words.has(t)).length / terms.size : 0;
}
function date(value) {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT/.test(value) || !Number.isFinite(Date.parse(value))) throw Error('INVALID_DATE');
  return Date.parse(value);
}
function list(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 32 || value.some(v => typeof v !== 'string' || !v.length || v.length > 512)) throw Error('INVALID_FILTER');
  return value;
}
// Metadata filters compare whole strings after the same fold as lexical search — never
// substrings: every requested tag, any requested file, ANDed together. An empty filter
// restricts nothing and folds nothing; otherwise a folded set is built per record as a
// temporary. Records are immutable, so stored arrays are never rewritten and hits keep
// their original spelling. A record lacking the stored list matches no non-empty filter.
function matchesMetadata(record, tags, files) {
  if (tags.length) {
    const stored = new Set((record.tags ?? []).map(fold));
    if (!tags.every(t => stored.has(t))) return false;
  }
  if (files.length) {
    const stored = new Set((record.files ?? []).map(fold));
    if (!files.some(f => stored.has(f))) return false;
  }
  return true;
}
// Replacement state derives from the FULL scanned knowledge set, independently of query
// filters and pagination: a replacement excluded by tags, dates or page bounds still keeps
// its predecessor superseded, and chains keep older records superseded transitively.
// Derivation is complete only when the scan neither truncated nor skipped corrupt records.
// Identities are composite "<projectKey> <id>" keys: an edge marks the identity in its
// owner's project only, so scope=all never leaks replacement state across projects. Both
// parts are 64-hex, so the space separator cannot occur inside either.
function deriveSupersession(scan) {
  const supersededKeys = new Set();
  for (const record of scan.entries) for (const id of record.supersedes ?? []) supersededKeys.add(`${record.projectKey} ${id}`);
  return { supersededKeys, complete: !scan.truncated && scan.corrupt === 0 };
}
// `ratings` is the resolved two-flag gate, never an option of its own: it requires BOTH switches
// to be literally true. The plugin evaluates that once — identically for the read path — and hands
// the definite boolean down exactly like knowledgeLayer. A direct caller that omits it gets the
// same strict expression over its RAW options: an omitted `usageTracking` keeps its default, but
// an explicit `usageTracking: undefined` — which the destructuring default below would turn into
// true — never enables the gate (it mirrors the plugin's own option normalization).
export function createSearch(options) {
  const { store, provider = createProvider(), semanticSearch = true, usageTracking = true, annotations = false, knowledgeLayer = true } = options;
  const ratings = options.ratings ?? (annotations === true && (options.usageTracking === true || (options.usageTracking === undefined && !('usageTracking' in options))));
  let degraded = false, lastMode = null, hitRecordingFailures = 0;
  let queue = Promise.resolve();
  // Serialize semantic operations for this instance: bounded CPU and no duplicate
  // sidecar writes during concurrent tool calls. Entry writes do not wait on it.
  function exclusive(operation) {
    const next = queue.then(operation, operation);
    queue = next.catch(() => {});
    return next;
  }
  async function search(args = {}, context) {
    const limit = args.limit ?? 5, offset = args.offset ?? 0;
    if (!Number.isInteger(limit) || limit < 1 || limit > 50 || !Number.isInteger(offset) || offset < 0 || offset > 2000) throw Error('INVALID_PAGINATION');
    const layer = args.layer ?? 'entries';
    if (layer !== 'entries' && layer !== 'knowledge') throw Error('INVALID_LAYER');
    if (args.includeSuperseded !== undefined && (layer !== 'knowledge' || typeof args.includeSuperseded !== 'boolean')) throw Error('INVALID_LAYER_OPTION');
    const includeSuperseded = layer === 'knowledge' && args.includeSuperseded === true;
    const query = args.query === undefined ? undefined : text(args.query, 'QUERY', 2000);
    const tags = list(args.tags).map(fold), files = list(args.files).map(fold), after = date(args.after), before = date(args.before);
    if (after !== undefined && before !== undefined && after > before) throw Error('INVALID_DATE_RANGE');
    // The two layers are never mixed in one result set: layer routes the scan target itself.
    const scan = await store.scan({ scope: args.scope ?? 'project', layer });
    const supersession = layer === 'knowledge' ? deriveSupersession(scan) : null;
    let entries = scan.entries.filter(e => matchesMetadata(e, tags, files)
      && (after === undefined || Date.parse(e.createdAt) >= after)
      && (before === undefined || Date.parse(e.createdAt) <= before));
    // Supersession is a filter, never a ranking input. Records known superseded from
    // observed replacement edges drop out before ranking and pagination — even when
    // derivation is incomplete, an observed edge still excludes its predecessor.
    if (supersession && !includeSuperseded) entries = entries.filter(e => !supersession.supersededKeys.has(`${e.projectKey} ${e.id}`));
    let mode = query === undefined ? 'metadata' : 'text-fallback';
    const semanticCandidates = Math.min(entries.length, 64);
    let ranked = entries.map(entry => ({ entry, score: query === undefined ? 0 : lexical(entry, query) }));
    degraded = false;
    if (query !== undefined && semanticSearch && entries.length) {
      try {
        ranked = await exclusive(async () => {
          const space = text(provider.space, 'EMBEDDING_SPACE', 1024);
          const q = vector(await provider.embed(query));
          // Bound first-search inference work independently of disk scan size.
          const ordered = [...ranked].sort((a, b) => b.score - a.score || b.entry.createdAt.localeCompare(a.entry.createdAt));
          const results = ordered.slice(64).map(r => ({ ...r, score: r.score * 0.2 }));
          for (const { entry } of ordered.slice(0, 64)) {
            const source = `${entry.title}\n${entry.body}`, digest = hash(source);
            // Sidecars resolve in the layer's own namespace: entry and knowledge ids collide.
            const cached = await store.readIndex(entry.projectKey, entry.id, layer);
            let v;
            if (cached?.space === space && cached.digest === digest) {
              try { v = vector(cached.vector); if (v.length !== q.length) v = undefined; } catch { /* rebuild */ }
            }
            if (!v) {
              v = vector(await provider.embed(source));
              if (v.length !== q.length) throw Error('VECTOR_DIMENSION_MISMATCH');
              await store.writeIndex(entry.projectKey, entry.id, { space, digest, vector: v }, layer);
            }
            results.push({ entry, score: similarity(q, v) + 0.2 * lexical(entry, query) });
          }
          return results;
        });
        mode = 'hybrid';
      } catch { degraded = true; } // ranked retains lexical results, never partial semantic output
    }
    ranked = ranked.filter(r => query === undefined || r.score > 0);
    ranked.sort((a, b) => b.score - a.score || b.entry.createdAt.localeCompare(a.entry.createdAt) || a.entry.id.localeCompare(b.entry.id));
    // Incomplete derivation downgrades every knowledge hit to unknown: candidates may be
    // returned, but nothing is claimed confirmed active (decision 9).
    const statusOf = e => !supersession.complete ? 'unknown' : supersession.supersededKeys.has(`${e.projectKey} ${e.id}`) ? 'superseded' : 'active';
    const hits = ranked.slice(offset, offset + limit).map(({ entry: e, score }) => ({
      id: e.id, projectKey: e.projectKey, layer, title: e.title, createdAt: e.createdAt,
      tags: e.tags, files: e.files, score: Number(score.toFixed(6)),
      snippet: e.body.replace(/\s+/g, ' ').slice(0, 240),
      ...(supersession ? { activeStatus: statusOf(e) } : {}),
    }));
    // Annotation overlay (opt-in) joins strictly AFTER slicing: the page, its order, scores,
    // totals and pagination are final, and only what is displayed alongside each hit changes.
    // Subjects derive from the page in order and are projected in one batch before this
    // request's hit appends; nothing here feeds back into the query, ranking, scan, pagination
    // or semantic status. Neither an empty nor a disabled page makes any store call: the empty
    // page attaches the vacuous coverage itself and the disabled page gets no overlay at all.
    // Rating summaries (both gates on) share the same subjects and join only after the annotation
    // batch has fully released its locks, still before the hit appends: `rating` on a hit that has
    // a positive-count aggregate, `ratingCoverage` once at the response level — on an empty page
    // too, built directly, with no replay.
    let annotationCoverage, ratingCoverage;
    if (annotations && hits.length) {
      const subjects = hits.map(hit => ({ projectKey: hit.projectKey, layer: hit.layer, id: hit.id }));
      let projected;
      try { projected = await store.projectAnnotations(subjects, { knowledgeLayer }); }
      catch { projected = { states: [], annotationCoverage: ANNOTATION_SNAPSHOT_FAILED }; }
      let overlay;
      if (ratings) {
        try { overlay = await projectRatingOverlay(store, subjects); }
        catch { overlay = undefined; } // defensive: the helper fails open per project; never hide a hit
      }
      const states = new Map(projected.states.map(state => [`${state.projectKey} ${state.layer} ${state.id}`, state]));
      for (const [position, hit] of hits.entries()) {
        const state = states.get(`${hit.projectKey} ${hit.layer} ${hit.id}`);
        Object.assign(hit, annotationFields(state));
        if (overlay?.ratings[position]) hit.rating = overlay.ratings[position];
      }
      annotationCoverage = projected.annotationCoverage;
      if (overlay) ratingCoverage = overlay.ratingCoverage;
    } else if (annotations) {
      annotationCoverage = emptyAnnotationCoverage(); // empty page: vacuous coverage, still no listing, replay or lock
      if (ratings) ratingCoverage = { projects: [] }; // fresh per response, zero projection work
    }
    if (usageTracking && query !== undefined) {
      // Automatic hit recording is observational (decision 10): failures are counted per
      // failed event — not per search — so the magnitude of degradation stays observable in
      // status() while never failing a search. Runs outside exclusive(): usage appends are
      // cheap, local and concurrency-safe, so they must never wait behind embedding work.
      const ctx = context ?? {};
      for (const hit of hits) {
        try { await store.appendUsage(hit.projectKey, { t: 'hit', id: hit.id, layer, q: true }, ctx); }
        catch { hitRecordingFailures++; }
      }
    }
    lastMode = mode;
    const { entries: ignored, ...scanInfo } = scan;
    return { mode, degraded, hits, totalWithinScan: ranked.length, nextOffset: offset + hits.length < ranked.length ? offset + hits.length : null, scan: scanInfo,
      semantic: { considered: mode === 'hybrid' ? semanticCandidates : 0, truncated: mode === 'hybrid' && entries.length > 64 },
      ...(supersession ? { supersessionComplete: supersession.complete } : {}),
      ...(annotationCoverage !== undefined ? { annotationCoverage } : {}),
      ...(ratingCoverage !== undefined ? { ratingCoverage } : {}) };
  }
  return { search, status: () => ({ semanticSearch, embeddingSpace: provider.space, degraded, lastMode, hitRecordingFailures: usageTracking ? hitRecordingFailures : null }) };
}
