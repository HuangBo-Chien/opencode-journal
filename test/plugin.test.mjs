import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readdir, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Plugin from '../src/index.mjs';
import { tool } from '@opencode-ai/plugin/tool';

async function fixture(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'opencode-journal-plugin-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  return { root, plugin: await Plugin({ directory: root, worktree: root }, { dataDir: join(root, 'data'), semanticSearch: false, ...options }) };
}
const call = async (plugin, name, args = {}, agent = 'lead') => JSON.parse(await plugin.tool[name].execute(args, { agent, sessionID: 'test-session' }));
const usagePath = (root, key) => join(root, 'data', 'projects', key, 'usage.jsonl');
const usageLines = async (root, key) => (await readFile(usagePath(root, key), 'utf8')).trim().split('\n').map(l => JSON.parse(l));

test('exactly seven journal tools; fixed system note survives writes unchanged', async t => {
  const { root, plugin } = await fixture(t);
  assert.deepEqual(Object.keys(plugin.tool).sort(), ['journal_distill', 'journal_rate', 'journal_read', 'journal_search', 'journal_stats', 'journal_status', 'journal_write']);
  assert.deepEqual(await readdir(root), []); // no startup memory/journal/model initialization
  const before = { system: ['provider'] };
  const hook = plugin['experimental.chat.system.transform'];
  await hook({}, before);
  await hook({}, before);
  assert.equal(before.system.length, 2);
  assert.match(before.system[1], /After an entry informs work, rate it via journal_rate; ratings never affect ranking\./);
  const write = await call(plugin, 'journal_write', { title: '決策', body: 'worker 上限是並行數，不是任務總數', tags: ['decision'] });
  assert.equal(write.ok, true);
  const after = { system: ['provider'] };
  await hook({}, after);
  assert.deepEqual(after, before);
  const found = await call(plugin, 'journal_search', { query: '並行數' });
  assert.equal(found.hits.length, 1);
  assert.equal((await call(plugin, 'journal_read', { id: write.id })).entry.agent, 'lead');
  assert.equal((await call(plugin, 'journal_rate', { id: write.id, score: 5 })).recorded, true);
  assert.equal((await call(plugin, 'journal_status')).entriesWithinScan, 1);
});

test('worker write rejected even if host permits tools; readers can retrieve', async t => {
  const { plugin } = await fixture(t);
  const args = { title: 'test', body: 'test' };
  for (const agent of ['researcher', 'auditor', 'implementation-worker']) {
    assert.deepEqual(await call(plugin, 'journal_write', args, agent), { ok: false, code: 'JOURNAL_WRITE_ROLE_DENIED' });
  }
  assert.equal((await call(plugin, 'journal_search', {}, 'researcher')).ok, true);
  assert.equal((await call(plugin, 'journal_status')).entriesWithinScan, 0);
});

test('disabled plugin, strict config and custom writer', async t => {
  assert.deepEqual(await Plugin({}, { enabled: false }), {});
  await assert.rejects(Plugin({}, { memory: true }), /Unknown journal option/);
  await assert.rejects(Plugin({}, { semanticSearch: 'false' }), /Invalid journal option/);
  await assert.rejects(Plugin({}, { usageTracking: 'no' }), /Invalid journal option/);
  const { plugin } = await fixture(t, { writerAgents: ['custom-lead'] });
  assert.equal((await call(plugin, 'journal_write', { title: 'x', body: 'y' })).ok, false);
  assert.equal((await call(plugin, 'journal_write', { title: 'x', body: 'y' }, 'custom-lead')).ok, true);
});

test('usageTracking=false omits usage tools and guidance, reports disabled without replaying', async t => {
  const { root, plugin } = await fixture(t, { usageTracking: false });
  assert.deepEqual(Object.keys(plugin.tool).sort(), ['journal_distill', 'journal_read', 'journal_search', 'journal_status', 'journal_write']);
  const out = { system: [] };
  await plugin['experimental.chat.system.transform']({}, out);
  assert.ok(!out.system[0].includes('journal_rate'));
  assert.ok(!out.system[0].includes('journal_annotate')); // annotations default off: no guidance sentence either
  const { projectKey } = await call(plugin, 'journal_status');
  await mkdir(join(root, 'data', 'projects', projectKey), { recursive: true });
  await writeFile(usagePath(root, projectKey), JSON.stringify({ t: 'rate', id: 'a'.repeat(64), layer: 'entries', score: 5, sid: 's1', ts: '2026-10-17T00:00:00.000Z' }) + '\n');
  const status = await call(plugin, 'journal_status');
  assert.deepEqual({ usageTracking: status.usageTracking, usageEvents: status.usageEvents, usageCoverage: status.usageCoverage },
    { usageTracking: false, usageEvents: null, usageCoverage: null });
  assert.deepEqual({ annotations: status.annotations, annotationEvents: status.annotationEvents, annotationCoverage: status.annotationCoverage },
    { annotations: false, annotationEvents: null, annotationCoverage: null }); // annotation status is reported disabled alongside usage
  const control = await Plugin({ directory: root, worktree: root }, { dataDir: join(root, 'data'), semanticSearch: false });
  const seen = await call(control, 'journal_status'); // the seeded log is legible: an enabled tracker reports it
  assert.equal(seen.usageTracking, true);
  assert.equal(seen.usageEvents, 1);
  assert.deepEqual(seen.usageCoverage, { replayed: 1, truncated: false, filesConsidered: 1 });
});

