import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, mkdir, readFile, writeFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import * as nodeModule from 'node:module';
import lockfile from 'proper-lockfile';
import { createSearch, ANNOTATION_SNAPSHOT_FAILED } from '../src/search.mjs';

// Annotation presentation and acceptance tests (plan steps 5–7). The plugin and the annotation
// vocabulary are WP-1's store surface and are imported lazily inside the tests that need them,
// so the "fake store" placement tests stay runnable by name pattern while that work is unmerged:
// a missing export then fails exactly the dependent tests instead of the whole file.
const plugin = (context, options) => import('../src/index.mjs').then(m => m.default(context, options));
const storeModule = () => import('../src/store.mjs');
const OVERLAY_KEYS = ['warnings', 'related', 'relatedTruncated'];
// The vacuous coverage an empty page reports with annotations enabled (plan §3): store scope,
// every flag false, complete, no projects — asserted as literals, never imported from the module under test.
const COVERAGE_KEYS = ['scope', 'complete', 'listingTruncated', 'listingFailed', 'projectLimitReached', 'projects'];
const VACUOUS_COVERAGE = { scope: 'store', complete: true, listingTruncated: false, listingFailed: false, projectLimitReached: false, projects: [] };
// The one NOTE sentence the annotations switch adds (plan §4, verbatim).
const ANNOTATION_SENTENCE = 'Use journal_annotate to declare warnings or links; annotations are reader opinions and never affect search results or ranking (only what is displayed alongside them).';

// In-memory store for the placement tests: every call is recorded in order, so subject
// derivation, batching and hit appends can be asserted without a filesystem or WP-1 code.
const PK = 'a'.repeat(64);
const rawRecord = (digit, title, body, createdAt, extra = {}) => ({ id: String(digit).repeat(64), projectKey: PK, title, body, createdAt, tags: [], files: [], ...extra });
function fakeStore({ entries, knowledge = [], projectAnnotations } = {}) {
  const calls = [];
  const coverage = { scope: 'store', complete: true, listingTruncated: false, listingFailed: false, projectLimitReached: false, projects: [] };
  return {
    calls,
    projectKey: PK, dataDir: '/fake',
    async scan({ scope = 'project', layer = 'entries' } = {}) {
      calls.push(['scan', scope, layer]);
      const list = layer === 'knowledge' ? knowledge : entries;
      return { entries: list, inspected: list.length, bytes: 0, corrupt: 0, truncated: false };
    },
    async readIndex(key, id, layer) { calls.push(['readIndex', key, id, layer]); return null; },
    async writeIndex(key, id, value, layer) { calls.push(['writeIndex', key, id, layer]); },
    async appendUsage(key, event, context) { calls.push(['appendUsage', key, event, context]); },
    async projectAnnotations(subjects, options) {
      calls.push(['projectAnnotations', subjects, options]);
      return projectAnnotations ? projectAnnotations(subjects, options)
        : { states: subjects.map(s => ({ ...s, warnings: ['outdated'], related: [], relatedTruncated: false })), annotationCoverage: coverage };
    },
  };
}
// Scores separate the records: `beta gamma` is never a stored substring, so token scoring applies.
const varied = () => [
  rawRecord(1, 'beta and gamma', 'beta and gamma together', '2026-03-01T00:00:00.000Z', { tags: ['t1'], files: ['src/a.js'] }),
  rawRecord(2, 'beta only', 'beta alone', '2026-02-01T00:00:00.000Z', { tags: ['t2'], files: ['src/b.js'] }),
  rawRecord(3, 'gamma only', 'gamma alone', '2026-02-15T00:00:00.000Z', { tags: ['t2', 't3'], files: ['src/c.js'] }),
  rawRecord(4, 'neither', 'nothing relevant', '2026-01-01T00:00:00.000Z', { tags: ['t1'], files: ['src/d.js'] }),
];
const fakeProvider = () => ({ space: 'fake-annotations-v1', async embed() { return [1, 0]; } });
const opinionated = subjects => ({
  states: subjects.map(s => ({ ...s, warnings: ['outdated', 'contradictory'], related: [{ projectKey: PK, layer: s.layer, id: 'f'.repeat(64), type: 'contradicts', direction: 'incoming' }], relatedTruncated: true })),
  annotationCoverage: { scope: 'store', complete: true, listingTruncated: false, listingFailed: false, projectLimitReached: false, projects: [] },
});
// Removes exactly the new overlay fields: the per-hit triple and the single response coverage.
const strip = result => {
  const { annotationCoverage, hits, ...rest } = result;
  return { ...rest, hits: hits.map(({ warnings, related, relatedTruncated, ...hit }) => hit) };
};

test('fake store: overlay joins after slicing — subjects are the page in order, one batch, identities only, knowledgeLayer threaded', async () => {
  const entries = [
    rawRecord(1, 'alpha one', 'alpha body', '2026-03-01T00:00:00.000Z'),
    rawRecord(2, 'alpha two', 'alpha alpha', '2026-02-01T00:00:00.000Z'),
    rawRecord(3, 'alpha three', 'alpha alpha alpha', '2026-01-01T00:00:00.000Z'),
  ];
  const store = fakeStore({ entries });
  const found = await createSearch({ store, semanticSearch: false, usageTracking: false, annotations: true }).search({ query: 'alpha', limit: 2, offset: 1 });
  assert.deepEqual(found.hits.map(h => h.id[0]), ['2', '3']); // the sliced page, not the whole scan
  assert.equal(found.totalWithinScan, 3);
  assert.equal(found.nextOffset, null);
  const projections = store.calls.filter(c => c[0] === 'projectAnnotations');
  assert.equal(projections.length, 1); // one batch per nonempty page
  assert.deepEqual(projections[0][1], found.hits.map(({ projectKey, layer, id }) => ({ projectKey, layer, id }))); // the page, in page order
  for (const subject of projections[0][1]) assert.deepEqual(Object.keys(subject).sort(), ['id', 'layer', 'projectKey']); // identities only: no title, body, score or snippet
  assert.deepEqual(projections[0][2], { knowledgeLayer: true });
  for (const hit of found.hits) {
    assert.deepEqual(hit.warnings, ['outdated']);
    assert.deepEqual(hit.related, []);
    assert.equal(hit.relatedTruncated, false);
  }
  assert.equal(found.annotationCoverage.complete, true);
  // knowledgeLayer is threaded through to the store API, exactly like the plugin switch.
  const off = fakeStore({ entries });
  await createSearch({ store: off, semanticSearch: false, usageTracking: false, annotations: true, knowledgeLayer: false }).search({ query: 'alpha' });
  assert.deepEqual(off.calls.find(c => c[0] === 'projectAnnotations')[2], { knowledgeLayer: false });
});

test('fake store: no projection call for an empty or disabled page; the empty page carries vacuous coverage, the disabled page none', async () => {
  const entries = [rawRecord(1, 'alpha', 'alpha body', '2026-01-01T00:00:00.000Z')];
  for (const options of [{}, { annotations: false }]) { // disabled: omitted or explicit
    const store = fakeStore({ entries });
    const found = await createSearch({ store, semanticSearch: false, usageTracking: false, ...options }).search({ query: 'alpha' });
    assert.equal(found.hits.length, 1);
    assert.equal(store.calls.some(c => c[0] === 'projectAnnotations'), false);
    assert.equal('annotationCoverage' in found, false);
    for (const key of OVERLAY_KEYS) assert.equal(key in found.hits[0], false, key);
  }
  // Empty pages (no match, offset beyond the end, an empty project, the knowledge layer, knowledge
  // off, usage tracking on) make no store call beyond the scan and still report the vacuous
  // coverage with exactly the frozen keys and values — never an omitted key.
  const cases = [
    [fakeStore({ entries }), { query: 'nothing-matches' }, {}],
    [fakeStore({ entries }), { query: 'alpha', offset: 2000 }, {}],
    [fakeStore({ entries }), { query: 'alpha', offset: 5 }, {}],
    [fakeStore({ entries: [] }), {}, {}],
    [fakeStore({ entries }), { layer: 'knowledge' }, {}],
    [fakeStore({ entries }), { query: 'nothing-matches' }, { knowledgeLayer: false }],
    [fakeStore({ entries }), { query: 'nothing-matches' }, { usageTracking: true }],
  ];
  for (const [store, args, options] of cases) {
    const label = `${JSON.stringify(args)} ${JSON.stringify(options)}`;
    const found = await createSearch({ store, semanticSearch: false, usageTracking: false, annotations: true, ...options }).search(args);
    assert.deepEqual(found.hits, [], label);
    assert.equal('annotationCoverage' in found, true, label);
    assert.deepEqual(Object.keys(found.annotationCoverage), COVERAGE_KEYS, label);
    assert.deepEqual(found.annotationCoverage, VACUOUS_COVERAGE, label);
    assert.deepEqual([...new Set(store.calls.map(c => c[0]))], ['scan'], label); // the scan only: no projection, no append, no sidecar I/O
  }
  // A fresh object per response: no shared identity, and a caller's mutation never leaks into the next response.
  const search = createSearch({ store: fakeStore({ entries }), semanticSearch: false, usageTracking: false, annotations: true });
  const first = await search.search({ query: 'nothing-matches' });
  const second = await search.search({ query: 'nothing-matches' });
  assert.notEqual(first.annotationCoverage, second.annotationCoverage);
  assert.notEqual(first.annotationCoverage.projects, second.annotationCoverage.projects);
  first.annotationCoverage.projects.push('mutated');
  first.annotationCoverage.complete = false;
  assert.deepEqual(second.annotationCoverage, VACUOUS_COVERAGE);
  assert.deepEqual((await search.search({ query: 'nothing-matches' })).annotationCoverage, VACUOUS_COVERAGE);
});

test('fake store: the hit-append list and order are unchanged by the overlay, and the projection precedes every append', async () => {
  const run = async options => {
    const store = fakeStore({ entries: varied() });
    const found = await createSearch({ store, semanticSearch: false, usageTracking: true, ...options }).search({ query: 'beta gamma' }, { agent: 'lead', sessionID: 's' });
    const names = store.calls.map(c => c[0]);
    const firstAppend = names.indexOf('appendUsage'), projection = names.indexOf('projectAnnotations');
    return {
      hits: found.hits,
      appends: store.calls.filter(c => c[0] === 'appendUsage').map(([, key, event, context]) => [key, event, context]),
      projectionBeforeAppends: options.annotations ? projection > -1 && projection < firstAppend : projection === -1,
    };
  };
  const baseline = await run({});
  const annotated = await run({ annotations: true });
  assert.equal(baseline.hits.length, 3);
  const expected = baseline.hits.map(h => [PK, { t: 'hit', id: h.id, layer: 'entries', q: true }, { agent: 'lead', sessionID: 's' }]);
  assert.deepEqual(baseline.appends, expected);
  assert.deepEqual(annotated.appends, expected); // same list, same order, once the overlay is on
  assert.deepEqual(annotated.hits.map(h => h.id), baseline.hits.map(h => h.id));
  assert.equal(baseline.projectionBeforeAppends, true);
  assert.equal(annotated.projectionBeforeAppends, true);
});

