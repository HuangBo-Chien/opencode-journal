import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chunks } from '../src/embeddings.mjs';
import { createStore } from '../src/store.mjs';
import { createSearch } from '../src/search.mjs';

test('token-aware chunks preserve full multilingual text and surrogate pairs', () => {
  const tokenizer = { encode: s => Array(Array.from(s).length * 2 + 2).fill(1) };
  const text = '這是修復經驗😀'.repeat(300);
  const output = chunks(tokenizer, text);
  assert.equal(output.join(''), text);
  assert.ok(output.every(s => s.isWellFormed() && tokenizer.encode(s).length <= 128));
});

test('bounded scans disclose incomplete results', async t => {
  const root = await mkdtemp(join(tmpdir(), 'journal-bounds-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = await createStore({ directory: root, dataDir: root });
  await store.write({ title: 'one', body: 'body' });
  await store.write({ title: 'two', body: 'body' });
  const scan = await store.scan({ maxEntries: 1 });
  assert.equal(scan.entries.length, 1);
  assert.equal(scan.truncated, true);
});

// ---- Mixed default search over layer-aware fake scans (2026-12-30 amendment) ----

// In-memory store: each layer's scan result (with per-layer coverage overrides or a thrown
// failure) and every call's arguments, so routing, coverage and sidecar namespaces are observable
// without a filesystem. Knowledge records carry an explicit `kind`, exactly as the store's
// normalized knowledge scan reports them; a record without one is treated as distilled.
const PK = 'a'.repeat(64);
const hex = n => n.toString(16).padStart(64, '0');
const record = (n, layer, extra = {}) => ({
  id: hex(n), projectKey: PK, title: `record ${n}`, body: 'alpha body', createdAt: new Date(Date.UTC(2026, 0, 1) + n * 1000).toISOString(),
  tags: [], files: [], ...(layer === 'knowledge' ? { kind: 'owner-declared', sources: [], supersedes: [] } : {}), ...extra,
});
function fakeStore({ entries = [], knowledge = [], coverage = {}, fail = {} } = {}) {
  const calls = [];
  const store = {
    calls, projectKey: PK, dataDir: '/fake',
    async scan({ scope = 'project', layer = 'entries' } = {}) {
      calls.push(['scan', scope, layer]);
      if (fail[layer]) throw Error(fail[layer]);
      const list = layer === 'knowledge' ? knowledge : entries;
      return { entries: list, inspected: list.length, bytes: 0, corrupt: 0, truncated: false, ...coverage[layer] };
    },
    async readIndex(key, id, layer) { calls.push(['readIndex', key, id, layer]); return null; },
    async writeIndex(key, id, value, layer) { calls.push(['writeIndex', key, id, layer]); },
    async appendUsage(key, event, context) { calls.push(['appendUsage', key, event, context]); },
  };
  return store;
}
const searchOf = (store, options = {}) => createSearch({ store, semanticSearch: false, usageTracking: false, ...options });
const scansOf = store => store.calls.filter(c => c[0] === 'scan').map(c => c.slice(1));
const knowledgeHits = found => found.hits.filter(h => h.layer === 'knowledge');
const counters = (n, bytes = 0) => ({ inspected: n, bytes, corrupt: 0, truncated: false });

test('mixed scans report independent coverage and knowledge uncertainty', async () => {
  const source = record(1, 'knowledge'); // an owner declaration
  const retired = record(2, 'knowledge'); // retired by `replacement` below
  const replacement = record(3, 'knowledge', { supersedes: [retired.id] });
  const distilled = record(4, 'knowledge', { kind: 'distilled' });
  const unlabelled = record(5, 'knowledge', { kind: undefined }); // no stored kind: distilled, never a default candidate
  const entries = [record(1, 'entries'), record(2, 'entries')];
  const knowledge = [source, retired, replacement, distilled, unlabelled];
  const run = coverage => fakeStore({ entries, knowledge, coverage });
  const expectActive = found => {
    // One ordering of the union by date; the same id in both layers at n=1 ties on date AND id,
    // so the stable sort keeps scan order (entries were scanned first). The ENTRY sharing the
    // retired record's id (hex(2)) stays on the page: a knowledge edge never hides a raw entry.
    assert.deepEqual(found.hits.map(h => [h.layer, h.id]), [['knowledge', hex(3)], ['entries', hex(2)], ['entries', hex(1)], ['knowledge', hex(1)]]);
    for (const hit of knowledgeHits(found)) assert.equal('kind' in hit, true);
    for (const hit of found.hits.filter(h => h.layer === 'entries')) { assert.equal('kind' in hit, false); assert.equal('activeStatus' in hit, false); }
  };
  // Both scans complete: counters are summed, each layer reported under byLayer, completeness reported.
  const completeStore = run({});
  const complete = await searchOf(completeStore).search({ query: 'alpha' });
  expectActive(complete);
  assert.equal(complete.totalWithinScan, 4); // the retired, distilled and unlabelled records are not candidates
  assert.equal(complete.supersessionComplete, true);
  assert.deepEqual(complete.scan, {
    inspected: 7, bytes: 0, corrupt: 0, truncated: false,
    byLayer: { entries: counters(2), knowledge: counters(5) },
  });
  assert.deepEqual(scansOf(completeStore), [['project', 'entries'], ['project', 'knowledge']]);
  // An incomplete ENTRIES scan alone: the union is truncated, but knowledge completeness and
  // statuses are untouched — a truncated entries scan says nothing about knowledge.
  const entriesOnly = await searchOf(run({ entries: { truncated: true, inspected: 2001, bytes: 8 * 1024 * 1024 }, knowledge: { bytes: 4096 } })).search({ query: 'alpha' });
  expectActive(entriesOnly);
  assert.deepEqual(entriesOnly.scan, {
    inspected: 2006, bytes: 8 * 1024 * 1024 + 4096, corrupt: 0, truncated: true,
    byLayer: { entries: { inspected: 2001, bytes: 8 * 1024 * 1024, corrupt: 0, truncated: true }, knowledge: counters(5, 4096) },
  });
  assert.equal(entriesOnly.supersessionComplete, true);
  assert.ok(knowledgeHits(entriesOnly).every(h => h.activeStatus === 'active'));
  const entriesCorrupt = await searchOf(run({ entries: { corrupt: 3 } })).search({ query: 'alpha' });
  assert.deepEqual([entriesCorrupt.scan.corrupt, entriesCorrupt.scan.byLayer.entries.corrupt, entriesCorrupt.supersessionComplete, knowledgeHits(entriesCorrupt)[0].activeStatus], [3, 3, true, 'active']);
  // An incomplete KNOWLEDGE scan alone: every knowledge status becomes unknown, observed edges
  // still exclude their predecessors, and the entries side is reported complete.
  const knowledgeTruncated = await searchOf(run({ knowledge: { truncated: true, inspected: 2000 } })).search({ query: 'alpha' });
  expectActive(knowledgeTruncated);
  assert.deepEqual([knowledgeTruncated.scan.truncated, knowledgeTruncated.scan.byLayer.entries, knowledgeTruncated.scan.byLayer.knowledge], [true, counters(2), { inspected: 2000, bytes: 0, corrupt: 0, truncated: true }]);
  assert.equal(knowledgeTruncated.supersessionComplete, false);
  assert.ok(knowledgeHits(knowledgeTruncated).every(h => h.activeStatus === 'unknown')); // candidates yes, confirmed-active never
  const knowledgeCorrupt = await searchOf(run({ knowledge: { corrupt: 1 } })).search({ query: 'alpha' });
  assert.deepEqual([knowledgeCorrupt.scan.corrupt, knowledgeCorrupt.supersessionComplete, knowledgeHits(knowledgeCorrupt).map(h => h.activeStatus)], [1, false, ['unknown', 'unknown']]);
  // Both incomplete: truncated ORs, corrupt sums, and the uncertainty is reported per layer.
  const both = await searchOf(run({ entries: { truncated: true, corrupt: 2, bytes: 10 }, knowledge: { truncated: true, corrupt: 1, bytes: 5 } })).search({ query: 'alpha' });
  assert.deepEqual(both.scan, { inspected: 7, bytes: 15, corrupt: 3, truncated: true, byLayer: { entries: { inspected: 2, bytes: 10, corrupt: 2, truncated: true }, knowledge: { inspected: 5, bytes: 5, corrupt: 1, truncated: true } } });
  assert.equal(both.supersessionComplete, false);
  // The same knowledge uncertainty in the explicit knowledge search, which keeps the single-scan
  // shape and admits every kind; a record without a stored kind reads as distilled.
  const explicitStore = fakeStore({ entries, knowledge, coverage: { knowledge: { truncated: true, inspected: 2000 } } });
  const explicit = await searchOf(explicitStore).search({ query: 'alpha', layer: 'knowledge' });
  assert.deepEqual([explicit.scan, 'byLayer' in explicit.scan, scansOf(explicitStore)], [{ inspected: 2000, bytes: 0, corrupt: 0, truncated: true }, false, [['project', 'knowledge']]]);
  assert.equal(explicit.supersessionComplete, false);
  assert.ok(explicit.hits.every(h => h.activeStatus === 'unknown'));
  assert.deepEqual(explicit.hits.map(h => [h.id, h.kind]), [[hex(5), 'distilled'], [hex(4), 'distilled'], [hex(3), 'owner-declared'], [hex(1), 'owner-declared']]); // hex(2) stays excluded: its edge was observed
  // A failed scan propagates: never an empty layer. The entries scan runs first, so its failure
  // means the knowledge scan is never attempted.
  const broken = fakeStore({ entries, knowledge, fail: { knowledge: 'EIO' } });
  await assert.rejects(searchOf(broken).search({ query: 'alpha' }), /EIO/);
  assert.deepEqual(scansOf(broken), [['project', 'entries'], ['project', 'knowledge']]);
  const brokenFirst = fakeStore({ entries, knowledge, fail: { entries: 'EIO' } });
  await assert.rejects(searchOf(brokenFirst).search({ query: 'alpha' }), /EIO/);
  assert.deepEqual(scansOf(brokenFirst), [['project', 'entries']]);
  // Routing: one scope for both scans; explicit and disabled searches are single entries/knowledge scans.
  const routed = fakeStore({ entries, knowledge });
  await searchOf(routed).search({ query: 'alpha', scope: 'all' });
  await searchOf(routed).search({ query: 'alpha', layer: 'entries', scope: 'all' });
  await searchOf(routed, { knowledgeLayer: false }).search({ query: 'alpha' });
  assert.deepEqual(scansOf(routed), [['all', 'entries'], ['all', 'knowledge'], ['all', 'entries'], ['project', 'entries']]);
  assert.deepEqual((await searchOf(routed, { knowledgeLayer: false }).search({ query: 'alpha' })).hits.map(h => h.layer), ['entries', 'entries']);
});

test('mixed pagination follows nextOffset beyond 2000', async () => {
  // 1,500 entries and 1,000 owner declarations interleave by date; 500 distilled records never
  // join the default search but are counted by the knowledge scan.
  const entries = Array.from({ length: 1500 }, (_, i) => record(i * 2, 'entries'));
  const owners = Array.from({ length: 1000 }, (_, i) => record(i * 2 + 1, 'knowledge'));
  const distilled = Array.from({ length: 500 }, (_, i) => record(10000 + i, 'knowledge', { kind: 'distilled' }));
  const store = fakeStore({ entries, knowledge: [...owners, ...distilled] });
  const search = searchOf(store);
  // Walk every page by following nextOffset exactly: the walk crosses 2,000 without a refusal.
  const seen = [];
  let offset = 0, pages = 0, crossed = false;
  while (offset !== null) {
    const page = await search.search({ limit: 50, offset });
    assert.deepEqual([page.totalWithinScan, page.supersessionComplete, page.scan.inspected, page.scan.byLayer.knowledge.inspected], [2500, true, 3000, 1500], `offset ${offset}`);
    seen.push(...page.hits.map(h => [h.layer, h.id]));
    offset = page.nextOffset;
    if (offset > 2000) crossed = true;
    assert.ok(++pages < 100);
  }
  assert.deepEqual([pages, seen.length, crossed, new Set(seen.map(([, id]) => id)).size], [50, 2500, true, 2500]);
  // The whole walk is one ordering of the union: createdAt descending, then id — never a layer quota.
  const expected = [...entries.map(e => ['entries', e.id]), ...owners.map(k => ['knowledge', k.id])]
    .sort((a, b) => Number(BigInt('0x' + b[1]) - BigInt('0x' + a[1])) || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  assert.deepEqual(seen, expected); // ids encode the date order (higher n = newer), so the id sort is the date sort
  // Never a layer quota: the 500 newest records happen to be entries, then the layers alternate.
  assert.ok(seen.slice(0, 500).every(([layer]) => layer === 'entries'));
  assert.deepEqual(seen.slice(500, 1500).every(([layer], i) => layer === (i % 2 === 0 ? 'knowledge' : 'entries')), true);
  // Every emitted offset is a valid request, up to 4,000; nothing beyond.
  const beyond = await search.search({ limit: 50, offset: 4000 });
  assert.deepEqual([beyond.hits, beyond.nextOffset, beyond.supersessionComplete], [[], null, true]);
  await assert.rejects(search.search({ offset: 4001 }), /INVALID_PAGINATION/);
  await assert.rejects(search.search({ offset: 2500, layer: 'entries' }), /INVALID_PAGINATION/);
  await assert.rejects(search.search({ offset: 2500, layer: 'knowledge' }), /INVALID_PAGINATION/);
  await assert.rejects(searchOf(store, { knowledgeLayer: false }).search({ offset: 2500 }), /INVALID_PAGINATION/);
  // A single-layer search over more than 2,000 records stops at its own bound: 2,000 is the last
  // valid page, and the 2,050 it emits is refused — the mixed bound is what makes every nextOffset
  // of a mixed walk followable.
  const deepStore = fakeStore({ entries: Array.from({ length: 2100 }, (_, i) => record(i, 'entries')) });
  const deep = searchOf(deepStore);
  const last = await deep.search({ limit: 50, offset: 2000, layer: 'entries' });
  assert.deepEqual([last.hits.length, last.nextOffset, last.totalWithinScan, 'supersessionComplete' in last, 'byLayer' in last.scan], [50, 2050, 2100, false, false]);
  await assert.rejects(deep.search({ offset: 2050, layer: 'entries' }), /INVALID_PAGINATION/);
  await assert.rejects(searchOf(deepStore, { knowledgeLayer: false }).search({ offset: 2050 }), /INVALID_PAGINATION/); // the disabled default search keeps the single-layer bound
  assert.deepEqual((await searchOf(deepStore).search({ limit: 50, offset: 2050 })).hits.map(h => h.layer), Array(50).fill('entries')); // the same offset is a valid mixed page
});