test('journal_rate records host context; any agent may rate; opinions are last-wins per (sid, agent)', async t => {
  const { root, plugin } = await fixture(t);
  const write = await call(plugin, 'journal_write', { title: 'decision', body: 'usage signals are observational' });
  const first = await call(plugin, 'journal_rate', { id: write.id, score: 4 });
  assert.equal(first.ok, true);
  assert.equal(first.recorded, true);
  assert.equal(first.summary.projectKey, write.projectKey);
  assert.equal(first.summary.layer, 'entries');
  assert.equal(first.summary.id, write.id);
  assert.deepEqual(first.summary.ratings, { count: 1, avg: 4, last: { score: 4, agent: 'lead', ts: first.summary.ratings.last.ts } });
  assert.deepEqual(first.coverage, { replayed: 1, truncated: false, filesConsidered: 1 });
  const [line] = await usageLines(root, write.projectKey);
  assert.deepEqual([line.t, line.id, line.layer, line.score, line.sid, line.agent], ['rate', write.id, 'entries', 4, 'test-session', 'lead']);
  const revision = await call(plugin, 'journal_rate', { id: write.id, score: 2 });
  assert.equal(revision.summary.ratings.count, 1); // same (sid, agent): an opinion update, not a new data point
  assert.equal(revision.summary.ratings.avg, 2);
  assert.equal(revision.summary.ratings.last.score, 2);
  const researcher = await call(plugin, 'journal_rate', { id: write.id, score: 2 }, 'researcher');
  assert.equal(researcher.ok, true);
  assert.equal(researcher.summary.ratings.count, 2);
  const update = await call(plugin, 'journal_rate', { id: write.id, score: 5 }, 'researcher');
  assert.equal(update.summary.ratings.count, 2);
  assert.equal(update.summary.ratings.avg, 3.5);
  assert.equal(update.summary.ratings.last.score, 5);
  assert.equal(update.summary.ratings.last.agent, 'researcher');
  assert.equal((await call(plugin, 'journal_rate', { id: write.id, score: 1 })).recorded, true); // score lower bound accepted
});

test('journal_rate fails explicitly for missing, corrupt or invalid targets without recording', async t => {
  const { root, plugin } = await fixture(t);
  const write = await call(plugin, 'journal_write', { title: 'x', body: 'y' });
  const missing = await call(plugin, 'journal_rate', { id: 'f'.repeat(64), score: 3 });
  assert.deepEqual(missing, { ok: false, code: 'JOURNAL_NOT_FOUND' });
  assert.equal('recorded' in missing, false);
  assert.deepEqual(await call(plugin, 'journal_rate', { id: write.id, score: 3, layer: 'wiki' }), { ok: false, code: 'INVALID_LAYER' });
  assert.deepEqual(await call(plugin, 'journal_rate', { id: write.id, score: 9 }), { ok: false, code: 'INVALID_SCORE' });
  assert.deepEqual(await call(plugin, 'journal_rate', { id: write.id, score: 2.5 }), { ok: false, code: 'INVALID_SCORE' });
  assert.deepEqual(await call(plugin, 'journal_rate', { id: 'not-hex', score: 3 }), { ok: false, code: 'INVALID_ID' });
  assert.deepEqual(await call(plugin, 'journal_rate', { id: write.id, score: 3, projectKey: 'not-hex' }), { ok: false, code: 'INVALID_PROJECT' });
  assert.equal(await readFile(usagePath(root, write.projectKey), 'utf8').catch(e => e.code), 'ENOENT'); // nothing appended
  await writeFile(join(root, 'data', 'projects', write.projectKey, 'entries', `${write.id}.md`), 'corrupt');
  assert.deepEqual(await call(plugin, 'journal_rate', { id: write.id, score: 3 }), { ok: false, code: 'CORRUPT_ENTRY' });
});

test('journal_rate with explicit projectKey records the event under the target project', async t => {
  const { root, plugin } = await fixture(t);
  const otherRoot = await mkdtemp(join(tmpdir(), 'opencode-journal-other-'));
  t.after(() => rm(otherRoot, { force: true, recursive: true }));
  const other = await Plugin({ directory: otherRoot, worktree: otherRoot }, { dataDir: join(root, 'data'), semanticSearch: false });
  const write = await call(other, 'journal_write', { title: 'other project', body: 'entry' });
  const rated = await call(plugin, 'journal_rate', { id: write.id, projectKey: write.projectKey, score: 5 });
  assert.equal(rated.ok, true);
  assert.equal(rated.summary.projectKey, write.projectKey);
  const [line] = await usageLines(root, write.projectKey);
  assert.deepEqual([line.id, line.score, line.sid, line.agent], [write.id, 5, 'test-session', 'lead']);
  const caller = await call(plugin, 'journal_status');
  assert.notEqual(caller.projectKey, write.projectKey);
  assert.equal(await readFile(usagePath(root, caller.projectKey), 'utf8').catch(e => e.code), 'ENOENT'); // caller's project untouched
});

test('journal_stats slices top, reports replay coverage and decision-6 ordering', async t => {
  const { root, plugin } = await fixture(t);
  const write = await call(plugin, 'journal_write', { title: 'a', body: 'a' });
  const T1 = '2026-10-17T09:00:00.000Z', T2 = '2026-10-17T12:00:00.000Z';
  const ID_A = 'a'.repeat(64), ID_B = 'b'.repeat(64), ID_C = 'c'.repeat(64);
  const hit = (id, sid, ts) => JSON.stringify({ t: 'hit', id, layer: 'entries', q: true, sid, ts });
  await mkdir(join(root, 'data', 'projects', write.projectKey), { recursive: true });
  await writeFile(usagePath(root, write.projectKey), [
    hit(ID_A, 's1', T1), hit(ID_A, 's2', T1),
    hit(ID_B, 's1', T1), hit(ID_B, 's1', T1), hit(ID_B, 's1', T1),
    hit(ID_C, 's1', T2),
  ].join('\n') + '\n');
  const stats = await call(plugin, 'journal_stats', {});
  assert.equal(stats.top, 20);
  assert.deepEqual(stats.items.map(i => i.id), [ID_A, ID_B, ID_C]); // distinctSessions desc, then hits desc
  assert.deepEqual(stats.items[0].ratings, { count: 0, avg: null, last: null });
  assert.deepEqual(stats.coverage, { replayed: 6, truncated: false, filesConsidered: 1 });
  const sliced = await call(plugin, 'journal_stats', { top: 2 });
  assert.equal(sliced.top, 2);
  assert.deepEqual(sliced.items.map(i => i.id), [ID_A, ID_B]);
  assert.equal((await call(plugin, 'journal_stats', { top: 1 })).items.length, 1); // top bounds accepted
  assert.equal((await call(plugin, 'journal_stats', { top: 50 })).items.length, 3);
  for (const top of [0, 51, 1.5]) assert.deepEqual(await call(plugin, 'journal_stats', { top }), { ok: false, code: 'INVALID_TOP' });
});