test('fake store: a failed or partial projection never hides hits, degrades semantics or counts a hit failure', async () => {
  const store = fakeStore({ entries: varied(), projectAnnotations() { throw Error('DISK_FULL'); } });
  const search = createSearch({ store, semanticSearch: true, usageTracking: true, annotations: true, provider: fakeProvider() });
  const found = await search.search({ query: 'beta gamma' }, { agent: 'lead', sessionID: 's' });
  assert.equal(found.mode, 'hybrid');
  assert.equal(found.hits.length, 4); // hits stay visible (hybrid keeps every record: the fake provider returns similarity 1)
  assert.deepEqual(found.annotationCoverage, ANNOTATION_SNAPSHOT_FAILED);
  assert.deepEqual(ANNOTATION_SNAPSHOT_FAILED, { scope: 'store', complete: false, listingTruncated: false, listingFailed: true, projectLimitReached: false, projects: [] });
  for (const hit of found.hits) {
    assert.deepEqual(hit.warnings, []);
    assert.deepEqual(hit.related, []);
    assert.equal(hit.relatedTruncated, false);
  }
  const status = search.status();
  assert.equal(status.degraded, false); // annotation failure is not a semantic failure
  assert.equal(status.lastMode, 'hybrid');
  assert.equal(status.hitRecordingFailures, 0); // nor a hit-recording failure
  assert.equal(store.calls.filter(c => c[0] === 'appendUsage').length, 4); // and the appends still ran, one per hit
  // Partial coverage keeps the healthy observations visible with complete:false.
  const partial = fakeStore({ entries: varied(), projectAnnotations: subjects => ({
    states: subjects.map((s, i) => ({ ...s, warnings: i === 0 ? ['outdated'] : [], related: [], relatedTruncated: i === 0 })),
    annotationCoverage: { scope: 'store', complete: false, listingTruncated: true, listingFailed: false, projectLimitReached: false, projects: [] },
  }) });
  const seen = await createSearch({ store: partial, semanticSearch: false, usageTracking: false, annotations: true }).search({ query: 'beta gamma' });
  assert.equal(seen.hits.length, 3);
  assert.deepEqual(seen.hits[0].warnings, ['outdated']);
  assert.equal(seen.hits[0].relatedTruncated, true);
  assert.equal(seen.annotationCoverage.complete, false);
  assert.equal(seen.annotationCoverage.listingTruncated, true);
});

test('fake store: ranking purity — annotated pages equal baseline pages once only the overlay fields are stripped (lexical and hybrid)', async () => {
  const argSets = [
    { query: 'beta gamma' }, { query: 'beta gamma', limit: 1 }, { query: 'beta gamma', limit: 1, offset: 1 }, { query: 'beta gamma', limit: 2, offset: 2 },
    { query: 'beta' }, {}, { tags: ['t2'] }, { tags: [], files: ['src/b.js'] }, { after: '2026-02-10T00:00:00.000Z' }, { scope: 'all' },
  ];
  const work = store => store.calls.filter(c => c[0] !== 'projectAnnotations').map(c => c.slice(0, 4));
  for (const [label, extra] of [['lexical', { semanticSearch: false }], ['hybrid', { semanticSearch: true, provider: fakeProvider() }]]) {
    const baselineStore = fakeStore({ entries: varied() });
    const annotatedStore = fakeStore({ entries: varied(), projectAnnotations: opinionated });
    const baseline = createSearch({ store: baselineStore, usageTracking: false, ...extra });
    const annotated = createSearch({ store: annotatedStore, usageTracking: false, annotations: true, ...extra });
    for (const args of argSets) {
      const before = await baseline.search(args);
      const after = await annotated.search(args);
      assert.deepEqual(strip(after), before, `${label} ${JSON.stringify(args)}`); // ids, order, exact scores, filters, totalWithinScan, nextOffset, mode, scan, semantic
      if (after.hits.length) {
        assert.equal(after.annotationCoverage.complete, true);
        for (const hit of after.hits) {
          assert.deepEqual(hit.warnings, ['outdated', 'contradictory']);
          assert.equal(hit.related.length, 1);
          assert.equal(hit.relatedTruncated, true);
        }
      }
    }
    // No extra store work: scans and sidecar reads/writes are identical with the overlay on.
    assert.deepEqual(work(annotatedStore), work(baselineStore), label);
  }
  const lexical = await createSearch({ store: fakeStore({ entries: varied() }), semanticSearch: false, usageTracking: false }).search({ query: 'beta gamma' });
  assert.deepEqual(lexical.hits.map(h => [h.id[0], h.score]), [['1', 1], ['3', 0.5], ['2', 0.5]]); // sanity: the fixture ranks distinctly (ties break on createdAt)
});

// ---- Integrated: plugin + real store (WP-1 surface). Imported lazily; see the header note. ----

async function fixture(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'opencode-journal-annotations-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  const dataDir = join(root, 'data');
  const build = (extra = {}) => plugin({ directory: root, worktree: root }, { dataDir, semanticSearch: false, ...options, ...extra });
  return { root, dataDir, build, plugin: await build() };
}
const call = async (plugin, name, args = {}, agent = 'lead', sessionID = 'test-session') =>
  JSON.parse(await plugin.tool[name].execute(args, { agent, sessionID }));
const projectDir = (dataDir, key) => join(dataDir, 'projects', key);
const usagePath = (dataDir, key) => join(projectDir(dataDir, key), 'usage.jsonl');
const usageLines = async (dataDir, key) => (await readFile(usagePath(dataDir, key), 'utf8')).trim().split('\n').map(l => JSON.parse(l));
const annotate = (plugin, args, agent = 'lead', sessionID = 'test-session') => call(plugin, 'journal_annotate', args, agent, sessionID);
const marker = (id, name, extra = {}) => ({ kind: 'marker', op: 'add', source: { id }, marker: name, ...extra });
const link = (source, target, type, extra = {}) => ({ kind: 'link', op: 'add', source: { id: source }, target: { id: target }, type, ...extra });
// Raw bytes of every Markdown record in both layers: annotations must never change one of them.
const snapshotRecords = async (dataDir, key) => Object.fromEntries((await Promise.all(['entries', 'knowledge'].map(async layer =>
  Promise.all((await readdir(join(projectDir(dataDir, key), layer)).catch(() => [])).filter(n => n.endsWith('.md'))
    .map(async n => [`${layer}/${n}`, (await readFile(join(projectDir(dataDir, key), layer, n))).toString('hex')]))))).flat());

test('journal_annotate records a marker for any agent with host attribution; record bytes unchanged; confirmation, read and status shapes', async t => {
  const { dataDir, plugin } = await fixture(t, { annotations: true });
  const write = await call(plugin, 'journal_write', { title: 'decision', body: 'the limit is the concurrency count', tags: ['decision'] });
  const before = await readFile(write.path);
  const result = await annotate(plugin, marker(write.id, 'outdated'), 'researcher'); // a non-writer agent: no role gate
  assert.deepEqual(Object.keys(result).sort(), ['annotationCoverage', 'ok', 'recorded', 'source', 'states']); // no target for a marker
  assert.equal(result.ok, true);
  assert.equal(result.recorded, true);
  const source = { projectKey: write.projectKey, layer: 'entries', id: write.id };
  assert.deepEqual(result.source, source);
  assert.deepEqual(result.states, [{ ...source, warnings: ['outdated'], related: [], relatedTruncated: false }]);
  assert.equal(result.annotationCoverage.scope, 'store');
  assert.deepEqual(Object.keys(result.annotationCoverage).sort(), ['complete', 'listingFailed', 'listingTruncated', 'projectLimitReached', 'projects', 'scope']);
  const lines = await usageLines(dataDir, write.projectKey);
  assert.equal(lines.length, 1); // exactly one event, in the source's own project log
  const [line] = lines;
  assert.deepEqual([line.t, line.op, line.source, line.marker, line.sid, line.agent], ['marker', 'add', source, 'outdated', 'test-session', 'researcher']);
  assert.deepEqual(Object.keys(line).sort(), ['agent', 'marker', 'op', 'sid', 'source', 't', 'ts']);
  assert.equal(new Date(line.ts).toISOString(), line.ts);
  assert.deepEqual(await readFile(write.path), before); // the record is never rewritten
  const status = await call(plugin, 'journal_status');
  assert.equal(status.annotations, true);
  assert.equal(status.annotationEvents, 1);
  assert.equal(status.annotationCoverage.scope, 'project');
  const read = await call(plugin, 'journal_read', { id: write.id });
  assert.deepEqual([read.warnings, read.related, read.relatedTruncated], [['outdated'], [], false]);
  assert.equal(read.annotationCoverage.scope, 'store');
});

test('journal_annotate rejects invalid declarations at runtime (direct execute, no Zod) without recording', async t => {
  const { dataDir, plugin } = await fixture(t, { annotations: true });
  const write = await call(plugin, 'journal_write', { title: 'x', body: 'y' });
  const id = write.id, other = 'b'.repeat(64);
  const base = marker(id, 'outdated');
  const related = link(id, other, 'related');
  const cases = [
    [{ ...base, sid: 'spoof' }, 'INVALID_ANNOTATION'], [{ ...base, agent: 'spoof' }, 'INVALID_ANNOTATION'], [{ ...base, ts: '2026-01-01T00:00:00.000Z' }, 'INVALID_ANNOTATION'],
    [{ ...base, kind: 'flag' }, 'INVALID_ANNOTATION'], [{ ...base, op: 'toggle' }, 'INVALID_ANNOTATION'],
    [{ ...base, marker: 'stale' }, 'INVALID_ANNOTATION'],
    [{ ...base, target: { id: other } }, 'INVALID_ANNOTATION'], [{ ...base, type: 'related' }, 'INVALID_ANNOTATION'], [{ ...base, note: 'n' }, 'INVALID_ANNOTATION'],
    [{ kind: 'marker', op: 'add', source: { id } }, 'INVALID_ANNOTATION'],
    [{ kind: 'link', op: 'add', source: { id }, target: { id: other } }, 'INVALID_ANNOTATION'],
    [{ kind: 'link', op: 'add', source: { id }, type: 'related' }, 'INVALID_ANNOTATION'],
    [{ ...related, marker: 'outdated' }, 'INVALID_ANNOTATION'],
    [{ ...related, op: 'remove', note: 'n' }, 'INVALID_ANNOTATION'],
    [{ ...link(id, other, 'duplicate') }, 'INVALID_ANNOTATION'],
    [{ ...link(id, id, 'related') }, 'INVALID_ANNOTATION'], // an exact full-identity self-link
    [{ ...base, source: { id: 'not-hex' } }, 'INVALID_ID'],
    [{ ...base, source: { id, projectKey: 'not-hex' } }, 'INVALID_PROJECT'],
    [{ ...base, source: { id, layer: 'wiki' } }, 'INVALID_LAYER'],
    [{ ...related, note: '   ' }, 'INVALID_NOTE'],
    [{ ...related, note: 'n'.repeat(257) }, 'INVALID_NOTE'],
    [{ ...base, source: 'not-an-object' }, 'INVALID_ANNOTATION'],
    [{ ...base, source: { id, extra: 1 } }, 'INVALID_ANNOTATION'],
    [{ ...related, target: { id: other, extra: 1 } }, 'INVALID_ANNOTATION'],
    [{ kind: 'marker', op: 'add', marker: 'outdated' }, 'INVALID_ANNOTATION'],
    [undefined, 'INVALID_ANNOTATION'],
  ];
  for (const [args, code] of cases) {
    const result = await annotate(plugin, args);
    assert.deepEqual(result, { ok: false, code }, JSON.stringify(args) ?? 'undefined');
    assert.equal('recorded' in result, false);
  }
  // Spoofed authority: `override` and `overrideCapability` are not arguments (no schema entry), so a direct
  // execute passing either — even as undefined, whatever the value, on an add or a remove — is refused before
  // any append. A writer context and a non-writer context alike: the role comes from the host agent only, and a
  // supplied field never upgrades a call nor silently downgrades a spoofed one to an ordinary remove.
  const remove = { ...base, op: 'remove' }, edgeRemove = { ...related, op: 'remove' };
  const spoofs = [
    { ...base, override: true }, { ...base, override: undefined }, { ...base, override: false }, { ...base, override: 'true' }, { ...base, override: null },
    { ...remove, override: true }, { ...remove, override: undefined },
    { ...edgeRemove, override: true },
    { ...base, overrideCapability: true }, { ...base, overrideCapability: undefined }, { ...base, overrideCapability: 'annotation override' },
    { ...base, overrideCapability: Symbol('annotation override') }, // a same-description symbol is not the host instance's symbol
    { ...remove, overrideCapability: Symbol('annotation override') }, { ...remove, overrideCapability: undefined },
    { ...edgeRemove, overrideCapability: Symbol.for('annotation override') },
  ];
  for (const agent of ['lead', 'researcher']) { // lead: a default writer; researcher: a non-writer
    for (const args of spoofs) {
      const label = `${agent} ${Object.keys(args).map(k => `${k}<${typeof args[k]}>`).join(',')}`;
      const result = await annotate(plugin, args, agent);
      assert.deepEqual(result, { ok: false, code: 'INVALID_ANNOTATION' }, label);
      assert.equal('recorded' in result, false);
    }
  }
  assert.equal(await readFile(usagePath(dataDir, write.projectKey), 'utf8').catch(e => e.code), 'ENOENT'); // nothing was appended
});

