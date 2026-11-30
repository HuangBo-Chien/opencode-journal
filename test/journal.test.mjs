import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStore } from '../src/store.mjs';
import { createSearch } from '../src/search.mjs';

async function fixture(t, projectId = 'test-project') {
  const root = await mkdtemp(join(tmpdir(), 'opencode-journal-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, store: await createStore({ dataDir: root, directory: root, projectId }) };
}
const context = { agent: 'lead', sessionID: 'session-a' };
const entry = { title: '平行實作 session 策略', body: '不同任務開新 session。同一任務修復優先續用。', tags: ['decision'], files: ['agents/lead.md'] };

test('concurrent append and idempotent retries preserve Markdown and body fences', async t => {
  const { store } = await fixture(t);
  const input = { ...entry, body: entry.body + '\n---\n證據', idempotencyKey: 'decision-1' };
  const results = await Promise.all(Array.from({ length: 12 }, () => store.write(input, context)));
  assert.equal(results.filter(r => r.created).length, 1);
  assert.equal(new Set(results.map(r => r.entry.id)).size, 1);
  const loaded = await store.read(results[0].entry.id);
  assert.equal(loaded.body, input.body);
  assert.equal(loaded.sessionId, context.sessionID);
  assert.equal(loaded.agent, 'lead');
  await assert.rejects(store.write({ ...input, body: 'changed' }, context), /IDEMPOTENCY_CONFLICT/);
  const separate = await store.write(entry, context);
  assert.notEqual(separate.entry.id, loaded.id);
  assert.match(await readFile(separate.path, 'utf8'), /^---\n\{/);
});

test('project isolation, explicit cross-project access and stable identity after move', async t => {
  const { root, store } = await fixture(t);
  const other = await createStore({ dataDir: root, directory: root, projectId: 'other' });
  const saved = await other.write(entry, context);
  assert.equal(await store.read(saved.entry.id), null);
  assert.equal((await store.read(saved.entry.id, other.projectKey)).title, entry.title);
  assert.equal((await store.scan()).entries.length, 0);
  assert.equal((await store.scan({ scope: 'all' })).entries.length, 1);
  const moved = await createStore({ dataDir: root, directory: tmpdir(), projectId: 'other' });
  assert.equal((await moved.read(saved.entry.id)).id, saved.entry.id);
  await assert.rejects(store.read('../../secret'), /INVALID_ID/);
  await assert.rejects(store.read(saved.entry.id, '../bad'), /INVALID_PROJECT/);
});

test('Chinese lexical retrieval, metadata filters, newest listing and pagination', async t => {
  const { store } = await fixture(t);
  await store.write(entry, context);
  await store.write({ title: '不相關', body: '設定資料庫備份', tags: ['database'] }, context);
  const search = createSearch({ store, semanticSearch: false });
  const found = await search.search({ query: '任務修復', tags: ['decision'], files: ['agents/lead.md'] });
  assert.equal(found.mode, 'text-fallback');
  assert.equal(found.hits.length, 1);
  assert.equal(found.hits[0].title, entry.title);
  assert.equal('body' in found.hits[0], false);
  assert.equal((await search.search({ query: '完全不存在' })).hits.length, 0);
  assert.equal((await search.search({ limit: 1, offset: 1 })).hits.length, 1);
  assert.equal((await search.search({ after: '2999-01-01T00:00:00Z' })).hits.length, 0);
  await assert.rejects(search.search({ before: 'not-a-date' }), /INVALID_DATE/);
});

test('keyword search ignores query case: lexical and fake-provider hybrid agree across variants', async t => {
  const { store } = await fixture(t);
  const retry = await store.write({ title: 'Worker Retry', body: 'the retry path was verified' }, context);
  const workers = await store.write({ title: 'queue depth', body: 'WORKERS drain in order' }, context); // body-only match, no title match
  const unrelated = await store.write({ title: 'unrelated', body: '設定資料庫備份' }, context);
  const pairs = result => result.hits.map(h => [h.id, h.score]);
  const scoreOf = (result, id) => result.hits.find(h => h.id === id).score;
  const ascii = ['worker', 'Worker', 'WORKER'];
  const lexical = createSearch({ store, semanticSearch: false, usageTracking: false });
  const baseline = await lexical.search({ query: 'worker' });
  assert.equal(baseline.mode, 'text-fallback');
  assert.deepEqual(baseline.hits.map(h => h.id).sort(), [retry.entry.id, workers.entry.id].sort()); // the unrelated record is absent
  assert.equal(scoreOf(baseline, retry.entry.id), 1);
  assert.equal(scoreOf(baseline, workers.entry.id), 1); // substring fast path: `worker` inside `WORKERS`, unlike metadata filters
  for (const query of [...ascii, 'ＷＯＲＫＥＲ']) { // NFKC folds the fullwidth query to the same lexical results
    const found = await lexical.search({ query });
    assert.equal(found.mode, 'text-fallback', query);
    assert.deepEqual(pairs(found), pairs(baseline), query);
  }
  // Every vector is [1, 0], so similarity is 1 for all records and only the lexical boost separates them;
  // the unrelated record therefore stays in hybrid mode (nothing here assumes real embeddings are case-invariant).
  const provider = { space: 'keyword-case-v1', async embed() { return [1, 0]; } };
  const hybrid = createSearch({ store, semanticSearch: true, usageTracking: false, provider });
  const hybridBaseline = await hybrid.search({ query: 'worker' });
  assert.equal(hybridBaseline.mode, 'hybrid');
  assert.equal(hybridBaseline.hits.length, 3);
  assert.deepEqual(hybridBaseline.hits.slice(0, 2).map(h => h.id).sort(), [retry.entry.id, workers.entry.id].sort()); // both matches outrank the unrelated record
  assert.deepEqual(hybridBaseline.hits.map(h => h.score), [1.2, 1.2, 1]);
  for (const query of ascii) {
    const found = await hybrid.search({ query });
    assert.equal(found.mode, 'hybrid', query);
    assert.deepEqual(pairs(found), pairs(hybridBaseline), query);
  }
  assert.equal(await readFile(join(store.projectDir, 'usage.jsonl'), 'utf8').catch(e => e.code), 'ENOENT');
});

test('semantic index reused, stale content rebuilt, provider failure falls back', async t => {
  const { store } = await fixture(t);
  const saved = await store.write(entry, context);
  let calls = 0;
  const provider = { space: 'test-model-v1', async embed() { calls++; return [1, 0]; } };
  const search = createSearch({ store, provider });
  assert.equal((await search.search({ query: '修復' })).mode, 'hybrid');
  assert.equal(calls, 2);
  await search.search({ query: '修復' });
  assert.equal(calls, 3); // query only, entry vector cached
  const raw = await readFile(saved.path, 'utf8');
  await writeFile(saved.path, raw.replace('不同任務', '不同工作'));
  await search.search({ query: '修復' });
  assert.equal(calls, 5);
  const unavailable = createSearch({ store, provider: { space: 'missing', async embed() { throw Error('offline'); } } });
  assert.equal((await unavailable.search({ query: '修復' })).mode, 'text-fallback');
  assert.equal(unavailable.status().degraded, true);
});

test('invalid vectors fall back and corrupt entries are observable', async t => {
  const { store } = await fixture(t);
  const saved = await store.write(entry, context);
  const search = createSearch({ store, provider: { space: 'bad', async embed() { return [NaN]; } } });
  assert.equal((await search.search({ query: '修復' })).hits.length, 1);
  await writeFile(saved.path, 'invalid markdown');
  const scan = await store.scan();
  assert.equal(scan.entries.length, 0);
  assert.equal(scan.corrupt, 1);
});

test('writes reject oversized content and redact obvious credentials', async t => {
  const { store } = await fixture(t);
  await assert.rejects(store.write({ title: 'x', body: 'a'.repeat(16001) }, context), /INVALID_BODY/);
  const saved = await store.write({ title: 'credential incident', body: 'Authorization: Bearer abc123456789\napi_key=supersecret123' }, context);
  assert.doesNotMatch(saved.entry.body, /abc123456789|supersecret123/);
  assert.match(saved.entry.body, /REDACTED/);
  assert.equal((await readdir(join(store.projectDir, 'entries'))).length, 1);
});

const usageLinesOf = async store => (await readFile(join(store.projectDir, 'usage.jsonl'), 'utf8')).trim().split('\n').map(l => JSON.parse(l));

test('query search records hits with host context; metadata scans and off-page results record nothing', async t => {
  const { store } = await fixture(t);
  await store.write(entry, context);
  const search = createSearch({ store, semanticSearch: false });
  const scanned = await search.search({}, context);
  assert.equal(scanned.mode, 'metadata');
  assert.equal(await readFile(join(store.projectDir, 'usage.jsonl'), 'utf8').catch(e => e.code), 'ENOENT');
  const found = await search.search({ query: '任務修復' }, { agent: 'lead', sessionID: 'session-a' });
  assert.equal(found.hits.length, 1);
  const [line] = await usageLinesOf(store);
  assert.deepEqual([line.t, line.id, line.layer, line.q, line.sid, line.agent], ['hit', found.hits[0].id, 'entries', true, 'session-a', 'lead']);
  assert.match(line.id, /^[a-f0-9]{64}$/);
  assert.equal(typeof line.ts, 'string');
  await search.search({}, context); // scans still record nothing once usage exists
  assert.equal((await usageLinesOf(store)).length, 1);
  await store.write({ title: '任務修復 again', body: 'another 任務修復 entry' }, context);
  const paged = await search.search({ query: '任務修復', limit: 1 }, context);
  assert.equal(paged.hits.length, 1);
  assert.equal(paged.totalWithinScan, 2);
  assert.equal((await usageLinesOf(store)).length, 2); // the off-page result created no hit
});

test('ranking purity and immutability: recording never perturbs results or entry bytes', async t => {
  const { store } = await fixture(t);
  const saved = await store.write(entry, context);
  const before = await readFile(saved.path);
  const search = createSearch({ store, semanticSearch: false });
  const args = { query: '任務修復' };
  const first = await search.search(args, context);
  const second = await search.search(args, context);
  assert.deepEqual(second.hits, first.hits); // identical order and scores after a hit was recorded
  assert.deepEqual(await readFile(saved.path), before); // entry .md byte-identical
  await store.rate(store.projectKey, saved.entry.id, 'entries', 5, context);
  assert.deepEqual(await readFile(saved.path), before); // rating never rewrites the record either
  const [item] = (await store.usageSummary(store.projectKey)).items;
  assert.equal(item.hits, 2); // repeated same-session hit still counts as exposure
  assert.equal(item.distinctSessions, 1);
});

test('missing session ids record hits but never coalesce into a shared distinct session', async t => {
  const { store } = await fixture(t);
  await store.write(entry, context);
  const search = createSearch({ store, semanticSearch: false });
  await search.search({ query: '任務修復' }, {});
  await search.search({ query: '任務修復' }, {});
  const [line, second] = await usageLinesOf(store);
  assert.equal('sid' in line, false); // absent session id is omitted, not null
  assert.deepEqual([second.id, 'sid' in second], [line.id, false]);
  const [item] = (await store.usageSummary(store.projectKey)).items;
  assert.equal(item.hits, 2);
  assert.equal(item.distinctSessions, 0); // no synthetic shared session
});

test('usageTracking=false search records nothing and reports a constant disabled counter', async t => {
  const { store } = await fixture(t);
  await store.write(entry, context);
  const search = createSearch({ store, semanticSearch: false, usageTracking: false });
  assert.equal((await search.search({ query: '任務修復' }, context)).hits.length, 1);
  assert.equal(await readFile(join(store.projectDir, 'usage.jsonl'), 'utf8').catch(e => e.code), 'ENOENT');
  assert.equal(search.status().hitRecordingFailures, null);
});

test('automatic hit-recording failure never fails search and is counted per event', async t => {
  const { store } = await fixture(t);
  await store.write(entry, context);
  await store.write({ title: '任務修復 again', body: 'another 任務修復 entry' }, context);
  const search = createSearch({ store, semanticSearch: false });
  t.mock.method(store, 'appendUsage', () => { throw Error('DISK_FULL'); });
  const found = await search.search({ query: '任務修復' }, context);
  assert.equal(found.mode, 'text-fallback');
  assert.equal(found.hits.length, 2);
  assert.equal(search.status().hitRecordingFailures, 2); // one failed event per returned hit
  assert.equal(await readFile(join(store.projectDir, 'usage.jsonl'), 'utf8').catch(e => e.code), 'ENOENT');
});

test('cross-project search records each hit under its target project, not the caller', async t => {
  const { root, store } = await fixture(t);
  const other = await createStore({ dataDir: root, directory: root, projectId: 'other-project' });
  const mine = await store.write(entry, context);
  const theirs = await other.write({ title: '任務修復 cross', body: 'cross-project 任務修復 decision' }, context);
  const search = createSearch({ store, semanticSearch: false });
  const found = await search.search({ query: '任務修復', scope: 'all' }, context);
  assert.equal(found.hits.length, 2);
  assert.deepEqual((await usageLinesOf(store)).map(l => l.id), [mine.entry.id]); // caller's log: only its own entry
  assert.deepEqual((await usageLinesOf(other)).map(l => l.id), [theirs.entry.id]);
});

test('hybrid-mode search records hits in usage.jsonl', async t => {
  const { store } = await fixture(t);
  await store.write(entry, context);
  const search = createSearch({ store, provider: { space: 'hybrid-hits-v1', async embed() { return [1, 0]; } } });
  const found = await search.search({ query: '任務修復' }, context);
  assert.equal(found.mode, 'hybrid');
  const [line] = await usageLinesOf(store);
  assert.deepEqual([line.t, line.id, line.layer, line.q, line.sid], ['hit', found.hits[0].id, 'entries', true, 'session-a']);
});

test('offset-beyond-end and zero-hit queries record nothing', async t => {
  const { store } = await fixture(t);
  await store.write(entry, context);
  const search = createSearch({ store, semanticSearch: false });
  assert.deepEqual((await search.search({ query: '任務修復', offset: 2000 }, context)).hits, []);
  assert.deepEqual((await search.search({ query: '完全不存在' }, context)).hits, []);
  assert.equal(await readFile(join(store.projectDir, 'usage.jsonl'), 'utf8').catch(e => e.code), 'ENOENT');
});