test('journal_stats default top stays 20 across more identities', async t => {
  const { root, plugin } = await fixture(t);
  const { projectKey } = await call(plugin, 'journal_status');
  await mkdir(join(root, 'data', 'projects', projectKey), { recursive: true });
  const hit = i => JSON.stringify({ t: 'hit', id: (i + 1).toString(16).padStart(64, '0'), layer: 'entries', q: true, sid: 's1', ts: '2026-10-17T00:00:00.000Z' });
  await writeFile(usagePath(root, projectKey), Array.from({ length: 22 }, (_, i) => hit(i)).join('\n') + '\n');
  const stats = await call(plugin, 'journal_stats', {});
  assert.equal(stats.top, 20);
  assert.equal(stats.items.length, 20);
  assert.equal(stats.coverage.replayed, 22);
});

test('journal_status counts replayed usage events with coverage when tracking is enabled', async t => {
  const { plugin } = await fixture(t);
  const write = await call(plugin, 'journal_write', { title: 'a', body: 'b' });
  await call(plugin, 'journal_rate', { id: write.id, score: 3 });
  await call(plugin, 'journal_rate', { id: write.id, score: 4 });
  const status = await call(plugin, 'journal_status');
  assert.equal(status.usageTracking, true);
  assert.equal(status.usageEvents, 2);
  assert.deepEqual(status.usageCoverage, { replayed: 2, truncated: false, filesConsidered: 1 });
});

test('journal_status discloses TRUNCATED usage coverage when events exceed the replay budget', async t => {
  const { root, plugin } = await fixture(t);
  const { projectKey } = await call(plugin, 'journal_status');
  await mkdir(join(root, 'data', 'projects', projectKey), { recursive: true });
  const ID = i => (i + 1).toString(16).padStart(64, '0');
  const hit = i => JSON.stringify({ t: 'hit', id: ID(i), layer: 'entries', q: true, sid: 's1', ts: '2026-10-17T00:00:00.000Z' });
  // A rotated generation plus the current log: 20,100 valid events against a 20,000-event budget.
  await writeFile(join(root, 'data', 'projects', projectKey, 'usage.1.jsonl'), Array.from({ length: 20000 }, (_, i) => hit(i)).join('\n') + '\n');
  await writeFile(usagePath(root, projectKey), Array.from({ length: 100 }, (_, i) => hit(i)).join('\n') + '\n');
  const status = await call(plugin, 'journal_status');
  assert.equal(status.usageTracking, true);
  assert.equal(status.usageCoverage.truncated, true); // the bound is disclosed, never silently implied complete
  assert.equal(status.usageEvents, 20000); // the replayed count, not the 20,100 lifetime events
  assert.equal(status.usageCoverage.replayed, 20000);
  assert.equal(status.usageCoverage.filesConsidered, 2);
});

test('journal_search records automatic hits with host context; status reports the failure counter', async t => {
  const { root, plugin } = await fixture(t);
  const write = await call(plugin, 'journal_write', { title: '決策', body: 'usage hits are observational 任務修復 signals' });
  const found = await call(plugin, 'journal_search', { query: '任務修復' });
  assert.equal(found.ok, true);
  assert.equal(found.hits.length, 1);
  const [line] = await usageLines(root, write.projectKey);
  assert.deepEqual([line.t, line.id, line.layer, line.q, line.sid, line.agent], ['hit', write.id, 'entries', true, 'test-session', 'lead']);
  const status = await call(plugin, 'journal_status');
  assert.equal(status.hitRecordingFailures, 0);
  assert.equal(status.usageEvents, 1); // automatic hits replay like any usage event
  assert.deepEqual(status.usageCoverage, { replayed: 1, truncated: false, filesConsidered: 1 });
});

test('usageTracking=false plugin records no hits and reports the disabled shape for all usage fields', async t => {
  const { root, plugin } = await fixture(t, { usageTracking: false });
  const write = await call(plugin, 'journal_write', { title: 'x', body: 'y 任務修復' });
  const found = await call(plugin, 'journal_search', { query: '任務修復' });
  assert.equal(found.ok, true);
  assert.equal(found.hits.length, 1);
  assert.equal(await readFile(usagePath(root, write.projectKey), 'utf8').catch(e => e.code), 'ENOENT');
  const status = await call(plugin, 'journal_status');
  assert.deepEqual({ usageTracking: status.usageTracking, usageEvents: status.usageEvents, usageCoverage: status.usageCoverage, hitRecordingFailures: status.hitRecordingFailures },
    { usageTracking: false, usageEvents: null, usageCoverage: null, hitRecordingFailures: null });
});

test('automatic hit-recording failure is non-fatal to journal_search and observable via journal_status', async t => {
  const { root, plugin } = await fixture(t);
  const write = await call(plugin, 'journal_write', { title: 'x', body: 'y 任務修復' });
  await mkdir(join(root, 'data', 'projects', write.projectKey, 'usage.jsonl')); // usage log exists but is unwritable (EISDIR)
  const found = await call(plugin, 'journal_search', { query: '任務修復' });
  assert.equal(found.ok, true);
  assert.equal(found.hits.length, 1);
  const status = await call(plugin, 'journal_status');
  assert.equal(status.hitRecordingFailures, 1); // degradation observable without failing the search
  assert.equal(status.usageEvents, 0); // the blocked append left nothing to replay
});