test('journal_annotate fails safely for missing or corrupt endpoints — for add and remove alike — without recording', async t => {
  const { dataDir, plugin } = await fixture(t, { annotations: true });
  const a = await call(plugin, 'journal_write', { title: 'a', body: 'a' });
  const b = await call(plugin, 'journal_write', { title: 'b', body: 'b' });
  const missing = 'f'.repeat(64);
  const cases = [
    [marker(missing, 'outdated'), 'ANNOTATION_SOURCE_UNRESOLVABLE'],
    [{ ...marker(missing, 'outdated'), op: 'remove' }, 'ANNOTATION_SOURCE_UNRESOLVABLE'],
    [link(a.id, missing, 'related'), 'ANNOTATION_TARGET_UNRESOLVABLE'],
    [{ ...link(a.id, missing, 'related'), op: 'remove' }, 'ANNOTATION_TARGET_UNRESOLVABLE'],
    [link(missing, a.id, 'contradicts'), 'ANNOTATION_SOURCE_UNRESOLVABLE'],
    [marker(a.id, 'outdated', { source: { id: a.id, projectKey: missing } }), 'ANNOTATION_SOURCE_UNRESOLVABLE'], // another project's home
    [marker(a.id, 'outdated', { source: { id: a.id, layer: 'knowledge' } }), 'ANNOTATION_SOURCE_UNRESOLVABLE'], // wrong namespace
    [link(a.id, a.id, 'related', { target: { id: a.id, layer: 'knowledge' } }), 'ANNOTATION_TARGET_UNRESOLVABLE'],
  ];
  for (const [args, code] of cases) {
    const result = await annotate(plugin, args);
    assert.deepEqual(result, { ok: false, code }, JSON.stringify(args));
    assert.equal('recorded' in result, false);
  }
  assert.equal(await readFile(usagePath(dataDir, a.projectKey), 'utf8').catch(e => e.code), 'ENOENT');
  await writeFile(b.path, 'corrupt');
  assert.deepEqual(await annotate(plugin, link(a.id, b.id, 'contradicts')), { ok: false, code: 'ANNOTATION_TARGET_UNRESOLVABLE' });
  assert.deepEqual(await annotate(plugin, { ...link(a.id, b.id, 'contradicts'), op: 'remove' }), { ok: false, code: 'ANNOTATION_TARGET_UNRESOLVABLE' });
  await writeFile(a.path, 'corrupt');
  assert.deepEqual(await annotate(plugin, marker(a.id, 'outdated')), { ok: false, code: 'ANNOTATION_SOURCE_UNRESOLVABLE' });
  assert.deepEqual(await annotate(plugin, { ...marker(a.id, 'outdated'), op: 'remove' }), { ok: false, code: 'ANNOTATION_SOURCE_UNRESOLVABLE' });
  assert.equal(await readFile(usagePath(dataDir, a.projectKey), 'utf8').catch(e => e.code), 'ENOENT'); // no declaration was ever appended
});

test('journal_annotate surfaces an unexpected failure as JOURNAL_OPERATION_FAILED and records nothing', async t => {
  const { dataDir, plugin } = await fixture(t, { annotations: true });
  const write = await call(plugin, 'journal_write', { title: 'x', body: 'y' });
  const hostile = { get sessionID() { throw Error('UNEXPECTED_FAILURE'); }, agent: 'lead' };
  assert.deepEqual(JSON.parse(await plugin.tool.journal_annotate.execute(marker(write.id, 'outdated'), hostile)), { ok: false, code: 'JOURNAL_OPERATION_FAILED' });
  // The same for a VALID remove, whose route is selected from the host agent name: the host's role read
  // treats a throwing getter as no writer role and the call still reaches the store, whose attribution
  // step then fails as the unexpected failure it is — it grants nothing and is never reclassified.
  // (An invalid declaration keeps its own exact code; that precedence is the next test.)
  assert.deepEqual(JSON.parse(await plugin.tool.journal_annotate.execute({ ...marker(write.id, 'outdated'), op: 'remove' }, { sessionID: 's', get agent() { throw Error('UNEXPECTED_FAILURE'); } })), { ok: false, code: 'JOURNAL_OPERATION_FAILED' });
  assert.equal(await readFile(usagePath(dataDir, write.projectKey), 'utf8').catch(e => e.code), 'ENOENT');
});

test('journal_annotate keeps declaration errors ahead of the role read: a throwing host agent getter never masks the exact code, and the log is byte-identical', async t => {
  const { dataDir, plugin } = await fixture(t, { annotations: true });
  const write = await call(plugin, 'journal_write', { title: 'x', body: 'y' });
  // Seed the log with one real event, so "nothing appended" is a byte-for-byte comparison rather than mere absence.
  assert.equal((await annotate(plugin, marker(write.id, 'outdated'))).recorded, true);
  const log = usagePath(dataDir, write.projectKey);
  const bytes = await readFile(log);
  assert.equal(bytes.toString('utf8').trim().split('\n').length, 1);
  // A fresh hostile context per call: its agent getter throws on every read. It counts the reads of the
  // real getter, so the precedence and the preserved failure are observed rather than assumed.
  const hostile = () => {
    const state = { reads: 0 };
    return { context: { sessionID: 's', get agent() { state.reads++; throw Error('UNEXPECTED_FAILURE'); } }, reads: () => state.reads };
  };
  const run = async (args, code, reads) => {
    const label = Object.keys(args).map(k => `${k}<${typeof args[k]}>`).join(',');
    const { context, reads: count } = hostile();
    assert.deepEqual(JSON.parse(await plugin.tool.journal_annotate.execute(args, context)), { ok: false, code }, label); // exactly the code, nothing else
    assert.ok((await readFile(log)).equals(bytes), label); // no append: the log bytes are unchanged
    // Reads of the real getter: a refused declaration is reached only by the host's guarded role read
    // (removes; never an add) — the store never got to attribution. A valid remove is not reread either:
    // its failed read is preserved and replayed to the store's attribution read. A valid add has no host
    // read, so the store's own attribution read is the one that throws.
    assert.equal(count(), reads, label);
  };
  const remove = { ...marker(write.id, 'outdated'), op: 'remove' };
  // (a) A malformed endpoint id: the store's exact code, reached before any attribution is read.
  await run({ ...remove, source: { id: 'not-hex' } }, 'INVALID_ID', 1);
  // (b) An enumerable `override:true` spoof is the frozen INVALID_ANNOTATION — exactly as with a readable agent.
  await run({ ...remove, override: true }, 'INVALID_ANNOTATION', 1);
  // (c) Any `overrideCapability` value alike: a boolean, an explicit undefined, a symbol.
  await run({ ...remove, overrideCapability: true }, 'INVALID_ANNOTATION', 1);
  await run({ ...remove, overrideCapability: undefined }, 'INVALID_ANNOTATION', 1);
  await run({ ...remove, overrideCapability: Symbol('annotation override') }, 'INVALID_ANNOTATION', 1);
  // Other declaration errors keep the same precedence: a note on a remove and a bad project key are refused
  // after the host's one role read; a non-remove op never triggers that read at all.
  await run({ ...remove, op: 'toggle' }, 'INVALID_ANNOTATION', 0);
  await run({ ...link(write.id, 'b'.repeat(64), 'related'), op: 'remove', note: 'n' }, 'INVALID_ANNOTATION', 1);
  await run({ ...remove, source: { id: write.id, projectKey: 'not-hex' } }, 'INVALID_PROJECT', 1);
  // Adds never read the role at all (not even the guarded read): the same precedence.
  await run(marker(write.id, 'outdated', { source: { id: 'not-hex' } }), 'INVALID_ID', 0);
  await run({ ...marker(write.id, 'outdated'), override: true }, 'INVALID_ANNOTATION', 0);
  // (d) A valid remove (and a valid add) with the same hostile context: the declaration passes, then the
  // store's attribution step fails as the unexpected failure it is — still no append, and no override
  // granted by the host's catch. The remove's one read was the role read; its failure was replayed, not reread.
  await run(remove, 'JOURNAL_OPERATION_FAILED', 1);
  await run(marker(write.id, 'controversial'), 'JOURNAL_OPERATION_FAILED', 1);
  // The seeded event is still the only one: nothing above ever reached the append.
  assert.equal((await usageLines(dataDir, write.projectKey)).length, 1);
});

