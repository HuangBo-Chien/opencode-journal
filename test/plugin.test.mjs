import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readdir, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import Plugin from '../src/index.mjs';
import { tool } from '@opencode-ai/plugin/tool';
import lockfile from 'proper-lockfile';

// Revision-2 presentation fields, in contract order. The six annotation state fields follow projectKey, layer, id on a
// read result, a search hit and an annotate confirmation state whenever annotations are enabled. The two rating fields
// need BOTH annotations and usageTracking strictly true: `ratingCoverage` is always there on a successful read/search,
// `rating` only when a positive-count rating aggregate was observed. Spelled out as literals, never imported.
const ANNOTATION_FIELDS = ['warnings', 'related', 'relatedTruncated', 'warningDetails', 'verified', 'verifiedTruncated'];
const RATING_FIELDS = ['rating', 'ratingCoverage'];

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
  assert.doesNotMatch(out.system[0], /journal_distill|distillerAgents|JOURNAL_DISTILL_ROLE_DENIED/);
  assert.ok(out.system[0].includes('Only agents in writerAgents may use journal_write.'));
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
  assert.ok(Buffer.from(out.system[0]).equals(Buffer.from(again.system[0])));
  const guidance = baselineText.replace(/\s+/g, ' ');
  for (const sentence of [
    'Use journal_search before starting work on existing code or config in a project with history.',
    'Search when a failure, regression or unexpected test result appears, before choosing between approaches or retrying a failed one, and when the user asks why something works this way.',
    'Start with a few hits in the current project to keep context costs low.',
    'Skip search for self-contained tasks or projects known to have no history.',
    'Read only relevant entries; re-check source and tests.',
    'Working alone? Use journal_write when you make a decision, discover something useful, finish the task or hit a blocker.',
    'Leads write after integrating worker artifacts.',
    'Workers return findings to the lead instead of writing duplicate entries.',
    'Keep records concise: state what was verified and what remains unverified.',
    'Omit secrets and tool-by-tool transcripts.',
    'Only agents in writerAgents may use journal_write.',
    'On JOURNAL_WRITE_ROLE_DENIED, pass findings to the lead or an authorized writer instead of retrying.',
  ]) assert.ok(guidance.includes(sentence), sentence);
  assert.doesNotMatch(guidance, /Search only when/);
  const distill = 'Only agents in distillerAgents may use journal_distill; on JOURNAL_DISTILL_ROLE_DENIED, pass findings to the lead or an authorized distiller instead of retrying.';
  const knowledge = 'knowledge (layer=knowledge) is derived and lossy — verify against its sources for critical decisions.';
  const rating = 'After an entry informs work, rate it via journal_rate; ratings never affect ranking.';
  const bodyOnly = await noteOf({ usageTracking: false, knowledgeLayer: false, annotations: false });
  assert.doesNotMatch(bodyOnly, /journal_rate|journal_annotate|layer=knowledge|journal_distill|distillerAgents|JOURNAL_DISTILL_ROLE_DENIED/);
  for (const usageTracking of [false, true]) {
    for (const knowledgeLayer of [false, true]) {
      for (const annotations of [false, true]) {
        const flags = { usageTracking, knowledgeLayer, annotations };
        const suffix = [usageTracking && rating, knowledgeLayer && knowledge, knowledgeLayer && distill, annotations && SENTENCE]
          .filter(Boolean).map(text => ` ${text}`).join('');
        const expected = bodyOnly.replace('\n</journal_instructions>', `${suffix}\n</journal_instructions>`);
        const rendered = await noteOf(flags);
        assert.equal(rendered, expected, JSON.stringify(flags));
        if (!knowledgeLayer) assert.doesNotMatch(rendered, /journal_distill|distillerAgents|JOURNAL_DISTILL_ROLE_DENIED/);
      }
    }
  }
  assert.ok(Buffer.from(await noteOf({ usageTracking: true, knowledgeLayer: true, annotations: false })).equals(baseline));
  const { journal_search, journal_write } = enabled.plugin.tool;
  assert.ok(journal_search.description.startsWith('Use when starting work on existing code or config, investigating a failure, choosing an approach or checking why a decision was made.'));
  assert.ok(journal_search.description.includes('layer=knowledge'));
  assert.ok(journal_write.description.startsWith('Use when you have a decision, discovery, result or blocker worth recording.'));
  assert.ok(journal_write.description.includes('Only agents in writerAgents may write;'));
  assert.doesNotMatch(journal_write.description, /Lead\/build/i);
  for (const writerAgents of [[], ['custom-writer']]) {
    const options = { writerAgents, distillerAgents: ['custom-distiller'] };
    const { plugin } = await fixture(t, options);
    assert.equal(plugin.tool.journal_write.description, journal_write.description);
    assert.ok(Buffer.from(await noteOf(options)).equals(baseline));
  }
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
  let locks = 0;
  const originalLock = lockfile.lock;
  t.mock.method(lockfile, 'lock', (...args) => { locks++; return originalLock(...args); }); // every annotation or usage replay takes the shared lock
  const read = await call(plugin, 'journal_read', { id: write.id });
  assert.equal(read.ok, true);
  assert.deepEqual(Object.keys(read).sort(), ['entry', 'layer', 'ok']); // exactly the old keys: no annotation field, no annotationCoverage, no rating field
  assert.equal(locks, 0); // a disabled read replays nothing: no annotation batch and no rating summary
  for (const args of [{}, { query: 'alpha' }, { tags: ['x'] }]) {
    const found = await call(plugin, 'journal_search', args);
    assert.equal(found.ok, true);
    assert.equal('annotationCoverage' in found, false);
    assert.equal('ratingCoverage' in found, false);
    for (const hit of found.hits) for (const key of [...ANNOTATION_FIELDS, ...RATING_FIELDS]) assert.equal(key in hit, false, key);
  }
  assert.equal(locks, 1); // only the query search's own hit append: legacy usage work, unchanged, and not evidence of an overlay replay
  // A stored rating stays invisible while annotations are off, even with usage tracking on, and the read still replays nothing.
  assert.equal((await call(plugin, 'journal_rate', { id: write.id, score: 5 })).recorded, true); // its append and its own summary replay are the only locks
  const beforeRead = locks;
  assert.deepEqual(Object.keys(await call(plugin, 'journal_read', { id: write.id })).sort(), ['entry', 'layer', 'ok']);
  assert.equal(locks, beforeRead);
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

