import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import lockfile from 'proper-lockfile';
import { createStore } from '../src/store.mjs';
import { createSearch } from '../src/search.mjs';
import JournalPlugin from '../src/index.mjs';

const ID = 'a'.repeat(64);
const TS = '2026-10-17T12:00:00.000Z';
const context = { agent: 'lead', sessionID: 'review' };
const rate = score => ({ t: 'rate', id: ID, layer: 'entries', score });
const line = (score, extra = {}) => JSON.stringify({ ...rate(score), sid: 'review', agent: 'lead', ts: TS, ...extra }) + '\n';

async function fixture(t) {
  const root = await fs.mkdtemp(join(tmpdir(), 'journal-review-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const store = await createStore({ directory: root, dataDir: root });
  await fs.mkdir(store.projectDir, { recursive: true });
  return { root, store };
}

test('rotation generations stay monotonic even when an older slot is missing', async t => {
  const { store } = await fixture(t);
  await fs.writeFile(join(store.projectDir, 'usage.1.jsonl'), line(1));
  await fs.writeFile(join(store.projectDir, 'usage.3.jsonl'), line(3));
  await fs.writeFile(join(store.projectDir, 'usage.jsonl'), 'x'.repeat(1024 * 1024) + '\n');
  await store.appendUsage(store.projectKey, rate(5), context);
  const { items } = await store.usageSummary(store.projectKey);
  assert.equal(items[0].ratings.avg, 5);
  assert.equal(items[0].ratings.last.score, 5);
});

test('a delayed rotator cannot archive newer appends under an older generation', { timeout: 10000 }, async t => {
  const { store } = await fixture(t);
  await fs.writeFile(join(store.projectDir, 'usage.jsonl'), 'x'.repeat(1024 * 1024) + '\n');
  const entered = Promise.withResolvers(), resume = Promise.withResolvers();
  const original = fs.rename;
  let paused = false;
  const mock = t.mock.method(fs, 'rename', async (from, to) => {
    if (from === join(store.projectDir, 'usage.jsonl') && !paused) {
      paused = true;
      entered.resolve();
      await resume.promise;
    }
    return original(from, to);
  });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  const first = store.appendUsage(store.projectKey, rate(1), context);
  await entered.promise;
  const later = (async () => {
    await store.appendUsage(store.projectKey, rate(2), context);
    await store.appendUsage(store.projectKey, rate(3), context);
  })();
  // The old implementation completes both later writes while the first rename is paused.
  // A serialized implementation waits; release it after a bounded observation window.
  try { await Promise.race([later, delay(150)]); } finally { resume.resolve(); }
  await Promise.all([first, later]);
  const { events } = await store.readUsage(store.projectKey);
  assert.deepEqual(events.map(event => event.score), [1, 2, 3]);
});

test('a bounded tail must not promote a valid-looking suffix of a corrupt line to an event', async t => {
  const { store } = await fixture(t);
  const suffix = line(5);
  await fs.writeFile(join(store.projectDir, 'usage.jsonl'), 'broken-prefix:' + suffix);
  const result = await store.readUsage(store.projectKey, { maxBytes: Buffer.byteLength(suffix) });
  assert.equal(result.coverage.truncated, true);
  assert.deepEqual(result.events, []);
});

test('ratings distinguish a missing agent from the literal agent name null', async t => {
  const { store } = await fixture(t);
  await fs.writeFile(join(store.projectDir, 'usage.jsonl'), line(1, { agent: undefined }) + line(5, { agent: 'null' }));
  const { items } = await store.usageSummary(store.projectKey);
  assert.equal(items[0].ratings.count, 2);
  assert.equal(items[0].ratings.avg, 3);
});

test('opinion tuple identity cannot collide through embedded separators', async t => {
  const { store } = await fixture(t);
  await fs.writeFile(join(store.projectDir, 'usage.jsonl'),
    line(1, { sid: 's\u0000a', agent: 'b' }) + line(5, { sid: 's', agent: 'a\u0000b' }));
  const { items } = await store.usageSummary(store.projectKey);
  assert.equal(items[0].ratings.count, 2);
  assert.equal(items[0].ratings.avg, 3);
});

test('invalid stored content is CORRUPT_ENTRY for rating and INVALID_SOURCES for distill', async t => {
  const { root, store } = await fixture(t);
  const saved = await store.write({ title: 'source', body: 'body' }, context);
  const raw = await fs.readFile(saved.path, 'utf8');
  const end = raw.indexOf('\n---\n', 4), meta = JSON.parse(raw.slice(4, end));
  const plugin = await JournalPlugin({ directory: root }, { dataDir: root, semanticSearch: false });
  for (const invalid of [{ title: '' }, { tags: {} }, { files: [3] }, { artifacts: false }]) {
    await fs.writeFile(saved.path, `---\n${JSON.stringify({ ...meta, ...invalid })}\n---\nbody`);
    const rated = JSON.parse(await plugin.tool.journal_rate.execute({ id: saved.entry.id, score: 3 }, context));
    assert.deepEqual(rated, { ok: false, code: 'CORRUPT_ENTRY' });
    const distilled = JSON.parse(await plugin.tool.journal_distill.execute({ title: 'k', body: 'b', sources: [saved.entry.id] }, context));
    assert.deepEqual(distilled, { ok: false, code: 'INVALID_SOURCES' });
  }
  assert.equal(await fs.readFile(join(store.projectDir, 'usage.jsonl')).catch(e => e.code), 'ENOENT');
});

test('invalid knowledge content maps to INVALID_SUPERSEDES before publication', async t => {
  const { store } = await fixture(t);
  const { entry } = await store.write({ title: 'source', body: 'body' }, context);
  const saved = await store.distill({ title: 'knowledge', body: 'body', sources: [entry.id] }, context);
  const raw = await fs.readFile(saved.path, 'utf8');
  const meta = JSON.parse(raw.slice(4, raw.indexOf('\n---\n', 4)));
  await fs.writeFile(saved.path, `---\n${JSON.stringify({ ...meta, title: '' })}\n---\nbody`);
  await assert.rejects(store.distill({ title: 'next', body: 'body', sources: [entry.id], supersedes: [saved.knowledge.id] }, context), /INVALID_SUPERSEDES/);
});

test('a record-shaped non-file makes knowledge completeness unknown', async t => {
  const { store } = await fixture(t);
  const { entry } = await store.write({ title: 'source', body: 'alpha' }, context);
  await store.distill({ title: 'knowledge', body: 'alpha', sources: [entry.id] }, context);
  await fs.mkdir(join(store.projectDir, 'knowledge', `${ID}.md`));
  const result = await createSearch({ store, semanticSearch: false, usageTracking: false }).search({ query: 'alpha', layer: 'knowledge' });
  assert.equal(result.scan.corrupt, 1);
  assert.equal(result.supersessionComplete, false);
  assert.equal(result.hits[0].activeStatus, 'unknown');
});

test('knowledge keyword search ignores query case', async t => {
  const { store } = await fixture(t);
  const { entry } = await store.write({ title: 'source', body: 'alpha' }, context);
  const { knowledge } = await store.distill({ title: 'Knowledge', body: 'Alpha is the verified fact', sources: [entry.id] }, context);
  const search = createSearch({ store, semanticSearch: false, usageTracking: false });
  const baseline = await search.search({ query: 'alpha', layer: 'knowledge' });
  assert.equal(baseline.mode, 'text-fallback');
  assert.deepEqual(baseline.hits.map(h => [h.id, h.score]), [[knowledge.id, 1]]); // the distilled record, never its raw source
  assert.equal(baseline.hits[0].layer, 'knowledge');
  assert.equal(baseline.hits[0].activeStatus, 'active');
  for (const query of ['aLpHa', 'ALPHA']) {
    assert.deepEqual((await search.search({ query, layer: 'knowledge' })).hits.map(h => [h.id, h.score]), baseline.hits.map(h => [h.id, h.score]), query);
  }
});

test('disabled knowledge is absent from tool descriptions as well as schemas', async t => {
  const { root } = await fixture(t);
  const plugin = await JournalPlugin({ directory: root }, { dataDir: root, knowledgeLayer: false });
  for (const name of ['journal_search', 'journal_read', 'journal_rate']) {
    assert.doesNotMatch(plugin.tool[name].description, /layer=knowledge|includeSuperseded|knowledge for distilled/);
  }
});

test('usage replay holds a stable snapshot while another writer requests rotation', { timeout: 10000 }, async t => {
  const { store } = await fixture(t);
  await fs.writeFile(join(store.projectDir, 'usage.jsonl'), 'x'.repeat(1024 * 1024) + '\n' + line(1));
  const entered = Promise.withResolvers(), resume = Promise.withResolvers();
  const original = fs.open;
  let paused = false;
  const mock = t.mock.method(fs, 'open', async (file, flags, ...args) => {
    const handle = await original(file, flags, ...args);
    if (file === join(store.projectDir, 'usage.jsonl') && flags === 'r' && !paused) {
      paused = true;
      entered.resolve();
      await resume.promise;
    }
    return handle;
  });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  const replay = store.readUsage(store.projectKey);
  await entered.promise;
  let finished = false;
  const writer = store.appendUsage(store.projectKey, rate(2), context).then(() => { finished = true; });
  try {
    await Promise.race([writer, delay(100)]);
    assert.equal(finished, false, 'writer must wait for the replay snapshot');
  } finally { resume.resolve(); }
  const result = await replay;
  await writer;
  assert.deepEqual(result.events.map(event => event.score), [1]);
  assert.deepEqual((await store.readUsage(store.projectKey)).events.map(event => event.score), [1, 2]);
});

test('an abandoned stale usage lock is recovered without changing retained events', async t => {
  const { store } = await fixture(t);
  await fs.writeFile(join(store.projectDir, 'usage.jsonl'), line(1));
  const path = join(store.projectDir, 'usage.lock');
  await fs.mkdir(path);
  const stale = new Date(Date.now() - 60000);
  await fs.utimes(path, stale, stale);
  await store.appendUsage(store.projectKey, rate(3), context);
  assert.deepEqual((await store.readUsage(store.projectKey)).events.map(event => event.score), [1, 3]);
  assert.equal(await fs.stat(path).catch(error => error.code), 'ENOENT');
});

test('lock cleanup failure after append does not invite rating retries', async t => {
  const { store } = await fixture(t);
  const { entry } = await store.write({ title: 'source', body: 'body' }, context);
  const original = lockfile.lock;
  t.mock.method(lockfile, 'lock', async (...args) => {
    const release = await original(...args);
    return async () => { await release(); throw Error('CLEANUP_FAILED'); };
  });
  const result = await store.rate(store.projectKey, entry.id, 'entries', 4, context);
  assert.equal(result.recorded, true);
  assert.equal(result.summary.ratings.last.score, 4);
});

test('independent processes preserve every append and per-writer order across rotations', { timeout: 20000 }, async t => {
  const { root, store } = await fixture(t);
  await fs.writeFile(join(store.projectDir, 'usage.jsonl'), 'x'.repeat(1024 * 1024) + '\n');
  const moduleURL = new URL('../src/store.mjs', import.meta.url).href;
  const workers = [1, 2, 3].map(worker => new Promise((resolve, reject) => {
    const code = `
      import assert from 'node:assert/strict';
      import { createStore } from ${JSON.stringify(moduleURL)};
      const store = await createStore({ directory: ${JSON.stringify(root)}, dataDir: ${JSON.stringify(root)} });
      for (let step = 0; step < 50; step++) {
        await store.appendUsage(store.projectKey, {t:'hit', id:'${worker}'.repeat(64), layer:'entries', q:true},
          {sessionID:'worker-${worker}-' + 'x'.repeat(8000), agent:String(step)});
        if (step % 10 === 0) {
          const { events } = await store.readUsage(store.projectKey);
          assert.equal(new Set(events.map(e => JSON.stringify([e.id, e.agent]))).size, events.length);
        }
      }
    `;
    const child = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'pipe'] });
    t.after(() => { if (child.exitCode === null) child.kill(); });
    let output = '';
    child.stdout.on('data', data => { output += data; });
    child.stderr.on('data', data => { output += data; });
    child.once('error', reject);
    child.once('exit', code => code === 0 ? resolve() : reject(Error(`worker ${worker}: ${output}`)));
  }));
  await Promise.all(workers);
  const { events, coverage } = await store.readUsage(store.projectKey);
  assert.equal(coverage.truncated, false);
  assert.equal(events.length, 150);
  for (const worker of [1, 2, 3]) {
    assert.deepEqual(events.filter(event => event.id === String(worker).repeat(64)).map(event => Number(event.agent)),
      Array.from({ length: 50 }, (_, i) => i));
  }
  const archives = (await fs.readdir(store.projectDir)).filter(name => /^usage\.\d+\.jsonl$/.test(name));
  assert.ok(archives.length >= 2);
});