test('journal_annotate preserves a failed role read across declaration validation: a one-shot throwing agent getter never ends in an append, and invalid declarations keep their exact codes', async t => {
  const { dataDir, plugin } = await fixture(t, { annotations: true });
  const a = await call(plugin, 'journal_write', { title: 'A', body: 'claim one' });
  const b = await call(plugin, 'journal_write', { title: 'B', body: 'claim two' });
  // Seed the log with one real event, so "nothing appended" is a byte-for-byte comparison and a directory comparison.
  assert.equal((await annotate(plugin, marker(a.id, 'outdated'))).recorded, true);
  const home = projectDir(dataDir, a.projectKey);
  const log = usagePath(dataDir, a.projectKey);
  const bytes = await readFile(log);
  const listing = async () => (await readdir(home)).sort();
  const before = await listing();
  assert.equal(before.includes('usage.jsonl'), true);
  assert.equal(before.some(name => name.startsWith('usage.lock')), false); // the seed's own lock was released
  // One-shot failure: the FIRST read of the host agent throws; every later read returns the writer name `lead`.
  // That first read is the role read. No later, successful read of the real getter may ever lead to an append.
  const oneShot = () => {
    const reads = [];
    const context = { sessionID: 's', get agent() { reads.push(reads.length === 0 ? 'threw' : 'lead'); if (reads.length === 1) throw Error('UNEXPECTED_FAILURE'); return 'lead'; } };
    return { context, reads };
  };
  const run = async (args, code, label) => {
    const { context, reads } = oneShot();
    assert.deepEqual(JSON.parse(await plugin.tool.journal_annotate.execute(args, context)), { ok: false, code }, label); // never ok:true / recorded:true
    assert.ok((await readFile(log)).equals(bytes), `${label}: log byte-identical`);
    assert.deepEqual(await listing(), before, `${label}: no usage.lock, nothing new`); // no lock taken, no file touched
    assert.deepEqual(reads, ['threw'], label); // the real getter was read exactly once — the role read — and that read failed
  };
  // (a) A valid marker remove: the failed role read is preserved across validation, so the store's attribution step
  // fails and nothing is appended — although a second read of the real getter would have returned `lead`.
  await run({ ...marker(a.id, 'outdated'), op: 'remove' }, 'JOURNAL_OPERATION_FAILED', 'valid marker remove');
  // (b) The same for a valid link remove.
  await run({ ...link(a.id, b.id, 'related'), op: 'remove' }, 'JOURNAL_OPERATION_FAILED', 'valid link remove');
  // (c) An invalid declaration keeps its exact validation code (nothing is masked by the preserved failure).
  await run({ ...marker(a.id, 'outdated', { source: { id: 'not-hex' } }), op: 'remove' }, 'INVALID_ID', 'malformed source id');
  // (d) An enumerable spoof field keeps the frozen code.
  await run({ ...marker(a.id, 'outdated'), op: 'remove', override: true }, 'INVALID_ANNOTATION', 'override spoof');
  // An add never reads the role: the store's own attribution read is the first read, which throws.
  await run(marker(a.id, 'controversial'), 'JOURNAL_OPERATION_FAILED', 'valid add');
  // Still only the seed: nothing above reached the append.
  assert.equal((await usageLines(dataDir, a.projectKey)).length, 1);
  // Control: the same fixture does append for a context whose agent is readable from the start — a writer's
  // override remove, attributed to lead — so the absences above are the preserved failure, not a dead fixture.
  const control = await annotate(plugin, { ...marker(a.id, 'outdated'), op: 'remove' }, 'lead', 'control');
  assert.equal(control.override, true);
  const lines = await usageLines(dataDir, a.projectKey);
  assert.equal(lines.length, 2);
  assert.deepEqual([lines[1].op, lines[1].agent, lines[1].sid, lines[1].override], ['remove', 'lead', 'control', true]);
});

test('links project onto both endpoints with direction and a trimmed note; an ordinary (non-writer) removal withdraws only the calling session/agent opinion', async t => {
  const { dataDir, plugin } = await fixture(t, { annotations: true });
  const a = await call(plugin, 'journal_write', { title: 'A', body: 'claim one' });
  const b = await call(plugin, 'journal_write', { title: 'B', body: 'claim two' });
  const key = a.projectKey;
  // Every annotation actor is a non-writer: a default writer's remove is a key-wide override instead (next tests).
  const result = await annotate(plugin, link(a.id, b.id, 'contradicts', { note: '  B contradicts A  ' }), 'researcher');
  assert.equal(result.ok, true);
  assert.deepEqual(result.target, { projectKey: key, layer: 'entries', id: b.id });
  const outgoing = { projectKey: key, layer: 'entries', id: b.id, type: 'contradicts', direction: 'outgoing', note: 'B contradicts A' };
  const incoming = { ...outgoing, id: a.id, direction: 'incoming' };
  assert.deepEqual(result.states, [ // subject order: source first, then target
    { projectKey: key, layer: 'entries', id: a.id, warnings: ['contradictory'], related: [outgoing], relatedTruncated: false }, // projected from the observed edge
    { projectKey: key, layer: 'entries', id: b.id, warnings: ['contradictory'], related: [incoming], relatedTruncated: false },
  ]);
  const [line] = await usageLines(dataDir, key); // one event, in the source's log only
  assert.deepEqual([line.t, line.op, line.source.id, line.target.id, line.type, line.note, line.sid, line.agent], ['link', 'add', a.id, b.id, 'contradicts', 'B contradicts A', 'test-session', 'researcher']);
  const readB = await call(plugin, 'journal_read', { id: b.id });
  assert.deepEqual([readB.warnings, readB.related], [['contradictory'], [incoming]]);
  const found = await call(plugin, 'journal_search', { query: 'claim' });
  assert.deepEqual(found.hits.find(h => h.id === a.id).related, [outgoing]);
  assert.deepEqual(found.hits.find(h => h.id === b.id).related, [incoming]);
  // The declaring session/agent withdraws it: both endpoints see the edge and its projected warning gone.
  const removed = await annotate(plugin, { ...link(a.id, b.id, 'contradicts'), op: 'remove' }, 'researcher');
  assert.equal(removed.ok, true);
  assert.equal('override' in removed, false); // an ordinary remove carries no indicator
  assert.deepEqual(removed.states.map(s => [s.warnings, s.related]), [[[], []], [[], []]]);
  // Another session's remove never withdraws someone else's opinion.
  assert.equal((await annotate(plugin, link(a.id, b.id, 'related'), 'researcher', 'session-a')).ok, true);
  const foreign = await annotate(plugin, { ...link(a.id, b.id, 'related'), op: 'remove' }, 'researcher', 'session-b');
  assert.equal(foreign.ok, true);
  assert.equal('override' in foreign, false);
  assert.equal((await call(plugin, 'journal_read', { id: a.id })).related.length, 1);
  assert.equal((await annotate(plugin, { ...link(a.id, b.id, 'related'), op: 'remove' }, 'researcher', 'session-a')).ok, true); // the owner
  assert.deepEqual((await call(plugin, 'journal_read', { id: a.id })).related, []);
  assert.equal((await usageLines(dataDir, key)).some(l => 'override' in l), false); // no writer was involved: no override line
});

test('journal_annotate description states the writer override exactly, drops the actor-only wording, and the schema gains no argument', async t => {
  const { plugin } = await fixture(t, { annotations: true });
  const { description, args } = plugin.tool.journal_annotate;
  const SENTENCE = 'Any agent may add. For op=remove, an agent in writerAgents withdraws all prior opinions for that exact marker or directed edge (the result reports override:true); other agents withdraw only their own session/agent opinion. A later add can declare it again. Do not pass override as an argument.';
  assert.equal(description.split(SENTENCE).length - 1, 1); // verbatim, exactly once
  assert.equal(description.includes("withdraws only the calling session/agent's own declaration"), false); // the actor-only sentence is gone
  assert.equal(description.includes('Any agent may annotate'), false); // not duplicated beside "Any agent may add"
  // Vocabulary, endpoint defaults, host attribution, coverage and retrieval-neutral guidance are retained.
  for (const kept of [
    'kind=marker flags source with marker (outdated, contradictory, controversial)',
    'kind=link declares a directed edge source→target of type (contradicts, supersedes, related, same-task)',
    'Each endpoint defaults independently to the current project and the entries layer.',
    'The host agent and session id are recorded as the owner.',
    'Annotations never change search results, ranking or supersession',
    'coverage reports what retained log data was replayed, not a complete graph',
  ]) assert.ok(description.includes(kept), kept);
  // No override argument anywhere in the schema: authority is never a tool input.
  assert.deepEqual(Object.keys(args).sort(), ['kind', 'marker', 'note', 'op', 'source', 'target', 'type']);
  assert.equal(Object.keys(args).some(k => /override/i.test(k)), false);
});

// ---- Privileged retraction: an explicit remove by a host-configured writer clears every prior opinion for
// exactly that marker or directed edge and reports `override:true`; every other remove stays actor-only. ----

const ADD_KEYS = ['annotationCoverage', 'ok', 'recorded', 'source', 'states'];
// Sorted response keys of a writer's remove (the indicator present); `target` is link-only, as before.
const OVERRIDE_KEYS = [...ADD_KEYS, 'override'].sort();
const LINK_OVERRIDE_KEYS = [...ADD_KEYS, 'override', 'target'].sort();