test('journal_annotate schema: flat args, strict knowledge-aware endpoints, the marker enum is the store marker vocabulary (the warnings plus verified), and the description states the revision-2 contract', async t => {
  const z = tool.schema;
  const { plugin } = await fixture(t, { annotations: true });
  const { description, args } = plugin.tool.journal_annotate;
  assert.equal('layer' in args, false); // flat convention: a layer lives inside each endpoint only
  assert.deepEqual(args.kind.options, ['marker', 'link']);
  assert.deepEqual(args.op.options, ['add', 'remove']);
  assert.deepEqual(args.marker.unwrap().options, ['outdated', 'contradictory', 'controversial', 'verified']); // optional wrapper: the enum is its inner type
  assert.deepEqual(args.type.unwrap().options, ['contradicts', 'supersedes', 'related', 'same-task']);
  // The description advertises the four markers, the historical (never current) meaning of verified and a note on an add
  // of either kind only, and keeps the authority/withdrawal, endpoint, attribution, coverage and ranking guidance verbatim.
  for (const stated of [
    'kind=marker flags source with marker (outdated, contradictory, controversial, verified)',
    'verified is a historical, time-scoped claim about what was checked, not current verification',
    'kind=link declares a directed edge source→target of type (contradicts, supersedes, related, same-task)',
    'Either kind of add may carry an optional short note (for verified, the evidence checked); a remove carries none.',
    'Any agent may add. For op=remove, an agent in writerAgents withdraws all prior opinions for that exact marker or directed edge (the result reports override:true); other agents withdraw only their own session/agent opinion. A later add can declare it again. Do not pass override as an argument.',
    'Each endpoint defaults independently to the current project and the entries layer.',
    'The host agent and session id are recorded as the owner.',
    'Annotations never change search results, ranking or supersession — only what is displayed alongside a record — and coverage reports what retained log data was replayed, not a complete graph',
  ]) assert.equal(description.includes(stated), true, stated);
  assert.equal(description.includes('(outdated, contradictory, controversial)'), false); // the three-marker wording is gone
  // The arg set is unchanged: seven arguments, and still no authority or attribution input of any kind.
  assert.deepEqual(Object.keys(args).sort(), ['kind', 'marker', 'note', 'op', 'source', 'target', 'type']);
  for (const name of ['override', 'overrideCapability', 'sid', 'agent', 'ts']) assert.equal(name in args, false, name);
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
  // Positives: every marker value — verified included, noted or not — and a note on a link add. Whether a remove may carry
  // a note is a runtime rule (asserted through direct execute elsewhere): the schema is shared by both ops.
  for (const marker of ['outdated', 'contradictory', 'controversial', 'verified']) {
    assert.equal(schema.safeParse({ kind: 'marker', op: 'add', source: { id }, marker }).success, true, marker);
    assert.equal(schema.safeParse({ kind: 'marker', op: 'add', source: { id }, marker, note: 'why' }).success, true, `${marker} with a note`);
  }
  assert.equal(schema.safeParse({ kind: 'marker', op: 'add', source: { id }, marker: 'verified', note: 'n'.repeat(256) }).success, true);
  assert.equal(schema.safeParse({ kind: 'link', op: 'remove', source: { id }, target: { id: other }, type: 'related' }).success, true);
  assert.equal(schema.safeParse({ kind: 'link', op: 'add', source: { id }, target: { id: other }, type: 'related', note: 'n'.repeat(256) }).success, true);
  for (const bad of [
    { kind: 'flag', op: 'add', source: { id }, marker: 'outdated' },
    { kind: 'marker', op: 'toggle', source: { id }, marker: 'outdated' },
    { kind: 'marker', op: 'add', source: { id }, marker: 'stale' },
    { kind: 'link', op: 'add', source: { id }, target: { id: other }, type: 'duplicate' },
    { kind: 'link', op: 'add', source: { id }, target: { id: other }, type: 'related', note: '' },
    { kind: 'link', op: 'add', source: { id }, target: { id: other }, type: 'related', note: 'n'.repeat(257) },
    { kind: 'marker', op: 'add', source: { id }, marker: 'verified', note: '' },
    { kind: 'marker', op: 'add', source: { id }, marker: 'verified', note: 'n'.repeat(257) },
    { kind: 'marker', op: 'add', source: { id }, marker: 'verified', note: 5 },
    { kind: 'marker', op: 'add', source: { id, layer: 'wiki' }, marker: 'outdated' },
    { kind: 'marker', op: 'add', source: { id, sid: 'spoof' }, marker: 'outdated' }, // no attribution key in an endpoint
    { kind: 'link', op: 'add', source: { id }, target: other, type: 'related' },
  ]) assert.equal(schema.safeParse(bad).success, false, JSON.stringify(bad));
  // The enum values are the store's frozen vocabulary, not copies maintained here: the marker enum is the marker list, while
  // the warning list stays frozen at its three values — verified is a marker value and never a warning.
  const store = await import('../src/store.mjs');
  assert.deepEqual(store.ANNOTATION_WARNINGS, ['outdated', 'contradictory', 'controversial']);
  assert.deepEqual(store.ANNOTATION_MARKERS, ['outdated', 'contradictory', 'controversial', 'verified']);
  assert.deepEqual(args.marker.unwrap().options, store.ANNOTATION_MARKERS);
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
  assert.deepEqual(Object.keys(hit.hits[0]), ['id', 'projectKey', 'layer', 'title', 'createdAt', 'tags', 'files', 'score', 'snippet', ...ANNOTATION_FIELDS]); // the six presentation fields, in contract order, after the hit
  for (const found of [empty, again, hit]) { // usage tracking off: the rating gate is closed — no rating field anywhere
    assert.equal('ratingCoverage' in found, false);
    for (const h of found.hits) assert.equal('rating' in h, false);
  }
  const off = await fixture(t, { usageTracking: false });
  await call(off.plugin, 'journal_write', { title: 'x', body: 'y alpha' });
  assert.equal('annotationCoverage' in await call(off.plugin, 'journal_search', { tags: ['no-such-tag'] }), false); // disabled: unchanged
});

