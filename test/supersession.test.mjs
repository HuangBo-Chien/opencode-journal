import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile, readdir } from 'node:fs/promises';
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

test('layer isolation: default search never returns knowledge; knowledge search never returns entries', async t => {
  const { store } = await fixture(t);
  const { source, records } = await chain(store, 1);
  const search = createSearch({ store, semanticSearch: false });
  const entries = await search.search({ query: 'alpha' });
  assert.deepEqual(ids(entries.hits), [source.id]);
  assert.equal(entries.hits[0].layer, 'entries');
  assert.equal('activeStatus' in entries.hits[0], false);
  assert.equal('supersessionComplete' in entries, false);
  const knowledge = await search.search({ query: 'alpha', layer: 'knowledge' });
  assert.deepEqual(ids(knowledge.hits), [records[0].id]);
  assert.equal(knowledge.hits[0].layer, 'knowledge');
  assert.equal(knowledge.hits[0].activeStatus, 'active');
  assert.equal(knowledge.supersessionComplete, true);
  await assert.rejects(search.search({ query: 'alpha', layer: 'wiki' }), /INVALID_LAYER/);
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
