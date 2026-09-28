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