test('rating summaries need BOTH annotations and usageTracking strictly true: read and search agree for every combination, an explicit undefined included, and a closed gate does no rating work', async t => {
  let locks = 0;
  const originalLock = lockfile.lock;
  t.mock.method(lockfile, 'lock', (...args) => { locks++; return originalLock(...args); }); // every annotation or usage replay takes the shared lock
  const { root } = await fixture(t); // only its root: every switch combination gets a fresh instance below
  const dataDir = join(root, 'data');
  const seed = await Plugin({ directory: root, worktree: root }, { dataDir, semanticSearch: false });
  const write = await call(seed, 'journal_write', { title: 'x', body: 'y alpha' });
  assert.equal((await call(seed, 'journal_rate', { id: write.id, score: 5 })).recorded, true); // a stored rating exists whatever the later switches say
  const projectKey = write.projectKey;
  const rating = (await call(seed, 'journal_stats')).items.find(item => item.id === write.id).ratings; // the legacy aggregate, as journal_stats reports it
  assert.deepEqual(rating, { count: 1, avg: 5, last: { score: 5, agent: 'lead', ts: rating.last.ts } });
  for (const annotations of [true, false, undefined]) for (const usageTracking of [true, false, undefined]) {
    const label = `annotations=${annotations} usageTracking=${usageTracking}`;
    const plugin = await Plugin({ directory: root, worktree: root }, { dataDir, semanticSearch: false, annotations, usageTracking });
    const on = annotations === true && usageTracking === true; // the one gate, evaluated identically on the read and the search path
    // The legacy coverage this instance is about to see, taken before the read (status replays under the same lock).
    const usage = usageTracking ? (await call(plugin, 'journal_status')).usageCoverage : null;
    const before = locks;
    const read = await call(plugin, 'journal_read', { id: write.id });
    const readLocks = locks - before;
    const found = await call(plugin, 'journal_search', { query: 'alpha' });
    assert.equal(found.hits.length, 1, label);
    for (const result of [read, found.hits[0]]) assert.equal('rating' in result, on, `${label}: rating`);
    for (const result of [read, found]) assert.equal('ratingCoverage' in result, on, `${label}: ratingCoverage`);
    assert.equal('ratingCoverage' in found.hits[0], false, label); // coverage is reported once per response, never on a hit
    for (const field of RATING_FIELDS) assert.equal(field in await call(plugin, 'journal_status'), false, `${label}: status ${field}`); // never on status
    for (const field of ANNOTATION_FIELDS) assert.equal(field in read, annotations === true, `${label}: ${field}`);
    // A read costs one lock for the annotation batch and exactly one more — the rating replay — when the gate is open; a closed gate does none.
    assert.equal(readLocks, (annotations === true ? 1 : 0) + (on ? 1 : 0), label);
    if (!on) continue;
    const coverage = { projects: [{ projectKey, status: 'observed', replayed: usage.replayed, filesConsidered: usage.filesConsidered }] };
    assert.deepEqual([read.rating, found.hits[0].rating], [rating, rating], label); // exactly the legacy aggregate
    assert.deepEqual([read.ratingCoverage, found.ratingCoverage], [coverage, coverage], label); // the search's replay precedes its own hit append
  }
});

