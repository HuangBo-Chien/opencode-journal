import { hash, text } from './store.mjs';
import { createProvider, vector, similarity } from './embeddings.mjs';

function tokens(value) {
  const normalized = value.normalize('NFKC').toLowerCase();
  const result = normalized.match(/[\p{L}\p{N}_-]+/gu) ?? [];
  for (const run of normalized.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+/gu) ?? []) {
    const chars = Array.from(run);
    for (let i = 0; i < chars.length - 1; i++) result.push(chars[i] + chars[i + 1]);
  }
  return new Set(result);
}
function lexical(entry, query) {
  const haystack = `${entry.title}\n${entry.body}`.normalize('NFKC').toLowerCase();
  const q = query.normalize('NFKC').toLowerCase();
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
export function createSearch({ store, provider = createProvider(), semanticSearch = true, usageTracking = true }) {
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
    const query = args.query === undefined ? undefined : text(args.query, 'QUERY', 2000);
    const tags = list(args.tags), files = list(args.files), after = date(args.after), before = date(args.before);
    if (after !== undefined && before !== undefined && after > before) throw Error('INVALID_DATE_RANGE');
    const scan = await store.scan({ scope: args.scope ?? 'project' });
    const entries = scan.entries.filter(e => tags.every(t => e.tags.includes(t))
      && (!files.length || files.some(f => e.files.includes(f)))
      && (after === undefined || Date.parse(e.createdAt) >= after)
      && (before === undefined || Date.parse(e.createdAt) <= before));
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
            const cached = await store.readIndex(entry.projectKey, entry.id);
            let v;
            if (cached?.space === space && cached.digest === digest) {
              try { v = vector(cached.vector); if (v.length !== q.length) v = undefined; } catch { /* rebuild */ }
            }
            if (!v) {
              v = vector(await provider.embed(source));
              if (v.length !== q.length) throw Error('VECTOR_DIMENSION_MISMATCH');
              await store.writeIndex(entry.projectKey, entry.id, { space, digest, vector: v });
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
    const hits = ranked.slice(offset, offset + limit).map(({ entry: e, score }) => ({
      id: e.id, projectKey: e.projectKey, title: e.title, createdAt: e.createdAt,
      tags: e.tags, files: e.files, score: Number(score.toFixed(6)),
      snippet: e.body.replace(/\s+/g, ' ').slice(0, 240),
    }));
    if (usageTracking && query !== undefined) {
      // Automatic hit recording is observational (decision 10): failures are counted per
      // failed event — not per search — so the magnitude of degradation stays observable in
      // status() while never failing a search. Runs outside exclusive(): usage appends are
      // cheap, local and concurrency-safe, so they must never wait behind embedding work.
      const ctx = context ?? {};
      for (const hit of hits) {
        try { await store.appendUsage(hit.projectKey, { t: 'hit', id: hit.id, layer: 'entries', q: true }, ctx); }
        catch { hitRecordingFailures++; }
      }
    }
    lastMode = mode;
    const { entries: ignored, ...scanInfo } = scan;
    return { mode, degraded, hits, totalWithinScan: ranked.length, nextOffset: offset + hits.length < ranked.length ? offset + hits.length : null, scan: scanInfo,
      semantic: { considered: mode === 'hybrid' ? semanticCandidates : 0, truncated: mode === 'hybrid' && entries.length > 64 } };
  }
  return { search, status: () => ({ semanticSearch, embeddingSpace: provider.space, degraded, lastMode, hitRecordingFailures: usageTracking ? hitRecordingFailures : null }) };
}
