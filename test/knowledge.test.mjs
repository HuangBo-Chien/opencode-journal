import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile, readdir, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStore, hash } from '../src/store.mjs';

async function fixture(t, projectId = 'knowledge-test') {
  const root = await mkdtemp(join(tmpdir(), 'opencode-journal-knowledge-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, store: await createStore({ dataDir: root, directory: root, projectId }) };
}
const context = { agent: 'lead', sessionID: 'session-k' };
const knowledgeDir = store => join(store.projectDir, 'knowledge');
// A failed distill may leave no knowledge directory at all; ENOENT reads as an empty listing.
const listed = async store => readdir(knowledgeDir(store)).catch(e => { if (e.code !== 'ENOENT') throw e; return []; });
const writeEntry = (store, title) => store.write({ title, body: `raw ${title}` }, context);

test('distill stores sorted, deduplicated references in the knowledge namespace', async t => {
  const { store } = await fixture(t);
  const first = await writeEntry(store, 'first');
  const second = await writeEntry(store, 'second');
  const saved = await store.distill({
    title: 'curated decision', body: 'consolidated from two entries', tags: ['knowledge'], files: ['docs/decisions.md'],
    sources: [second.entry.id, first.entry.id, first.entry.id], // unsorted with a duplicate
  }, context);
  assert.equal(saved.created, true);
  assert.equal(saved.path, join(knowledgeDir(store), `${saved.knowledge.id}.md`));
  const raw = await readFile(saved.path, 'utf8');
  assert.match(raw, /^---\n\{/);
  const meta = JSON.parse(raw.slice(4, raw.indexOf('\n---\n', 4)));
  const sorted = [first.entry.id, second.entry.id].sort();
  assert.deepEqual(
    [meta.version, meta.id, meta.projectKey, Number.isFinite(Date.parse(meta.createdAt))],
    [1, saved.knowledge.id, store.projectKey, true]);
  assert.equal(meta.title, 'curated decision');
  assert.deepEqual(meta.tags, ['knowledge']);
  assert.deepEqual(meta.files, ['docs/decisions.md']);
  assert.deepEqual(meta.sources, sorted);
  assert.deepEqual(meta.supersedes, []); // defaults to empty
  assert.equal('artifacts' in meta, false); // knowledge carries no artifacts field
  assert.match(meta.contentDigest, /^[a-f0-9]{64}$/);
  const loaded = await store.readKnowledge(saved.knowledge.id);
  assert.deepEqual([loaded.sources, loaded.supersedes], [sorted, []]);
  assert.equal('artifacts' in loaded, false);
  assert.equal(loaded.body, 'consolidated from two entries');
});

test('sources must resolve to valid raw entries; every failure writes nothing', async t => {
  const { store } = await fixture(t);
  const source = await writeEntry(store, 'source');
  const existing = await store.distill({ title: 'k', body: 'b', sources: [source.entry.id] }, context);
  const before = await listed(store);
  for (const sources of [
    [],                                                    // empty
    undefined,                                             // required
    'not-an-array',
    ['not-hex'],
    ['f'.repeat(64)],                                      // no such raw entry
    [existing.knowledge.id],                               // wrong layer: knowledge is not a raw entry
    Array.from({ length: 33 }, () => source.entry.id),     // >32 rejected before dedup
  ]) {
    await assert.rejects(store.distill({ title: 'k', body: 'b', sources }, context), /INVALID_SOURCES/);
    assert.deepEqual(await listed(store), before);
  }
  await writeFile(join(store.projectDir, 'entries', `${source.entry.id}.md`), 'corrupt');
  await assert.rejects(store.distill({ title: 'k', body: 'b', sources: [source.entry.id] }, context), /INVALID_SOURCES/);
  assert.deepEqual(await listed(store), before); // a corrupt source fails validation without publication
});

test('supersedes must resolve to valid knowledge records; failures write nothing', async t => {
  const { store } = await fixture(t);
  const source = await writeEntry(store, 'source');
  const target = await store.distill({ title: 'K1', body: 'b', sources: [source.entry.id] }, context);
  const before = await listed(store);
  for (const supersedes of [
    'not-an-array',
    ['not-hex'],
    ['f'.repeat(64)],                                      // no such knowledge record
    [source.entry.id],                                     // wrong layer: an entry id is not knowledge
    Array.from({ length: 9 }, () => target.knowledge.id),  // >8 rejected before dedup
  ]) {
    await assert.rejects(store.distill({ title: 'K2', body: 'b', sources: [source.entry.id], supersedes }, context), /INVALID_SUPERSEDES/);
    assert.deepEqual(await listed(store), before);
  }
  await writeFile(join(knowledgeDir(store), `${target.knowledge.id}.md`), 'corrupt');
  await assert.rejects(store.distill({ title: 'K2', body: 'b', sources: [source.entry.id], supersedes: [target.knowledge.id] }, context), /INVALID_SUPERSEDES/);
  assert.deepEqual(await listed(store), before);
});

test('sources validation precedes supersedes validation when both are invalid', async t => {
  const { store } = await fixture(t);
  const source = await writeEntry(store, 's');
  await assert.rejects(store.distill(
    { title: 'k', body: 'b', sources: ['f'.repeat(64)], supersedes: ['f'.repeat(64)] }, context), /INVALID_SOURCES/);
  assert.deepEqual(await listed(store), []);
});

test('distill validates content like entry writes', async t => {
  const { store } = await fixture(t);
  const source = await writeEntry(store, 's');
  await assert.rejects(store.distill({ body: 'b', sources: [source.entry.id] }, context), /INVALID_TITLE/);
  await assert.rejects(store.distill({ title: 't', sources: [source.entry.id] }, context), /INVALID_BODY/);
  await assert.rejects(store.distill({ title: 't', body: 'b', tags: Array.from({ length: 17 }, (_, i) => `t${i}`), sources: [source.entry.id] }, context), /INVALID_TAGS/);
  await assert.rejects(store.distill({ title: 't', body: 'b', sources: [source.entry.id], idempotencyKey: 'x'.repeat(257) }, context), /IDEMPOTENCY_KEY/);
  assert.deepEqual(await listed(store), []);
});

test('reference-aware idempotency: normalized retries match, changed references conflict', async t => {
  const { store } = await fixture(t);
  const one = await writeEntry(store, 'one');
  const two = await writeEntry(store, 'two');
  const first = await store.distill({ title: 'v1', body: 'b', sources: [one.entry.id], idempotencyKey: 'distill-1' }, context);
  const retry = await store.distill({ title: 'v1', body: 'b', sources: [one.entry.id, one.entry.id], idempotencyKey: 'distill-1' }, context);
  assert.equal(retry.created, false); // reordered+duplicated references are the same normalized set
  assert.equal(retry.knowledge.id, first.knowledge.id);
  assert.equal((await listed(store)).length, 1);
  await assert.rejects(store.distill({ title: 'v1', body: 'b', sources: [one.entry.id, two.entry.id], idempotencyKey: 'distill-1' }, context), /IDEMPOTENCY_CONFLICT/);
  await assert.rejects(store.distill({ title: 'changed', body: 'b', sources: [one.entry.id], idempotencyKey: 'distill-1' }, context), /IDEMPOTENCY_CONFLICT/);
  const superseded = await store.distill({ title: 'v2', body: 'b', sources: [two.entry.id], idempotencyKey: 'distill-2' }, context);
  const withSupersede = await store.distill({ title: 'v3', body: 'b', sources: [two.entry.id], supersedes: [superseded.knowledge.id], idempotencyKey: 'distill-3' }, context);
  assert.deepEqual(withSupersede.knowledge.supersedes, [superseded.knowledge.id]);
  await assert.rejects(store.distill({ title: 'v3', body: 'b', sources: [two.entry.id], idempotencyKey: 'distill-3' }, context), /IDEMPOTENCY_CONFLICT/); // same content, different supersedes
  assert.equal((await listed(store)).length, 3);
});

test('superseded knowledge stays immutable and readable', async t => {
  const { store } = await fixture(t);
  const source = await writeEntry(store, 's');
  const a = await store.distill({ title: 'A', body: 'b', sources: [source.entry.id], idempotencyKey: 'a' }, context);
  const bytes = await readFile(a.path);
  const b = await store.distill({ title: 'B', body: 'b', sources: [source.entry.id], supersedes: [a.knowledge.id], idempotencyKey: 'b' }, context);
  assert.deepEqual(b.knowledge.supersedes, [a.knowledge.id]);
  const stillA = await store.readKnowledge(a.knowledge.id);
  assert.equal(stillA.title, 'A');
  assert.deepEqual(stillA.supersedes, []);
  assert.deepEqual(await readFile(a.path), bytes); // superseding never rewrites the target
});

test('knowledge is project-scoped: cross-project sources and reads fail or stay isolated', async t => {
  const { root, store } = await fixture(t);
  const other = await createStore({ dataDir: root, directory: root, projectId: 'other-knowledge' });
  const mine = await writeEntry(store, 'mine');
  const theirs = await other.write({ title: 'theirs', body: 'b' }, context);
  await assert.rejects(store.distill({ title: 'k', body: 'b', sources: [theirs.entry.id] }, context), /INVALID_SOURCES/);
  const saved = await store.distill({ title: 'k', body: 'b', sources: [mine.entry.id] }, context);
  assert.equal(await other.readKnowledge(saved.knowledge.id), null);
  assert.equal(await store.readKnowledge(saved.knowledge.id, other.projectKey), null); // not in the other project's namespace
  assert.equal((await other.readKnowledge(saved.knowledge.id, store.projectKey)).id, saved.knowledge.id); // explicit cross-project read works
});

test('readKnowledge resolves ids strictly and reports corrupt records explicitly', async t => {
  const { store } = await fixture(t);
  const source = await writeEntry(store, 's');
  const saved = await store.distill({ title: 'k', body: 'b', sources: [source.entry.id] }, context);
  assert.equal(await store.readKnowledge('f'.repeat(64)), null);
  await assert.rejects(store.readKnowledge('../../secret'), /INVALID_ID/);
  await writeFile(saved.path, 'invalid markdown');
  await assert.rejects(store.readKnowledge(saved.knowledge.id), /CORRUPT_ENTRY/);
});

test('non-object frontmatter reads as CORRUPT_ENTRY, not a TypeError', async t => {
  const { store } = await fixture(t);
  const source = await writeEntry(store, 's');
  const saved = await store.distill({ title: 'k', body: 'b', sources: [source.entry.id] }, context);
  await writeFile(saved.path, '---\nnull\n---\nbody');
  await assert.rejects(store.readKnowledge(saved.knowledge.id), /CORRUPT_ENTRY/);
  const entry = await writeEntry(store, 'e');
  await writeFile(join(store.projectDir, 'entries', `${entry.entry.id}.md`), '---\nnull\n---\nbody');
  await assert.rejects(store.read(entry.entry.id), /CORRUPT_ENTRY/); // same guard covers the write-retry read
});

test('unparseable frontmatter is CORRUPT_ENTRY and fails reference resolution with the reference codes', async t => {
  const { store } = await fixture(t);
  const source = await writeEntry(store, 's');
  const entryPath = join(store.projectDir, 'entries', `${source.entry.id}.md`);
  const entryBytes = await readFile(entryPath, 'utf8');
  await writeFile(entryPath, '---\n{"title": nope}\n---\nbody');
  await assert.rejects(store.read(source.entry.id), /CORRUPT_ENTRY/);
  await assert.rejects(store.distill({ title: 'K', body: 'b', sources: [source.entry.id] }, context), /INVALID_SOURCES/);
  await writeFile(entryPath, entryBytes); // restore: the same id must serve as a valid source again
  const saved = await store.distill({ title: 'k', body: 'b', sources: [source.entry.id] }, context);
  await writeFile(saved.path, '---\n{"title": nope}\n---\nbody');
  await assert.rejects(store.readKnowledge(saved.knowledge.id), /CORRUPT_ENTRY/);
  await assert.rejects(store.distill({ title: 'K2', body: 'b', sources: [source.entry.id], supersedes: [saved.knowledge.id] }, context), /INVALID_SUPERSEDES/);
});

test('bad-shape stored references are corrupt records on read', async t => {
  const { store } = await fixture(t);
  const source = await writeEntry(store, 's');
  const saved = await store.distill({ title: 'k', body: 'b', sources: [source.entry.id] }, context);
  const raw = await readFile(saved.path, 'utf8');
  const end = raw.indexOf('\n---\n', 4);
  const meta = JSON.parse(raw.slice(4, end));
  meta.sources = 'not-an-array'; // tampered: a string where the reference array belongs
  await writeFile(saved.path, `---\n${JSON.stringify(meta, null, 2)}\n---\n${raw.slice(end + 5)}`);
  await assert.rejects(store.readKnowledge(saved.knowledge.id), /CORRUPT_ENTRY/);
  await assert.rejects(store.distill({ title: 'K2', body: 'b', sources: [source.entry.id], supersedes: [saved.knowledge.id] }, context), /INVALID_SUPERSEDES/);
});

test('replacement chains store fully and stay readable end to end', async t => {
  const { store } = await fixture(t);
  const source = await writeEntry(store, 's');
  const a = await store.distill({ title: 'A', body: 'b', sources: [source.entry.id], idempotencyKey: 'a' }, context);
  const b = await store.distill({ title: 'B', body: 'b', sources: [source.entry.id], supersedes: [a.knowledge.id], idempotencyKey: 'b' }, context);
  const c = await store.distill({ title: 'C', body: 'b', sources: [source.entry.id], supersedes: [b.knowledge.id], idempotencyKey: 'c' }, context);
  assert.deepEqual(c.knowledge.supersedes, [b.knowledge.id]);
  assert.deepEqual((await store.readKnowledge(b.knowledge.id)).supersedes, [a.knowledge.id]);
  for (const k of [a, b, c]) assert.equal((await store.readKnowledge(k.knowledge.id)).title, k.knowledge.title);
});

test('entries written in the pre-refactor base format still retry idempotently', async t => {
  const { store } = await fixture(t);
  const oldContext = { agent: 'lead', sessionID: 'session-old' };
  const input = {
    title: 'legacy decision', body: 'raw fact', tags: ['decision'], files: ['a.md'], artifacts: ['b.md'],
    idempotencyKey: 'legacy-1',
  };
  // Reconstruct the ORIGINAL (pre-knowledge-refactor) on-disk shape: artifacts present, no reference fields.
  const id = hash(JSON.stringify([store.projectKey, oldContext.sessionID, input.idempotencyKey]));
  const contentDigest = hash(JSON.stringify({
    title: input.title, body: input.body, tags: input.tags, files: input.files, artifacts: input.artifacts,
    projectKey: store.projectKey, sessionId: oldContext.sessionID, agent: oldContext.agent,
  }));
  const meta = {
    version: 1, id, createdAt: '2026-09-28T00:00:00.000Z',
    title: input.title, tags: input.tags, files: input.files, artifacts: input.artifacts,
    projectKey: store.projectKey, sessionId: oldContext.sessionID, agent: oldContext.agent, contentDigest,
  };
  await mkdir(join(store.projectDir, 'entries'), { recursive: true });
  await writeFile(join(store.projectDir, 'entries', `${id}.md`), `---\n${JSON.stringify(meta, null, 2)}\n---\n${input.body}`);
  const retry = await store.write(input, oldContext);
  assert.equal(retry.created, false); // digest key order stayed compatible across the refactor
  assert.equal(retry.entry.id, id);
  assert.equal((await listed(store)).length, 0); // the retry published nothing to the knowledge layer
});

test('scan routes by layer with the same bounded shape', async t => {
  const { store } = await fixture(t);
  const source = await writeEntry(store, 's');
  const saved = await store.distill({ title: 'K', body: 'knowledge body', sources: [source.entry.id] }, context);
  await writeEntry(store, 'another');
  const entriesScan = await store.scan();
  const knowledgeScan = await store.scan({ layer: 'knowledge' });
  assert.deepEqual(Object.keys(knowledgeScan).sort(), ['bytes', 'corrupt', 'entries', 'inspected', 'truncated']);
  assert.equal(entriesScan.entries.length, 2); // the entries layer never sees knowledge records
  assert.equal(knowledgeScan.entries.length, 1);
  assert.equal(knowledgeScan.entries[0].id, saved.knowledge.id);
  assert.deepEqual(knowledgeScan.entries[0].supersedes, []);
  await assert.rejects(store.scan({ layer: 'wiki' }), /INVALID_LAYER/);
  const truncated = await store.scan({ layer: 'knowledge', maxEntries: 0 });
  assert.equal(truncated.entries.length, 0);
  assert.equal(truncated.truncated, true);
});

test('corrupt knowledge records are counted and skipped by the knowledge scan', async t => {
  const { store } = await fixture(t);
  const source = await writeEntry(store, 's');
  await store.distill({ title: 'K', body: 'b', sources: [source.entry.id] }, context);
  await writeFile(join(knowledgeDir(store), `${'d'.repeat(64)}.md`), 'corrupt');
  const scan = await store.scan({ layer: 'knowledge' });
  assert.equal(scan.entries.length, 1);
  assert.equal(scan.corrupt, 1);
});

test('sidecar namespaces are separate per layer', async t => {
  const { store } = await fixture(t);
  const id = 'a'.repeat(64);
  await store.writeIndex(store.projectKey, id, { v: 'entries' });
  await store.writeIndex(store.projectKey, id, { v: 'knowledge' }, 'knowledge');
  assert.equal((await store.readIndex(store.projectKey, id)).v, 'entries');
  assert.equal((await store.readIndex(store.projectKey, id, 'knowledge')).v, 'knowledge');
  assert.equal(await store.readIndex(store.projectKey, 'b'.repeat(64), 'knowledge'), null);
  await assert.rejects(store.writeIndex(store.projectKey, id, {}, 'wiki'), /INVALID_LAYER/);
});