test('privileged retraction with the default writerAgents: a writer\'s remove clears every opinion for that exact key and reports override:true; non-writers stay actor-only; any agent may redeclare', async t => {
  const { dataDir, plugin } = await fixture(t, { annotations: true });
  const a = await call(plugin, 'journal_write', { title: 'A', body: 'claim one' });
  const b = await call(plugin, 'journal_write', { title: 'B', body: 'claim two' });
  const key = a.projectKey;
  const before = await snapshotRecords(dataDir, key);
  const subject = { projectKey: key, layer: 'entries', id: a.id };
  const quiet = { ...subject, warnings: [], related: [], relatedTruncated: false };
  const flagged = { ...subject, warnings: ['outdated'], related: [], relatedTruncated: false };
  // Three sessions, three agents — one of them a writer — declare the same marker. Adds never carry the indicator.
  for (const [agent, sid] of [['researcher', 's-1'], ['auditor', 's-2'], ['lead', 's-3']]) {
    const added = await annotate(plugin, marker(a.id, 'outdated'), agent, sid);
    assert.deepEqual(Object.keys(added).sort(), ADD_KEYS, agent);
    assert.equal(added.ok, true);
  }
  assert.deepEqual((await call(plugin, 'journal_read', { id: a.id })).warnings, ['outdated']);
  // A non-writer's remove withdraws only its own session/agent opinion: the marker stays, and no indicator appears.
  const ordinary = await annotate(plugin, { ...marker(a.id, 'outdated'), op: 'remove' }, 'researcher', 's-1');
  assert.deepEqual(Object.keys(ordinary).sort(), ADD_KEYS);
  assert.equal(ordinary.ok, true);
  assert.equal(ordinary.recorded, true);
  assert.deepEqual(ordinary.states, [flagged]);
  // The writer's remove — a fresh session with no opinion of its own — clears every remaining opinion for that exact key.
  const override = await annotate(plugin, { ...marker(a.id, 'outdated'), op: 'remove' }, 'lead', 's-writer');
  assert.deepEqual(Object.keys(override).sort(), OVERRIDE_KEYS); // the indicator is present exactly here
  assert.equal(override.ok, true);
  assert.equal(override.recorded, true);
  assert.equal(override.override, true);
  assert.deepEqual(override.source, subject);
  assert.deepEqual(override.states, [quiet]);
  // On disk: five events in the source's home; the override line alone carries the field, with the real host attribution.
  const lines = await usageLines(dataDir, key);
  assert.equal(lines.length, 5);
  assert.deepEqual(lines.map(l => [l.op, l.agent, l.sid, 'override' in l]), [
    ['add', 'researcher', 's-1', false], ['add', 'auditor', 's-2', false], ['add', 'lead', 's-3', false],
    ['remove', 'researcher', 's-1', false], ['remove', 'lead', 's-writer', true],
  ]);
  const [last] = lines.slice(-1);
  assert.deepEqual([last.t, last.op, last.source, last.marker, last.override], ['marker', 'remove', subject, 'outdated', true]);
  assert.deepEqual(Object.keys(last).sort(), ['agent', 'marker', 'op', 'override', 'sid', 'source', 't', 'ts']);
  assert.equal(new Date(last.ts).toISOString(), last.ts);
  // Nothing visible until redeclared, and read, search and status never gain an override field.
  const read = await call(plugin, 'journal_read', { id: a.id });
  assert.deepEqual(Object.keys(read).sort(), ['annotationCoverage', 'entry', 'layer', 'ok', 'related', 'relatedTruncated', 'warnings']);
  assert.deepEqual([read.warnings, read.related, read.relatedTruncated], [[], [], false]);
  const found = await call(plugin, 'journal_search', { query: 'claim' });
  assert.equal(found.hits.length, 2);
  for (const hit of found.hits) assert.deepEqual([hit.warnings, hit.related, hit.relatedTruncated], [[], [], false]);
  const status = await call(plugin, 'journal_status');
  assert.deepEqual([status.annotations, status.annotationEvents, status.annotationCoverage.scope, status.annotationCoverage.complete], [true, 5, 'project', true]); // the override line replays as valid
  assert.equal('override' in status, false);
  // A later add — by an actor the override cleared — is live again on read and search.
  const again = await annotate(plugin, marker(a.id, 'outdated'), 'researcher', 's-1');
  assert.deepEqual(Object.keys(again).sort(), ADD_KEYS);
  assert.deepEqual((await call(plugin, 'journal_read', { id: a.id })).warnings, ['outdated']);
  assert.deepEqual((await call(plugin, 'journal_search', { query: 'claim' })).hits.find(h => h.id === a.id).warnings, ['outdated']);
  // The link key is independent: a writer's edge remove clears other sessions' edge opinions and the edge-derived
  // warning, but never the explicit marker on the same record (exact key, not the record).
  assert.equal((await annotate(plugin, link(a.id, b.id, 'contradicts', { note: 'B conflicts with A' }), 'auditor', 's-2')).ok, true);
  assert.equal((await annotate(plugin, link(a.id, b.id, 'contradicts'), 'researcher', 's-9')).ok, true);
  assert.deepEqual((await call(plugin, 'journal_read', { id: b.id })).warnings, ['contradictory']);
  const edge = await annotate(plugin, { ...link(a.id, b.id, 'contradicts'), op: 'remove' }, 'lead', 's-writer');
  assert.deepEqual(Object.keys(edge).sort(), LINK_OVERRIDE_KEYS); // target is link-only, as before
  assert.equal(edge.override, true);
  assert.deepEqual(edge.target, { projectKey: key, layer: 'entries', id: b.id });
  assert.deepEqual(edge.states.map(s => [s.warnings, s.related]), [[['outdated'], []], [[], []]]); // the marker survives; the edge and its derived warning are gone
  assert.deepEqual((await call(plugin, 'journal_read', { id: b.id })).warnings, []);
  assert.equal((await usageLines(dataDir, key)).filter(l => l.override === true).length, 2); // exactly the two writer removes
  assert.deepEqual(await snapshotRecords(dataDir, key), before); // every Markdown record is byte-identical
});

test('privileged retraction follows writerAgents exactly: only the listed custom writer overrides (an excluded lead and non-writers are actor-only), a later non-writer add is visible, and writerAgents:[] disables overrides, not annotations', async t => {
  // Ordinary write authority for the fixture (lead), then two fresh instances on the same data with other lists.
  const { dataDir, build, plugin } = await fixture(t, { annotations: true });
  const a = await call(plugin, 'journal_write', { title: 'A', body: 'claim one' });
  const b = await call(plugin, 'journal_write', { title: 'B', body: 'claim two' });
  const key = a.projectKey;
  const before = await snapshotRecords(dataDir, key);
  const custom = await build({ writerAgents: ['loop-orchestrator'] });
  const subject = { projectKey: key, layer: 'entries', id: a.id };
  const quiet = { ...subject, warnings: [], related: [], relatedTruncated: false };
  const marked = { ...subject, warnings: ['controversial'], related: [], relatedTruncated: false };
  let events = 0;
  const record = async (instance, args, agent, sid) => { events++; return annotate(instance, args, agent, sid); };
  await record(custom, marker(a.id, 'outdated'), 'researcher', 'r-1');
  await record(custom, marker(a.id, 'outdated'), 'lead', 'l-1'); // lead is excluded from this list
  // An excluded lead and a non-writer remove only their own opinion; a remove with no opinion of its own is a
  // no-op. Neither is an override.
  const excluded = await record(custom, { ...marker(a.id, 'outdated'), op: 'remove' }, 'lead', 'l-1');
  assert.equal('override' in excluded, false);
  assert.deepEqual(excluded.states, [{ ...subject, warnings: ['outdated'], related: [], relatedTruncated: false }]); // researcher's opinion survives
  const noop = await record(custom, { ...marker(a.id, 'outdated'), op: 'remove' }, 'auditor', 'x-1');
  assert.equal('override' in noop, false);
  assert.equal(noop.recorded, true); // appended, visible state unchanged
  assert.deepEqual(noop.states, [{ ...subject, warnings: ['outdated'], related: [], relatedTruncated: false }]);
  // The exact listed writer clears the other sessions' opinions for that key.
  const override = await record(custom, { ...marker(a.id, 'outdated'), op: 'remove' }, 'loop-orchestrator', 'orch-1');
  assert.deepEqual(Object.keys(override).sort(), OVERRIDE_KEYS);
  assert.equal(override.override, true);
  assert.deepEqual(override.states, [quiet]);
  // A writer's remove is always key-wide — even with nothing active it appends and reports the indicator.
  const repeated = await record(custom, { ...marker(a.id, 'outdated'), op: 'remove' }, 'loop-orchestrator', 'orch-2');
  assert.equal(repeated.override, true);
  assert.deepEqual(repeated.states, [quiet]);
  // ... and it holds for a directed edge: other sessions' link opinions vanish from both endpoints.
  await record(custom, link(a.id, b.id, 'related', { note: 'B relates to A' }), 'researcher', 'r-2');
  const edge = await record(custom, { ...link(a.id, b.id, 'related'), op: 'remove' }, 'loop-orchestrator', 'orch-1');
  assert.deepEqual(Object.keys(edge).sort(), LINK_OVERRIDE_KEYS);
  assert.equal(edge.override, true);
  assert.deepEqual(edge.states.map(s => [s.warnings, s.related]), [[[], []], [[], []]]);
  // On disk: exactly the three writer removes carry the field, each with the real host agent and session.
  let lines = await usageLines(dataDir, key);
  assert.equal(lines.length, events);
  assert.deepEqual(lines.map(l => [l.t, l.op, l.agent, l.sid, l.override === true]), [
    ['marker', 'add', 'researcher', 'r-1', false], ['marker', 'add', 'lead', 'l-1', false],
    ['marker', 'remove', 'lead', 'l-1', false], ['marker', 'remove', 'auditor', 'x-1', false],
    ['marker', 'remove', 'loop-orchestrator', 'orch-1', true], ['marker', 'remove', 'loop-orchestrator', 'orch-2', true],
    ['link', 'add', 'researcher', 'r-2', false], ['link', 'remove', 'loop-orchestrator', 'orch-1', true],
  ]);
  assert.equal(lines.some(l => 'override' in l && l.override !== true), false); // the field is only ever literal true
  // Endpoint and declaration guards hold for privileged removes too: the same strict codes, nothing appended.
  const missing = 'f'.repeat(64);
  assert.deepEqual(await annotate(custom, { ...marker(missing, 'outdated'), op: 'remove' }, 'loop-orchestrator', 'orch-1'), { ok: false, code: 'ANNOTATION_SOURCE_UNRESOLVABLE' });
  assert.deepEqual(await annotate(custom, { ...link(a.id, missing, 'related'), op: 'remove' }, 'loop-orchestrator', 'orch-1'), { ok: false, code: 'ANNOTATION_TARGET_UNRESOLVABLE' });
  assert.deepEqual(await annotate(custom, { ...link(a.id, b.id, 'related'), op: 'remove', note: 'n' }, 'loop-orchestrator', 'orch-1'), { ok: false, code: 'INVALID_ANNOTATION' }); // a remove carries no note
  assert.deepEqual(await annotate(custom, { ...marker(a.id, 'outdated', { source: { id: a.id, layer: 'knowledge' } }), op: 'remove' }, 'loop-orchestrator', 'orch-1'), { ok: false, code: 'ANNOTATION_SOURCE_UNRESOLVABLE' }); // wrong namespace
  assert.equal((await usageLines(dataDir, key)).length, events);
  // A later non-writer add is visible on read and search.
  const again = await record(custom, marker(a.id, 'controversial'), 'researcher', 'r-3');
  assert.equal('override' in again, false);
  assert.deepEqual((await call(custom, 'journal_read', { id: a.id })).warnings, ['controversial']);
  const hit = (await call(custom, 'journal_search', { query: 'claim' })).hits.find(h => h.id === a.id);
  assert.deepEqual(hit.warnings, ['controversial']);
  assert.equal('override' in hit, false);
  const status = await call(custom, 'journal_status');
  assert.deepEqual([status.annotations, status.annotationEvents, status.annotationCoverage.scope, status.annotationCoverage.complete], [true, events, 'project', true]);
  // The journal_write gate is unchanged: lead cannot write under the custom list, yet could annotate all along.
  assert.deepEqual(await call(custom, 'journal_write', { title: 'x', body: 'y' }), { ok: false, code: 'JOURNAL_WRITE_ROLE_DENIED' });
  // An empty list on the same data, fresh instance: annotations stay on, nobody is a writer, and even the formerly
  // listed writer makes an ordinary, actor-only remove.
  const none = await build({ writerAgents: [] });
  assert.equal('journal_annotate' in none.tool, true);
  assert.deepEqual(await call(none, 'journal_write', { title: 'x', body: 'y' }, 'loop-orchestrator'), { ok: false, code: 'JOURNAL_WRITE_ROLE_DENIED' });
  await record(none, marker(a.id, 'controversial'), 'auditor', 'x-2'); // annotations still work
  for (const [agent, sid] of [['loop-orchestrator', 'orch-1'], ['lead', 'l-9'], ['build', 'b-9']]) { // the former writer and both default names
    const former = await record(none, { ...marker(a.id, 'controversial'), op: 'remove' }, agent, sid);
    assert.equal('override' in former, false, agent);
    assert.deepEqual(former.states, [marked], agent); // neither opinion is withdrawn
  }
  const owner = await record(none, { ...marker(a.id, 'controversial'), op: 'remove' }, 'researcher', 'r-3'); // its own opinion only
  assert.equal('override' in owner, false);
  assert.deepEqual(owner.states, [marked]);
  assert.deepEqual((await record(none, { ...marker(a.id, 'controversial'), op: 'remove' }, 'auditor', 'x-2')).states, [quiet]);
  assert.deepEqual((await call(none, 'journal_read', { id: a.id })).warnings, []);
  // Exactly the three overrides ever appended: all from the listed custom writer, none from the empty-list instance.
  // (Search hits share this log, so only declaration lines are counted.)
  lines = await usageLines(dataDir, key);
  const declared = lines.filter(l => l.t === 'marker' || l.t === 'link');
  assert.equal(declared.length, events);
  assert.equal(declared.filter(l => l.override === true).length, 3);
  assert.ok(declared.filter(l => l.override === true).every(l => l.agent === 'loop-orchestrator'));
  assert.deepEqual(await snapshotRecords(dataDir, key), before); // every Markdown record is byte-identical
});

