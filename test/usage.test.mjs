import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, mkdir, readFile, writeFile, readdir, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStore } from '../src/store.mjs';

const ID_A = 'a'.repeat(64);
const ID_B = 'b'.repeat(64);
const ID_C = 'c'.repeat(64);
const T1 = '2026-10-17T09:00:00.000Z';
const T2 = '2026-10-17T12:00:00.000Z';
const MEGABYTE = 1024 * 1024;

async function fixture(t, projectId = 'usage-test') {
  const root = await mkdtemp(join(tmpdir(), 'journal-usage-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = await createStore({ dataDir: root, directory: root, projectId });
  await mkdir(store.projectDir, { recursive: true });
  return { root, store };
}

const hit = (over = {}) => JSON.stringify({ t: 'hit', id: ID_A, layer: 'entries', q: true, sid: 's1', ts: T1, ...over });
const rate = (over = {}) => JSON.stringify({ t: 'rate', id: ID_A, layer: 'entries', score: 5, agent: 'lead', sid: 's1', ts: T1, ...over });
const seed = (store, name, lines) => writeFile(join(store.projectDir, name), lines.join('\n') + '\n');
const seeded = (store, name) => readFile(join(store.projectDir, name), 'utf8');
const fillerLog = () => {
  const line = i => rate({ sid: `filler-${String(i).padStart(4, '0')}` });
  const cost = Buffer.byteLength(line(0)) + 1; // fixed-width sids keep every generated line at exactly this cost
  // over-full on purpose: any single append must push past 1 MB and force rotation
  return Array.from({ length: Math.floor((MEGABYTE + 100) / cost) }, (_, i) => line(i)).join('\n') + '\n';
};

test('appendUsage validates events, stamps context metadata and appends JSONL', async t => {
  const { root, store } = await fixture(t);
  const context = { agent: 'lead', sessionID: 'session-a' };
  await store.appendUsage(store.projectKey, { t: 'hit', id: ID_A, layer: 'entries', q: true }, context);
  await store.appendUsage(store.projectKey, { t: 'rate', id: ID_A, layer: 'entries', score: 4 }, context);
  await store.appendUsage(store.projectKey, { t: 'hit', id: ID_B, layer: 'knowledge', q: true });
  const lines = (await seeded(store, 'usage.jsonl')).trim().split('\n').map(l => JSON.parse(l));
  assert.equal(lines.length, 3);
  assert.deepEqual([lines[0].t, lines[0].id, lines[0].layer, lines[0].q, lines[0].sid], ['hit', ID_A, 'entries', true, 'session-a']);
  assert.deepEqual([lines[1].t, lines[1].score, lines[1].agent, lines[1].sid], ['rate', 4, 'lead', 'session-a']);
  assert.ok(lines.every(l => Number.isFinite(Date.parse(l.ts))));
  assert.equal('sid' in lines[2], false);
  assert.equal('agent' in lines[2], false);
  const other = await createStore({ dataDir: root, directory: root, projectId: 'other' });
  await store.appendUsage(other.projectKey, { t: 'hit', id: ID_A, layer: 'entries', q: true }, context);
  assert.equal((await seeded(other, 'usage.jsonl')).trim().split('\n').length, 1);
  await assert.rejects(store.appendUsage(store.projectKey, { t: 'hit', id: 'not-hex', layer: 'entries', q: true }), /INVALID_ID/);
  await assert.rejects(store.appendUsage(store.projectKey, { t: 'hit', id: ID_A, layer: 'wiki', q: true }), /INVALID_LAYER/);
  await assert.rejects(store.appendUsage(store.projectKey, { t: 'rate', id: ID_A, layer: 'entries', score: 0 }), /INVALID_SCORE/);
  await assert.rejects(store.appendUsage(store.projectKey, { t: 'rate', id: ID_A, layer: 'entries', score: 2.5 }), /INVALID_SCORE/);
  await assert.rejects(store.appendUsage(store.projectKey, { t: 'open', id: ID_A, layer: 'entries' }), /INVALID_EVENT/);
  await assert.rejects(store.appendUsage(store.projectKey, { t: 'hit', id: ID_A, layer: 'entries' }), /INVALID_EVENT/);
  await assert.rejects(store.appendUsage('bad-key', { t: 'hit', id: ID_A, layer: 'entries', q: true }), /INVALID_PROJECT/);
});

test('ratings are last-wins per (sid, agent) in append order, not timestamp order', async t => {
  const { store } = await fixture(t);
  await seed(store, 'usage.jsonl', [
    rate({ score: 5, ts: T2 }),
    rate({ score: 2, ts: T1 }),
    rate({ sid: 's2', score: 4, ts: T1 }),
  ]);
  const { items, coverage } = await store.usageSummary(store.projectKey);
  assert.deepEqual(coverage, { replayed: 3, truncated: false, filesConsidered: 1 });
  const item = items.find(i => i.id === ID_A);
  assert.deepEqual(item.ratings, { count: 2, avg: 3, last: { score: 4, agent: 'lead', ts: T1 } });
  assert.equal(item.lastSeenAt, T1);
  await seed(store, 'usage.jsonl', [rate({ score: 5, ts: T1 }), rate({ score: 2, ts: T1 })]);
  const again = (await store.usageSummary(store.projectKey)).items.find(i => i.id === ID_A);
  assert.deepEqual(again.ratings, { count: 1, avg: 2, last: { score: 2, agent: 'lead', ts: T1 } });
});

test('ratings without a host session id each stand as their own opinion', async t => {
  const { store } = await fixture(t);
  await seed(store, 'usage.jsonl', [
    rate({ sid: undefined, score: 3 }),
    rate({ sid: undefined, score: 5, agent: 'general' }),
  ]);
  const item = (await store.usageSummary(store.projectKey)).items.find(i => i.id === ID_A);
  assert.deepEqual(item.ratings, { count: 2, avg: 4, last: { score: 5, agent: 'general', ts: T1 } });
});

test('tampered non-string agent fields never collide with string agent opinions', async t => {
  const { store } = await fixture(t);
  await seed(store, 'usage.jsonl', [
    rate({ score: 5, agent: 123 }),
    rate({ score: 1, agent: '123' }),
  ]);
  const item = (await store.usageSummary(store.projectKey)).items.find(i => i.id === ID_A);
  assert.deepEqual(item.ratings, { count: 2, avg: 3, last: { score: 1, agent: '123', ts: T1 } }); // two opinions, no coerced collision
});

test('hit counting keeps repeats and only deduplicates distinct valid sessions', async t => {
  const { store } = await fixture(t);
  await seed(store, 'usage.jsonl', [
    hit(),
    hit(),
    hit({ sid: 's2' }),
    hit({ sid: undefined }),
    hit({ sid: undefined }),
  ]);
  const item = (await store.usageSummary(store.projectKey)).items.find(i => i.id === ID_A);
  assert.equal(item.hits, 5);
  assert.equal(item.distinctSessions, 2);
  assert.deepEqual(item.ratings, { count: 0, avg: null, last: null });
  assert.equal(item.lastSeenAt, T1);
});

test('corrupt lines are skipped without failing the summary and their bytes consume the budget', async t => {
  const { store } = await fixture(t);
  await seed(store, 'usage.jsonl', [hit(), 'not json {{{', rate({ score: 3 })]);
  const item = (await store.usageSummary(store.projectKey)).items.find(i => i.id === ID_A);
  assert.equal(item.hits, 1);
  assert.deepEqual(item.ratings, { count: 1, avg: 3, last: { score: 3, agent: 'lead', ts: T1 } });
  const budgeted = await store.readUsage(store.projectKey, { maxBytes: Buffer.byteLength(rate()) + Buffer.byteLength('not json {{{') + 4 });
  assert.equal(budgeted.coverage.truncated, true);
  assert.equal(budgeted.coverage.replayed, 1);
  const blob = Array.from({ length: 4300 }, (_, i) => `corrupt ${i} ` + 'x'.repeat(1000)).join('\n') + '\n';
  await writeFile(join(store.projectDir, 'usage.jsonl'), blob);
  const wasted = await store.usageSummary(store.projectKey);
  assert.equal(wasted.coverage.truncated, true);
  assert.equal(wasted.coverage.replayed, 0);
  assert.deepEqual(wasted.items, []);
});

test('bounded replay reports coverage and append order wins across rotated generations', async t => {
  const { store } = await fixture(t);
  await seed(store, 'usage.1.jsonl', [rate({ score: 5, ts: T2 })]);
  await seed(store, 'usage.jsonl', [rate({ score: 1, ts: T1 }), hit({ id: ID_B, sid: 's9' })]);
  const { events, coverage } = await store.readUsage(store.projectKey);
  assert.deepEqual(coverage, { replayed: 3, truncated: false, filesConsidered: 2 });
  assert.deepEqual(events.map(e => [e.t, e.id, e.score]), [['rate', ID_A, 5], ['rate', ID_A, 1], ['hit', ID_B, undefined]]);
  const item = (await store.usageSummary(store.projectKey)).items.find(i => i.id === ID_A);
  assert.deepEqual(item.ratings, { count: 1, avg: 1, last: { score: 1, agent: 'lead', ts: T1 } });
  assert.equal(item.lastSeenAt, T1);
  const capped = await store.readUsage(store.projectKey, { maxEvents: 1 });
  assert.deepEqual(capped.coverage, { replayed: 1, truncated: true, filesConsidered: 1 });
  assert.deepEqual([capped.events[0].t, capped.events[0].id], ['hit', ID_B]);
});

test('rotation archives oversized logs without losing, duplicating or overwriting events', async t => {
  const { store } = await fixture(t);
  const filler = fillerLog();
  await writeFile(join(store.projectDir, 'usage.jsonl'), filler);
  await Promise.all([
    store.appendUsage(store.projectKey, { t: 'hit', id: ID_A, layer: 'entries', q: true }, { sessionID: 's1' }),
    store.appendUsage(store.projectKey, { t: 'hit', id: ID_B, layer: 'entries', q: true }, { sessionID: 's1' }),
  ]);
  const raced = (await readdir(store.projectDir)).filter(n => /^usage\.\d+\.jsonl$/.test(n));
  assert.ok(raced.length >= 1);
  const replay = await store.readUsage(store.projectKey);
  assert.equal(replay.coverage.truncated, false);
  assert.deepEqual(replay.events.filter(e => e.t === 'hit').map(e => e.id).sort(), [ID_A, ID_B]);
  for (const name of [...raced, 'usage.jsonl']) await rm(join(store.projectDir, name), { force: true });
  await seed(store, 'usage.1.jsonl', [rate({ sid: 'gen1', ts: '2026-10-16T00:00:00.000Z' })]);
  const firstGeneration = await seeded(store, 'usage.1.jsonl');
  await writeFile(join(store.projectDir, 'usage.jsonl'), filler);
  await store.appendUsage(store.projectKey, { t: 'rate', id: ID_C, layer: 'entries', score: 3 }, { sessionID: 's2', agent: 'general' });
  await store.appendUsage(store.projectKey, { t: 'rate', id: ID_C, layer: 'entries', score: 4 }, { sessionID: 's2', agent: 'general' });
  const names = await readdir(store.projectDir);
  assert.ok(names.includes('usage.1.jsonl'));
  assert.ok(names.includes('usage.2.jsonl'));
  assert.equal(await seeded(store, 'usage.1.jsonl'), firstGeneration);
  const second = await store.readUsage(store.projectKey);
  assert.deepEqual(second.coverage, { replayed: filler.split('\n').filter(Boolean).length + 3, truncated: false, filesConsidered: 3 });
  assert.equal(second.events[0].sid, 'gen1');
  assert.deepEqual(second.events.at(-1), { t: 'rate', id: ID_C, layer: 'entries', score: 4, sid: 's2', agent: 'general', ts: second.events.at(-1).ts });
  assert.equal(second.events.filter(e => e.id === ID_C).length, 2);
});

test('lines failing writer validation are corrupt bytes, never events', async t => {
  const { store } = await fixture(t);
  await seed(store, 'usage.jsonl', [
    hit(),
    JSON.stringify({ t: 'rate', id: ID_A, layer: 'entries', sid: 's1', ts: T1 }),
    JSON.stringify({ t: 'hit', id: ID_A, layer: 'entries', sid: 's1', ts: T1 }),
    JSON.stringify({ t: 'hit', id: ID_A, layer: 'entries', q: false, sid: 's1', ts: T1 }),
    rate({ sid: 's2', score: 6 }),
    rate({ sid: 's2', score: 2.5 }),
  ]);
  const { events, coverage } = await store.readUsage(store.projectKey);
  assert.equal(events.length, 1);
  assert.deepEqual(coverage, { replayed: 1, truncated: false, filesConsidered: 1 });
  const item = (await store.usageSummary(store.projectKey)).items.find(i => i.id === ID_A);
  assert.equal(item.hits, 1);
  assert.deepEqual(item.ratings, { count: 0, avg: null, last: null });
});

test('rotation boundary is strict: exactly 1 MB stays, one more append rotates', async t => {
  const { store } = await fixture(t);
  const appendLine = JSON.stringify({ t: 'hit', id: ID_A, layer: 'entries', q: true, sid: 's1', ts: T1 });
  const target = MEGABYTE - Buffer.byteLength(appendLine) - 1; // seed leaves room for exactly one appended line
  const filler = i => rate({ sid: `f${String(i).padStart(4, '0')}` });
  const cost = Buffer.byteLength(filler(0)) + 1;
  const base = Buffer.byteLength(hit({ sid: '' }));
  const count = Math.floor((target - base - 2) / cost); // keep enough remainder for a non-empty pad line
  const pad = hit({ sid: 'p'.repeat(target - count * cost - 1 - base) });
  const content = Array.from({ length: count }, (_, i) => filler(i)).join('\n') + '\n' + pad + '\n';
  assert.equal(Buffer.byteLength(content), target);
  await writeFile(join(store.projectDir, 'usage.jsonl'), content);
  await store.appendUsage(store.projectKey, { t: 'hit', id: ID_A, layer: 'entries', q: true }, { sessionID: 's1' });
  assert.equal((await stat(join(store.projectDir, 'usage.jsonl'))).size, MEGABYTE);
  assert.deepEqual((await readdir(store.projectDir)).filter(n => /^usage\.\d+\.jsonl$/.test(n)), []);
  await store.appendUsage(store.projectKey, { t: 'hit', id: ID_B, layer: 'entries', q: true }, { sessionID: 's1' });
  assert.ok((await readdir(store.projectDir)).includes('usage.1.jsonl'));
  const replay = await store.readUsage(store.projectKey);
  assert.deepEqual(replay.events.filter(e => e.sid === 's1').map(e => e.id).sort(), [ID_A, ID_B]);
});

test('aggregation identity is (layer, id) and items follow the decision-6 ordering', async t => {
  const { store } = await fixture(t);
  await seed(store, 'usage.jsonl', [
    hit({ sid: 's1' }),
    hit({ sid: 's2' }),
    hit({ id: ID_B, sid: 's1', ts: T1 }),
    hit({ id: ID_B, sid: 's1', ts: T1 }),
    hit({ id: ID_B, sid: 's1', ts: T2 }),
    hit({ layer: 'knowledge', sid: 's5', ts: '2026-10-17T10:00:00.000Z' }),
    hit({ layer: 'knowledge', sid: 's5', ts: '2026-10-17T10:00:00.000Z' }),
    hit({ layer: 'knowledge', id: ID_B, sid: 's6', ts: '2026-10-17T10:00:00.000Z' }),
    hit({ layer: 'knowledge', id: ID_B, sid: 's6', ts: '2026-10-17T10:00:00.000Z' }),
    hit({ id: ID_C, sid: 's4', ts: '2026-10-17T11:00:00.000Z' }),
    hit({ id: ID_C, sid: 's4', ts: '2026-10-17T11:00:00.000Z' }),
  ]);
  const { items } = await store.usageSummary(store.projectKey);
  assert.deepEqual(items.map(i => [i.layer, i.id, i.hits, i.distinctSessions]), [
    ['entries', ID_A, 2, 2],
    ['entries', ID_B, 3, 1],
    ['entries', ID_C, 2, 1],
    ['knowledge', ID_A, 2, 1],
    ['knowledge', ID_B, 2, 1],
  ]);
  assert.ok(items.every(i => i.projectKey === store.projectKey));
});

test('usage replay of an empty project is empty with honest coverage', async t => {
  const { store } = await fixture(t);
  const empty = 'e'.repeat(64);
  assert.deepEqual(await store.usageSummary(empty), { items: [], coverage: { replayed: 0, truncated: false, filesConsidered: 0 } });
  assert.deepEqual(await store.readUsage(empty), { events: [], coverage: { replayed: 0, truncated: false, filesConsidered: 0 } });
});

test('rate resolves the target first, records host context and returns the target summary', async t => {
  const { root, store } = await fixture(t);
  const { entry } = await store.write({ title: 'decision', body: 'usage signals' }, { agent: 'lead', sessionID: 's1' });
  const result = await store.rate(store.projectKey, entry.id, 'entries', 4, { agent: 'lead', sessionID: 's1' });
  assert.equal(result.recorded, true);
  assert.equal(result.summaryUnavailable, undefined);
  assert.deepEqual(result.summary, {
    projectKey: store.projectKey, layer: 'entries', id: entry.id, hits: 0, distinctSessions: 0,
    ratings: { count: 1, avg: 4, last: { score: 4, agent: 'lead', ts: result.summary.ratings.last.ts } },
    lastSeenAt: result.summary.lastSeenAt,
  });
  assert.deepEqual(result.coverage, { replayed: 1, truncated: false, filesConsidered: 1 });
  const [line] = (await seeded(store, 'usage.jsonl')).trim().split('\n').map(l => JSON.parse(l));
  assert.deepEqual([line.t, line.id, line.layer, line.score, line.sid, line.agent], ['rate', entry.id, 'entries', 4, 's1', 'lead']);
  const other = await createStore({ dataDir: root, directory: root, projectId: 'other' });
  await assert.rejects(store.rate(other.projectKey, entry.id, 'entries', 3), /JOURNAL_NOT_FOUND/); // target must resolve in the target project
});

test('rate validates arguments and fails explicitly before recording anything', async t => {
  const { store } = await fixture(t);
  const { entry } = await store.write({ title: 't', body: 'b' });
  await assert.rejects(store.rate(store.projectKey, 'f'.repeat(64), 'entries', 3), /JOURNAL_NOT_FOUND/);
  await assert.rejects(store.rate(store.projectKey, entry.id, 'wiki', 3), /INVALID_LAYER/);
  await assert.rejects(store.rate(store.projectKey, entry.id, 'entries', 0), /INVALID_SCORE/);
  await assert.rejects(store.rate(store.projectKey, entry.id, 'entries', 5.5), /INVALID_SCORE/);
  await assert.rejects(store.rate(store.projectKey, entry.id, 'knowledge', 3), /JOURNAL_NOT_FOUND/); // knowledge resolution lands with the knowledge layer
  await writeFile(join(store.projectDir, 'entries', `${entry.id}.md`), 'corrupt');
  await assert.rejects(store.rate(store.projectKey, entry.id, 'entries', 3), /CORRUPT_ENTRY/);
  assert.equal(await seeded(store, 'usage.jsonl').catch(e => e.code), 'ENOENT'); // no failed attempt appended an event
});

test('rate success is the append alone: a summary failure still reports recorded (decision 11)', async t => {
  const { store } = await fixture(t);
  const { entry } = await store.write({ title: 't', body: 'b' }, { agent: 'lead', sessionID: 's1' });
  const broken = t.mock.method(store, 'usageSummary', async () => { throw Error('REPLAY_FAILED'); });
  const degraded = await store.rate(store.projectKey, entry.id, 'entries', 5, { agent: 'lead', sessionID: 's1' });
  assert.deepEqual(degraded, { recorded: true, summary: null, summaryUnavailable: true });
  assert.equal(broken.mock.calls.length, 1);
  assert.equal((await seeded(store, 'usage.jsonl')).trim().split('\n').length, 1); // the append still happened
  const failing = t.mock.method(store, 'appendUsage', async () => { throw Error('DISK_FULL'); });
  await assert.rejects(store.rate(store.projectKey, entry.id, 'entries', 5), /DISK_FULL/); // append failure propagates
  assert.equal((await seeded(store, 'usage.jsonl')).trim().split('\n').length, 1); // nothing new recorded
});

test('a crash-truncated usage tail still records the event and reports the summary unavailable', async t => {
  const { store } = await fixture(t);
  const { entry } = await store.write({ title: 't', body: 'b' }, { agent: 'lead', sessionID: 's1' });
  await writeFile(join(store.projectDir, 'usage.jsonl'), hit({ sid: 'crashed' })); // no trailing newline: a crash lost it
  const result = await store.rate(store.projectKey, entry.id, 'entries', 3, { agent: 'lead', sessionID: 's1' });
  assert.deepEqual(result, { recorded: true, summary: null, summaryUnavailable: true, coverage: { replayed: 0, truncated: false, filesConsidered: 1 } });
  const raw = await seeded(store, 'usage.jsonl');
  assert.ok(raw.includes('"score":3')); // the new event bytes are durably on disk...
  assert.ok(raw.endsWith('\n'));
  assert.equal(raw.split('\n').filter(Boolean).length, 1); // ...glued to the truncated line, hence invisible to replay
});
