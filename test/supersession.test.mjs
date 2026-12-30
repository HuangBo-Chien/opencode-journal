import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile, readdir, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStore, hash } from '../src/store.mjs';
import { createSearch } from '../src/search.mjs';

async function fixture(t, projectId = 'supersession-test') {
  const root = await mkdtemp(join(tmpdir(), 'journal-supersession-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, store: await createStore({ dataDir: root, directory: root, projectId }) };
}
const context = { agent: 'lead', sessionID: 'session-s' };
const knowledgeDir = store => join(store.projectDir, 'knowledge');
const usageLinesOf = async store => (await readFile(join(store.projectDir, 'usage.jsonl'), 'utf8')).trim().split('\n').map(l => JSON.parse(l));
const ids = hits => hits.map(h => h.id);

// One raw source entry; its body carries the shared query term so both layers can hit independently.
async function rawSource(store, body = 'raw alpha fact') {
  const { entry } = await store.write({ title: 'raw', body }, context);
  return entry;
}
// A replacement chain A ← B ← C … whose bodies all match the shared query term.
async function chain(store, n) {
  const source = await rawSource(store);
  const records = [];
  let previous = null;
  for (let i = 0; i < n; i++) {
    const letter = String.fromCharCode('A'.charCodeAt(0) + i);
    const { knowledge } = await store.distill({
      title: `K${letter}`, body: `knowledge ${letter} alpha ${letter.toLowerCase()}`,
      sources: [source.id], supersedes: previous ? [previous.id] : [], idempotencyKey: `chain-${letter}`,
    }, context);
    records.push(knowledge);
    previous = knowledge;
  }
  return { source, records };
}
const knowledgeSearch = async (store, args = {}) =>
  createSearch({ store, semanticSearch: false }).search({ query: 'alpha', layer: 'knowledge', ...args });
const layersOf = hits => hits.map(h => [h.id, h.layer]);

// A knowledge record written straight to disk with an explicit `kind`, in exactly the shape the
// store publishes (version 1 frontmatter + body). Retrieval must not depend on the distill write
// path's kind argument: readRecord spreads frontmatter through and the normalized reader keeps a
// valid kind, so this is what an owner declaration looks like to either implementation.
async function declaration(store, { title, body, sources, supersedes = [], tags = [], kind = 'owner-declared', createdAt, id }) {
  const key = id ?? hash(JSON.stringify([store.projectKey, 'declaration', title, body]));
  const meta = { version: 1, id: key, projectKey: store.projectKey, createdAt: createdAt ?? new Date().toISOString(), title, body, tags, files: [], sources, supersedes, kind };
  await mkdir(knowledgeDir(store), { recursive: true });
  await writeFile(join(knowledgeDir(store), `${key}.md`), `---\n${JSON.stringify(meta, null, 2)}\n---\n${body}`);
  return { ...meta, body };
}
// Records every scan's (scope, layer) while delegating to the real store.
function scanSpy(t, store) {
  const scanned = [], original = store.scan.bind(store);
  t.mock.method(store, 'scan', args => { scanned.push([args.scope, args.layer]); return original(args); });
  return scanned;
}

test('explicit layers stay isolated: layer=entries never returns knowledge and layer=knowledge never returns entries', async t => {
  const { store } = await fixture(t);
  const { source, records } = await chain(store, 1);
  const search = createSearch({ store, semanticSearch: false });
  const entries = await search.search({ query: 'alpha', layer: 'entries' });
  assert.deepEqual(ids(entries.hits), [source.id]);
  assert.equal(entries.hits[0].layer, 'entries');
  assert.equal('activeStatus' in entries.hits[0], false);
  assert.equal('kind' in entries.hits[0], false);
  assert.equal('supersessionComplete' in entries, false);
  assert.equal('byLayer' in entries.scan, false); // one scan, reported unchanged
  const knowledge = await search.search({ query: 'alpha', layer: 'knowledge' });
  assert.deepEqual(ids(knowledge.hits), [records[0].id]);
  assert.equal(knowledge.hits[0].layer, 'knowledge');
  assert.equal(knowledge.hits[0].activeStatus, 'active');
  assert.equal(knowledge.hits[0].kind, 'distilled'); // provenance rides on every knowledge hit
  assert.equal(knowledge.supersessionComplete, true);
  assert.equal('byLayer' in knowledge.scan, false);
  await assert.rejects(search.search({ query: 'alpha', layer: 'wiki' }), /INVALID_LAYER/);
});

test('only omitted layer mixes entries with owner declarations', async t => {
  const { store } = await fixture(t);
  const { source, records } = await chain(store, 1); // the distilled record stays behind layer=knowledge
  const [distilled] = records;
  const owner = await declaration(store, { title: 'O1', body: 'owner alpha one', sources: [source.id] });
  const scanned = scanSpy(t, store);
  const search = createSearch({ store, semanticSearch: false });
  const mixed = await search.search({ query: 'alpha' }, context);
  assert.deepEqual(scanned, [['project', 'entries'], ['project', 'knowledge']]); // entries, then knowledge: one bounded scan each, same scope
  assert.deepEqual(layersOf(mixed.hits).sort(), [[source.id, 'entries'], [owner.id, 'knowledge']].sort());
  assert.equal(mixed.totalWithinScan, 2); // the distilled record is not a default candidate
  const [entryHit] = mixed.hits.filter(h => h.layer === 'entries'), [ownerHit] = mixed.hits.filter(h => h.layer === 'knowledge');
  for (const key of ['kind', 'activeStatus']) assert.equal(key in entryHit, false, key);
  assert.deepEqual(Object.keys(ownerHit), ['id', 'projectKey', 'layer', 'title', 'createdAt', 'tags', 'files', 'score', 'snippet', 'kind', 'activeStatus']);
  assert.deepEqual([ownerHit.kind, ownerHit.activeStatus], ['owner-declared', 'active']);
  assert.equal(mixed.supersessionComplete, true); // knowledge was scanned, so completeness is reported
  assert.deepEqual(Object.keys(mixed.scan), ['inspected', 'bytes', 'corrupt', 'truncated', 'byLayer']);
  const { byLayer, ...combined } = mixed.scan;
  assert.deepEqual(Object.keys(byLayer), ['entries', 'knowledge']);
  assert.deepEqual([byLayer.entries.inspected, byLayer.knowledge.inspected, combined.inspected], [1, 2, 3]); // counters are summed
  assert.deepEqual([byLayer.entries.corrupt, byLayer.knowledge.corrupt, combined.corrupt, combined.truncated], [0, 0, 0, false]);
  assert.ok(combined.bytes > 0);
  assert.equal(combined.bytes, byLayer.entries.bytes + byLayer.knowledge.bytes);
  // Hit events follow each hit's own layer of its own project, in page order.
  assert.deepEqual((await usageLinesOf(store)).map(l => [l.t, l.id, l.layer, l.q]), mixed.hits.map(h => ['hit', h.id, h.layer, true]));
  // Both scans see the same scope.
  scanned.length = 0;
  await search.search({ query: 'alpha', scope: 'all' });
  assert.deepEqual(scanned, [['all', 'entries'], ['all', 'knowledge']]);
  // An empty mixed page still reports completeness.
  const empty = await search.search({ query: 'zzz-no-such-term' });
  assert.deepEqual(empty.hits, []);
  assert.equal(empty.totalWithinScan, 0);
  assert.equal(empty.supersessionComplete, true);
  // Explicit layers are single scans with the single-scan shape.
  scanned.length = 0;
  const entries = await search.search({ query: 'alpha', layer: 'entries' });
  assert.deepEqual(scanned, [['project', 'entries']]);
  assert.deepEqual(layersOf(entries.hits), [[source.id, 'entries']]);
  for (const key of ['supersessionComplete']) assert.equal(key in entries, false, key);
  assert.equal('byLayer' in entries.scan, false);
  scanned.length = 0;
  const knowledge = await search.search({ query: 'alpha', layer: 'knowledge' });
  assert.deepEqual(scanned, [['project', 'knowledge']]);
  assert.deepEqual(knowledge.hits.map(h => [h.id, h.kind, h.activeStatus]).sort(), [[owner.id, 'owner-declared', 'active'], [distilled.id, 'distilled', 'active']].sort());
  assert.equal(knowledge.supersessionComplete, true);
  assert.equal('byLayer' in knowledge.scan, false);
  // A malformed layer never silently broadens a search to both layers; an explicit undefined is the default.
  for (const bad of [null, 'wiki', '', 0, false]) await assert.rejects(search.search({ query: 'alpha', layer: bad }), /INVALID_LAYER/);
  assert.equal(layersOf((await search.search({ query: 'alpha', layer: undefined })).hits).length, 2);
  // includeSuperseded stays knowledge-only whatever its value: the default search never resurfaces a retired record.
  for (const value of [true, false]) {
    await assert.rejects(search.search({ query: 'alpha', includeSuperseded: value }), /INVALID_LAYER_OPTION/);
    await assert.rejects(search.search({ query: 'alpha', layer: 'entries', includeSuperseded: value }), /INVALID_LAYER_OPTION/);
  }
  // Offsets: the mixed union pages to 4,000; every other search stops at 2,000.
  for (const offset of [2000, 3000, 4000]) {
    const page = await search.search({ query: 'alpha', offset });
    assert.deepEqual([page.hits.length, page.supersessionComplete, page.nextOffset], [0, true, null], String(offset));
  }
  await assert.rejects(search.search({ query: 'alpha', offset: 4001 }), /INVALID_PAGINATION/);
  for (const layer of ['entries', 'knowledge']) {
    await assert.rejects(search.search({ query: 'alpha', layer, offset: 2001 }), /INVALID_PAGINATION/);
    assert.equal((await search.search({ query: 'alpha', layer, offset: 2000 })).hits.length, 0);
  }
  // Disabled knowledge: the default search is an entries search with the single-layer bound.
  const off = createSearch({ store, semanticSearch: false, knowledgeLayer: false });
  scanned.length = 0;
  const disabled = await off.search({ query: 'alpha' });
  assert.deepEqual(scanned, [['project', 'entries']]);
  assert.deepEqual(layersOf(disabled.hits), [[source.id, 'entries']]);
  assert.equal('supersessionComplete' in disabled, false);
  await assert.rejects(off.search({ query: 'alpha', offset: 2001 }), /INVALID_PAGINATION/);
  // An explicit layer=knowledge still scans knowledge alone: the plugin's rejectLayerArgs owns the refusal.
  scanned.length = 0;
  assert.deepEqual(layersOf((await off.search({ query: 'alpha', layer: 'knowledge' })).hits).map(l => l[1]), ['knowledge', 'knowledge']);
  assert.deepEqual(scanned, [['project', 'knowledge']]);
});

test('filtered and cross-kind replacements still retire owner declarations', async t => {
  const { root, store } = await fixture(t);
  const source = await rawSource(store);
  const search = createSearch({ store, semanticSearch: false });
  const declare = (n, extra = {}) => declaration(store, { title: `O${n}`, body: `owner alpha ${n}`, sources: [source.id], ...extra });
  const distill = (key, title, body, supersedes = []) => store.distill({ title, body, sources: [source.id], supersedes, idempotencyKey: key }, context).then(r => r.knowledge);
  // Every replacement edge is observed by the scan even when the replacement itself can never be
  // on the default page: distilled (ineligible by kind), not matching the query, or excluded by a
  // metadata or date filter.
  const o1 = await declare(1);
  const d1 = await distill('retire-o1', 'D1', 'distilled alpha 1', [o1.id]); // distilled retires an owner declaration
  const o2 = await declare(2), o4 = await declare(4, { supersedes: [o2.id] }); // an owner declaration replaces another
  const o3 = await declare(3);
  await distill('retire-o3', 'D3', 'replacement that never matches the term', [o3.id]); // the query filters the replacement out
  const o5 = await declare(5), o6 = await declare(6, { supersedes: [o5.id], tags: ['hidden'] }); // a tag filter can hide the replacement
  const o7 = await declare(7), o8 = await declare(8, { supersedes: [o7.id] }), o9 = await declare(9, { supersedes: [o8.id] }); // a chain
  const d7 = await distill('retire-d7', 'D7', 'distilled alpha 7');
  const o10 = await declare(10, { supersedes: [d7.id] }); // an owner declaration retires a distilled record
  const o11 = await declare(11), o12 = await declare(12, { supersedes: [o11.id], createdAt: '2099-01-01T00:00:00.000Z' }); // a date filter can hide the replacement
  const mixed = await search.search({ query: 'alpha', limit: 50 });
  assert.deepEqual(layersOf(mixed.hits).sort(), [[source.id, 'entries'], ...[o4, o6, o9, o10, o12].map(o => [o.id, 'knowledge'])].sort());
  assert.equal(mixed.supersessionComplete, true);
  assert.ok(mixed.hits.filter(h => h.layer === 'knowledge').every(h => h.kind === 'owner-declared' && h.activeStatus === 'active'));
  const tagged = await search.search({ query: 'alpha', tags: ['hidden'], limit: 50 });
  assert.deepEqual(layersOf(tagged.hits), [[o6.id, 'knowledge']]); // o5 stays retired by the tag-filtered o6
  const dated = await search.search({ query: 'alpha', before: '2050-01-01T00:00:00.000Z', limit: 50 });
  assert.deepEqual(layersOf(dated.hits).sort(), [[source.id, 'entries'], ...[o4, o6, o9, o10].map(o => [o.id, 'knowledge'])].sort()); // o11 stays retired by the future-dated o12
  // The explicit knowledge search shows both kinds, with every retired record back under includeSuperseded.
  const knowledge = await search.search({ query: 'alpha', layer: 'knowledge', limit: 50 });
  assert.deepEqual(knowledge.hits.map(h => [h.id, h.kind]).sort(), [[d1.id, 'distilled'], ...[o4, o6, o9, o10, o12].map(o => [o.id, 'owner-declared'])].sort());
  assert.ok(knowledge.hits.every(h => h.activeStatus === 'active'));
  const all = await search.search({ query: 'alpha', layer: 'knowledge', includeSuperseded: true, limit: 50 });
  assert.equal(all.hits.length, 14); // D3 alone never matches the query
  assert.deepEqual(all.hits.filter(h => h.activeStatus === 'superseded').map(h => h.id).sort(), [o1, o2, o3, o5, o7, o8, o11, d7].map(o => o.id).sort());
  assert.deepEqual(all.hits.filter(h => h.activeStatus === 'active').map(h => h.id), knowledge.hits.map(h => h.id)); // includeSuperseded adds the retired records without moving the active ones
  // A raw entry is never hidden by a knowledge edge, even when it shares the retired record's
  // (projectKey, id): the same idempotency key in one session yields the same id in both layers.
  const twin = (await store.write({ title: 'raw twin', body: 'raw alpha twin', idempotencyKey: 'retired-twin' }, context)).entry;
  const retiredTwin = await declare('twin', { id: twin.id });
  const twinReplacement = await declare('twin-replacement', { supersedes: [retiredTwin.id] });
  assert.deepEqual(layersOf((await search.search({ query: 'twin', limit: 50 })).hits), [[twinReplacement.id, 'knowledge'], [twin.id, 'entries']]); // the entry survives its knowledge twin's retirement
  // Cross-project id collision: the same id in another project's namespace, there claiming to
  // supersede itself — an edge same-project validation would never produce. Composite keys keep
  // this project's copy active and retire only the other copy.
  const other = await createStore({ dataDir: root, directory: root, projectId: 'scope-other' });
  const forged = { version: 1, id: o9.id, projectKey: other.projectKey, createdAt: '2026-10-18T00:00:00.000Z', title: 'forged alpha', body: 'forged alpha', tags: [], files: [], sources: [hash('forged-source')], supersedes: [o9.id], kind: 'owner-declared' };
  await mkdir(join(other.projectDir, 'knowledge'), { recursive: true });
  await writeFile(join(other.projectDir, 'knowledge', `${o9.id}.md`), `---\n${JSON.stringify(forged, null, 2)}\n---\nforged alpha`);
  const every = await search.search({ query: 'alpha', scope: 'all', limit: 50 });
  assert.deepEqual(every.hits.filter(h => h.id === o9.id).map(h => [h.projectKey, h.layer, h.activeStatus]), [[store.projectKey, 'knowledge', 'active']]);
  assert.equal(every.supersessionComplete, true);
  const everything = await search.search({ query: 'alpha', scope: 'all', layer: 'knowledge', includeSuperseded: true, limit: 50 });
  assert.deepEqual(everything.hits.filter(h => h.id === o9.id).map(h => [h.projectKey, h.activeStatus]).sort(), [[store.projectKey, 'active'], [other.projectKey, 'superseded']].sort());
});

test('round trip: active and superseded knowledge hits read in full via their returned identity', async t => {
  const { store } = await fixture(t);
  const { records } = await chain(store, 2); // A ← B
  const [a, b] = records;
  const active = await knowledgeSearch(store);
  assert.deepEqual(ids(active.hits), [b.id]);
  const [hit] = active.hits;
  assert.equal(hit.projectKey, store.projectKey);
  assert.equal((await store.readKnowledge(hit.id, hit.projectKey)).title, 'KB');
  const withSuperseded = await knowledgeSearch(store, { includeSuperseded: true });
  const superseded = withSuperseded.hits.find(h => h.id === a.id);
  assert.equal(superseded.activeStatus, 'superseded');
  const readable = await store.readKnowledge(superseded.id, superseded.projectKey);
  assert.deepEqual([readable.title, readable.supersedes], ['KA', []]); // superseded records remain directly readable
});

test('complete scan: default returns only the replacement as active', async t => {
  const { store } = await fixture(t);
  const { records } = await chain(store, 2);
  const [a, b] = records;
  const found = await knowledgeSearch(store);
  assert.deepEqual(ids(found.hits), [b.id]);
  assert.equal(found.hits[0].activeStatus, 'active');
  assert.equal(found.supersessionComplete, true);
  const all = await knowledgeSearch(store, { includeSuperseded: true });
  assert.deepEqual(ids(all.hits).sort(), [a.id, b.id].sort());
  assert.equal(all.hits.find(h => h.id === a.id).activeStatus, 'superseded');
  assert.equal(all.hits.find(h => h.id === b.id).activeStatus, 'active');
});

test('filtering out the replacement never exposes its predecessor as active', async t => {
  const { store } = await fixture(t);
  const source = await rawSource(store);
  const a = (await store.distill({ title: 'KA', body: 'knowledge A alpha old', tags: ['old'], sources: [source.id], idempotencyKey: 'tag-a' }, context)).knowledge;
  await store.distill({ title: 'KB', body: 'knowledge B alpha fresh', sources: [source.id], supersedes: [a.id], idempotencyKey: 'tag-b' }, context);
  const found = await knowledgeSearch(store, { tags: ['old'] }); // matches A only; B filtered out
  assert.deepEqual(found.hits, []); // A stays superseded — the scan still observed B's edge
  assert.equal(found.supersessionComplete, true);
  const requested = await knowledgeSearch(store, { tags: ['old'], includeSuperseded: true });
  assert.deepEqual(ids(requested.hits), [a.id]);
  assert.equal(requested.hits[0].activeStatus, 'superseded');
});

test('pagination never pages a superseded record back in', async t => {
  const { store } = await fixture(t);
  const { source, records } = await chain(store, 2); // A ← B
  const [, b] = records;
  const u = (await store.distill({ title: 'KU', body: 'knowledge U alpha u', sources: [source.id], idempotencyKey: 'page-u' }, context)).knowledge;
  const page1 = await knowledgeSearch(store, { limit: 1 });
  const page2 = await knowledgeSearch(store, { limit: 1, offset: 1 });
  const page3 = await knowledgeSearch(store, { limit: 1, offset: 2 });
  assert.equal(page1.totalWithinScan, 2); // A excluded before pagination, never paged around
  assert.deepEqual([...ids(page1.hits), ...ids(page2.hits)].sort(), [b.id, u.id].sort());
  assert.deepEqual(page3.hits, []);
  assert.equal(page2.nextOffset, null);
});

test('replacement chains keep older records superseded: C→B→A returns C only by default', async t => {
  const { store } = await fixture(t);
  const { records } = await chain(store, 3);
  const [a, b, c] = records;
  const found = await knowledgeSearch(store);
  assert.deepEqual(ids(found.hits), [c.id]);
  const all = await knowledgeSearch(store, { includeSuperseded: true });
  assert.equal(all.hits.length, 3);
  assert.equal(all.hits.find(h => h.id === a.id).activeStatus, 'superseded');
  assert.equal(all.hits.find(h => h.id === b.id).activeStatus, 'superseded');
  assert.equal(all.hits.find(h => h.id === c.id).activeStatus, 'active');
});

test('concurrent branches both stay active while their common predecessor stays superseded', async t => {
  const { store } = await fixture(t);
  const source = await rawSource(store);
  const a = (await store.distill({ title: 'KA', body: 'knowledge A alpha a', sources: [source.id], idempotencyKey: 'fork-a' }, context)).knowledge;
  const b1 = (await store.distill({ title: 'KB1', body: 'knowledge B alpha b1', sources: [source.id], supersedes: [a.id], idempotencyKey: 'fork-b1' }, context)).knowledge;
  const b2 = (await store.distill({ title: 'KB2', body: 'knowledge B alpha b2', sources: [source.id], supersedes: [a.id], idempotencyKey: 'fork-b2' }, context)).knowledge;
  const found = await knowledgeSearch(store);
  assert.deepEqual(ids(found.hits).sort(), [b1.id, b2.id].sort());
  assert.ok(found.hits.every(h => h.activeStatus === 'active'));
  const all = await knowledgeSearch(store, { includeSuperseded: true });
  assert.equal(all.hits.length, 3);
  assert.equal(all.hits.find(h => h.id === a.id).activeStatus, 'superseded');
});

test('an unrelated corrupt knowledge record downgrades statuses to unknown but keeps observed exclusions', async t => {
  const { store } = await fixture(t);
  const { records } = await chain(store, 3); // A ← B ← C
  const [a, b, c] = records;
  await writeFile(join(knowledgeDir(store), `${'d'.repeat(64)}.md`), 'corrupt');
  const scan = await store.scan({ layer: 'knowledge' });
  assert.equal(scan.entries.length, 3);
  assert.equal(scan.corrupt, 1); // corrupt knowledge records are counted and skipped like entries
  const found = await knowledgeSearch(store);
  assert.equal(found.supersessionComplete, false);
  assert.deepEqual(ids(found.hits), [c.id]); // A and B stay excluded: their edges were observed
  assert.equal(found.hits[0].activeStatus, 'unknown');
  const all = await knowledgeSearch(store, { includeSuperseded: true });
  assert.equal(all.hits.length, 3);
  assert.ok(all.hits.every(h => h.activeStatus === 'unknown')); // known-superseded returned, still unknown
});

test('scan truncation downgrades statuses to unknown and keeps observed exclusions', async t => {
  const { store } = await fixture(t);
  const { source, records } = await chain(store, 2); // A ← B
  await store.distill({ title: 'KU', body: 'knowledge U alpha u', sources: [source.id], idempotencyKey: 'trunc-u' }, context);
  // The store's real truncation path, entered with tiny bounds through the store API.
  const original = store.scan.bind(store);
  t.mock.method(store, 'scan', args => original({ ...args, maxEntries: 2 }));
  const order = (await readdir(knowledgeDir(store))).filter(n => n.endsWith('.md')).map(n => n.slice(0, -3)).sort();
  const found = await knowledgeSearch(store);
  assert.equal(found.supersessionComplete, false);
  const scanned = order.slice(0, 2); // the scan inspects name-sorted order up to maxEntries
  const observedSuperseded = new Set(records.filter(r => scanned.includes(r.id)).flatMap(r => r.supersedes));
  const expected = scanned.filter(id => !observedSuperseded.has(id)); // observed edges still exclude
  assert.deepEqual(ids(found.hits).sort(), expected.sort());
  assert.equal(found.totalWithinScan, expected.length);
  assert.ok(found.hits.length >= 1);
  assert.ok(found.hits.every(h => h.activeStatus === 'unknown')); // candidates yes, confirmed-active never
});

test('includeSuperseded is a knowledge-only search option', async t => {
  const { store } = await fixture(t);
  await rawSource(store);
  const search = createSearch({ store, semanticSearch: false });
  await assert.rejects(search.search({ query: 'alpha', includeSuperseded: true }), /INVALID_LAYER_OPTION/);
  await assert.rejects(search.search({ query: 'alpha', layer: 'entries', includeSuperseded: true }), /INVALID_LAYER_OPTION/);
  await assert.rejects(search.search({ query: 'alpha', layer: 'entries', includeSuperseded: false }), /INVALID_LAYER_OPTION/);
  await assert.rejects(search.search({ query: 'alpha', layer: 'knowledge', includeSuperseded: 'yes' }), /INVALID_LAYER_OPTION/);
  assert.equal((await knowledgeSearch(store, { includeSuperseded: false })).supersessionComplete, true); // explicit false is the default
});

test('knowledge search records hit events in the knowledge layer of the target project', async t => {
  const { store } = await fixture(t);
  const { records } = await chain(store, 1);
  const found = await knowledgeSearch(store);
  assert.equal(found.hits.length, 1);
  const lines = await usageLinesOf(store);
  assert.deepEqual(lines.map(l => [l.t, l.id, l.layer, l.q]), [['hit', records[0].id, 'knowledge', true]]);
  const items = (await store.usageSummary(store.projectKey)).items;
  assert.deepEqual(items.map(i => [i.layer, i.id]), [['knowledge', records[0].id]]);
});

test('rating knowledge resolves via the knowledge layer and aggregates separately from the same-id entry', async t => {
  const { store } = await fixture(t);
  const { entry } = await store.write({ title: 'shared id', body: 'raw alpha entry', idempotencyKey: 'shared' }, context);
  const { knowledge } = await store.distill({ title: 'shared id knowledge', body: 'knowledge alpha body', sources: [entry.id], idempotencyKey: 'shared' }, context);
  assert.equal(knowledge.id, entry.id); // identical id in both namespaces
  const rated = await store.rate(store.projectKey, knowledge.id, 'knowledge', 4, context);
  assert.equal(rated.recorded, true);
  assert.equal(rated.summary.layer, 'knowledge');
  assert.equal(rated.summary.id, entry.id);
  await store.rate(store.projectKey, entry.id, 'entries', 2, context);
  const items = (await store.usageSummary(store.projectKey)).items;
  assert.equal(items.length, 2); // (layer, id) aggregation keeps the same id separate per layer
  const byLayer = Object.fromEntries(items.map(i => [i.layer, i]));
  assert.equal(byLayer.knowledge.ratings.avg, 4);
  assert.equal(byLayer.entries.ratings.avg, 2);
  await assert.rejects(store.rate(store.projectKey, 'f'.repeat(64), 'knowledge', 3), /JOURNAL_NOT_FOUND/);
  await writeFile(join(knowledgeDir(store), `${knowledge.id}.md`), 'corrupt');
  await assert.rejects(store.rate(store.projectKey, knowledge.id, 'knowledge', 3), /CORRUPT_ENTRY/);
});

test('identical ids across layers cache vectors in separate sidecar namespaces', async t => {
  const { store } = await fixture(t);
  const { entry } = await store.write({ title: 'shared alpha', body: 'entry alpha body one', idempotencyKey: 'shared' }, context);
  const { knowledge } = await store.distill({ title: 'shared alpha', body: 'knowledge alpha body two', sources: [entry.id], idempotencyKey: 'shared' }, context);
  assert.equal(entry.id, knowledge.id);
  let calls = 0;
  const provider = { space: 'sidecar-test-v1', async embed() { calls++; return [1, 0]; } };
  const search = createSearch({ store, provider });
  assert.equal((await search.search({ query: 'alpha' })).mode, 'hybrid');
  assert.equal((await search.search({ query: 'alpha', layer: 'knowledge' })).mode, 'hybrid');
  assert.equal(calls, 4); // query + record per layer
  await search.search({ query: 'alpha' });
  await search.search({ query: 'alpha', layer: 'knowledge' });
  assert.equal(calls, 6); // each layer replayed only its own cached vector
  const entrySidecar = JSON.parse(await readFile(join(store.projectDir, 'index', `${entry.id}.json`), 'utf8'));
  const knowledgeSidecar = JSON.parse(await readFile(join(store.projectDir, 'knowledge-index', `${knowledge.id}.json`), 'utf8'));
  assert.equal(entrySidecar.space, 'sidecar-test-v1');
  assert.equal(knowledgeSidecar.space, 'sidecar-test-v1');
  assert.notEqual(entrySidecar.digest, knowledgeSidecar.digest); // different content, separate caches
});

test('scope=all derives supersession per project: no cross-project leakage', async t => {
  const { root, store } = await fixture(t);
  const other = await createStore({ dataDir: root, directory: root, projectId: 'scope-other' });
  const source = await rawSource(store);
  const [a1, a2] = (await chain(store, 2)).records; // A1 ← A2 in the caller's project
  const otherSource = await rawSource(other);
  const b1 = (await other.distill({ title: 'B1', body: 'knowledge B alpha b', sources: [otherSource.id], idempotencyKey: 'scope-b1' }, context)).knowledge;
  // Tampered on-disk edge that same-project validation would never produce: a hand-written
  // record in A claiming to supersede B's record. Composite keying must ignore it; bare-id
  // keying would wrongly exclude B1 from every project's results.
  const forgedId = hash('forged-cross-project-edge');
  const meta = { version: 1, id: forgedId, projectKey: store.projectKey, createdAt: '2026-10-18T00:00:00.000Z',
    title: 'forged', sources: [source.id], supersedes: [b1.id] };
  await writeFile(join(knowledgeDir(store), `${forgedId}.md`), `---\n${JSON.stringify(meta, null, 2)}\n---\nforged body`);
  const search = createSearch({ store, semanticSearch: false });
  const found = await search.search({ query: 'alpha', layer: 'knowledge', scope: 'all' });
  assert.deepEqual(ids(found.hits).sort(), [a2.id, b1.id].sort()); // A1 excluded; B1 survives A's forged edge
  assert.ok(found.hits.every(h => h.activeStatus === 'active'));
  assert.equal(found.supersessionComplete, true);
  const all = await search.search({ query: 'alpha', layer: 'knowledge', scope: 'all', includeSuperseded: true });
  assert.equal(all.hits.find(h => h.id === a1.id).activeStatus, 'superseded');
  assert.equal(all.hits.find(h => h.id === b1.id).activeStatus, 'active'); // never superseded by another project's edge
});

test('knowledge search on a project with zero knowledge records is complete and empty', async t => {
  const { store } = await fixture(t);
  await rawSource(store); // an entry exists; the knowledge namespace stays empty
  const found = await knowledgeSearch(store);
  assert.deepEqual(found.hits, []);
  assert.equal(found.supersessionComplete, true);
  assert.equal(found.totalWithinScan, 0);
});

test('metadata-mode knowledge search lists the layer without recording hit events', async t => {
  const { store } = await fixture(t);
  const { records } = await chain(store, 1);
  const search = createSearch({ store, semanticSearch: false });
  const found = await search.search({ layer: 'knowledge' }); // no query → metadata mode
  assert.equal(found.mode, 'metadata');
  assert.deepEqual(ids(found.hits), [records[0].id]);
  assert.equal(found.hits[0].layer, 'knowledge');
  assert.equal(found.hits[0].activeStatus, 'active');
  assert.equal(await readFile(join(store.projectDir, 'usage.jsonl'), 'utf8').catch(e => e.code), 'ENOENT'); // no hit events
});

test('semantic mode filters superseded records before the candidate bound', async t => {
  const { store } = await fixture(t);
  const [, b] = (await chain(store, 2)).records; // A ← B
  let calls = 0;
  const provider = { space: 'semantic-supersession-v1', async embed() { calls++; return [1, 0]; } };
  const search = createSearch({ store, provider });
  const found = await search.search({ query: 'alpha', layer: 'knowledge' });
  assert.equal(found.mode, 'hybrid');
  assert.deepEqual(ids(found.hits), [b.id]);
  assert.equal(calls, 2); // query + B only: the superseded record never reached embedding work
});

test('mixed hybrid ranking shares one semantic budget but separates sidecars', async t => {
  const { store } = await fixture(t);
  const source = await rawSource(store, 'raw alpha fact'); // one query term only: a partial match, outside the full-match budget
  // 32 entries and 32 owner declarations carry the whole query and score a substring match; 28
  // more of each carry one term. The union's ONE 64-candidate budget therefore holds exactly the
  // 64 full matches from BOTH layers: 32 sidecars land in index/, 32 in knowledge-index/.
  const high = [];
  for (let i = 0; i < 60; i++) {
    high.push((await store.write({ title: `entry ${i}`, body: i < 32 ? `alpha beta entry ${i}` : `alpha entry ${i}`, idempotencyKey: `budget-${i}` }, context)).entry);
  }
  const tie = high[0]; // the oldest full match
  const owners = [await declaration(store, { title: tie.title, body: tie.body, sources: [source.id], id: tie.id, createdAt: tie.createdAt })]; // identical id, date, text and score
  for (let i = 1; i < 60; i++) owners.push(await declaration(store, { title: `owner ${i}`, body: i < 32 ? `alpha beta owner ${i}` : `alpha owner ${i}`, sources: [source.id] }));
  let calls = 0;
  const provider = { space: 'mixed-budget-v1', async embed() { calls++; return [1, 0]; } };
  const reads = [], writes = [];
  const originalRead = store.readIndex.bind(store), originalWrite = store.writeIndex.bind(store);
  t.mock.method(store, 'readIndex', (key, id, layer) => { reads.push([key, id, layer]); return originalRead(key, id, layer); });
  t.mock.method(store, 'writeIndex', (key, id, value, layer) => { writes.push([key, id, layer]); return originalWrite(key, id, value, layer); });
  const byLayer = list => list.reduce((count, [, , layer]) => ({ ...count, [layer]: (count[layer] ?? 0) + 1 }), {});
  const search = createSearch({ store, provider, usageTracking: false });
  const page1 = await search.search({ query: 'alpha beta', limit: 50 });
  assert.deepEqual([page1.mode, page1.degraded, page1.totalWithinScan], ['hybrid', false, 121]); // 61 entries + 60 declarations
  assert.deepEqual(page1.semantic, { considered: 64, truncated: true }); // one budget for the whole union
  assert.equal(calls, 65); // the query plus exactly 64 records drawn from both layers
  assert.deepEqual([reads.length, writes.length, new Set(reads.map(r => `${r[2]} ${r[1]}`)).size], [64, 64, 64]); // one sidecar read per (layer, id) candidate
  assert.deepEqual(byLayer(reads), { entries: 32, knowledge: 32 }); // the candidate's scan-origin layer routes both sidecar operations
  assert.deepEqual(byLayer(writes), { entries: 32, knowledge: 32 });
  assert.deepEqual([page1.hits.length, byLayer(page1.hits.map(h => [0, 0, h.layer]))], [50, { entries: 19, knowledge: 31 }]); // the tied declaration is the oldest full match: it lands on page 2
  assert.ok(page1.hits.every(h => h.layer === 'knowledge' ? h.kind === 'owner-declared' && h.activeStatus === 'active' : !('kind' in h) && !('activeStatus' in h)));
  // Separate namespaces on disk — including for the identical id present in both layers.
  const indexDir = join(store.projectDir, 'index'), knowledgeIndex = join(store.projectDir, 'knowledge-index');
  const [entryFiles, knowledgeFiles] = await Promise.all([readdir(indexDir), readdir(knowledgeIndex)]);
  assert.deepEqual([entryFiles.length, knowledgeFiles.length, entryFiles.includes(`${tie.id}.json`), knowledgeFiles.includes(`${tie.id}.json`)], [32, 32, true, true]);
  const [entrySidecar, ownerSidecar] = await Promise.all([readFile(join(indexDir, `${tie.id}.json`), 'utf8'), readFile(join(knowledgeIndex, `${tie.id}.json`), 'utf8')]);
  assert.equal(entrySidecar, ownerSidecar); // same text and digest, two independent cache files
  // A deterministic tie: the entry and the declaration share id, createdAt and score, so the
  // stable sort keeps scan order (entries were scanned first). Being the oldest full matches,
  // they close the 1.2-scored block, immediately before the 0.1-scored partial matches.
  const page2 = await search.search({ query: 'alpha beta', limit: 50, offset: 50 });
  assert.deepEqual([page2.hits.length, page2.nextOffset, page2.totalWithinScan], [50, 100, 121]); // the partial matches follow the full ones
  const tieAt = page2.hits.findIndex(h => h.layer === 'entries' && h.id === tie.id);
  assert.ok(tieAt > 0, 'the tied entry is on page 2');
  assert.ok(page2.hits.slice(0, tieAt + 2).every(h => h.score === 1.2) && page2.hits.slice(tieAt + 2).every(h => h.score === 0.1));
  assert.deepEqual(layersOf(page2.hits.slice(tieAt, tieAt + 2)), [[tie.id, 'entries'], [tie.id, 'knowledge']]);
  const again = await search.search({ query: 'alpha beta', limit: 50, offset: 50 });
  assert.equal(calls, 67); // two more queries only: every record vector replayed from its own layer's sidecar
  assert.equal(writes.length, 64);
  assert.deepEqual(layersOf(again.hits), layersOf(page2.hits));
  // Each explicit layer keeps its own budget over its own records alone.
  reads.length = 0;
  assert.deepEqual((await search.search({ query: 'alpha beta', layer: 'entries' })).semantic, { considered: 61, truncated: false });
  assert.deepEqual(byLayer(reads), { entries: 61 });
  reads.length = 0;
  assert.deepEqual((await search.search({ query: 'alpha beta', layer: 'knowledge' })).semantic, { considered: 60, truncated: false });
  assert.deepEqual(byLayer(reads), { knowledge: 60 });
  // The lexical-only and degraded paths admit the same union in the same order, with no sidecar write.
  writes.length = 0;
  const lexical = createSearch({ store, semanticSearch: false, usageTracking: false });
  const broken = createSearch({ store, usageTracking: false, provider: { space: 'mixed-budget-broken-v1', async embed() { throw Error('MODEL_DOWN'); } } });
  const lexicalPage = await lexical.search({ query: 'alpha beta', limit: 50, offset: 50 });
  const degradedPage = await broken.search({ query: 'alpha beta', limit: 50, offset: 50 });
  assert.deepEqual([lexicalPage.mode, degradedPage.mode, degradedPage.degraded], ['text-fallback', 'text-fallback', true]);
  for (const page of [lexicalPage, degradedPage]) assert.deepEqual(layersOf(page.hits), layersOf(page2.hits));
  // Metadata mode admits the same union by date: the 59 later declarations, then the entries;
  // the raw source is the oldest record of all, so the tied pair — the next oldest, in scan
  // order — closes the walk just before it.
  const metadata = await lexical.search({ limit: 50 });
  const metadataRest = await lexical.search({ limit: 50, offset: 50 });
  const metadataTail = await lexical.search({ limit: 50, offset: 100 });
  assert.deepEqual([metadata.mode, metadata.totalWithinScan, metadata.hits.length, new Set(metadata.hits.map(h => h.layer)), metadataRest.hits.length, new Set(metadataRest.hits.map(h => h.layer)), metadataTail.hits.length, metadataTail.nextOffset],
    ['metadata', 121, 50, new Set(['knowledge']), 50, new Set(['entries', 'knowledge']), 21, null]);
  assert.deepEqual(layersOf(metadataTail.hits.slice(-3)), [[tie.id, 'entries'], [tie.id, 'knowledge'], [source.id, 'entries']]);
  assert.equal(writes.length, 0);
});

// In-memory layer-aware store for ranking-order probes that need exact control over candidate
// positions: each layer's scan list in the given order, every sidecar call, no filesystem.
function memoryStore(entries, knowledge) {
  const calls = [];
  return {
    calls, projectKey: 'a'.repeat(64), dataDir: '/fake',
    async scan({ layer = 'entries' } = {}) { calls.push(['scan', layer]); const list = layer === 'knowledge' ? knowledge : entries; return { entries: list, inspected: list.length, bytes: 0, corrupt: 0, truncated: false }; },
    async readIndex(key, id, layer) { calls.push(['readIndex', id, layer]); return null; },
    async writeIndex(key, id, value, layer) { calls.push(['writeIndex', id, layer]); },
  };
}
const memoryRecord = (n, layer) => ({
  id: n.toString(16).padStart(64, '0'), projectKey: 'a'.repeat(64), title: `record ${n}`, body: 'alpha body', createdAt: '2026-01-01T00:00:00.000Z',
  tags: [], files: [], ...(layer === 'knowledge' ? { kind: 'owner-declared', sources: [], supersedes: [] } : {}),
});

test('mixed hybrid ranking keeps scan order for exact ties that straddle the semantic budget', async () => {
  // 64 entries fill the one 64-candidate budget exactly; the 65th candidate is an owner declaration
  // with the last entry's id (…3f), date and text, so it lands OUTSIDE the budget. The query embeds
  // to [1, 0] and every document to the orthogonal [0, 1]: similarity is exactly 0, so the semantic
  // candidates score 0 + 0.2 and the leftover declaration 0.2 — an exact tie crossing the boundary.
  const entries = Array.from({ length: 64 }, (_, i) => memoryRecord(i, 'entries'));
  const twin = memoryRecord(63, 'knowledge');
  const store = memoryStore(entries, [twin]);
  let calls = 0;
  const provider = { space: 'budget-tie-v1', async embed(text) { calls++; return text === 'alpha' ? [1, 0] : [0, 1]; } };
  const search = createSearch({ store, provider, usageTracking: false });
  const boundary = await search.search({ query: 'alpha', limit: 5, offset: 63 });
  assert.deepEqual([boundary.mode, boundary.degraded, boundary.totalWithinScan, boundary.semantic, boundary.nextOffset], ['hybrid', false, 65, { considered: 64, truncated: true }, null]);
  assert.equal(calls, 65); // the query plus the 64 entries: the declaration never reached embedding work
  assert.deepEqual(store.calls.filter(c => c[0] === 'readIndex').map(c => c[2]), Array(64).fill('entries'));
  assert.deepEqual(boundary.hits.map(h => [h.id.slice(-2), h.layer, h.score]), [['3f', 'entries', 0.2], ['3f', 'knowledge', 0.2]]); // scan order — entries were scanned first — across the budget boundary
  assert.deepEqual(['kind' in boundary.hits[0], 'kind' in boundary.hits[1], boundary.hits[1].activeStatus], [false, true, 'active']);
  // The whole ranking walked in pages equals the lexical order over the same union: the 64 entries,
  // then the declaration — the exact-tie twins adjacent, entry first.
  const walk = async instance => {
    const seen = [];
    for (let offset = 0; offset !== null;) { const page = await instance.search({ query: 'alpha', limit: 50, offset }); seen.push(...layersOf(page.hits)); offset = page.nextOffset; }
    return seen;
  };
  const expected = [...entries.map(e => [e.id, 'entries']), [twin.id, 'knowledge']];
  assert.deepEqual(await walk(search), expected);
  assert.deepEqual(await walk(createSearch({ store, semanticSearch: false, usageTracking: false })), expected);
});