test('both switches on: read and search carry the legacy rating aggregate and its coverage in exact key order, the annotation replay precedes the rating replay and both precede the hit append, and annotate, rate, stats and status gain no rating field', async t => {
  let locks = 0, held = 0, peak = 0;
  const originalLock = lockfile.lock;
  t.mock.method(lockfile, 'lock', async (...args) => { // counted, and never nested: at most one usage lock is held at a time
    locks++; held++; peak = Math.max(peak, held);
    const release = await originalLock(...args);
    return async () => { await release(); held--; };
  });
  const { root, plugin } = await fixture(t, { annotations: true });
  const write = await call(plugin, 'journal_write', { title: 'x', body: 'y alpha' });
  const key = write.projectKey, home = join(root, 'data', 'projects', key);
  // No rating observed yet: ratingCoverage is on every successful read, rating is not.
  let before = locks;
  const unrated = await call(plugin, 'journal_read', { id: write.id });
  assert.deepEqual(Object.keys(unrated), ['ok', 'entry', 'layer', ...ANNOTATION_FIELDS, 'annotationCoverage', 'ratingCoverage']);
  assert.deepEqual([unrated.warnings, unrated.related, unrated.relatedTruncated, unrated.warningDetails, unrated.verified, unrated.verifiedTruncated], [[], [], false, [], [], false]);
  assert.deepEqual(unrated.ratingCoverage, { projects: [{ projectKey: key, status: 'observed', replayed: 0, filesConsidered: 0 }] });
  assert.equal(locks - before, 2); // the annotation batch, then the rating replay
  before = locks;
  const empty = await call(plugin, 'journal_search', { tags: ['no-such-tag'] });
  assert.deepEqual(Object.keys(empty), ['ok', 'mode', 'degraded', 'hits', 'totalWithinScan', 'nextOffset', 'scan', 'semantic', 'annotationCoverage', 'ratingCoverage']);
  assert.deepEqual(empty.ratingCoverage, { projects: [] }); // an empty enabled page: fresh, empty, zero projection work
  assert.equal(locks - before, 0);
  // One real rating: the read and the hit show exactly the aggregate journal_rate reports.
  const rating = (await call(plugin, 'journal_rate', { id: write.id, score: 4 })).summary.ratings;
  assert.deepEqual(Object.keys(rating), ['count', 'avg', 'last']);
  assert.deepEqual([rating.count, rating.avg, rating.last.score, rating.last.agent], [1, 4, 4, 'lead']);
  const fs = (await import('node:fs/promises')).default;
  const { syncBuiltinESMExports } = await import('node:module');
  const realOpen = fs.open, log = join(home, 'usage.jsonl'), opens = [];
  const spy = t.mock.method(fs, 'open', (...args) => { if (resolve(String(args[0])) === resolve(log)) opens.push(args[1]); return realOpen(...args); });
  syncBuiltinESMExports(); // the store's named fs imports now follow the mock
  t.after(() => { spy.mock.restore(); syncBuiltinESMExports(); });
  before = locks; opens.length = 0;
  const read = await call(plugin, 'journal_read', { id: write.id });
  assert.deepEqual(opens, ['r', 'r']); // annotation replay first, rating replay second
  assert.deepEqual(Object.keys(read), ['ok', 'entry', 'layer', ...ANNOTATION_FIELDS, 'annotationCoverage', 'rating', 'ratingCoverage']); // rating after annotationCoverage, ratingCoverage last
  assert.deepEqual(read.rating, rating);
  assert.deepEqual(read.ratingCoverage, { projects: [{ projectKey: key, status: 'observed', replayed: 1, filesConsidered: 1 }] });
  assert.equal(locks - before, 2);
  before = locks; opens.length = 0;
  const found = await call(plugin, 'journal_search', { query: 'alpha' });
  assert.deepEqual(opens, ['r', 'r', 'a+']); // annotation batch, rating replay, and only then this search's own hit append
  assert.deepEqual(Object.keys(found), ['ok', 'mode', 'degraded', 'hits', 'totalWithinScan', 'nextOffset', 'scan', 'semantic', 'annotationCoverage', 'ratingCoverage']);
  assert.deepEqual(Object.keys(found.hits[0]), ['id', 'projectKey', 'layer', 'title', 'createdAt', 'tags', 'files', 'score', 'snippet', ...ANNOTATION_FIELDS, 'rating']); // rating after the annotation fields
  assert.deepEqual(found.hits[0].rating, rating);
  assert.deepEqual(found.ratingCoverage, { projects: [{ projectKey: key, status: 'observed', replayed: 1, filesConsidered: 1 }] }); // read before this search's own hit append
  assert.equal(locks - before, 3);
  // No rating field on annotate, rate, stats or status, and none on a missing read — which replays nothing.
  const results = [
    await call(plugin, 'journal_annotate', { kind: 'marker', op: 'add', source: { id: write.id }, marker: 'verified' }),
    await call(plugin, 'journal_rate', { id: write.id, score: 5 }),
    await call(plugin, 'journal_stats'), await call(plugin, 'journal_status'),
  ];
  for (const result of results) for (const field of RATING_FIELDS) assert.equal(field in result, false, field);
  before = locks;
  assert.deepEqual(await call(plugin, 'journal_read', { id: 'f'.repeat(64) }), { ok: false, code: 'JOURNAL_NOT_FOUND' });
  assert.equal(locks, before);
  assert.equal(peak, 1);
  assert.equal((await readdir(home)).includes('usage.lock'), false); // no lock residue
});