test('journal_read overlay: enabled shows observations with coverage; not-found and disabled show none; layers are isolated by full identity', async t => {
  const { build, plugin } = await fixture(t, { annotations: true });
  const write = await call(plugin, 'journal_write', { title: 'x', body: 'y' });
  const read = await call(plugin, 'journal_read', { id: write.id });
  assert.deepEqual(Object.keys(read).sort(), ['annotationCoverage', 'entry', 'layer', 'ok', 'related', 'relatedTruncated', 'warnings']);
  assert.deepEqual([read.warnings, read.related, read.relatedTruncated], [[], [], false]);
  assert.equal(read.annotationCoverage.scope, 'store');
  assert.deepEqual(await call(plugin, 'journal_read', { id: 'f'.repeat(64) }), { ok: false, code: 'JOURNAL_NOT_FOUND' }); // missing read: unchanged, no overlay keys
  const off = await build({ annotations: false });
  assert.deepEqual(Object.keys(await call(off, 'journal_read', { id: write.id })).sort(), ['entry', 'layer', 'ok']);
  // The knowledge layer reads with its own endpoint; the same id in another namespace is unaffected.
  const k = await call(plugin, 'journal_distill', { title: 'K', body: 'd', sources: [write.id] });
  const knowledge = await call(plugin, 'journal_read', { id: k.id, layer: 'knowledge' });
  assert.equal(knowledge.layer, 'knowledge');
  assert.deepEqual([knowledge.warnings, knowledge.related, knowledge.relatedTruncated], [[], [], false]);
  const marked = await annotate(plugin, marker(k.id, 'controversial', { source: { id: k.id, layer: 'knowledge' } }));
  assert.deepEqual(marked.source, { projectKey: write.projectKey, layer: 'knowledge', id: k.id });
  assert.deepEqual((await call(plugin, 'journal_read', { id: k.id, layer: 'knowledge' })).warnings, ['controversial']);
  assert.deepEqual((await call(plugin, 'journal_read', { id: write.id })).warnings, []);
});

test('NOTE bytes are constant across real declarations, an annotated read and an annotated search (annotations:true)', async t => {
  const { plugin } = await fixture(t, { annotations: true });
  const hook = plugin['experimental.chat.system.transform'];
  const occurrences = text => text.split(ANNOTATION_SENTENCE).length - 1;
  const before = { system: [] };
  await hook({}, before);
  assert.equal(before.system.length, 1);
  const bytes = Buffer.from(before.system[0]);
  assert.equal(occurrences(before.system[0]), 1); // the exact sentence, exactly once
  // Real work that changes the journal, the retained declarations and what read and search display.
  const a = await call(plugin, 'journal_write', { title: 'A', body: 'claim one' });
  const b = await call(plugin, 'journal_write', { title: 'B', body: 'claim two' });
  assert.equal((await annotate(plugin, marker(a.id, 'outdated'))).recorded, true);
  assert.equal((await annotate(plugin, link(a.id, b.id, 'contradicts', { note: 'B conflicts with A' }))).recorded, true);
  const read = await call(plugin, 'journal_read', { id: a.id });
  assert.deepEqual(read.warnings, ['outdated', 'contradictory']); // the read really displays annotations now
  assert.equal(read.related[0].note, 'B conflicts with A');
  const found = await call(plugin, 'journal_search', { query: 'claim' });
  assert.equal(found.hits.length, 2);
  assert.ok(found.hits.every(h => h.warnings.length >= 1 && h.related.length === 1)); // and so does every returned hit
  assert.equal(found.annotationCoverage.scope, 'store');
  // The NOTE is composed from the configuration only: byte-identical after all of that work.
  const after = { system: [] };
  await hook({}, after);
  assert.equal(after.system.length, 1);
  assert.ok(Buffer.from(after.system[0]).equals(bytes));
  assert.equal(occurrences(after.system[0]), 1);
  await hook({}, after); // deduplication still holds on the same system array
  assert.equal(after.system.length, 1);
  assert.ok(Buffer.from(after.system[0]).equals(bytes));
});

test('ranking purity with annotations enabled: lexical pages are identical after stripping overlays; tags match stored tags only; record bytes unchanged', async t => {
  const { dataDir, build } = await fixture(t, { annotations: false, usageTracking: false });
  const baseline = await build();
  const annotated = await build({ annotations: true });
  const write = (plugin, title, body, tags) => call(plugin, 'journal_write', { title, body, tags });
  const e1 = await write(baseline, 'beta and gamma', 'beta and gamma together', ['t1']);
  const e2 = await write(baseline, 'beta only', 'beta alone', ['t2']);
  const e3 = await write(baseline, 'gamma only', 'gamma alone', ['t2', 't3']);
  const e4 = await write(baseline, 'neither', 'nothing relevant', ['outdated']); // a stored tag sharing a warning's name
  const k1 = await call(baseline, 'journal_distill', { title: 'K1', body: 'beta knowledge', sources: [e1.id] });
  const k2 = await call(baseline, 'journal_distill', { title: 'K2', body: 'beta knowledge', sources: [e2.id], supersedes: [k1.id] }); // frontmatter supersession
  const k3 = await call(baseline, 'journal_distill', { title: 'K3', body: 'gamma knowledge', sources: [e3.id] });
  const k4 = await call(baseline, 'journal_distill', { title: 'K4', body: 'gamma knowledge', sources: [e4.id] });
  const key = e1.projectKey;
  const before = await snapshotRecords(dataDir, key);
  // Declare a neighborhood across markers, link types, layers and the declared supersedes edge.
  const declarations = [
    marker(e1.id, 'outdated'), marker(e1.id, 'controversial'), marker(e4.id, 'outdated'),
    link(e1.id, e2.id, 'contradicts'), link(e3.id, e1.id, 'supersedes'), link(e2.id, e4.id, 'same-task'), link(e4.id, e3.id, 'related'),
    link(k4.id, k3.id, 'supersedes', { source: { id: k4.id, layer: 'knowledge' }, target: { id: k3.id, layer: 'knowledge' } }), // declared-only supersession
    link(e1.id, k1.id, 'related', { target: { id: k1.id, layer: 'knowledge' } }), // cross-layer
  ];
  for (const args of declarations) assert.equal((await annotate(annotated, args)).ok, true, JSON.stringify(args));
  assert.deepEqual(await snapshotRecords(dataDir, key), before); // every Markdown record is byte-identical
  const marked = await call(annotated, 'journal_read', { id: e1.id });
  // Fixed enum order: two explicit markers plus `contradictory` projected from the observed contradicts edge (unioned, deduplicated).
  assert.deepEqual(marked.warnings, ['outdated', 'contradictory', 'controversial']);
  // Pages: identical once only the overlay fields are stripped.
  const sets = [
    { query: 'beta' }, { query: 'gamma' }, { query: 'beta gamma', limit: 1 }, { query: 'beta gamma', limit: 1, offset: 1 }, {}, { tags: ['t2'] }, { tags: ['outdated'] },
    { query: 'beta', layer: 'knowledge' }, { query: 'gamma', layer: 'knowledge' }, { query: 'gamma', layer: 'knowledge', includeSuperseded: true }, { scope: 'all' },
  ];
  let overlaid = 0;
  for (const args of sets) {
    const b = await call(baseline, 'journal_search', args);
    const a = await call(annotated, 'journal_search', args);
    assert.equal(b.ok, true, JSON.stringify(args));
    assert.deepEqual(strip(a), b, JSON.stringify(args)); // ordered ids, exact scores, filters, totalWithinScan, nextOffset, mode, scan, semantic, supersessionComplete
    if (a.hits.length) {
      overlaid += a.hits.length;
      assert.equal(a.annotationCoverage.scope, 'store', JSON.stringify(args));
      for (const hit of a.hits) for (const k of OVERLAY_KEYS) assert.ok(k in hit, `${k} ${JSON.stringify(args)}`);
    }
  }
  assert.ok(overlaid > 0);
  // `tags` still matches stored tags only: a declared "outdated" warning is not a tag.
  const tagged = await call(annotated, 'journal_search', { tags: ['outdated'] });
  assert.deepEqual(tagged.hits.map(h => h.id), [e4.id]); // not e1, which only carries the declared warning
  // A declared supersedes link filters nothing; frontmatter supersession still does.
  const beta = await call(annotated, 'journal_search', { query: 'beta', layer: 'knowledge' });
  assert.deepEqual(beta.hits.map(h => [h.id, h.activeStatus]), [[k2.id, 'active']]); // k1 excluded by k2's frontmatter
  assert.equal(beta.supersessionComplete, true);
  const gamma = await call(annotated, 'journal_search', { query: 'gamma', layer: 'knowledge' });
  assert.deepEqual(gamma.hits.map(h => [h.id, h.activeStatus]).sort(), [[k3.id, 'active'], [k4.id, 'active']].sort()); // k4 supersedes k3 by declaration only
  const k3Read = await call(annotated, 'journal_read', { id: k3.id, layer: 'knowledge' });
  assert.equal('activeStatus' in k3Read.entry, false);
  assert.deepEqual(k3Read.related, [{ projectKey: key, layer: 'knowledge', id: k4.id, type: 'supersedes', direction: 'incoming' }]);
  for (const hit of await call(annotated, 'journal_search', { query: 'beta' }).then(r => r.hits)) assert.equal('activeStatus' in hit, false); // never on entries
});