test('journal_distill role gate: entry writers are not distillers; denials write nothing', async t => {
  const { root, plugin } = await fixture(t);
  const write = await call(plugin, 'journal_write', { title: 'fact', body: 'raw history' });
  const knowledgeDir = join(root, 'data', 'projects', write.projectKey, 'knowledge');
  assert.deepEqual(await call(plugin, 'journal_distill', { title: 'k', body: 'distilled', sources: [write.id] }, 'build'),
    { ok: false, code: 'JOURNAL_DISTILL_ROLE_DENIED' }); // build writes entries but is no default distiller
  assert.equal(await readdir(knowledgeDir).catch(e => e.code), 'ENOENT');
  const missing = await call(plugin, 'journal_distill', { title: 'k', body: 'distilled', sources: ['f'.repeat(64)] });
  assert.deepEqual(missing, { ok: false, code: 'INVALID_SOURCES' });
  assert.equal(await readdir(knowledgeDir).catch(e => e.code), 'ENOENT'); // failed validation left no directory at all
  const distilled = await call(plugin, 'journal_distill', { title: 'k', body: 'distilled', sources: [write.id] });
  assert.equal(distilled.ok, true);
  assert.equal(distilled.created, true);
  assert.equal(distilled.projectKey, write.projectKey);
  assert.match(distilled.id, /^[a-f0-9]{64}$/);
  assert.match(await readFile(join(knowledgeDir, `${distilled.id}.md`), 'utf8'), /^---\n\{/);
});

test('custom distillerAgents replace the default gate', async t => {
  const { plugin } = await fixture(t, { distillerAgents: ['curator'] });
  const write = await call(plugin, 'journal_write', { title: 'x', body: 'y' });
  assert.deepEqual(await call(plugin, 'journal_distill', { title: 'k', body: 'd', sources: [write.id] }),
    { ok: false, code: 'JOURNAL_DISTILL_ROLE_DENIED' }); // lead is no longer a distiller
  assert.equal((await call(plugin, 'journal_distill', { title: 'k', body: 'd', sources: [write.id] }, 'curator')).ok, true);
});

test('knowledgeLayer=false omits journal_distill only; distillerAgents still validated', async t => {
  const { plugin } = await fixture(t, { knowledgeLayer: false });
  assert.deepEqual(Object.keys(plugin.tool).sort(), ['journal_rate', 'journal_read', 'journal_search', 'journal_stats', 'journal_status', 'journal_write']);
  await assert.rejects(Plugin({}, { distillerAgents: 'lead' }), /Invalid distillerAgents/);
  await assert.rejects(Plugin({}, { distillerAgents: ['lead', ''] }), /Invalid distillerAgents/);
  await assert.rejects(Plugin({}, { distillerAgents: Array.from({ length: 33 }, (_, i) => `agent-${i}`) }), /Invalid distillerAgents/);
  await assert.rejects(Plugin({}, { knowledgeLayer: 'no' }), /Invalid journal option/);
  await assert.rejects(Plugin({}, { distillerAgent: ['lead'] }), /Unknown journal option/);
});

test('journal_search and journal_read expose the knowledge layer end to end', async t => {
  const { plugin } = await fixture(t);
  const write = await call(plugin, 'journal_write', { title: 'raw fact', body: 'raw alpha history' });
  const distilled = await call(plugin, 'journal_distill', { title: 'K', body: 'distilled alpha knowledge', sources: [write.id] });
  const found = await call(plugin, 'journal_search', { query: 'alpha' });
  assert.deepEqual(found.hits.map(h => [h.id, h.layer]), [[write.id, 'entries']]);
  const knowledge = await call(plugin, 'journal_search', { query: 'alpha', layer: 'knowledge' });
  assert.deepEqual(knowledge.hits.map(h => [h.id, h.layer, h.activeStatus]), [[distilled.id, 'knowledge', 'active']]);
  assert.equal(knowledge.supersessionComplete, true);
  assert.deepEqual(await call(plugin, 'journal_search', { query: 'alpha', layer: 'wiki' }), { ok: false, code: 'INVALID_LAYER' });
  assert.deepEqual(await call(plugin, 'journal_search', { query: 'alpha', includeSuperseded: true }), { ok: false, code: 'INVALID_LAYER_OPTION' });
  const read = await call(plugin, 'journal_read', { id: distilled.id, layer: 'knowledge' });
  assert.equal(read.ok, true);
  assert.equal(read.layer, 'knowledge');
  assert.deepEqual(read.entry.sources, [write.id]);
  assert.deepEqual(read.entry.supersedes, []);
  assert.deepEqual(await call(plugin, 'journal_read', { id: distilled.id }), { ok: false, code: 'JOURNAL_NOT_FOUND' }); // entries namespace has no such id
  assert.deepEqual(await call(plugin, 'journal_read', { id: write.id, layer: 'wiki' }), { ok: false, code: 'INVALID_LAYER' });
  assert.equal((await call(plugin, 'journal_read', { id: write.id })).layer, 'entries');
});

test('journal_search matches tags (all) and files (any) as whole strings regardless of case, in both layers', async t => {
  const { plugin } = await fixture(t, { usageTracking: false });
  const first = await call(plugin, 'journal_write', { title: 'metadata case', body: 'body', tags: ['Worker', 'Build'], files: ['Src/Worker'] });
  const decoy = await call(plugin, 'journal_write', { title: 'decoy', body: 'body', tags: ['Workers', 'Build'], files: ['Src/Workers'] });
  const firstKnowledge = await call(plugin, 'journal_distill', { title: 'K', body: 'distilled', sources: [first.id], tags: ['Worker', 'Build'], files: ['Src/Worker'] });
  const decoyKnowledge = await call(plugin, 'journal_distill', { title: 'K', body: 'distilled', sources: [decoy.id], tags: ['Workers', 'Build'], files: ['Src/Workers'] });
  assert.equal(firstKnowledge.ok, true);
  assert.equal(decoyKnowledge.ok, true);
  // Every requested tag must match; any requested file must match. Both compare whole strings only.
  const cases = [
    [{ tags: ['Worker'] }, 'first'], [{ tags: ['worker'] }, 'first'], [{ tags: ['WORKER'] }, 'first'],
    [{ tags: ['WORKER', 'build'] }, 'first'], [{ tags: ['worker', 'missing'] }, 'none'], [{ tags: ['work'] }, 'none'],
    [{ tags: ['ＷＯＲＫＥＲ'] }, 'first'], // NFKC folds fullwidth Latin letters before comparison
    [{ files: ['Src/Worker'] }, 'first'], [{ files: ['src/worker'] }, 'first'], [{ files: ['SRC/WORKER'] }, 'first'],
    [{ files: ['no/such/path', 'src/WORKER'] }, 'first'], [{ files: ['missing/a', 'missing/b'] }, 'none'],
    [{ files: ['src/work'] }, 'none'], [{ files: ['worker'] }, 'none'], // no substring, path-prefix or basename matching
    [{ tags: ['WORKER'], files: ['src/WORKER'] }, 'first'],
    [{ tags: ['WORKER'], files: ['src/WORKERS'] }, 'none'], // conjunctive: the first record fails files, the decoy fails tags
  ];
  for (const [layer, firstId, decoyId] of [['entries', first.id, decoy.id], ['knowledge', firstKnowledge.id, decoyKnowledge.id]]) {
    for (const [args, expected] of cases) {
      const found = await call(plugin, 'journal_search', { ...args, layer });
      assert.equal(found.ok, true, `${layer} ${JSON.stringify(args)}`);
      assert.deepEqual(found.hits.map(h => h.id), expected === 'none' ? [] : [firstId], `${layer} ${JSON.stringify(args)}`);
    }
    assert.equal((await call(plugin, 'journal_search', { tags: ['WORKER'], layer })).mode, 'metadata');
    // Empty lists impose no restriction: both records of the selected layer, in no assumed order.
    assert.deepEqual((await call(plugin, 'journal_search', { tags: [], files: [], layer })).hits.map(h => h.id).sort(), [firstId, decoyId].sort());
    const [hit] = (await call(plugin, 'journal_search', { tags: ['WORKER'], files: ['src/WORKER'], layer })).hits;
    assert.equal(hit.layer, layer);
    assert.deepEqual([hit.tags, hit.files], [['Worker', 'Build'], ['Src/Worker']]); // hits keep the stored casing and order
  }
});

test('journal_rate rates knowledge via the knowledge layer; corrupt and missing targets fail explicitly', async t => {
  const { root, plugin } = await fixture(t);
  const write = await call(plugin, 'journal_write', { title: 'raw', body: 'fact' });
  const distilled = await call(plugin, 'journal_distill', { title: 'K', body: 'distilled', sources: [write.id] });
  const rated = await call(plugin, 'journal_rate', { id: distilled.id, layer: 'knowledge', score: 5 });
  assert.equal(rated.recorded, true);
  assert.equal(rated.summary.layer, 'knowledge');
  assert.equal(rated.summary.id, distilled.id);
  const [line] = await usageLines(root, write.projectKey);
  assert.deepEqual([line.t, line.id, line.layer, line.score], ['rate', distilled.id, 'knowledge', 5]);
  assert.deepEqual(await call(plugin, 'journal_rate', { id: 'f'.repeat(64), layer: 'knowledge', score: 3 }), { ok: false, code: 'JOURNAL_NOT_FOUND' });
  assert.deepEqual(await call(plugin, 'journal_rate', { id: distilled.id, layer: 'wiki', score: 3 }), { ok: false, code: 'INVALID_LAYER' });
  await writeFile(join(root, 'data', 'projects', write.projectKey, 'knowledge', `${distilled.id}.md`), 'corrupt');
  assert.deepEqual(await call(plugin, 'journal_rate', { id: distilled.id, layer: 'knowledge', score: 3 }), { ok: false, code: 'CORRUPT_ENTRY' });
});

test('journal_status reports the knowledge scan and its coverage when the layer is enabled', async t => {
  const { root, plugin } = await fixture(t);
  const write = await call(plugin, 'journal_write', { title: 'x', body: 'y' });
  const empty = await call(plugin, 'journal_status');
  assert.equal(empty.knowledgeWithinScan, 0);
  assert.deepEqual(empty.knowledgeScan, { inspected: 0, bytes: 0, corrupt: 0, truncated: false });
  await call(plugin, 'journal_distill', { title: 'K', body: 'd', sources: [write.id] });
  await writeFile(join(root, 'data', 'projects', write.projectKey, 'knowledge', `${'d'.repeat(64)}.md`), 'corrupt');
  const status = await call(plugin, 'journal_status');
  assert.equal(status.knowledgeWithinScan, 1);
  assert.equal(status.knowledgeScan.corrupt, 1);
  assert.deepEqual(Object.keys(status.knowledgeScan).sort(), ['bytes', 'corrupt', 'inspected', 'truncated']);
});

test('knowledgeLayer=false omits layer args; direct execute gets INVALID_LAYER_OPTION', async t => {
  const { plugin } = await fixture(t, { knowledgeLayer: false });
  assert.equal('layer' in plugin.tool.journal_read.args, false);
  assert.equal('layer' in plugin.tool.journal_search.args, false);
  assert.equal('includeSuperseded' in plugin.tool.journal_search.args, false);
  assert.equal('layer' in plugin.tool.journal_rate.args, false);
  const write = await call(plugin, 'journal_write', { title: 'x', body: 'y alpha' });
  assert.deepEqual(await call(plugin, 'journal_read', { id: write.id, layer: 'entries' }), { ok: false, code: 'INVALID_LAYER_OPTION' });
  assert.deepEqual(await call(plugin, 'journal_search', { query: 'alpha', layer: 'knowledge' }), { ok: false, code: 'INVALID_LAYER_OPTION' });
  assert.deepEqual(await call(plugin, 'journal_search', { query: 'alpha', includeSuperseded: false }), { ok: false, code: 'INVALID_LAYER_OPTION' });
  assert.deepEqual(await call(plugin, 'journal_rate', { id: write.id, score: 3, layer: 'entries' }), { ok: false, code: 'INVALID_LAYER_OPTION' });
  assert.equal((await call(plugin, 'journal_search', { query: 'alpha' })).hits.length, 1); // the entries surface still works
  assert.equal((await call(plugin, 'journal_read', { id: write.id })).entry.title, 'x');
});

test('knowledgeLayer=false journal_stats returns entries-layer groups only', async t => {
  const { root, plugin } = await fixture(t, { knowledgeLayer: false });
  const { projectKey } = await call(plugin, 'journal_status');
  await mkdir(join(root, 'data', 'projects', projectKey), { recursive: true });
  const id = 'a'.repeat(64);
  await writeFile(usagePath(root, projectKey), [
    JSON.stringify({ t: 'rate', id, layer: 'entries', score: 5, sid: 's1', ts: '2026-10-17T00:00:00.000Z' }),
    JSON.stringify({ t: 'rate', id, layer: 'knowledge', score: 1, sid: 's1', ts: '2026-10-17T00:00:00.000Z' }),
  ].join('\n') + '\n');
  const stats = await call(plugin, 'journal_stats', {});
  assert.deepEqual(stats.items.map(i => i.layer), ['entries']);
  assert.equal(stats.items[0].ratings.avg, 5); // the knowledge rating is filtered, not folded in
  assert.equal(stats.coverage.replayed, 2); // replay coverage stays honest
  const control = await Plugin({ directory: root, worktree: root }, { dataDir: join(root, 'data'), semanticSearch: false });
  assert.equal((await call(control, 'journal_stats', {})).items.length, 2); // an enabled control sees both layers
});

test('knowledgeLayer=false journal_status skips the knowledge scan and reports nulls', async t => {
  const { root, plugin } = await fixture(t, { knowledgeLayer: false });
  const { projectKey } = await call(plugin, 'journal_status');
  const knowledge = join(root, 'data', 'projects', projectKey, 'knowledge');
  await mkdir(knowledge, { recursive: true });
  await writeFile(join(knowledge, `${'d'.repeat(64)}.md`), 'corrupt'); // a scan would count it as corrupt; nulls prove none ran
  const status = await call(plugin, 'journal_status');
  assert.equal(status.knowledgeWithinScan, null);
  assert.equal(status.knowledgeScan, null);
});

test('both switches off: body-only NOTE, double-null disabled status, exactly the original four tools', async t => {
  const { plugin } = await fixture(t, { usageTracking: false, knowledgeLayer: false });
  assert.deepEqual(Object.keys(plugin.tool).sort(), ['journal_read', 'journal_search', 'journal_status', 'journal_write']);
  const out = { system: [] };
  await plugin['experimental.chat.system.transform']({}, out);
  assert.ok(out.system[0].includes('Journal tools provide historical records')); // NOTE is body-only
  assert.ok(!out.system[0].includes('journal_rate'));
  assert.ok(!out.system[0].includes('journal_annotate'));
  assert.ok(!out.system[0].includes('layer=knowledge'));
  const status = await call(plugin, 'journal_status');
  assert.deepEqual({
    usageTracking: status.usageTracking, usageEvents: status.usageEvents, usageCoverage: status.usageCoverage,
    knowledgeWithinScan: status.knowledgeWithinScan, knowledgeScan: status.knowledgeScan,
    hitRecordingFailures: status.hitRecordingFailures,
    annotations: status.annotations, annotationEvents: status.annotationEvents, annotationCoverage: status.annotationCoverage,
  }, {
    usageTracking: false, usageEvents: null, usageCoverage: null,
    knowledgeWithinScan: null, knowledgeScan: null,
    hitRecordingFailures: null,
    annotations: false, annotationEvents: null, annotationCoverage: null,
  });
});

test('NOTE composes from the enabled feature set with constant bytes', async t => {
  const enabled = await fixture(t);
  const out = { system: [] };
  await enabled.plugin['experimental.chat.system.transform']({}, out);
  assert.ok(out.system[0].includes('After an entry informs work, rate it via journal_rate; ratings never affect ranking.'));
  assert.ok(out.system[0].includes('knowledge (layer=knowledge) is derived and lossy — verify against its sources for critical decisions.'));
  const again = { system: [] };
  await enabled.plugin['experimental.chat.system.transform']({}, again);
  assert.equal(again.system[0], out.system[0]);
  const knowledgeOff = await fixture(t, { knowledgeLayer: false });
  const withoutKnowledge = { system: [] };
  await knowledgeOff.plugin['experimental.chat.system.transform']({}, withoutKnowledge);
  assert.ok(!withoutKnowledge.system[0].includes('layer=knowledge'));
  assert.ok(withoutKnowledge.system[0].includes('journal_rate')); // the usage sentence is independent of the knowledge switch
  const usageOff = await fixture(t, { usageTracking: false });
  const withoutUsage = { system: [] };
  await usageOff.plugin['experimental.chat.system.transform']({}, withoutUsage);
  assert.ok(!withoutUsage.system[0].includes('journal_rate'));
  assert.ok(withoutUsage.system[0].includes('layer=knowledge'));
  // Annotation switch: the sentence is keyed only to `annotations` and appended after the existing
  // conditional sentences with the same one-space join. Every off-form is byte-identical to the
  // baseline, including an explicit `annotations: undefined`, so the default NOTE is unchanged.
  const SENTENCE = 'Use journal_annotate to declare warnings or links; annotations are reader opinions and never affect search results or ranking (only what is displayed alongside them).';
  const noteOf = async options => {
    const out = { system: [] };
    await (await fixture(t, options)).plugin['experimental.chat.system.transform']({}, out);
    return out.system[0];
  };
  const baseline = Buffer.from(await noteOf({}));
  const baselineText = baseline.toString();
  assert.ok(!baselineText.includes('journal_annotate'));
  assert.ok(Buffer.from(await noteOf({ annotations: false })).equals(baseline));
  assert.ok(Buffer.from(await noteOf({ annotations: undefined })).equals(baseline));
  assert.ok(Buffer.from(await noteOf({ annotations: false, usageTracking: false })).equals(Buffer.from(withoutUsage.system[0])));
  const on = await noteOf({ annotations: true });
  assert.equal(on, baselineText.replace('\n</journal_instructions>', ` ${SENTENCE}\n</journal_instructions>`));
  const onlyAnnotations = await noteOf({ annotations: true, usageTracking: false, knowledgeLayer: false });
  assert.ok(onlyAnnotations.includes(SENTENCE));
  assert.ok(!onlyAnnotations.includes('journal_rate'));
  assert.ok(!onlyAnnotations.includes('layer=knowledge'));
  // Hook deduplication is unchanged: the constant is pushed once, and a different configuration is a different constant.
  const enabledHook = (await fixture(t, { annotations: true })).plugin['experimental.chat.system.transform'];
  const twice = { system: [] };
  await enabledHook({}, twice);
  await enabledHook({}, twice);
  assert.equal(twice.system.length, 1);
  assert.equal(twice.system[0], on);
  const mixed = { system: [baselineText] };
  await enabledHook({}, mixed);
  assert.deepEqual(mixed.system, [baselineText, on]);
});

test('annotations:true adds exactly journal_annotate, independent of the usage and knowledge switches', async t => {
  const seven = ['journal_distill', 'journal_rate', 'journal_read', 'journal_search', 'journal_stats', 'journal_status', 'journal_write'];
  assert.deepEqual(Object.keys((await fixture(t, { annotations: true })).plugin.tool).sort(), ['journal_annotate', ...seven]);
  assert.deepEqual(Object.keys((await fixture(t, { annotations: true, usageTracking: false })).plugin.tool).sort(),
    ['journal_annotate', 'journal_distill', 'journal_read', 'journal_search', 'journal_status', 'journal_write']);
  assert.deepEqual(Object.keys((await fixture(t, { annotations: true, knowledgeLayer: false })).plugin.tool).sort(),
    ['journal_annotate', 'journal_rate', 'journal_read', 'journal_search', 'journal_stats', 'journal_status', 'journal_write']);
  assert.deepEqual(Object.keys((await fixture(t, { annotations: true, usageTracking: false, knowledgeLayer: false })).plugin.tool).sort(),
    ['journal_annotate', 'journal_read', 'journal_search', 'journal_status', 'journal_write']);
  for (const options of [{}, { annotations: false }, { annotations: undefined }]) {
    assert.deepEqual(Object.keys((await fixture(t, options)).plugin.tool).sort(), seven); // opt-in: the default registry is untouched
  }
  for (const bad of ['true', 'no', 1, null]) await assert.rejects(Plugin({}, { annotations: bad }), /Invalid journal option: annotations/);
  await assert.rejects(Plugin({}, { annotation: true }), /Unknown journal option: annotation/);
  await assert.rejects(Plugin({}, { includeAnnotations: true }), /Unknown journal option/);
});

test('annotations default off: no journal_annotate, and no annotation args, overlay or status fields anywhere', async t => {
  const { plugin } = await fixture(t);
  assert.equal('journal_annotate' in plugin.tool, false);
  const write = await call(plugin, 'journal_write', { title: 'x', body: 'y alpha' });
  const read = await call(plugin, 'journal_read', { id: write.id });
  assert.equal(read.ok, true);
  assert.deepEqual(Object.keys(read).sort(), ['entry', 'layer', 'ok']); // no warnings/related/relatedTruncated/annotationCoverage
  for (const args of [{}, { query: 'alpha' }, { tags: ['x'] }]) {
    const found = await call(plugin, 'journal_search', args);
    assert.equal(found.ok, true);
    assert.equal('annotationCoverage' in found, false);
    for (const hit of found.hits) for (const key of ['warnings', 'related', 'relatedTruncated']) assert.equal(key in hit, false, key);
  }
  const status = await call(plugin, 'journal_status');
  assert.deepEqual({ annotations: status.annotations, annotationEvents: status.annotationEvents, annotationCoverage: status.annotationCoverage },
    { annotations: false, annotationEvents: null, annotationCoverage: null });
  // No annotation filter or query arguments appear on read/search/status in either configuration:
  // the three arg shapes are identical with the feature on or off.
  const enabled = await fixture(t, { annotations: true });
  for (const name of ['journal_read', 'journal_search', 'journal_status']) {
    assert.deepEqual(Object.keys(enabled.plugin.tool[name].args), Object.keys(plugin.tool[name].args), name);
  }
  assert.deepEqual(Object.keys(enabled.plugin.tool.journal_annotate.args).sort(), ['kind', 'marker', 'note', 'op', 'source', 'target', 'type']);
});

test('journal_annotate schema: flat args, strict knowledge-aware endpoints, enums are the store vocabulary', async t => {
  const z = tool.schema;
  const { plugin } = await fixture(t, { annotations: true });
  const { args } = plugin.tool.journal_annotate;
  assert.equal('layer' in args, false); // flat convention: a layer lives inside each endpoint only
  assert.deepEqual(args.kind.options, ['marker', 'link']);
  assert.deepEqual(args.op.options, ['add', 'remove']);
  assert.deepEqual(args.marker.unwrap().options, ['outdated', 'contradictory', 'controversial']); // optional wrapper: the enum is its inner type
  assert.deepEqual(args.type.unwrap().options, ['contradicts', 'supersedes', 'related', 'same-task']);
  assert.ok('layer' in args.source.shape);
  assert.ok('layer' in args.target.unwrap().shape); // target is optional: the strict object is its inner type
  const id = 'a'.repeat(64), other = 'b'.repeat(64);
  const source = args.source; // already the strict endpoint schema, not a shape
  assert.equal(source.safeParse({ id }).success, true); // both endpoints default independently
  assert.equal(source.safeParse({ id, projectKey: other, layer: 'knowledge' }).success, true);
  assert.equal(source.safeParse({ id, extra: 1 }).success, false); // strict endpoint shape
  assert.equal(source.safeParse({ id: 'not-hex' }).success, false);
  assert.equal(source.safeParse({ id, projectKey: 'not-hex' }).success, false);
  const schema = z.object(args);
  assert.equal(schema.safeParse({ kind: 'marker', op: 'add', source: { id }, marker: 'outdated' }).success, true);
  assert.equal(schema.safeParse({ kind: 'link', op: 'remove', source: { id }, target: { id: other }, type: 'related' }).success, true);
  assert.equal(schema.safeParse({ kind: 'link', op: 'add', source: { id }, target: { id: other }, type: 'related', note: 'n'.repeat(256) }).success, true);
  for (const bad of [
    { kind: 'flag', op: 'add', source: { id }, marker: 'outdated' },
    { kind: 'marker', op: 'toggle', source: { id }, marker: 'outdated' },
    { kind: 'marker', op: 'add', source: { id }, marker: 'stale' },
    { kind: 'link', op: 'add', source: { id }, target: { id: other }, type: 'duplicate' },
    { kind: 'link', op: 'add', source: { id }, target: { id: other }, type: 'related', note: '' },
    { kind: 'link', op: 'add', source: { id }, target: { id: other }, type: 'related', note: 'n'.repeat(257) },
    { kind: 'marker', op: 'add', source: { id, layer: 'wiki' }, marker: 'outdated' },
    { kind: 'marker', op: 'add', source: { id, sid: 'spoof' }, marker: 'outdated' }, // no attribution key in an endpoint
    { kind: 'link', op: 'add', source: { id }, target: other, type: 'related' },
  ]) assert.equal(schema.safeParse(bad).success, false, JSON.stringify(bad));
  // The enum values are the store's frozen vocabulary, not copies maintained here.
  const store = await import('../src/store.mjs');
  assert.deepEqual(args.marker.unwrap().options, store.ANNOTATION_WARNINGS);
  assert.deepEqual(args.type.unwrap().options, store.ANNOTATION_LINK_TYPES);
  // knowledgeLayer=false omits the nested endpoint layer exactly like the existing layer args, and a
  // direct execute still passing one — even as an explicit undefined key — fails with INVALID_LAYER_OPTION.
  const off = await fixture(t, { annotations: true, knowledgeLayer: false });
  const flat = off.plugin.tool.journal_annotate.args;
  assert.equal('layer' in flat.source.shape, false);
  assert.equal('layer' in flat.target.unwrap().shape, false);
  const write = await call(off.plugin, 'journal_write', { title: 'x', body: 'y' });
  for (const bad of [{ id: write.id, layer: 'entries' }, { id: write.id, layer: undefined }]) {
    assert.deepEqual(await call(off.plugin, 'journal_annotate', { kind: 'marker', op: 'add', source: bad, marker: 'outdated' }), { ok: false, code: 'INVALID_LAYER_OPTION' });
    assert.deepEqual(await call(off.plugin, 'journal_annotate', { kind: 'link', op: 'add', source: { id: write.id }, target: bad, type: 'related' }), { ok: false, code: 'INVALID_LAYER_OPTION' });
  }
  assert.equal((await call(off.plugin, 'journal_annotate', { kind: 'marker', op: 'add', source: { id: write.id }, marker: 'outdated' })).ok, true); // the entries surface still works
});

test('annotations:true empty search page reports the vacuous coverage through the tool; the default keeps the key absent', async t => {
  const enabled = await fixture(t, { annotations: true, usageTracking: false });
  const write = await call(enabled.plugin, 'journal_write', { title: 'x', body: 'y alpha' });
  const empty = await call(enabled.plugin, 'journal_search', { tags: ['no-such-tag'] });
  assert.deepEqual(empty.hits, []);
  // Store scope, every flag false, complete, no projects (plan §3) — the key is present, never omitted, on an empty page.
  assert.deepEqual(empty.annotationCoverage, { scope: 'store', complete: true, listingTruncated: false, listingFailed: false, projectLimitReached: false, projects: [] });
  const again = await call(enabled.plugin, 'journal_search', { query: 'nothing-matches' });
  assert.deepEqual(again.annotationCoverage, empty.annotationCoverage);
  const hit = await call(enabled.plugin, 'journal_search', { query: 'alpha' });
  assert.deepEqual(hit.hits.map(h => h.id), [write.id]);
  assert.equal(hit.annotationCoverage.scope, 'store'); // a nonempty page: the store's own coverage
  const off = await fixture(t, { usageTracking: false });
  await call(off.plugin, 'journal_write', { title: 'x', body: 'y alpha' });
  assert.equal('annotationCoverage' in await call(off.plugin, 'journal_search', { tags: ['no-such-tag'] }), false); // disabled: unchanged
});