test('rating coverage is honest about a capped replay — truncated with the partial aggregate still shown — and about a refused replay — unavailable with null counters — without hiding the read or the hit or counting a hit failure', async t => {
  const { root, plugin } = await fixture(t, { annotations: true });
  const write = await call(plugin, 'journal_write', { title: 'x', body: 'y alpha' });
  const key = write.projectKey, home = join(root, 'data', 'projects', key);
  const line = (t, id, extra) => JSON.stringify({ t, id, layer: 'entries', sid: 's1', agent: 'lead', ts: '2026-10-17T00:00:00.000Z', ...extra });
  const filler = 'b'.repeat(64);
  // 20,100 valid legacy events against the 20,000-event replay budget. Two ratings exist for the record: the older one
  // (score 1, first line of the older generation) falls outside the window, the newer one (score 5) is inside it.
  await writeFile(join(home, 'usage.1.jsonl'), [line('rate', write.id, { score: 1 }), ...Array.from({ length: 19999 }, () => line('hit', filler, { q: true }))].join('\n') + '\n');
  await writeFile(usagePath(root, key), [...Array.from({ length: 99 }, () => line('hit', filler, { q: true })), line('rate', write.id, { score: 5 })].join('\n') + '\n');
  const rating = { count: 1, avg: 5, last: { score: 5, agent: 'lead', ts: '2026-10-17T00:00:00.000Z' } }; // the partial aggregate: never the lifetime count
  const coverage = { projects: [{ projectKey: key, status: 'truncated', replayed: 20000, filesConsidered: 2 }] };
  const read = await call(plugin, 'journal_read', { id: write.id });
  assert.equal(read.ok, true);
  assert.deepEqual([read.rating, read.ratingCoverage], [rating, coverage]);
  const found = await call(plugin, 'journal_search', { query: 'alpha' });
  assert.deepEqual([found.hits.length, found.hits[0].rating, found.ratingCoverage], [1, rating, coverage]);
  assert.equal(found.annotationCoverage.complete, false); // the annotation replay has its own, smaller window: reported separately, never borrowed
  assert.equal((await call(plugin, 'journal_status')).usageEvents, 20000); // the legacy view agrees: the replayed count, not 20,100
  // A refused replay (the shared usage lock is refused for exactly the rating replay, the second acquisition of that home)
  // is unavailable — null counters and no rating — while the annotation overlay, the read and the hit stay.
  const originalLock = lockfile.lock;
  const refusing = () => {
    let attempts = 0;
    return t.mock.method(lockfile, 'lock', (...args) => {
      if (resolve(String(args[0])) === resolve(home) && ++attempts === 2) return Promise.reject(Object.assign(Error('ELOCKED'), { code: 'ELOCKED' }));
      return originalLock(...args);
    });
  };
  const unavailable = { projects: [{ projectKey: key, status: 'unavailable', replayed: null, filesConsidered: null }] };
  const readRefusal = refusing();
  const degraded = await call(plugin, 'journal_read', { id: write.id });
  readRefusal.mock.restore();
  assert.deepEqual([degraded.ok, 'rating' in degraded, degraded.ratingCoverage, degraded.annotationCoverage.scope], [true, false, unavailable, 'store']);
  const searchRefusal = refusing();
  const stillFound = await call(plugin, 'journal_search', { query: 'alpha' });
  searchRefusal.mock.restore();
  assert.deepEqual([stillFound.ok, stillFound.hits.length, 'rating' in stillFound.hits[0], stillFound.ratingCoverage, stillFound.annotationCoverage.scope], [true, 1, false, unavailable, 'store']);
  assert.equal((await call(plugin, 'journal_status')).hitRecordingFailures, 0); // a rating failure is not a hit-recording failure
});