test('ranking purity with annotations enabled: fake-provider hybrid pages are identical after stripping overlays', async t => {
  const { createStore } = await storeModule();
  const root = await mkdtemp(join(tmpdir(), 'opencode-journal-annotations-hybrid-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  const store = await createStore({ dataDir: root, directory: root, projectId: 'hybrid-purity' });
  const context = { agent: 'lead', sessionID: 'session-h' };
  const saved = [];
  for (const [title, body, tags] of [['beta and gamma', 'beta and gamma together', ['t1']], ['beta only', 'beta alone', ['t2']], ['gamma only', 'gamma alone', ['t2', 't3']], ['neither', 'nothing relevant', ['t1']]]) {
    saved.push((await store.write({ title, body, tags }, context)).entry);
  }
  const [e1, e2, e3] = saved;
  assert.equal((await store.annotate({ kind: 'marker', op: 'add', source: { id: e1.id }, marker: 'outdated' }, context)).recorded, true);
  assert.equal((await store.annotate({ kind: 'link', op: 'add', source: { id: e1.id }, target: { id: e2.id }, type: 'contradicts' }, context)).recorded, true);
  assert.equal((await store.annotate({ kind: 'link', op: 'add', source: { id: e3.id }, target: { id: e1.id }, type: 'supersedes' }, context)).recorded, true);
  const baseline = createSearch({ store, usageTracking: false, provider: fakeProvider() });
  const annotated = createSearch({ store, usageTracking: false, annotations: true, provider: fakeProvider() });
  for (const args of [{ query: 'beta gamma' }, { query: 'beta gamma', limit: 1 }, { query: 'beta gamma', limit: 2, offset: 1 }, { query: 'beta' }, { tags: ['t2'] }, {}]) {
    const b = await baseline.search(args);
    const a = await annotated.search(args);
    assert.deepEqual(strip(a), b, JSON.stringify(args)); // identical order, exact scores, totals, pagination, mode, scan and semantic flags
    assert.equal(a.mode, b.mode, JSON.stringify(args));
    if (args.query !== undefined) assert.equal(a.mode, 'hybrid', JSON.stringify(args)); // every query really went through the fake provider
    const flagged = a.hits.find(h => h.id === e1.id); // e1 only when it is on this page
    if (flagged) assert.deepEqual(flagged.warnings, ['outdated', 'contradictory']);
  }
  assert.equal(baseline.status().degraded, false);
  assert.equal(annotated.status().degraded, false);
  assert.equal(annotated.status().hitRecordingFailures, null); // usageTracking=false keeps the constant disabled counter
});

test('empty page with annotations enabled: vacuous coverage equal to the real store result for no subjects, fresh per response, with no listing, replay, lock or log/catalog read', async t => {
  const { createStore } = await storeModule();
  const fs = (await import('node:fs/promises')).default;
  const { syncBuiltinESMExports } = await import('node:module');
  const root = await mkdtemp(join(tmpdir(), 'opencode-journal-annotations-empty-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  const store = await createStore({ dataDir: root, directory: root, projectId: 'empty-page' });
  const context = { agent: 'lead', sessionID: 'session-e' };
  const saved = (await store.write({ title: 'alpha', body: 'alpha body' }, context)).entry;
  // A declaration is retained in the log, so a replay would see it: "no replay" must be proven, not assumed.
  assert.equal((await store.annotate({ kind: 'marker', op: 'add', source: { id: saved.id }, marker: 'outdated' }, context)).recorded, true);
  const projectsDir = join(root, 'projects'), projectHome = join(projectsDir, store.projectKey), entriesDir = join(projectHome, 'entries');
  assert.deepEqual((await fs.readdir(projectHome)).filter(name => name !== 'usage.lock.lock').sort(), ['entries', 'usage.jsonl']);
  // Spies: every fs list/read/open call with its path, every lock acquisition, and the projection itself.
  const touched = [];
  const mocks = ['readdir', 'readFile', 'open', 'opendir'].map(name => {
    const original = fs[name];
    return t.mock.method(fs, name, (...args) => { touched.push([name, String(args[0])]); return original(...args); });
  });
  syncBuiltinESMExports(); // the store's named fs imports now follow the mocks
  t.after(() => { for (const mock of mocks) mock.mock.restore(); syncBuiltinESMExports(); });
  let locks = 0;
  const originalLock = lockfile.lock;
  t.mock.method(lockfile, 'lock', (...args) => { locks++; return originalLock(...args); });
  const originalProject = store.projectAnnotations;
  const projections = t.mock.method(store, 'projectAnnotations', (...args) => originalProject(...args));
  const search = createSearch({ store, semanticSearch: false, usageTracking: false, annotations: true });
  const isLogOrLock = path => /[\\/]usage(\.\d+)?\.jsonl$/.test(path) || /[\\/]usage\.lock/.test(path);
  for (const args of [{ query: 'nothing-matches' }, { query: 'alpha', offset: 2000 }, { tags: ['no-such-tag'] }]) {
    touched.length = 0;
    const empty = await search.search(args);
    const label = JSON.stringify(args);
    assert.deepEqual(empty.hits, [], label);
    assert.deepEqual(Object.keys(empty), ['mode', 'degraded', 'hits', 'totalWithinScan', 'nextOffset', 'scan', 'semantic', 'annotationCoverage'], label);
    assert.deepEqual(Object.keys(empty.annotationCoverage), COVERAGE_KEYS, label);
    assert.deepEqual(empty.annotationCoverage, VACUOUS_COVERAGE, label);
    assert.equal(projections.mock.callCount(), 0, label); // no projection call
    assert.equal(locks, 0, label); // no lock
    assert.deepEqual(touched.filter(([, path]) => isLogOrLock(path)), [], label); // no usage*.jsonl or lock file read/open
    assert.deepEqual(touched.filter(([name, path]) => (name === 'opendir' || name === 'readdir') && (path === projectsDir || path === projectHome)), [], label); // no catalog or project listing
    assert.ok(touched.length > 0, label); // the spies are live: the scan itself did read the record catalog ...
    assert.ok(touched.every(([, path]) => path.startsWith(entriesDir)), label); // ... and nothing outside the entries scan was touched
  }
  // Spies proven live: the same instrumentation observes a nonempty page's real replay work.
  touched.length = 0;
  const hit = await search.search({ query: 'alpha' });
  assert.equal(hit.hits.length, 1);
  assert.deepEqual(hit.hits[0].warnings, ['outdated']);
  assert.equal(projections.mock.callCount(), 1);
  assert.ok(locks > 0);
  assert.ok(touched.some(([, path]) => isLogOrLock(path)));
  assert.ok(touched.some(([name, path]) => name === 'opendir' && path === projectsDir));
  // Equal to what the real store defines for no subjects (same keys and values) ...
  const first = await search.search({ query: 'nothing-matches' });
  const second = await search.search({ query: 'nothing-matches' });
  assert.deepEqual(first.annotationCoverage, (await originalProject([])).annotationCoverage);
  assert.deepEqual(Object.keys((await originalProject([])).annotationCoverage), COVERAGE_KEYS);
  // ... and a fresh object per response: no shared identity, and a mutation never leaks into the next response.
  assert.notEqual(first.annotationCoverage, second.annotationCoverage);
  assert.notEqual(first.annotationCoverage.projects, second.annotationCoverage.projects);
  first.annotationCoverage.projects.push('mutated');
  first.annotationCoverage.complete = false;
  assert.deepEqual(second.annotationCoverage, VACUOUS_COVERAGE);
  assert.deepEqual((await search.search({ query: 'nothing-matches' })).annotationCoverage, VACUOUS_COVERAGE);
  assert.equal(projections.mock.callCount(), 1); // still only the one nonempty page ever projected
});

test('layer isolation with annotations enabled: cross-layer relations never leak hits across layers and hide under knowledgeLayer=false', async t => {
  const { build, plugin } = await fixture(t, { annotations: true, usageTracking: false });
  const raw = await call(plugin, 'journal_write', { title: 'raw alpha', body: 'raw alpha fact' });
  const k = await call(plugin, 'journal_distill', { title: 'K', body: 'distilled alpha', sources: [raw.id] });
  assert.equal((await annotate(plugin, link(raw.id, k.id, 'same-task', { target: { id: k.id, layer: 'knowledge' } }))).ok, true);
  const entries = await call(plugin, 'journal_search', { query: 'alpha' });
  assert.deepEqual(entries.hits.map(h => [h.id, h.layer]), [[raw.id, 'entries']]); // the knowledge neighbor is a relation, never a hit
  assert.equal('activeStatus' in entries.hits[0], false);
  assert.equal('supersessionComplete' in entries, false);
  assert.deepEqual(entries.hits[0].related, [{ projectKey: raw.projectKey, layer: 'knowledge', id: k.id, type: 'same-task', direction: 'outgoing' }]);
  const knowledge = await call(plugin, 'journal_search', { query: 'alpha', layer: 'knowledge' });
  assert.deepEqual(knowledge.hits.map(h => [h.id, h.layer]), [[k.id, 'knowledge']]);
  assert.equal(knowledge.hits[0].activeStatus, 'active');
  assert.deepEqual(knowledge.hits[0].related, [{ projectKey: raw.projectKey, layer: 'entries', id: raw.id, type: 'same-task', direction: 'incoming' }]);
  // With the knowledge layer disabled, the knowledge neighbor identity disappears from the entries surface.
  const off = await build({ annotations: true, knowledgeLayer: false });
  const scoped = await call(off, 'journal_read', { id: raw.id });
  assert.deepEqual([scoped.warnings, scoped.related], [[], []]);
  const scopedHit = (await call(off, 'journal_search', { query: 'alpha' })).hits[0];
  assert.equal(scopedHit.related.some(r => r.layer === 'knowledge' || r.id === k.id), false);
  assert.equal('activeStatus' in scopedHit, false);
});

test('an explicit knowledgeLayer:undefined behaves exactly like knowledgeLayer:false for annotation status, projection and the registry', async t => {
  const { build } = await fixture(t, { annotations: true });
  // Documented default (switch omitted): knowledge stays on and every declaration below is visible.
  const on = await build({});
  assert.equal('journal_distill' in on.tool, true);
  const raw = await call(on, 'journal_write', { title: 'raw', body: 'raw fact' });
  const k = await call(on, 'journal_distill', { title: 'K', body: 'distilled fact', sources: [raw.id] });
  assert.equal((await annotate(on, marker(raw.id, 'outdated'))).recorded, true); // entries only
  assert.equal((await annotate(on, link(raw.id, k.id, 'same-task', { target: { id: k.id, layer: 'knowledge' } }))).recorded, true); // involves a knowledge endpoint
  assert.equal((await annotate(on, marker(k.id, 'controversial', { source: { id: k.id, layer: 'knowledge' } }))).recorded, true); // knowledge endpoint
  const defaults = await call(on, 'journal_status');
  assert.equal(defaults.knowledgeWithinScan, 1);
  assert.equal(defaults.annotationEvents, 3);
  assert.deepEqual((await call(on, 'journal_read', { id: raw.id })).related.map(r => [r.layer, r.id, r.type]), [['knowledge', k.id, 'same-task']]);
  // What a knowledge-off plugin shows, regardless of how the switch was turned off. The store APIs
  // destructure `{ knowledgeLayer = true }`, so an explicit `undefined` must never reach them as-is.
  const probe = async extra => {
    const p = await build(extra);
    const status = await call(p, 'journal_status');
    const read = await call(p, 'journal_read', { id: raw.id });
    const hit = (await call(p, 'journal_search', { query: 'fact' })).hits.find(h => h.id === raw.id);
    return {
      tools: Object.keys(p.tool).sort(),
      endpointKeys: Object.keys(p.tool.journal_annotate.args.source.shape).sort(),
      knowledgeWithinScan: status.knowledgeWithinScan, annotations: status.annotations, annotationEvents: status.annotationEvents,
      warnings: read.warnings, related: read.related, hitWarnings: hit.warnings, hitRelated: hit.related,
    };
  };
  const explicitUndefined = await probe({ knowledgeLayer: undefined });
  const explicitFalse = await probe({ knowledgeLayer: false });
  assert.deepEqual(explicitUndefined, explicitFalse); // `undefined` reaches every store API as the boolean false
  assert.deepEqual(explicitUndefined.tools, ['journal_annotate', 'journal_rate', 'journal_read', 'journal_search', 'journal_stats', 'journal_status', 'journal_write']);
  assert.deepEqual(explicitUndefined.endpointKeys, ['id', 'projectKey']);
  assert.equal(explicitUndefined.knowledgeWithinScan, null);
  assert.equal(explicitUndefined.annotations, true);
  assert.equal(explicitUndefined.annotationEvents, 1); // only the entries marker: both knowledge-involving events are suppressed
  assert.deepEqual(explicitUndefined.warnings, ['outdated']);
  assert.deepEqual(explicitUndefined.related, []);
  assert.deepEqual(explicitUndefined.hitWarnings, ['outdated']);
  assert.deepEqual(explicitUndefined.hitRelated, []);
  // A layer argument is refused the same way for both spellings of "off".
  for (const extra of [{ knowledgeLayer: undefined }, { knowledgeLayer: false }]) {
    const p = await build(extra);
    assert.deepEqual(await call(p, 'journal_read', { id: raw.id, layer: 'entries' }), { ok: false, code: 'INVALID_LAYER_OPTION' });
    assert.deepEqual(await annotate(p, marker(raw.id, 'outdated', { source: { id: raw.id, layer: 'entries' } })), { ok: false, code: 'INVALID_LAYER_OPTION' });
  }
});

test('journal_status: annotation status is independent of usageTracking and knowledgeLayer; disabled never lists or replays', async t => {
  let locks = 0;
  const original = lockfile.lock;
  t.mock.method(lockfile, 'lock', (...args) => { locks++; return original(...args); }); // every usage/annotation replay takes the shared lock
  const { dataDir, build } = await fixture(t, { usageTracking: false }); // annotations default off
  const off = await build();
  const write = await call(off, 'journal_write', { title: 'x', body: 'y alpha' });
  const { projectKey } = write;
  await mkdir(projectDir(dataDir, projectKey), { recursive: true });
  const endpoint = { projectKey, layer: 'entries', id: write.id };
  await writeFile(usagePath(dataDir, projectKey), JSON.stringify({ t: 'marker', op: 'add', source: endpoint, marker: 'outdated', sid: 's1', agent: 'lead', ts: '2026-10-17T00:00:00.000Z' }) + '\n');
  const disabled = await call(off, 'journal_status');
  assert.deepEqual({ annotations: disabled.annotations, annotationEvents: disabled.annotationEvents, annotationCoverage: disabled.annotationCoverage }, { annotations: false, annotationEvents: null, annotationCoverage: null });
  assert.equal((await call(off, 'journal_read', { id: write.id })).ok, true);
  assert.equal((await call(off, 'journal_search', { query: 'alpha' })).hits.length, 1);
  assert.equal(locks, 0); // status, read and search replayed nothing while disabled
  // Enabled with usage tracking off: the usage-disabled early return does not skip annotation status.
  const on = await build({ annotations: true });
  const enabled = await call(on, 'journal_status');
  assert.deepEqual({ usageTracking: enabled.usageTracking, usageEvents: enabled.usageEvents, usageCoverage: enabled.usageCoverage }, { usageTracking: false, usageEvents: null, usageCoverage: null });
  assert.equal(enabled.annotations, true);
  assert.equal(enabled.annotationEvents, 1);
  assert.equal(enabled.annotationCoverage.scope, 'project');
  const afterStatus = locks;
  assert.ok(afterStatus > 0); // the enabled status replayed under the shared lock
  assert.deepEqual((await call(on, 'journal_read', { id: write.id })).warnings, ['outdated']);
  assert.ok(locks > afterStatus);
  assert.deepEqual((await call(on, 'journal_search', { query: 'alpha' })).hits[0].warnings, ['outdated']);
  // knowledgeLayer=false keeps annotation status on and suppresses events involving a knowledge endpoint.
  const k = await call(on, 'journal_distill', { title: 'K', body: 'd', sources: [write.id] });
  assert.equal((await annotate(on, link(write.id, k.id, 'same-task', { target: { id: k.id, layer: 'knowledge' } }))).ok, true);
  const noKnowledge = await build({ annotations: true, knowledgeLayer: false });
  const scoped = await call(noKnowledge, 'journal_status');
  assert.equal(scoped.annotations, true);
  assert.equal(scoped.annotationEvents, 1); // only the entries marker; the cross-layer link is invisible
  assert.deepEqual((await call(noKnowledge, 'journal_read', { id: write.id })).related, []);
});

// Subprocess import sentinel. The child's module resolver hard-stops the process the moment
// anything tries to import @huggingface/transformers — before the package is resolved, fetched or
// evaluated — so a regression can never start a model download and only then fail an assertion.
const SENTINEL_MESSAGE = 'MODEL_SENTINEL_TRIPPED';
const SENTINEL_LOADER = String.raw`import { registerHooks } from 'node:module';
const MESSAGE = 'MODEL_SENTINEL_TRIPPED: attempted to import @huggingface/transformers';
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (String(specifier).includes('@huggingface/transformers')) {
      process.stderr.write(MESSAGE + '\n');
      process.exit(97); // hard stop inside the resolver: never resolved, fetched or evaluated
    }
    return nextResolve(specifier, context);
  },
});
`;
const SENTINEL_CHILD = String.raw`import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
// A deliberate attempt (self-proof run only): the sentinel must stop it before anything else happens.
if (process.env.JOURNAL_SENTINEL_PROBE) await import('@huggingface/transformers');
const { pluginUrl, root, dataDir } = JSON.parse(process.env.JOURNAL_SENTINEL_ARGS);
const { default: Plugin } = await import(pluginUrl);
// Semantic mode stays enabled: nothing below may need the model.
const plugin = await Plugin({ directory: root, worktree: root }, { dataDir, semanticSearch: true, annotations: true });
const call = (name, args = {}) => plugin.tool[name].execute(args, { agent: 'lead', sessionID: 'sentinel-session' }).then(JSON.parse);
const startup = await readdir(root);
const write = await call('journal_write', { title: 'x', body: 'y alpha' });
const other = await call('journal_write', { title: 'z', body: 'z alpha' });
const marked = await call('journal_annotate', { kind: 'marker', op: 'add', source: { id: write.id }, marker: 'outdated' });
const linked = await call('journal_annotate', { kind: 'link', op: 'add', source: { id: write.id }, target: { id: other.id }, type: 'related', note: 'sentinel note' });
const read = await call('journal_read', { id: write.id });
const status = await call('journal_status');
const listed = await call('journal_search', {}); // metadata mode: no query, so no embedding work
// The privileged path is a write too: a default writer's remove must never need the model either.
const overridden = await call('journal_annotate', { kind: 'marker', op: 'remove', source: { id: write.id }, marker: 'outdated' });
const afterRemove = await call('journal_read', { id: write.id });
const projectItems = (await readdir(join(dataDir, 'projects', write.projectKey))).filter(name => name !== 'usage.lock.lock').sort();
process.stdout.write(JSON.stringify({
  startup, marked: marked.ok, linked: linked.ok, warnings: read.warnings, related: read.related.map(r => r.type),
  semanticSearch: status.semanticSearch, degraded: status.degraded, lastMode: status.lastMode, annotationEvents: status.annotationEvents,
  mode: listed.mode, writeId: write.id, hitWarnings: Object.fromEntries(listed.hits.map(h => [h.id, h.warnings])), projectItems,
  overridden: overridden.override, warningsAfter: afterRemove.warnings, relatedAfter: afterRemove.related.map(r => r.type),
}));
`;

test('no model load: a subprocess sentinel hard-stops any transformers import; initialization, status, read, metadata search and annotation writes never trip it or write sidecars', async t => {
  if (typeof nodeModule.registerHooks !== 'function') { t.skip('module.registerHooks is unavailable on this Node version: the import sentinel cannot be installed'); return; }
  const root = await mkdtemp(join(tmpdir(), 'opencode-journal-sentinel-'));
  const scratch = await mkdtemp(join(tmpdir(), 'opencode-journal-sentinel-src-'));
  t.after(() => Promise.all([rm(root, { force: true, recursive: true }), rm(scratch, { force: true, recursive: true })]));
  await writeFile(join(scratch, 'loader.mjs'), SENTINEL_LOADER);
  await writeFile(join(scratch, 'child.mjs'), SENTINEL_CHILD);
  const spawn = extra => spawnSync(process.execPath, ['--import', pathToFileURL(join(scratch, 'loader.mjs')).href, join(scratch, 'child.mjs')], {
    encoding: 'utf8', timeout: 120_000,
    env: { ...process.env, JOURNAL_SENTINEL_ARGS: JSON.stringify({ pluginUrl: new URL('../src/index.mjs', import.meta.url).href, root, dataDir: join(root, 'data') }), ...extra },
  });
  const evidence = child => `exit=${child.status} signal=${child.signal} error=${child.error ?? 'none'}\n--- stderr ---\n${child.stderr}\n--- stdout ---\n${child.stdout}`;
  // Self-proof first: one deliberate import attempt is stopped inside the resolver, exits non-zero with a clear
  // message, and lets nothing else run — so a clean run below genuinely means no attempt ever happened.
  const probe = spawn({ JOURNAL_SENTINEL_PROBE: '1' });
  assert.equal(probe.error, undefined, evidence(probe));
  assert.equal(probe.status, 97, evidence(probe));
  assert.ok(probe.stderr.includes(SENTINEL_MESSAGE), evidence(probe));
  assert.equal(probe.stdout, '');
  // The real run: the plugin with semantic mode enabled, doing everything that must never need the model.
  const child = spawn({});
  assert.equal(child.error, undefined, evidence(child));
  assert.equal(child.status, 0, evidence(child)); // a 97 exit or the sentinel message means an import was attempted
  assert.ok(!child.stderr.includes(SENTINEL_MESSAGE), evidence(child));
  const result = JSON.parse(child.stdout);
  assert.deepEqual(result.startup, []); // no startup writes
  assert.equal(result.marked, true);
  assert.equal(result.linked, true);
  assert.deepEqual([result.warnings, result.related], [['outdated'], ['related']]);
  assert.equal(result.semanticSearch, true);
  assert.equal(result.degraded, false);
  assert.equal(result.lastMode, null);
  assert.equal(result.annotationEvents, 2);
  assert.equal(result.mode, 'metadata');
  assert.deepEqual(result.hitWarnings[result.writeId], ['outdated']);
  assert.deepEqual(result.projectItems, ['entries', 'usage.jsonl']); // no index/ or knowledge-index/ sidecar was written
  // The privileged remove went through the same import-free path: confirmed with the indicator and nothing left visible.
  assert.equal(result.overridden, true);
  assert.deepEqual([result.warningsAfter, result.relatedAfter], [[], ['related']]);
});

test('store vocabulary exports are the frozen contract and feed the tool schemas', async t => {
  const store = await storeModule();
  assert.deepEqual(store.ANNOTATION_WARNINGS, ['outdated', 'contradictory', 'controversial']);
  assert.deepEqual(store.ANNOTATION_LINK_TYPES, ['contradicts', 'supersedes', 'related', 'same-task']);
  assert.ok(Object.isFrozen(store.ANNOTATION_WARNINGS) && Object.isFrozen(store.ANNOTATION_LINK_TYPES));
  const instance = await store.createStore({ dataDir: join(tmpdir(), 'opencode-journal-vocab-probe'), directory: tmpdir(), projectId: 'vocab' }); // no startup writes
  for (const name of ['annotate', 'projectAnnotations', 'annotationStatus']) assert.equal(typeof instance[name], 'function', name);
  const { plugin } = await fixture(t, { annotations: true });
  const { args } = plugin.tool.journal_annotate;
  assert.deepEqual(args.marker.unwrap().options, store.ANNOTATION_WARNINGS); // optional wrapper: the enum is its inner type
  assert.deepEqual(args.type.unwrap().options, store.ANNOTATION_LINK_TYPES);
});