test('journal_annotate through the real tool: a marker add may carry a redacted note and verified is a positive attestation — confirmation states carry provenance without the session id, and a note on a remove or a spoofed field is refused with nothing appended', async t => {
  const { root, plugin } = await fixture(t, { annotations: true });
  const write = await call(plugin, 'journal_write', { title: 'x', body: 'y' });
  const key = write.projectKey, id = write.id;
  const source = { projectKey: key, layer: 'entries', id };
  const note = 'Recheck the dependency assumptions; password=[REDACTED]'; // trimmed, then redacted
  const noted = await call(plugin, 'journal_annotate', { kind: 'marker', op: 'add', source: { id }, marker: 'outdated', note: '  Recheck the dependency assumptions; password: hunter2  ' }, 'researcher');
  assert.deepEqual(Object.keys(noted).sort(), ['annotationCoverage', 'ok', 'recorded', 'source', 'states']);
  assert.equal(noted.recorded, true);
  const [line] = await usageLines(root, key);
  assert.deepEqual(Object.keys(line), ['t', 'op', 'source', 'marker', 'note', 'sid', 'agent', 'ts']); // the note sits before the stamps
  assert.deepEqual([line.note, line.sid, line.agent], [note, 'test-session', 'researcher']);
  const detail = { marker: 'outdated', agent: 'researcher', at: line.ts, holderCount: 1, note };
  assert.deepEqual(noted.states, [{ ...source, warnings: ['outdated'], related: [], relatedTruncated: false, warningDetails: [detail], verified: [], verifiedTruncated: false }]);
  assert.deepEqual(Object.keys(noted.states[0]), ['projectKey', 'layer', 'id', ...ANNOTATION_FIELDS]);
  assert.equal(JSON.stringify(noted.states).includes('test-session'), false); // the session id is identity only, never displayed
  const verified = await call(plugin, 'journal_annotate', { kind: 'marker', op: 'add', source: { id }, marker: 'verified', note: 'Against commit abc; 190/190 tests' }, 'researcher');
  const second = (await usageLines(root, key))[1];
  assert.deepEqual(verified.states[0].verified, [{ agent: 'researcher', at: second.ts, note: 'Against commit abc; 190/190 tests' }]); // {agent, at, note}: one row
  assert.deepEqual(verified.states[0].warnings, ['outdated']); // verified is an attestation, never a warning, and clears nothing
  assert.deepEqual(verified.states[0].warningDetails, [detail]);
  // The read shows the same provenance.
  const read = await call(plugin, 'journal_read', { id });
  assert.deepEqual([read.warningDetails, read.verified], [[detail], verified.states[0].verified]);
  // Runtime rules the shared schema cannot state: no note on a remove (ordinary or by a writer), a well-formed nonblank
  // bounded note, no target on a marker, a known marker, and no stamp or authority argument — writer and non-writer alike.
  const log = await readFile(usagePath(root, key));
  const remove = { kind: 'marker', op: 'remove', source: { id }, marker: 'verified' };
  const add = { kind: 'marker', op: 'add', source: { id }, marker: 'verified' };
  const cases = [
    [{ ...remove, note: 'why' }, 'INVALID_ANNOTATION'], [{ ...remove, marker: 'outdated', note: 'why' }, 'INVALID_ANNOTATION'],
    [{ ...add, note: '   ' }, 'INVALID_NOTE'], [{ ...add, note: 'n'.repeat(257) }, 'INVALID_NOTE'],
    [{ ...add, target: { id: 'b'.repeat(64) } }, 'INVALID_ANNOTATION'], [{ ...add, marker: 'stale' }, 'INVALID_ANNOTATION'],
    [{ ...add, sid: 'spoof' }, 'INVALID_ANNOTATION'], [{ ...add, agent: 'spoof' }, 'INVALID_ANNOTATION'],
    [{ ...add, ts: '2026-01-01T00:00:00.000Z' }, 'INVALID_ANNOTATION'], [{ ...add, override: true }, 'INVALID_ANNOTATION'],
  ];
  for (const [args, code] of cases) for (const agent of ['lead', 'researcher']) {
    assert.deepEqual(await call(plugin, 'journal_annotate', args, agent), { ok: false, code }, `${agent} ${JSON.stringify(args)}`);
  }
  assert.equal((await usageLines(root, key)).length, 2);
  assert.ok((await readFile(usagePath(root, key))).equals(log)); // the log bytes are unchanged: not one refusal appended
  assert.equal((await readdir(join(root, 'data', 'projects', key))).includes('usage.lock'), false); // and no lock was left behind
});
