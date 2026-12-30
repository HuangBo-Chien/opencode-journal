import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, mkdir, readFile, writeFile, appendFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import * as nodeModule from 'node:module';
import lockfile from 'proper-lockfile';
import { createSearch, projectRatingOverlay, ANNOTATION_SNAPSHOT_FAILED } from '../src/search.mjs';

// Annotation presentation and acceptance tests (plan steps 5–7). The plugin and the annotation
// vocabulary are WP-1's store surface and are imported lazily inside the tests that need them,
// so the "fake store" placement tests stay runnable by name pattern while that work is unmerged:
// a missing export then fails exactly the dependent tests instead of the whole file.
const plugin = (context, options) => import('../src/index.mjs').then(m => m.default(context, options));
const storeModule = () => import('../src/store.mjs');
// The six annotation presentation fields, in contract order: on every state, read and hit when
// annotations are enabled. `warningDetails`, `verified` and `verifiedTruncated` are revision 2.
const ANNOTATION_FIELDS = ['warnings', 'related', 'relatedTruncated', 'warningDetails', 'verified', 'verifiedTruncated'];
// The two rating fields exist only while BOTH annotations and usageTracking are strictly true:
// `rating` (only with a positive-count aggregate) on a read or hit, `ratingCoverage` once per response.
const RATING_FIELDS = ['rating', 'ratingCoverage'];
const OVERLAY_KEYS = ANNOTATION_FIELDS; // the per-hit overlay: exactly the six presentation fields
// Every response-level key of an enabled, rated read after ok, entry and layer, in contract order
// (`rating` slides in before ratingCoverage only when an aggregate was observed).
const RATED_READ_KEYS = [...ANNOTATION_FIELDS, 'annotationCoverage', 'ratingCoverage'];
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
// The legacy rating replay (store.usageSummary) of the fake store: an empty summary whose coverage says a
// successful replay observed nothing. Asserted as literals, never imported from the module under test.
const EMPTY_SUMMARY = { items: [], coverage: { replayed: 0, truncated: false, filesConsidered: 0 } };
const OBSERVED_ROW = { projectKey: PK, status: 'observed', replayed: 0, filesConsidered: 0 }; // what EMPTY_SUMMARY's coverage becomes
const UNAVAILABLE_ROW = { projectKey: PK, status: 'unavailable', replayed: null, filesConsidered: null };
// The explicit-marker provenance row of the default fake state: the single `outdated` holder.
const FAKE_AT = '2026-10-17T12:00:00.000Z';
const FAKE_DETAIL = Object.freeze({ marker: 'outdated', agent: 'lead', at: FAKE_AT, holderCount: 1 });
const FAKE_QUIET = { warningDetails: [], verified: [], verifiedTruncated: false }; // the three revision-2 defaults
// `usageSummary` replaces the legacy rating replay (null removes the method: a store without one).
function fakeStore({ entries, knowledge = [], projectAnnotations, usageSummary } = {}) {
  const calls = [];
  const coverage = { scope: 'store', complete: true, listingTruncated: false, listingFailed: false, projectLimitReached: false, projects: [] };
  const store = {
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
        : { states: subjects.map(s => ({ ...s, warnings: ['outdated'], related: [], relatedTruncated: false, warningDetails: [FAKE_DETAIL], verified: [], verifiedTruncated: false })), annotationCoverage: coverage };
    },
  };
  // Recorded in the same ledger as every other call, so annotation batch → rating replay → hit appends
  // is one observable order.
  if (usageSummary !== null) {
    store.usageSummary = async key => { calls.push(['usageSummary', key]); return usageSummary ? usageSummary(key) : EMPTY_SUMMARY; };
  }
  return store;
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
  states: subjects.map(s => ({ ...s, warnings: ['outdated', 'contradictory'], related: [{ projectKey: PK, layer: s.layer, id: 'f'.repeat(64), type: 'contradicts', direction: 'incoming' }], relatedTruncated: true, warningDetails: [FAKE_DETAIL], verified: [], verifiedTruncated: false })),
  annotationCoverage: { scope: 'store', complete: true, listingTruncated: false, listingFailed: false, projectLimitReached: false, projects: [] },
});
// A provider whose inference fails: every semantic path degrades to the lexical ranking.
const brokenProvider = () => ({ space: 'fake-annotations-v1', async embed() { throw Error('MODEL_DOWN'); } });
const omit = (object, keys) => Object.fromEntries(Object.entries(object).filter(([key]) => !keys.includes(key)));
// Removes exactly the declared overlay fields and nothing else: from each hit the six annotation
// fields plus the optional `rating`, and from the response the two coverage objects. Everything
// that remains — ids, order, exact scores, filters, totals, offsets, scan, supersession, mode and
// semantic `degraded` — must equal the page the overlay-free configuration returns.
const strip = result => omit({ ...result, hits: result.hits.map(hit => omit(hit, [...ANNOTATION_FIELDS, 'rating'])) }, ['annotationCoverage', 'ratingCoverage']);
// The ordered subsequence of overlay and hit-write calls of a fake-store ledger: the observable
// annotation batch → rating replay → hit appends order, with scans and sidecar work removed.
const staged = names => names.filter(name => ['projectAnnotations', 'usageSummary', 'appendUsage'].includes(name));
// The ledger with each scan named by its scope and layer ("scan project knowledge"), every other
// call by its name: the default search's routing is entries, then knowledge.
const routed = calls => calls.map(c => c[0] === 'scan' ? `scan ${c[1]} ${c[2]}` : c[0]);
const hitKeys = ['id', 'projectKey', 'layer', 'title', 'createdAt', 'tags', 'files', 'score', 'snippet']; // the overlay-free hit, in order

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
    assert.deepEqual(hit.warningDetails, [FAKE_DETAIL]); // the explicit marker's observed provenance rides with it
    assert.deepEqual(hit.verified, []);
    assert.equal(hit.verifiedTruncated, false);
    assert.deepEqual(Object.keys(hit), [...hitKeys, ...ANNOTATION_FIELDS]); // the six fields, in contract order, after the hit
    for (const key of RATING_FIELDS) assert.equal(key in hit, false, key); // coverage is never per hit; usage tracking is off, so no rating
  }
  assert.deepEqual(Object.keys(found), ['mode', 'degraded', 'hits', 'totalWithinScan', 'nextOffset', 'scan', 'semantic', 'supersessionComplete', 'annotationCoverage']);
  for (const key of RATING_FIELDS) assert.equal(key in found, false, key); // a closed rating gate shows nothing and replays nothing
  assert.equal(store.calls.some(c => c[0] === 'usageSummary'), false);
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
    for (const key of [...OVERLAY_KEYS, ...RATING_FIELDS]) assert.equal(key in found.hits[0], false, key);
    for (const key of [...RATING_FIELDS, 'annotationCoverage']) assert.equal(key in found, false, key);
    assert.deepEqual(Object.keys(found.hits[0]), hitKeys);
    // The default search scans entries, then knowledge (an empty knowledge layer is still a scan): no projection, no rating replay, no append, no sidecar I/O.
    assert.deepEqual(routed(store.calls), ['scan project entries', 'scan project knowledge']);
  }
  // Annotations on with usage tracking off: the six fields and their coverage are shown, no rating key is,
  // and no usage is replayed for ratings.
  {
    const store = fakeStore({ entries });
    const found = await createSearch({ store, semanticSearch: false, usageTracking: false, annotations: true }).search({ query: 'alpha' });
    assert.deepEqual(Object.keys(found.hits[0]), [...hitKeys, ...ANNOTATION_FIELDS]);
    for (const key of RATING_FIELDS) assert.equal(key in found, false, key);
    assert.deepEqual(routed(store.calls), ['scan project entries', 'scan project knowledge', 'projectAnnotations']);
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
    [fakeStore({ entries }), { query: 'alpha', offset: 2000 }, { usageTracking: true }],
  ];
  for (const [store, args, options] of cases) {
    const label = `${JSON.stringify(args)} ${JSON.stringify(options)}`;
    const found = await createSearch({ store, semanticSearch: false, usageTracking: false, annotations: true, ...options }).search(args);
    assert.deepEqual(found.hits, [], label);
    assert.equal('annotationCoverage' in found, true, label);
    assert.deepEqual(Object.keys(found.annotationCoverage), COVERAGE_KEYS, label);
    assert.deepEqual(found.annotationCoverage, VACUOUS_COVERAGE, label);
    // Only scans — no projection, no append, no sidecar I/O — routed by mode: explicit knowledge and
    // the disabled default are one scan; the enabled default scans entries, then knowledge.
    const expectedScans = args.layer === 'knowledge' ? ['scan project knowledge'] : options.knowledgeLayer === false ? ['scan project entries'] : ['scan project entries', 'scan project knowledge'];
    assert.deepEqual(routed(store.calls), expectedScans, label);
    // The rating coverage of an empty enabled page: present exactly when both gates are on — fresh and
    // empty, built directly with no replay. A closed gate shows no rating key at all.
    if (options.usageTracking === true) {
      assert.deepEqual(Object.keys(found), ['mode', 'degraded', 'hits', 'totalWithinScan', 'nextOffset', 'scan', 'semantic', 'supersessionComplete', 'annotationCoverage', 'ratingCoverage'], label);
      assert.deepEqual(found.ratingCoverage, { projects: [] }, label);
    } else for (const key of RATING_FIELDS) assert.equal(key in found, false, key);
    // Completeness is reported whenever knowledge was scanned — even on an empty page — and never for an entries-only search.
    assert.equal('supersessionComplete' in found, args.layer !== 'entries' && options.knowledgeLayer !== false, label);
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
  // The same for the empty rating coverage of a rated search: a fresh object and a fresh array per response.
  const rated = createSearch({ store: fakeStore({ entries }), semanticSearch: false, usageTracking: true, annotations: true });
  const ratedFirst = await rated.search({ query: 'nothing-matches' });
  const ratedSecond = await rated.search({ query: 'nothing-matches' });
  assert.notEqual(ratedFirst.ratingCoverage, ratedSecond.ratingCoverage);
  assert.notEqual(ratedFirst.ratingCoverage.projects, ratedSecond.ratingCoverage.projects);
  ratedFirst.ratingCoverage.projects.push(OBSERVED_ROW);
  assert.deepEqual(ratedSecond.ratingCoverage, { projects: [] });
  assert.deepEqual((await rated.search({ query: 'nothing-matches' })).ratingCoverage, { projects: [] });
});

test('fake store: the hit-append list and order are unchanged by the overlay; the annotation batch precedes the rating replay, which precedes every append', async () => {
  const run = async (options, gate = {}) => {
    const store = fakeStore({ entries: varied() });
    const found = await createSearch({ store, semanticSearch: false, usageTracking: true, ...options, ...gate }).search({ query: 'beta gamma' }, { agent: 'lead', sessionID: 's' });
    const names = store.calls.map(c => c[0]);
    const firstAppend = names.indexOf('appendUsage'), projection = names.indexOf('projectAnnotations');
    return {
      hits: found.hits, names, ratingCoverage: found.ratingCoverage,
      appends: store.calls.filter(c => c[0] === 'appendUsage').map(([, key, event, context]) => [key, event, context]),
      projectionBeforeAppends: options.annotations ? projection > -1 && projection < firstAppend : projection === -1,
    };
  };
  const baseline = await run({});
  const annotated = await run({ annotations: true }, { ratings: false }); // annotations only: the rating gate forced off
  const rated = await run({ annotations: true }); // both switches on: the gate opens by itself
  const page = ['1', '3', '2'];
  assert.deepEqual(baseline.hits.map(h => h.id[0]), page);
  const expected = baseline.hits.map(h => [PK, { t: 'hit', id: h.id, layer: 'entries', q: true }, { agent: 'lead', sessionID: 's' }]);
  assert.deepEqual(baseline.appends, expected);
  for (const [label, run0] of [['annotated', annotated], ['rated', rated]]) {
    assert.deepEqual(run0.appends, expected, label); // same list, same order, once the overlay is on
    assert.deepEqual(run0.hits.map(h => h.id), baseline.hits.map(h => h.id), label);
    assert.equal(run0.projectionBeforeAppends, true, label);
  }
  assert.equal(baseline.projectionBeforeAppends, true);
  // One ledger, one order: scan … then (annotations) the single batch, (both gates) the single legacy
  // replay of the page's one project, and only then the three hit appends.
  assert.deepEqual(staged(baseline.names), ['appendUsage', 'appendUsage', 'appendUsage']);
  assert.deepEqual(staged(annotated.names), ['projectAnnotations', 'appendUsage', 'appendUsage', 'appendUsage']);
  assert.deepEqual(staged(rated.names), ['projectAnnotations', 'usageSummary', 'appendUsage', 'appendUsage', 'appendUsage']);
  assert.equal(rated.names.filter(n => n === 'usageSummary').length, 1); // one summary per page, not per hit
  assert.deepEqual(rated.ratingCoverage, { projects: [OBSERVED_ROW] }); // the replay saw the log and no vote
  assert.equal(annotated.ratingCoverage, undefined); // the forced-off gate reports nothing
  for (const [label, run0] of [['annotated', annotated], ['rated', rated]]) for (const hit of run0.hits) assert.equal('rating' in hit, false, label); // no aggregate observed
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
    assert.deepEqual([hit.warningDetails, hit.verified, hit.verifiedTruncated], [[], [], false]); // the revision-2 fields fail open to the same fresh defaults
    assert.deepEqual(Object.keys(hit).slice(hitKeys.length), ANNOTATION_FIELDS);
    assert.equal('rating' in hit, false); // no aggregate was observed
  }
  // An annotation failure is not a rating failure: the legacy replay still ran, on its own, after the failed batch.
  assert.deepEqual(staged(store.calls.map(c => c[0])), ['projectAnnotations', 'usageSummary', 'appendUsage', 'appendUsage', 'appendUsage', 'appendUsage']);
  assert.deepEqual(found.ratingCoverage, { projects: [OBSERVED_ROW] });
  assert.deepEqual(Object.keys(found), ['mode', 'degraded', 'hits', 'totalWithinScan', 'nextOffset', 'scan', 'semantic', 'supersessionComplete', 'annotationCoverage', 'ratingCoverage']);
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
  for (const key of RATING_FIELDS) assert.equal(key in seen, false, key); // usage tracking off: no rating coverage
  for (const hit of seen.hits) { // a partial state lacks the revision-2 fields: the shared defaults fill them, in order
    assert.deepEqual([hit.warningDetails, hit.verified, hit.verifiedTruncated], [[], [], false]);
    assert.deepEqual(Object.keys(hit).slice(hitKeys.length), ANNOTATION_FIELDS);
  }
  // A rating failure is not an annotation failure either, and never a lost hit or a counted hit failure: a store
  // without the legacy summary method, and one whose replay throws, each report one unavailable project with
  // null counters. The healthy annotation batch and all three appends still run, in the same order.
  // [store, overlay calls between the annotation batch and the appends]: a store without the method never
  // records a replay call at all; one whose replay throws records the failed attempt.
  for (const [broken, replay] of [[fakeStore({ entries: varied(), usageSummary: null }), []], [fakeStore({ entries: varied(), usageSummary() { throw Error('EIO'); } }), ['usageSummary']]]) {
    const unavailable = createSearch({ store: broken, semanticSearch: false, usageTracking: true, annotations: true, provider: fakeProvider() });
    const found = await unavailable.search({ query: 'beta gamma' }, { agent: 'lead', sessionID: 's' });
    assert.deepEqual(found.hits.map(h => h.id[0]), ['1', '3', '2']);
    assert.equal(found.annotationCoverage.complete, true); // the annotation replay is healthy
    for (const hit of found.hits) {
      assert.deepEqual(hit.warnings, ['outdated']);
      assert.deepEqual(hit.warningDetails, [FAKE_DETAIL]);
      assert.equal('rating' in hit, false); // an unobserved aggregate is omitted, never faked
    }
    assert.deepEqual(found.ratingCoverage, { projects: [UNAVAILABLE_ROW] });
    assert.deepEqual(staged(broken.calls.map(c => c[0])), ['projectAnnotations', ...replay, 'appendUsage', 'appendUsage', 'appendUsage']);
    assert.deepEqual(unavailable.status(), { semanticSearch: false, embeddingSpace: 'fake-annotations-v1', degraded: false, lastMode: 'text-fallback', hitRecordingFailures: 0 });
  }
});

test('fake store: ranking purity — annotated and rated pages equal baseline pages once only the overlay fields are stripped (lexical, hybrid and degraded paths; healthy and throwing replays)', async () => {
  const argSets = [
    { query: 'beta gamma' }, { query: 'beta gamma', limit: 1 }, { query: 'beta gamma', limit: 1, offset: 1 }, { query: 'beta gamma', limit: 2, offset: 2 },
    { query: 'beta' }, {}, { tags: ['t2'] }, { tags: [], files: ['src/b.js'] }, { after: '2026-02-10T00:00:00.000Z' }, { scope: 'all' },
    { query: 'beta gamma', after: '2026-02-01T00:00:00.000Z', before: '2026-03-15T00:00:00.000Z', limit: 1, offset: 1 },
  ];
  // Every store call except the two overlay replays, with its arguments: scans, sidecar reads/writes and hit appends.
  const work = store => store.calls.filter(c => c[0] !== 'projectAnnotations' && c[0] !== 'usageSummary').map(c => c.slice(0, 4));
  const throwing = () => { throw Error('REPLAY_FAILED'); };
  // [name, overlay options, baseline options with the same usage setting, fake replacements, expectation]: `failed`
  // names the replay that throws, `coverage` the single rating row of a nonempty page (null: the gate is closed).
  const variants = [
    ['annotated', { usageTracking: false, annotations: true }, { usageTracking: false }, { projectAnnotations: opinionated }, { failed: null, coverage: null }],
    ['rated', { usageTracking: true, annotations: true }, { usageTracking: true }, { projectAnnotations: opinionated }, { failed: null, coverage: OBSERVED_ROW }],
    ['annotation replay throwing', { usageTracking: false, annotations: true }, { usageTracking: false }, { projectAnnotations: throwing }, { failed: 'annotation', coverage: null }],
    ['rating replay throwing', { usageTracking: true, annotations: true }, { usageTracking: true }, { projectAnnotations: opinionated, usageSummary: throwing }, { failed: 'rating', coverage: UNAVAILABLE_ROW }],
  ];
  const paths = [['lexical', { semanticSearch: false }], ['hybrid', { semanticSearch: true, provider: fakeProvider() }], ['degraded', { semanticSearch: true, provider: brokenProvider() }]];
  for (const [label, extra] of paths) {
    const degraded = new Set();
    for (const [name, on, off, fakes, expected] of variants) {
      const baselineStore = fakeStore({ entries: varied() });
      const annotatedStore = fakeStore({ entries: varied(), ...fakes });
      const baseline = createSearch({ store: baselineStore, ...off, ...extra });
      const annotated = createSearch({ store: annotatedStore, ...on, ...extra });
      for (const args of argSets) {
        const tag = `${label} ${name} ${JSON.stringify(args)}`;
        const before = await baseline.search(args);
        const after = await annotated.search(args);
        assert.deepEqual(strip(after), before, tag); // ids, order, exact scores, filters, totalWithinScan, nextOffset, mode, scan, semantic, degraded
        if (args.query !== undefined) degraded.add(after.degraded);
        if (expected.coverage) { // the rating gate is open on this variant: one row per nonempty page, none on an empty page
          assert.deepEqual(after.ratingCoverage, { projects: after.hits.length ? [expected.coverage] : [] }, tag);
        } else for (const key of RATING_FIELDS) assert.equal(key in after, false, key);
        if (after.hits.length) {
          for (const hit of after.hits) {
            for (const k of ANNOTATION_FIELDS) assert.ok(k in hit, `${k} ${tag}`);
            assert.equal('rating' in hit, false, tag); // no vote is ever observed by the fake summaries, whatever their health
          }
          if (expected.failed === 'annotation') {
            assert.deepEqual(after.annotationCoverage, ANNOTATION_SNAPSHOT_FAILED, tag);
            for (const hit of after.hits) assert.deepEqual([hit.warnings, hit.related, hit.relatedTruncated, hit.warningDetails, hit.verified, hit.verifiedTruncated], [[], [], false, [], [], false], tag);
          } else {
            assert.equal(after.annotationCoverage.complete, true, tag);
            for (const hit of after.hits) {
              assert.deepEqual(hit.warnings, ['outdated', 'contradictory'], tag);
              assert.equal(hit.related.length, 1, tag);
              assert.equal(hit.relatedTruncated, true, tag);
              assert.deepEqual([hit.warningDetails, hit.verified, hit.verifiedTruncated], [[FAKE_DETAIL], [], false], tag);
            }
          }
        }
      }
      // No extra store work beyond the two replays: scans, sidecar reads/writes and hit appends are identical with the overlay on.
      assert.deepEqual(work(annotatedStore), work(baselineStore), `${label} ${name}`);
    }
    // Each path ran the way its label says: the fake provider keeps semantics healthy, the broken one degrades every query.
    assert.deepEqual([...degraded], [label === 'degraded'], label);
  }
  const lexical = await createSearch({ store: fakeStore({ entries: varied() }), semanticSearch: false, usageTracking: false }).search({ query: 'beta gamma' });
  assert.deepEqual(lexical.hits.map(h => [h.id[0], h.score]), [['1', 1], ['3', 0.5], ['2', 0.5]]); // sanity: the fixture ranks distinctly (ties break on createdAt)
});

// ---- Mixed default pages (2026-12-30 amendment): per-hit identity and post-slice observability ----

// One page holding the same id from both layers, with distinct opinions and aggregates per full
// identity, plus a distilled record that is never a default candidate.
const mixedFixture = () => {
  const E1 = rawRecord(1, 'alpha entry', 'alpha body', '2026-03-03T00:00:00.000Z');
  const E2 = rawRecord(2, 'alpha two', 'alpha alpha', '2026-03-02T00:00:00.000Z');
  const K1 = rawRecord(1, 'alpha owner', 'alpha alpha alpha', '2026-03-01T00:00:00.000Z', { kind: 'owner-declared', supersedes: [] }); // the entry's id, in the knowledge namespace
  const D4 = rawRecord(4, 'alpha distilled', 'alpha alpha alpha', '2026-03-04T00:00:00.000Z', { kind: 'distilled', supersedes: [] });
  const opinion = warnings => ({ warnings, related: [], relatedTruncated: false, warningDetails: warnings.map(name => ({ ...FAKE_DETAIL, marker: name })), verified: [], verifiedTruncated: false });
  const opinions = { [`entries ${E1.id}`]: opinion(['outdated']), [`entries ${E2.id}`]: opinion([]), [`knowledge ${K1.id}`]: opinion(['controversial']) };
  const votes = {
    [`entries ${E1.id}`]: { count: 2, avg: 3, last: { score: 2, agent: 'lead', ts: '2026-03-05T00:00:00.000Z' } },
    [`knowledge ${K1.id}`]: { count: 1, avg: 5, last: { score: 5, agent: 'reader', ts: '2026-03-06T00:00:00.000Z' } },
  };
  const projectAnnotations = subjects => ({
    states: subjects.map(s => ({ ...s, ...opinions[`${s.layer} ${s.id}`] })),
    annotationCoverage: { ...VACUOUS_COVERAGE },
  });
  const usageSummary = () => ({
    items: Object.entries(votes).map(([identity, ratings]) => { const [layer, id] = identity.split(' '); return { layer, id, ratings }; }),
    coverage: { replayed: 2, truncated: false, filesConsidered: 1 },
  });
  return { E1, E2, K1, D4, opinions, votes, projectAnnotations, usageSummary,
    store: (overrides = {}) => fakeStore({ entries: [E1, E2], knowledge: [K1, D4], projectAnnotations, usageSummary, ...overrides }) };
};
const MIXED_PAGE = [['1', 'entries'], ['2', 'entries'], ['1', 'knowledge']]; // both entries, then the owner declaration, by date
const mixedContext = { agent: 'lead', sessionID: 's' };

test('mixed pages join annotations and ratings before layer-specific hit appends', async () => {
  const { E1, K1, votes } = mixedFixture();
  const store = mixedFixture().store();
  const found = await createSearch({ store, semanticSearch: false, annotations: true }).search({ query: 'alpha' }, mixedContext);
  // The page: one ranked union. The distilled record is scanned and counted but not a candidate.
  assert.deepEqual(found.hits.map(h => [h.id[0], h.layer]), MIXED_PAGE);
  assert.deepEqual([found.totalWithinScan, found.supersessionComplete, found.nextOffset], [3, true, null]);
  assert.deepEqual(Object.keys(found), ['mode', 'degraded', 'hits', 'totalWithinScan', 'nextOffset', 'scan', 'semantic', 'supersessionComplete', 'annotationCoverage', 'ratingCoverage']);
  assert.deepEqual([found.scan.inspected, found.scan.byLayer.entries.inspected, found.scan.byLayer.knowledge.inspected], [4, 2, 2]);
  // Hit shapes: provenance and status on the knowledge hit only; the six overlay fields after the hit;
  // `rating` last and only where an aggregate was observed.
  assert.deepEqual(Object.keys(found.hits[0]), [...hitKeys, ...ANNOTATION_FIELDS, 'rating']);
  assert.deepEqual(Object.keys(found.hits[1]), [...hitKeys, ...ANNOTATION_FIELDS]);
  assert.deepEqual(Object.keys(found.hits[2]), [...hitKeys, 'kind', 'activeStatus', ...ANNOTATION_FIELDS, 'rating']);
  assert.deepEqual([found.hits[2].kind, found.hits[2].activeStatus], ['owner-declared', 'active']);
  // The same id in both layers keeps distinct opinions and distinct aggregates: each hit shows its own identity's.
  assert.deepEqual(found.hits.map(h => h.warnings), [['outdated'], [], ['controversial']]);
  assert.deepEqual([found.hits[0].rating, found.hits[2].rating], [votes[`entries ${E1.id}`], votes[`knowledge ${K1.id}`]]);
  assert.equal('rating' in found.hits[1], false);
  assert.equal(E1.id, K1.id); // (the fixture's premise: one id, two namespaces)
  // One batch, then one replay, then every append: subjects are the page in page order, each with its own layer.
  assert.deepEqual(routed(store.calls), ['scan project entries', 'scan project knowledge', 'projectAnnotations', 'usageSummary', 'appendUsage', 'appendUsage', 'appendUsage']);
  const batch = store.calls.find(c => c[0] === 'projectAnnotations');
  assert.deepEqual(batch[1], found.hits.map(({ projectKey, layer, id }) => ({ projectKey, layer, id })));
  assert.deepEqual(batch[2], { knowledgeLayer: true });
  assert.deepEqual(store.calls.filter(c => c[0] === 'usageSummary').map(c => c[1]), [PK]); // one replay for the page's one project, both layers
  assert.deepEqual(store.calls.filter(c => c[0] === 'appendUsage').map(([, key, event, context]) => [key, event, context]),
    found.hits.map(h => [PK, { t: 'hit', id: h.id, layer: h.layer, q: true }, mixedContext])); // each hit recorded in its own layer, after both joins
  assert.deepEqual(found.ratingCoverage, { projects: [{ projectKey: PK, status: 'observed', replayed: 2, filesConsidered: 1 }] });
  // A failed annotation batch or a failed rating replay never reorders, hides or degrades the page:
  // the coverage says what failed, the other overlay still joins, and the appends still run per layer.
  const page = found.hits.map(h => [h.id, h.layer, h.score]);
  const failingBatch = mixedFixture().store({ projectAnnotations() { throw Error('DISK_FULL'); } });
  const a = await createSearch({ store: failingBatch, semanticSearch: false, annotations: true }).search({ query: 'alpha' }, mixedContext);
  assert.deepEqual([a.mode, a.degraded], ['text-fallback', false]);
  assert.deepEqual(a.hits.map(h => [h.id, h.layer, h.score]), page);
  assert.deepEqual(a.annotationCoverage, ANNOTATION_SNAPSHOT_FAILED);
  assert.deepEqual(a.hits.map(h => h.warnings), [[], [], []]);
  assert.deepEqual([a.hits[0].rating, a.hits[2].rating], [votes[`entries ${E1.id}`], votes[`knowledge ${K1.id}`]]); // the rating replay still ran, on its own, after the failed batch
  assert.deepEqual(a.ratingCoverage, found.ratingCoverage);
  assert.deepEqual(routed(failingBatch.calls), ['scan project entries', 'scan project knowledge', 'projectAnnotations', 'usageSummary', 'appendUsage', 'appendUsage', 'appendUsage']);
  const failingReplay = mixedFixture().store({ usageSummary() { throw Error('EIO'); } });
  const r = await createSearch({ store: failingReplay, semanticSearch: false, annotations: true }).search({ query: 'alpha' }, mixedContext);
  assert.deepEqual(strip(r), strip(found));
  assert.deepEqual(r.hits.map(h => h.warnings), [['outdated'], [], ['controversial']]); // the annotation overlay is untouched by the rating failure
  assert.equal(r.hits.some(h => 'rating' in h), false);
  assert.deepEqual(r.ratingCoverage, { projects: [UNAVAILABLE_ROW] });
  assert.deepEqual(routed(failingReplay.calls), ['scan project entries', 'scan project knowledge', 'projectAnnotations', 'usageSummary', 'appendUsage', 'appendUsage', 'appendUsage']);
  // No hit event without a query, none for an off-page record, none with tracking off; and no
  // overlay work at all with annotations off. The scan pair is the only store work the last page needs.
  const metadata = mixedFixture().store();
  const m = await createSearch({ store: metadata, semanticSearch: false, annotations: true }).search({}, mixedContext);
  assert.deepEqual(m.hits.map(h => [h.id[0], h.layer]), MIXED_PAGE);
  assert.deepEqual(routed(metadata.calls), ['scan project entries', 'scan project knowledge', 'projectAnnotations', 'usageSummary']);
  const sliced = mixedFixture().store();
  const s = await createSearch({ store: sliced, semanticSearch: false, annotations: true }).search({ query: 'alpha', limit: 1 }, mixedContext);
  assert.deepEqual(sliced.calls.find(c => c[0] === 'projectAnnotations')[1], [{ projectKey: PK, layer: 'entries', id: E1.id }]); // off-page records are neither projected nor recorded
  assert.deepEqual(sliced.calls.filter(c => c[0] === 'appendUsage').map(c => [c[2].id, c[2].layer]), [[E1.id, 'entries']]);
  assert.equal(s.nextOffset, 1);
  const untracked = mixedFixture().store();
  const u = await createSearch({ store: untracked, semanticSearch: false, usageTracking: false, annotations: true }).search({ query: 'alpha' }, mixedContext);
  assert.deepEqual(u.hits.map(h => [h.id[0], h.layer]), MIXED_PAGE);
  assert.equal(untracked.calls.some(c => c[0] === 'appendUsage'), false);
  const plain = mixedFixture().store();
  await createSearch({ store: plain, semanticSearch: false, annotations: false }).search({ query: 'alpha' }, mixedContext);
  assert.deepEqual(routed(plain.calls), ['scan project entries', 'scan project knowledge', 'appendUsage', 'appendUsage', 'appendUsage']);
  // Distilled knowledge is reached only by the explicit layer search, where it joins the page with its own provenance.
  const explicit = mixedFixture().store();
  const k = await createSearch({ store: explicit, semanticSearch: false, usageTracking: false, annotations: true }).search({ query: 'alpha', layer: 'knowledge' }, mixedContext);
  assert.deepEqual(k.hits.map(h => [h.id[0], h.layer, h.kind]), [['4', 'knowledge', 'distilled'], ['1', 'knowledge', 'owner-declared']]);
  assert.deepEqual(routed(explicit.calls), ['scan project knowledge', 'projectAnnotations']); // usage tracking off closes the rating gate: no legacy replay
});

test('mixed pages: one rating replay per distinct on-page project in first-hit order, and the ninth project is limited', async () => {
  // Nine projects, each with an entry and a newer owner declaration: one page of 18 hits visits the
  // projects 9 → 1, so the first eight distinct projects replay and the ninth is reported, not attempted.
  const key = n => n.toString(16).padStart(64, '0');
  const at = (project, layer) => ({ id: key(project), projectKey: key(project), title: 'alpha', body: 'alpha body', tags: [], files: [],
    createdAt: `2026-01-${String(project).padStart(2, '0')}T${layer === 'knowledge' ? '12' : '00'}:00:00.000Z`, ...(layer === 'knowledge' ? { kind: 'owner-declared', supersedes: [] } : {}) });
  const store = fakeStore({ entries: Array.from({ length: 9 }, (_, i) => at(i + 1, 'entries')), knowledge: Array.from({ length: 9 }, (_, i) => at(i + 1, 'knowledge')) });
  const found = await createSearch({ store, semanticSearch: false, annotations: true }).search({ query: 'alpha', limit: 20 }); // both gates on: the rating replay is live
  assert.deepEqual(found.hits.map(h => [h.projectKey[63], h.layer]), [9, 8, 7, 6, 5, 4, 3, 2, 1].flatMap(p => [[String(p), 'knowledge'], [String(p), 'entries']]));
  assert.equal(found.hits.find(h => h.projectKey === key(1) && h.layer === 'knowledge').activeStatus, 'active');
  assert.deepEqual(store.calls.filter(c => c[0] === 'usageSummary').map(c => c[1][63]), ['9', '8', '7', '6', '5', '4', '3', '2']); // one replay per distinct project, in first-hit order
  assert.deepEqual(found.ratingCoverage.projects.map(p => [p.projectKey[63], p.status]), [...[9, 8, 7, 6, 5, 4, 3, 2].map(p => [String(p), 'observed']), ['1', 'project-limit']]);
  assert.equal(store.calls.find(c => c[0] === 'projectAnnotations')[1].length, 18); // the annotation batch still covers the whole page, both layers
  assert.deepEqual(routed(store.calls).slice(0, 3), ['scan project entries', 'scan project knowledge', 'projectAnnotations']);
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
// One annotation state as every surface presents it: the identity, then the six presentation fields in
// contract order — fresh defaults for whatever the caller does not observe.
const presented = (subject, fields = {}) => ({ ...subject, warnings: [], related: [], relatedTruncated: false, warningDetails: [], verified: [], verifiedTruncated: false, ...fields });
// The canonical server `ts` of the LATEST declaration line a session stamped in a home's log — the exact `at` a
// provenance row shows for that session's surviving add. Read from the log itself, never assumed or imported.
const declaredAt = async (dataDir, key, sid, marker) => {
  const line = (await usageLines(dataDir, key)).findLast(l => l.op === 'add' && l.sid === sid && (marker === undefined || l.marker === marker));
  assert.ok(line, `no declaration line for session ${sid}`);
  return line.ts;
};
// The rating coverage row(s) of one subject project of the real store's legacy replay.
const coverageOf = (key, status, replayed, filesConsidered) => ({ projects: [{ projectKey: key, status, replayed, filesConsidered }] });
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
  assert.equal(result.annotationCoverage.scope, 'store');
  assert.deepEqual(Object.keys(result.annotationCoverage).sort(), ['complete', 'listingFailed', 'listingTruncated', 'projectLimitReached', 'projects', 'scope']);
  const lines = await usageLines(dataDir, write.projectKey);
  assert.equal(lines.length, 1); // exactly one event, in the source's own project log
  const [line] = lines;
  assert.deepEqual([line.t, line.op, line.source, line.marker, line.sid, line.agent], ['marker', 'add', source, 'outdated', 'test-session', 'researcher']);
  assert.deepEqual(Object.keys(line).sort(), ['agent', 'marker', 'op', 'sid', 'source', 't', 'ts']);
  assert.equal(new Date(line.ts).toISOString(), line.ts);
  // The confirmation state: the identity, then the six presentation fields in contract order. The explicit
  // marker's provenance is its one observed holder — agent and declaration time read from the line itself —
  // and no attestation exists. The session id is identity only: never displayed.
  const detail = { marker: 'outdated', agent: 'researcher', at: line.ts, holderCount: 1 };
  assert.deepEqual(result.states, [presented(source, { warnings: ['outdated'], warningDetails: [detail] })]);
  assert.deepEqual(Object.keys(result.states[0]), ['projectKey', 'layer', 'id', ...ANNOTATION_FIELDS]);
  assert.equal(JSON.stringify(result.states).includes('test-session'), false);
  assert.deepEqual(await readFile(write.path), before); // the record is never rewritten
  const status = await call(plugin, 'journal_status');
  assert.equal(status.annotations, true);
  assert.equal(status.annotationEvents, 1);
  assert.equal(status.annotationCoverage.scope, 'project');
  for (const key of RATING_FIELDS) assert.equal(key in status, false, key); // status never carries rating fields
  // Both gates are on by default: the read carries the six fields, their coverage, no `rating` (no vote was
  // observed) and the rating coverage last — its one legacy replay considered the log file and no legacy event.
  const read = await call(plugin, 'journal_read', { id: write.id });
  assert.deepEqual(Object.keys(read), ['ok', 'entry', 'layer', ...RATED_READ_KEYS]);
  assert.deepEqual([read.warnings, read.related, read.relatedTruncated, read.warningDetails, read.verified, read.verifiedTruncated], [['outdated'], [], false, [detail], [], false]);
  assert.equal(read.annotationCoverage.scope, 'store');
  assert.deepEqual(read.ratingCoverage, coverageOf(write.projectKey, 'observed', 0, 1));
  assert.deepEqual(Object.keys(read).sort(), [...RATED_READ_KEYS, 'entry', 'layer', 'ok'].sort());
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
    [{ ...base, target: { id: other } }, 'INVALID_ANNOTATION'], [{ ...base, type: 'related' }, 'INVALID_ANNOTATION'],
    [{ ...marker(id, 'verified', { note: 'evidence' }), target: { id: other } }, 'INVALID_ANNOTATION'], [{ ...marker(id, 'verified'), type: 'related' }, 'INVALID_ANNOTATION'], // verified is a marker: no target, no type
    [{ ...base, marker: 'stale', note: '   ' }, 'INVALID_ANNOTATION'], // the marker enum is checked before any note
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
    // A marker add carries its note through the same bounded path: the same malformed shapes are INVALID_NOTE for
    // a warning and for `verified` alike.
    [{ ...base, note: '   ' }, 'INVALID_NOTE'], [{ ...base, note: 'n'.repeat(257) }, 'INVALID_NOTE'],
    [{ ...marker(id, 'verified'), note: '   ' }, 'INVALID_NOTE'], [{ ...marker(id, 'verified'), note: 'v'.repeat(257) }, 'INVALID_NOTE'],
    [{ ...base, note: 5 }, 'INVALID_NOTE'], [{ ...base, note: null }, 'INVALID_NOTE'], [{ ...base, note: '\ud800' }, 'INVALID_NOTE'], // non-string, null, ill-formed
    [{ ...base, note: 'Bearer x '.repeat(28).trim() }, 'INVALID_NOTE'], // 251 units whose redaction expands past the bound
    // A note on any remove is a declaration error — ordinary or writer, warning or verified, link included — and
    // that rule precedes the note's own shape.
    [{ ...base, op: 'remove', note: 'n' }, 'INVALID_ANNOTATION'], [{ ...base, op: 'remove', note: '   ' }, 'INVALID_ANNOTATION'],
    [{ ...marker(id, 'verified'), op: 'remove', note: 'evidence' }, 'INVALID_ANNOTATION'], [{ ...marker(id, 'verified', { note: 'evidence' }), op: 'remove' }, 'INVALID_ANNOTATION'],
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
  const attested = marker(id, 'verified', { note: 'evidence' }), attestedRemove = { ...marker(id, 'verified'), op: 'remove' };
  const spoofs = [
    // The same refusal for an attestation — a noted `verified` add, and its remove: stamps and capability alike.
    { ...attested, sid: 'spoof' }, { ...attested, agent: 'spoof' }, { ...attested, ts: '2026-01-01T00:00:00.000Z' },
    { ...attested, override: true }, { ...attested, overrideCapability: true }, { ...marker(id, 'verified'), overrideCapability: undefined },
    { ...attestedRemove, override: true }, { ...attestedRemove, override: undefined }, { ...attestedRemove, overrideCapability: Symbol('annotation override') },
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
  // Revision 2 — the same preserved failure for a VALID writer remove of `verified`: the attestation exists on
  // disk and the declaration is valid, yet the first-read-throws role read still ends in no append at all.
  assert.equal((await annotate(plugin, marker(a.id, 'verified', { note: 'evidence' }), 'researcher', 's-verified')).recorded, true);
  const attestedBytes = await readFile(log);
  const { context, reads } = oneShot();
  assert.deepEqual(JSON.parse(await plugin.tool.journal_annotate.execute({ ...marker(a.id, 'verified'), op: 'remove' }, context)), { ok: false, code: 'JOURNAL_OPERATION_FAILED' }, 'valid verified remove'); // never ok:true / recorded:true
  assert.ok((await readFile(log)).equals(attestedBytes)); // no append: the attestation is still the last line
  assert.deepEqual(await listing(), before); // no usage.lock, nothing new
  assert.deepEqual(reads, ['threw']); // the real getter was read exactly once — the role read — and that read failed
  const stillAttested = await call(plugin, 'journal_read', { id: a.id });
  assert.deepEqual(stillAttested.verified, [{ agent: 'researcher', at: await declaredAt(dataDir, a.projectKey, 's-verified', 'verified'), note: 'evidence' }]);
  // Control: a context whose agent is readable from the start does append the writer's override remove of that key.
  const verifiedControl = await annotate(plugin, { ...marker(a.id, 'verified'), op: 'remove' }, 'lead', 'control-verified');
  assert.deepEqual(Object.keys(verifiedControl).sort(), OVERRIDE_KEYS);
  assert.equal(verifiedControl.override, true);
  assert.deepEqual(verifiedControl.states.map(s => s.verified), [[]]);
  const verifiedLines = await usageLines(dataDir, a.projectKey);
  assert.equal(verifiedLines.length, 4);
  assert.deepEqual([verifiedLines[3].op, verifiedLines[3].marker, verifiedLines[3].agent, verifiedLines[3].sid, verifiedLines[3].override], ['remove', 'verified', 'lead', 'control-verified', true]);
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
    presented({ projectKey: key, layer: 'entries', id: a.id }, { warnings: ['contradictory'], related: [outgoing] }), // projected from the observed edge
    presented({ projectKey: key, layer: 'entries', id: b.id }, { warnings: ['contradictory'], related: [incoming] }),
  ]);
  for (const state of result.states) assert.deepEqual(state.warningDetails, []); // an edge-derived warning has no explicit provenance row
  const [line] = await usageLines(dataDir, key); // one event, in the source's log only
  assert.deepEqual([line.t, line.op, line.source.id, line.target.id, line.type, line.note, line.sid, line.agent], ['link', 'add', a.id, b.id, 'contradicts', 'B contradicts A', 'test-session', 'researcher']);
  assert.deepEqual(Object.keys(line), ['t', 'op', 'source', 'target', 'type', 'note', 'sid', 'agent', 'ts']); // a link note also sits before the stamps
  const readB = await call(plugin, 'journal_read', { id: b.id });
  assert.deepEqual([readB.warnings, readB.related, readB.warningDetails], [['contradictory'], [incoming], []]);
  assert.deepEqual(Object.keys(readB), ['ok', 'entry', 'layer', ...RATED_READ_KEYS]); // no vote yet: `rating` is omitted, its coverage is not
  assert.deepEqual(readB.ratingCoverage, coverageOf(key, 'observed', 0, 1));
  const found = await call(plugin, 'journal_search', { query: 'claim' });
  assert.deepEqual(found.hits.find(h => h.id === a.id).related, [outgoing]);
  assert.deepEqual(found.hits.find(h => h.id === b.id).related, [incoming]);
  for (const hit of found.hits) {
    assert.deepEqual(Object.keys(hit), [...hitKeys, ...ANNOTATION_FIELDS]);
    assert.deepEqual([hit.warningDetails, hit.verified, hit.verifiedTruncated], [[], [], false]);
  }
  assert.deepEqual(found.ratingCoverage, coverageOf(key, 'observed', 0, 1)); // read before this search's own hit appends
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
    'kind=marker flags source with marker (outdated, contradictory, controversial, verified)', // the two-tier vocabulary, advertised in full
    'verified is a historical, time-scoped claim about what was checked, not current verification', // an attestation: never a warning, never current proof
    'Either kind of add may carry an optional short note (for verified, the evidence checked); a remove carries none', // one note rule for both kinds
    'kind=link declares a directed edge source→target of type (contradicts, supersedes, related, same-task)',
    'Each endpoint defaults independently to the current project and the entries layer.',
    'The host agent and session id are recorded as the owner.',
    'Annotations never change search results, ranking or supersession',
    'coverage reports what retained log data was replayed, not a complete graph',
  ]) assert.ok(description.includes(kept), kept);
  assert.equal(description.includes('(outdated, contradictory, controversial)'), false); // the marker list never appears without `verified`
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
  const quiet = presented(subject);
  // The `outdated` provenance row: the latest surviving add (by append) with the count of every observed holder.
  const row = (agent, at, holderCount) => ({ marker: 'outdated', agent, at, holderCount });
  // Three sessions, three agents — one of them a writer — declare the same marker. Adds never carry the indicator,
  // and each confirmation shows the declaring actor as the latest add with every observed holder counted.
  const stamps = [];
  for (const [agent, sid] of [['researcher', 's-1'], ['auditor', 's-2'], ['lead', 's-3']]) {
    const added = await annotate(plugin, marker(a.id, 'outdated'), agent, sid);
    assert.deepEqual(Object.keys(added).sort(), ADD_KEYS, agent);
    assert.equal(added.ok, true);
    stamps.push(await declaredAt(dataDir, key, sid, 'outdated'));
    assert.deepEqual(added.states, [presented(subject, { warnings: ['outdated'], warningDetails: [row(agent, stamps.at(-1), stamps.length)] })], agent);
  }
  assert.deepEqual((await call(plugin, 'journal_read', { id: a.id })).warnings, ['outdated']);
  const afterAdds = await call(plugin, 'journal_read', { id: a.id });
  assert.deepEqual(afterAdds.warningDetails, [row('lead', stamps[2], 3)]); // three observed holders, the writer's add the latest
  // A non-writer's remove withdraws only its own session/agent opinion: the marker stays, and no indicator appears.
  const ordinary = await annotate(plugin, { ...marker(a.id, 'outdated'), op: 'remove' }, 'researcher', 's-1');
  assert.deepEqual(Object.keys(ordinary).sort(), ADD_KEYS);
  assert.equal(ordinary.ok, true);
  assert.equal(ordinary.recorded, true);
  // The withdrawn actor's add is gone from the count; the writer's earlier add is now the latest surviving one.
  const flagged = presented(subject, { warnings: ['outdated'], warningDetails: [row('lead', stamps[2], 2)] });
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
  assert.deepEqual(Object.keys(read).sort(), [...RATED_READ_KEYS, 'entry', 'layer', 'ok'].sort());
  assert.deepEqual([read.warnings, read.related, read.relatedTruncated, read.warningDetails, read.verified, read.verifiedTruncated], [[], [], false, [], [], false]);
  assert.equal('rating' in read, false); // no vote observed: the aggregate is omitted, its coverage is not
  assert.deepEqual(read.ratingCoverage, coverageOf(key, 'observed', 0, 1));
  const found = await call(plugin, 'journal_search', { query: 'claim' });
  assert.equal(found.hits.length, 2);
  for (const hit of found.hits) {
    assert.deepEqual(Object.keys(hit), [...hitKeys, ...ANNOTATION_FIELDS]);
    assert.deepEqual([hit.warnings, hit.related, hit.relatedTruncated, hit.warningDetails, hit.verified, hit.verifiedTruncated], [[], [], false, [], [], false]);
    assert.equal('override' in hit, false);
  }
  assert.deepEqual(Object.keys(found), ['ok', 'mode', 'degraded', 'hits', 'totalWithinScan', 'nextOffset', 'scan', 'semantic', 'supersessionComplete', 'annotationCoverage', 'ratingCoverage']);
  assert.deepEqual(found.ratingCoverage, coverageOf(key, 'observed', 0, 1)); // read before this search's own hit appends
  const status = await call(plugin, 'journal_status');
  assert.deepEqual([status.annotations, status.annotationEvents, status.annotationCoverage.scope, status.annotationCoverage.complete], [true, 5, 'project', true]); // the override line replays as valid
  assert.equal('override' in status, false);
  for (const field of RATING_FIELDS) assert.equal(field in status, false, field);
  // A later add — by an actor the override cleared — is live again on read and search, as the sole holder.
  const again = await annotate(plugin, marker(a.id, 'outdated'), 'researcher', 's-1');
  assert.deepEqual(Object.keys(again).sort(), ADD_KEYS);
  const againRow = row('researcher', await declaredAt(dataDir, key, 's-1', 'outdated'), 1);
  assert.deepEqual(again.states, [presented(subject, { warnings: ['outdated'], warningDetails: [againRow] })]);
  assert.deepEqual((await call(plugin, 'journal_read', { id: a.id })).warnings, ['outdated']);
  const againRead = await call(plugin, 'journal_read', { id: a.id });
  assert.deepEqual([againRead.warningDetails, againRead.verified], [[againRow], []]);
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
  // `verified` is a separate key with the same authority: a non-writer's noted attestation shows beside the
  // surviving warning — neither touches the other — and a writer's remove clears that key alone.
  const attested = await annotate(plugin, marker(a.id, 'verified', { note: 'Against commit abc; 190/190 tests' }), 'auditor', 's-4');
  assert.deepEqual(Object.keys(attested).sort(), ADD_KEYS);
  const evidence = { agent: 'auditor', at: await declaredAt(dataDir, key, 's-4', 'verified'), note: 'Against commit abc; 190/190 tests' };
  assert.deepEqual(attested.states, [presented(subject, { warnings: ['outdated'], warningDetails: [againRow], verified: [evidence] })]);
  const retracted = await annotate(plugin, { ...marker(a.id, 'verified'), op: 'remove' }, 'lead', 's-writer');
  assert.deepEqual(Object.keys(retracted).sort(), OVERRIDE_KEYS);
  assert.equal(retracted.override, true);
  assert.deepEqual(retracted.states, [presented(subject, { warnings: ['outdated'], warningDetails: [againRow] })]); // the warning and its holder survive
  const afterRetraction = await call(plugin, 'journal_read', { id: a.id });
  assert.deepEqual([afterRetraction.warnings, afterRetraction.warningDetails, afterRetraction.verified, afterRetraction.verifiedTruncated], [['outdated'], [againRow], [], false]);
  // Declared again it is live — an unnoted attestation has exactly {agent, at} — and never a warning.
  assert.equal((await annotate(plugin, marker(a.id, 'verified'), 'researcher', 's-5')).ok, true);
  const reattested = await call(plugin, 'journal_read', { id: a.id });
  assert.deepEqual([reattested.warnings, reattested.verified], [['outdated'], [{ agent: 'researcher', at: await declaredAt(dataDir, key, 's-5', 'verified') }]]);
  assert.equal(JSON.stringify(reattested.verified).includes('s-5'), false); // the session id is identity only
  assert.equal((await usageLines(dataDir, key)).filter(l => l.override === true).length, 3); // the verified remove above is the third and last override line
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
  const quiet = presented(subject);
  let events = 0;
  const record = async (instance, args, agent, sid) => { events++; return annotate(instance, args, agent, sid); };
  await record(custom, marker(a.id, 'outdated'), 'researcher', 'r-1');
  await record(custom, marker(a.id, 'outdated'), 'lead', 'l-1'); // lead is excluded from this list
  // An excluded lead and a non-writer remove only their own opinion; a remove with no opinion of its own is a
  // no-op. Neither is an override. After the lead's withdrawal only the researcher's add survives: that earlier
  // add is the latest surviving one again, with its own actor and time.
  const held = presented(subject, { warnings: ['outdated'], warningDetails: [{ marker: 'outdated', agent: 'researcher', at: await declaredAt(dataDir, key, 'r-1', 'outdated'), holderCount: 1 }] });
  const excluded = await record(custom, { ...marker(a.id, 'outdated'), op: 'remove' }, 'lead', 'l-1');
  assert.equal('override' in excluded, false);
  assert.deepEqual(excluded.states, [held]); // researcher's opinion survives
  const noop = await record(custom, { ...marker(a.id, 'outdated'), op: 'remove' }, 'auditor', 'x-1');
  assert.equal('override' in noop, false);
  assert.equal(noop.recorded, true); // appended, visible state unchanged
  assert.deepEqual(noop.states, [held]);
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
  // The `controversial` provenance: both holders with the auditor's add the latest, then the researcher's add
  // alone once its own actor withdraws. Declaration times are read before any of those removes is appended.
  const controversialAt = { 'r-3': await declaredAt(dataDir, key, 'r-3', 'controversial'), 'x-2': await declaredAt(dataDir, key, 'x-2', 'controversial') };
  const controversial = (agent, holderCount) => presented(subject, { warnings: ['controversial'], warningDetails: [{ marker: 'controversial', agent, at: controversialAt[agent === 'auditor' ? 'x-2' : 'r-3'], holderCount }] });
  const marked = controversial('auditor', 2);
  for (const [agent, sid] of [['loop-orchestrator', 'orch-1'], ['lead', 'l-9'], ['build', 'b-9']]) { // the former writer and both default names
    const former = await record(none, { ...marker(a.id, 'controversial'), op: 'remove' }, agent, sid);
    assert.equal('override' in former, false, agent);
    assert.deepEqual(former.states, [marked], agent); // neither opinion is withdrawn
  }
  const owner = await record(none, { ...marker(a.id, 'controversial'), op: 'remove' }, 'researcher', 'r-3'); // its own opinion only
  assert.equal('override' in owner, false);
  assert.deepEqual(owner.states, [controversial('auditor', 1)]); // the auditor's earlier add is now the latest surviving one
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
  const { dataDir, build, plugin } = await fixture(t, { annotations: true });
  const write = await call(plugin, 'journal_write', { title: 'x', body: 'y' });
  const read = await call(plugin, 'journal_read', { id: write.id });
  assert.deepEqual(Object.keys(read), ['ok', 'entry', 'layer', ...RATED_READ_KEYS]); // both gates on by default: ratingCoverage last
  assert.deepEqual([read.warnings, read.related, read.relatedTruncated, read.warningDetails, read.verified, read.verifiedTruncated], [[], [], false, [], [], false]);
  assert.equal('rating' in read, false); // no vote observed: the aggregate is omitted
  assert.equal(read.annotationCoverage.scope, 'store');
  assert.deepEqual(read.ratingCoverage, coverageOf(write.projectKey, 'observed', 0, 0)); // no log exists yet: nothing to consider
  // A missing read is unchanged: no overlay or rating key, so nothing was replayed for it.
  const missing = await call(plugin, 'journal_read', { id: 'f'.repeat(64) });
  assert.deepEqual(missing, { ok: false, code: 'JOURNAL_NOT_FOUND' });
  for (const key of [...ANNOTATION_FIELDS, ...RATING_FIELDS, 'annotationCoverage']) assert.equal(key in missing, false, key);
  const off = await build({ annotations: false });
  assert.deepEqual(Object.keys(await call(off, 'journal_read', { id: write.id })).sort(), ['entry', 'layer', 'ok']);
  // Annotations on with usage tracking off: the six fields and their coverage, and no rating field at all.
  const usageOff = await build({ annotations: true, usageTracking: false });
  assert.deepEqual(Object.keys(await call(usageOff, 'journal_read', { id: write.id })), ['ok', 'entry', 'layer', ...ANNOTATION_FIELDS, 'annotationCoverage']);
  // The knowledge layer reads with its own endpoint; the same id in another namespace is unaffected.
  const k = await call(plugin, 'journal_distill', { title: 'K', body: 'd', sources: [write.id] });
  const knowledge = await call(plugin, 'journal_read', { id: k.id, layer: 'knowledge' });
  assert.equal(knowledge.layer, 'knowledge');
  assert.deepEqual([knowledge.warnings, knowledge.related, knowledge.relatedTruncated, knowledge.warningDetails, knowledge.verified], [[], [], false, [], []]);
  const kSubject = { projectKey: write.projectKey, layer: 'knowledge', id: k.id };
  const marked = await annotate(plugin, marker(k.id, 'controversial', { source: { id: k.id, layer: 'knowledge' } }));
  assert.deepEqual(marked.source, kSubject);
  const detail = { marker: 'controversial', agent: 'lead', at: await declaredAt(dataDir, write.projectKey, 'test-session', 'controversial'), holderCount: 1 };
  assert.deepEqual(marked.states, [presented(kSubject, { warnings: ['controversial'], warningDetails: [detail] })]);
  assert.deepEqual((await call(plugin, 'journal_read', { id: k.id, layer: 'knowledge' })).warnings, ['controversial']);
  const kRead = await call(plugin, 'journal_read', { id: k.id, layer: 'knowledge' });
  assert.deepEqual(kRead.warningDetails, [detail]);
  const entry = await call(plugin, 'journal_read', { id: write.id });
  assert.deepEqual([entry.warnings, entry.warningDetails, entry.verified], [[], [], []]); // full identity: the knowledge provenance never leaks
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
  // Revision 2 work as well, with both gates on: a noted verified attestation and an explicit rating — so the
  // surfaces below also display provenance, an attestation and a rating aggregate.
  assert.equal((await annotate(plugin, marker(b.id, 'verified', { note: 'Checked against the tests' }))).recorded, true);
  assert.equal((await call(plugin, 'journal_rate', { id: a.id, score: 5 })).recorded, true);
  const read = await call(plugin, 'journal_read', { id: a.id });
  assert.deepEqual(read.warnings, ['outdated', 'contradictory']); // the read really displays annotations now
  assert.equal(read.related[0].note, 'B conflicts with A');
  assert.equal(read.warningDetails[0].marker, 'outdated');
  assert.deepEqual([read.rating.count, read.rating.avg], [1, 5]); // and the rating aggregate
  const found = await call(plugin, 'journal_search', { query: 'claim' });
  assert.equal(found.hits.length, 2);
  assert.ok(found.hits.every(h => h.warnings.length >= 1 && h.related.length === 1)); // and so does every returned hit
  assert.equal(found.hits.find(h => h.id === b.id).verified[0].note, 'Checked against the tests');
  assert.deepEqual(found.hits.find(h => h.id === a.id).rating, read.rating);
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
  // Fresh instances on the same data, built before anything is declared: the overlay-free baselines and their
  // annotated / rated counterparts. The rated pair keeps usage tracking on, so hit appends and the rating
  // replay are live while its pages are compared.
  const baseline = await build();
  const annotated = await build({ annotations: true });
  const usageOn = await build({ usageTracking: true });
  const rated = await build({ annotations: true, usageTracking: true });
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
  // Pages: identical once only the declared overlay fields are stripped.
  const sets = [
    { query: 'beta' }, { query: 'gamma' }, { query: 'beta gamma', limit: 1 }, { query: 'beta gamma', limit: 1, offset: 1 }, { query: 'beta gamma', limit: 2, offset: 2 }, {}, { tags: ['t2'] }, { tags: ['outdated'] },
    { query: 'beta', layer: 'knowledge' }, { query: 'gamma', layer: 'knowledge' }, { query: 'gamma', layer: 'knowledge', includeSuperseded: true }, { scope: 'all' },
    { query: 'beta', after: '2026-02-01T00:00:00.000Z', limit: 2 },
  ];
  // The rating coverage row of a rated page whose one project replayed healthily: its legacy counters pass
  // through untouched (they grow with every hit append), never zeroed or recomputed by hand.
  const observedRow = row => {
    assert.deepEqual(Object.keys(row), ['projectKey', 'status', 'replayed', 'filesConsidered']);
    assert.deepEqual([row.projectKey, row.status, row.filesConsidered, Number.isInteger(row.replayed) && row.replayed >= 0], [key, 'observed', 1, true]);
  };
  // Every page of an overlay instance against its own baseline at one stage of the journal: equal once only
  // the overlay fields are stripped; each returned hit carries the six presentation fields in order and, for
  // the rated instance, at most a trailing `rating`. Returns the number of overlaid hits.
  const compare = async (stage, plain, overlay) => {
    let overlaid = 0;
    for (const args of sets) {
      const tag = `${stage} ${JSON.stringify(args)}`;
      const b = await call(plain, 'journal_search', args);
      const a = await call(overlay, 'journal_search', args);
      assert.equal(b.ok, true, tag);
      assert.deepEqual(strip(a), b, tag); // ordered ids, exact scores, filters, totalWithinScan, nextOffset, mode, scan, semantic, supersessionComplete
      if (a.hits.length) {
        overlaid += a.hits.length;
        assert.equal(a.annotationCoverage.scope, 'store', tag);
        for (const hit of a.hits) {
          const keys = Object.keys(hit).filter(k => k !== 'activeStatus' && k !== 'kind'); // the pre-existing knowledge status and provenance are no overlay field
          assert.deepEqual(keys.slice(0, hitKeys.length), hitKeys, tag);
          assert.deepEqual(keys.slice(hitKeys.length, hitKeys.length + ANNOTATION_FIELDS.length), ANNOTATION_FIELDS, tag);
          assert.deepEqual(keys.slice(hitKeys.length + ANNOTATION_FIELDS.length), overlay === rated && 'rating' in hit ? ['rating'] : [], tag);
        }
      }
      if (overlay === rated) {
        if (a.hits.length) { assert.equal(a.ratingCoverage.projects.length, 1, tag); observedRow(a.ratingCoverage.projects[0]); }
        else assert.deepEqual(a.ratingCoverage, { projects: [] }, tag);
      } else for (const field of RATING_FIELDS) assert.equal(field in a, false, `${field} ${tag}`);
    }
    return overlaid;
  };
  await compare('before any declaration', baseline, annotated);
  await compare('before any declaration', usageOn, rated);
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
  // Only the explicit markers have provenance rows, in the same enum order; an edge-derived warning has none.
  assert.deepEqual(marked.warningDetails.map(d => [d.marker, d.agent, d.holderCount]), [['outdated', 'lead', 1], ['controversial', 'lead', 1]]);
  assert.deepEqual(marked.verified, []);
  assert.ok(await compare('after declarations', baseline, annotated) > 0);
  await compare('after declarations', usageOn, rated);
  // A noted verified attestation, its ordinary withdrawal by its own actor, then another holder whom a writer's
  // override remove clears: the warnings never move, and neither does the page.
  const attested = await annotate(annotated, marker(e1.id, 'verified', { note: 'Checked against the tests' }), 'researcher', 'rv-1');
  const evidence = { agent: 'researcher', at: await declaredAt(dataDir, key, 'rv-1', 'verified'), note: 'Checked against the tests' };
  assert.deepEqual(attested.states, [presented({ projectKey: key, layer: 'entries', id: e1.id }, { warnings: ['outdated', 'contradictory', 'controversial'], related: marked.related, warningDetails: marked.warningDetails, verified: [evidence] })]); // the warnings, their rows and the links do not move
  assert.deepEqual((await call(annotated, 'journal_read', { id: e1.id })).verified, [evidence]);
  await compare('after a verified add', baseline, annotated);
  await compare('after a verified add', usageOn, rated);
  const withdrawn = await annotate(annotated, { ...marker(e1.id, 'verified'), op: 'remove' }, 'researcher', 'rv-1');
  assert.equal('override' in withdrawn, false);
  assert.deepEqual(withdrawn.states.map(s => s.verified), [[]]);
  await compare('after an ordinary remove', baseline, annotated);
  await compare('after an ordinary remove', usageOn, rated);
  assert.equal((await annotate(annotated, marker(e1.id, 'verified'), 'auditor', 'rv-2')).ok, true);
  const cleared = await annotate(annotated, { ...marker(e1.id, 'verified'), op: 'remove' }, 'lead', 'writer-1');
  assert.equal(cleared.override, true);
  assert.deepEqual((await call(annotated, 'journal_read', { id: e1.id })).warnings, ['outdated', 'contradictory', 'controversial']);
  await compare('after a writer override remove', baseline, annotated);
  await compare('after a writer override remove', usageOn, rated);
  assert.deepEqual(await snapshotRecords(dataDir, key), before); // every Markdown record is still byte-identical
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
  for (const hit of await call(annotated, 'journal_search', { query: 'beta' }).then(r => r.hits)) { assert.equal('activeStatus' in hit, false); assert.equal('kind' in hit, false); } // never on entries: no status, no provenance
  // A refused usage lock for this project: the annotation replay and the rating replay are each unavailable on
  // their own — and the page is still the same page, with the six defaults and no rating.
  const home = projectDir(dataDir, key), originalLock = lockfile.lock;
  const lock = t.mock.method(lockfile, 'lock', (...args) => { if (resolve(String(args[0])) === resolve(home)) throw Error('LOCK_REFUSED'); return originalLock(...args); });
  for (const args of sets) {
    const tag = `refused lock ${JSON.stringify(args)}`;
    const b = await call(usageOn, 'journal_search', args);
    const a = await call(rated, 'journal_search', args);
    assert.deepEqual([b.ok, a.ok], [true, true], tag); // a refused replay never fails the search
    assert.deepEqual(strip(a), b, tag);
    if (a.hits.length) {
      assert.equal(a.annotationCoverage.complete, false, tag);
      assert.deepEqual(a.annotationCoverage.projects.map(row => [row.projectKey, row.unavailable]), [[key, true]], tag);
      for (const hit of a.hits) assert.deepEqual([hit.warnings, hit.related, hit.warningDetails, hit.verified, 'rating' in hit], [[], [], [], [], false], tag);
    }
    assert.deepEqual(a.ratingCoverage, { projects: a.hits.length ? [{ projectKey: key, status: 'unavailable', replayed: null, filesConsidered: null }] : [] }, tag);
  }
  lock.mock.restore();
});

test('ranking purity with annotations and ratings enabled: fake-provider hybrid pages are identical after stripping overlays, with healthy and throwing replays alike', async t => {
  const { createStore } = await storeModule();
  const root = await mkdtemp(join(tmpdir(), 'opencode-journal-annotations-hybrid-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  // Provisioned with the private capability, so a writer's override remove of `verified` runs through the
  // store's own authorized route on the same data.
  const capability = Symbol('annotation override');
  const store = await createStore({ dataDir: root, directory: root, projectId: 'hybrid-purity', annotationOverrideCapability: capability });
  const context = { agent: 'lead', sessionID: 'session-h' };
  const saved = [];
  for (const [title, body, tags] of [['beta and gamma', 'beta and gamma together', ['t1']], ['beta only', 'beta alone', ['t2']], ['gamma only', 'gamma alone', ['t2', 't3']], ['neither', 'nothing relevant', ['t1']]]) {
    saved.push((await store.write({ title, body, tags }, context)).entry);
  }
  const [e1, e2, e3] = saved;
  const declare = (args, options) => store.annotate(args, context, options);
  assert.equal((await declare({ kind: 'marker', op: 'add', source: { id: e1.id }, marker: 'outdated' })).recorded, true);
  assert.equal((await declare({ kind: 'link', op: 'add', source: { id: e1.id }, target: { id: e2.id }, type: 'contradicts' })).recorded, true);
  assert.equal((await declare({ kind: 'link', op: 'add', source: { id: e3.id }, target: { id: e1.id }, type: 'supersedes' })).recorded, true);
  // Revision-2 declarations: a noted attestation on e2, one on e1 that a writer's override remove then clears.
  assert.equal((await declare({ kind: 'marker', op: 'add', source: { id: e2.id }, marker: 'verified', note: 'Checked' })).recorded, true);
  assert.equal((await declare({ kind: 'marker', op: 'add', source: { id: e1.id }, marker: 'verified' })).recorded, true);
  assert.equal((await declare({ kind: 'marker', op: 'remove', source: { id: e1.id }, marker: 'verified' }, { overrideCapability: capability })).override, true);
  const attestedAt = (await usageLines(root, store.projectKey)).find(l => l.t === 'marker' && l.op === 'add' && l.marker === 'verified' && l.source.id === e2.id).ts;
  const extra = { provider: fakeProvider() };
  const baseline = createSearch({ store, usageTracking: false, ...extra });
  const annotated = createSearch({ store, usageTracking: false, annotations: true, ...extra });
  const usageOn = createSearch({ store, usageTracking: true, ...extra });
  const rated = createSearch({ store, usageTracking: true, annotations: true, ...extra });
  const argSets = [
    { query: 'beta gamma' }, { query: 'beta gamma', limit: 1 }, { query: 'beta gamma', limit: 2, offset: 1 }, { query: 'beta' }, { tags: ['t2'] }, {},
    { query: 'beta gamma', after: '2026-02-10T00:00:00.000Z' }, { query: 'beta', limit: 1, offset: 1 }, { tags: ['t2'], query: 'beta' },
  ];
  for (const [label, plain, overlay] of [['annotated', baseline, annotated], ['rated', usageOn, rated]]) {
    for (const args of argSets) {
      const tag = `${label} ${JSON.stringify(args)}`;
      const b = await plain.search(args);
      const a = await overlay.search(args);
      assert.deepEqual(strip(a), b, tag); // identical order, exact scores, totals, pagination, mode, scan and semantic flags
      assert.equal(a.mode, b.mode, tag);
      if (args.query !== undefined) assert.equal(a.mode, 'hybrid', tag); // every query really went through the fake provider
      const flagged = a.hits.find(h => h.id === e1.id); // e1 only when it is on this page
      if (flagged) assert.deepEqual([flagged.warnings, flagged.warningDetails.map(d => [d.marker, d.agent, d.holderCount]), flagged.verified], [['outdated', 'contradictory'], [['outdated', 'lead', 1]], []]);
      const attested = a.hits.find(h => h.id === e2.id);
      if (attested) assert.deepEqual(attested.verified, [{ agent: 'lead', at: attestedAt, note: 'Checked' }]);
      if (label === 'rated') { // no vote exists: the rated page differs from the usage-on page by its coverage alone
        assert.deepEqual(a.ratingCoverage.projects.map(row => [row.projectKey, row.status, row.filesConsidered]), a.hits.length ? [[store.projectKey, 'observed', 1]] : [], tag);
        for (const hit of a.hits) assert.equal('rating' in hit, false, tag);
      } else for (const field of RATING_FIELDS) assert.equal(field in a, false, `${field} ${tag}`);
    }
  }
  // A throwing annotation replay never hides a hybrid page or degrades semantics: the coverage says what failed,
  // the page is the same page, and the independent rating replay still runs.
  const broken = t.mock.method(store, 'projectAnnotations', () => { throw Error('DISK_FULL'); });
  const failed = await rated.search({ query: 'beta gamma', limit: 1, offset: 1 });
  broken.mock.restore();
  assert.equal(failed.mode, 'hybrid');
  assert.deepEqual(strip(failed), strip(await usageOn.search({ query: 'beta gamma', limit: 1, offset: 1 })));
  assert.deepEqual(failed.annotationCoverage, ANNOTATION_SNAPSHOT_FAILED);
  for (const hit of failed.hits) assert.deepEqual([hit.warnings, hit.related, hit.warningDetails, hit.verified], [[], [], [], []]);
  assert.deepEqual(failed.ratingCoverage.projects.map(row => [row.projectKey, row.status]), [[store.projectKey, 'observed']]);
  // A throwing rating replay is likewise one unavailable project with null counters — hits and annotations intact.
  const refused = t.mock.method(store, 'usageSummary', () => { throw Error('EIO'); });
  const unrated = await rated.search({ query: 'beta' });
  refused.mock.restore();
  assert.deepEqual(unrated.ratingCoverage, { projects: [{ projectKey: store.projectKey, status: 'unavailable', replayed: null, filesConsidered: null }] });
  assert.deepEqual(strip(unrated), strip(await usageOn.search({ query: 'beta' })));
  assert.deepEqual(unrated.hits.find(h => h.id === e1.id).warnings, ['outdated', 'contradictory']); // the annotation overlay is untouched by the rating failure
  assert.equal(unrated.hits.some(h => 'rating' in h), false);
  for (const search of [baseline, annotated, usageOn, rated]) assert.deepEqual([search.status().degraded, search.status().lastMode], [false, 'hybrid']);
  assert.deepEqual([baseline.status().hitRecordingFailures, annotated.status().hitRecordingFailures], [null, null]); // usageTracking=false keeps the constant disabled counter
  assert.deepEqual([usageOn.status().hitRecordingFailures, rated.status().hitRecordingFailures], [0, 0]); // live counters: a failed replay counts no hit failure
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
    assert.deepEqual(Object.keys(empty), ['mode', 'degraded', 'hits', 'totalWithinScan', 'nextOffset', 'scan', 'semantic', 'supersessionComplete', 'annotationCoverage'], label);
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

test('layer isolation with annotations enabled: cross-layer relations never leak hits across layers, distilled knowledge stays off the default page, and relations hide under knowledgeLayer=false', async t => {
  const { build, plugin } = await fixture(t, { annotations: true, usageTracking: false });
  const raw = await call(plugin, 'journal_write', { title: 'raw alpha', body: 'raw alpha fact' });
  const k = await call(plugin, 'journal_distill', { title: 'K', body: 'distilled alpha', sources: [raw.id] });
  assert.equal((await annotate(plugin, link(raw.id, k.id, 'same-task', { target: { id: k.id, layer: 'knowledge' } }))).ok, true);
  const entries = await call(plugin, 'journal_search', { query: 'alpha' });
  assert.deepEqual(entries.hits.map(h => [h.id, h.layer]), [[raw.id, 'entries']]); // the knowledge neighbor is a relation, never a hit
  assert.equal('activeStatus' in entries.hits[0], false);
  assert.equal('kind' in entries.hits[0], false);
  assert.equal(entries.supersessionComplete, true); // the default search scanned knowledge (nothing eligible here): completeness is reported even so
  const { bytes: knowledgeBytes, ...knowledgeCounters } = entries.scan.byLayer.knowledge;
  assert.deepEqual([knowledgeCounters, Number.isInteger(knowledgeBytes) && knowledgeBytes > 0], [{ inspected: 1, corrupt: 0, truncated: false }, true]); // the distilled record was scanned, counted, and left off the page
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

test('store vocabulary exports are the frozen contract and feed the tool schemas: the warnings stay three, the markers add verified, and annotationFields presents the six fields', async t => {
  const store = await storeModule();
  assert.deepEqual(store.ANNOTATION_WARNINGS, ['outdated', 'contradictory', 'controversial']);
  assert.deepEqual(store.ANNOTATION_MARKERS, ['outdated', 'contradictory', 'controversial', 'verified']); // the two-tier vocabulary: the warnings in their order, then verified
  assert.deepEqual(store.ANNOTATION_MARKERS.slice(0, -1), store.ANNOTATION_WARNINGS);
  assert.deepEqual(store.ANNOTATION_LINK_TYPES, ['contradicts', 'supersedes', 'related', 'same-task']);
  assert.ok([store.ANNOTATION_WARNINGS, store.ANNOTATION_MARKERS, store.ANNOTATION_LINK_TYPES].every(list => Object.isFrozen(list)));
  assert.equal(typeof store.annotationFields, 'function');
  const quiet = store.annotationFields(undefined);
  assert.deepEqual(Object.keys(quiet), ANNOTATION_FIELDS); // exact order, fresh defaults for a missing or failed state
  assert.deepEqual(quiet, { warnings: [], related: [], relatedTruncated: false, warningDetails: [], verified: [], verifiedTruncated: false });
  assert.deepEqual(store.annotationFields({ warnings: ['outdated'], relatedTruncated: true }), { warnings: ['outdated'], related: [], relatedTruncated: true, warningDetails: [], verified: [], verifiedTruncated: false }); // partial: only what is missing is defaulted
  assert.notEqual(quiet.warnings, store.annotationFields().warnings); // fresh arrays per call: no shared identity
  assert.notEqual(quiet.warningDetails, store.annotationFields().warningDetails);
  const instance = await store.createStore({ dataDir: join(tmpdir(), 'opencode-journal-vocab-probe'), directory: tmpdir(), projectId: 'vocab' }); // no startup writes
  for (const name of ['annotate', 'projectAnnotations', 'annotationStatus']) assert.equal(typeof instance[name], 'function', name);
  const { plugin } = await fixture(t, { annotations: true });
  const { args } = plugin.tool.journal_annotate;
  assert.deepEqual(args.marker.unwrap().options, store.ANNOTATION_MARKERS); // optional wrapper: the enum is its inner type, and it is the full marker list
  assert.deepEqual(args.type.unwrap().options, store.ANNOTATION_LINK_TYPES);
});

test('fake store: the rating gate needs annotations AND usageTracking strictly true — an explicit undefined is off — and an open gate costs exactly one legacy replay per page', async () => {
  const entries = varied();
  for (const annotations of [true, false, undefined]) for (const usageTracking of [true, false, undefined]) {
    const label = `annotations=${annotations} usageTracking=${usageTracking}`;
    const store = fakeStore({ entries });
    const found = await createSearch({ store, semanticSearch: false, annotations, usageTracking }).search({ query: 'beta gamma' }, { agent: 'lead', sessionID: 's' });
    const on = annotations === true && usageTracking === true; // the gate, exactly as the plugin evaluates it
    assert.deepEqual(found.hits.map(h => h.id[0]), ['1', '3', '2'], label); // the page itself never depends on either switch
    for (const hit of found.hits) {
      assert.deepEqual(Object.keys(hit), [...hitKeys, ...(annotations === true ? ANNOTATION_FIELDS : [])], label);
      assert.equal('rating' in hit, false, label); // never without an observed aggregate
    }
    assert.equal('annotationCoverage' in found, annotations === true, label);
    if (on) assert.deepEqual(found.ratingCoverage, { projects: [OBSERVED_ROW] }, label);
    else for (const field of RATING_FIELDS) assert.equal(field in found, false, `${field} ${label}`);
    const names = store.calls.map(c => c[0]);
    assert.equal(names.includes('projectAnnotations'), annotations === true, label);
    assert.equal(names.includes('usageSummary'), on, label); // a closed gate replays no usage for ratings
    if (usageTracking !== undefined) assert.equal(names.filter(name => name === 'appendUsage').length, usageTracking ? 3 : 0, label); // hit recording follows usageTracking alone
  }
});

// ---- Revision 2 through the real tool: noted warnings, verified attestations, and ratings on results ----

test('journal_annotate through the real tool: a noted warning and a noted verified attestation are recorded for a writer and a non-writer alike, every surface shows the provenance and never the session id, and each refused revision-2 shape writes nothing', async t => {
  const { dataDir, plugin } = await fixture(t, { annotations: true, usageTracking: false }); // no hit appends: the log holds declarations only
  for (const agent of ['lead', 'researcher']) { // a default writer and a non-writer: adds are ungated
    const write = await call(plugin, 'journal_write', { title: `x ${agent}`, body: 'y' });
    const key = write.projectKey, subject = { projectKey: key, layer: 'entries', id: write.id };
    const noted = await annotate(plugin, marker(write.id, 'outdated', { note: '  Recheck the dependency assumptions  ' }), agent, `sid-${agent}-n`);
    assert.equal(noted.recorded, true);
    const detail = { marker: 'outdated', agent, at: await declaredAt(dataDir, key, `sid-${agent}-n`, 'outdated'), holderCount: 1, note: 'Recheck the dependency assumptions' };
    assert.deepEqual(Object.keys(noted.states[0]), ['projectKey', 'layer', 'id', ...ANNOTATION_FIELDS]);
    assert.deepEqual(noted.states, [presented(subject, { warnings: ['outdated'], warningDetails: [detail] })]); // trimmed, and `at` is the declaration time
    const attested = await annotate(plugin, marker(write.id, 'verified', { note: 'Against commit abc; 190/190 tests' }), agent, `sid-${agent}-v`);
    assert.equal(attested.recorded, true);
    assert.equal('override' in attested, false);
    const evidence = { agent, at: await declaredAt(dataDir, key, `sid-${agent}-v`, 'verified'), note: 'Against commit abc; 190/190 tests' };
    assert.deepEqual(attested.states, [presented(subject, { warnings: ['outdated'], warningDetails: [detail], verified: [evidence] })]); // verified never joins the warnings
    const read = await call(plugin, 'journal_read', { id: write.id });
    assert.deepEqual(Object.keys(read), ['ok', 'entry', 'layer', ...ANNOTATION_FIELDS, 'annotationCoverage']); // usage tracking off: no rating field
    assert.deepEqual([read.warnings, read.warningDetails, read.verified, read.verifiedTruncated], [['outdated'], [detail], [evidence], false]);
    const hit = (await call(plugin, 'journal_search', { query: 'y' })).hits.find(h => h.id === write.id);
    assert.deepEqual(Object.keys(hit), [...hitKeys, ...ANNOTATION_FIELDS]);
    assert.deepEqual([hit.warningDetails, hit.verified], [[detail], [evidence]]);
    // On the wire: marker order t, op, source, marker, [note,] sid, agent, ts — a warning and an attestation alike.
    const lines = (await usageLines(dataDir, key)).filter(l => l.sid.startsWith(`sid-${agent}`));
    assert.deepEqual(lines.map(l => Object.keys(l)), [['t', 'op', 'source', 'marker', 'note', 'sid', 'agent', 'ts'], ['t', 'op', 'source', 'marker', 'note', 'sid', 'agent', 'ts']]);
    assert.deepEqual(lines.map(l => [l.op, l.marker, l.note, l.sid, l.agent]), [['add', 'outdated', detail.note, `sid-${agent}-n`, agent], ['add', 'verified', evidence.note, `sid-${agent}-v`, agent]]);
    assert.equal(JSON.stringify([noted, attested, read, hit]).includes('sid-'), false); // the session id is identity only, on every surface
  }
  // Refused shapes, for a default writer and a non-writer alike: the log stays byte-identical and no lock file appears.
  const a = await call(plugin, 'journal_write', { title: 'A', body: 'a' });
  const b = await call(plugin, 'journal_write', { title: 'B', body: 'b' });
  const key = a.projectKey, home = projectDir(dataDir, key), log = usagePath(dataDir, key), other = 'b'.repeat(64);
  assert.equal((await annotate(plugin, marker(b.id, 'verified', { note: 'seed' }), 'researcher', 'seed')).recorded, true); // seeded: "nothing appended" is a byte comparison
  const bytes = await readFile(log), listing = (await readdir(home)).sort();
  const remove = { ...marker(a.id, 'outdated'), op: 'remove' };
  const cases = [
    // A note on any remove — ordinary for a non-writer, an override for a writer — is refused for both, before the note's shape.
    [{ ...remove, note: 'n' }, 'INVALID_ANNOTATION'], [{ ...remove, note: '' }, 'INVALID_ANNOTATION'], [{ ...remove, note: '   ' }, 'INVALID_ANNOTATION'],
    [{ ...marker(a.id, 'verified'), op: 'remove', note: 'evidence' }, 'INVALID_ANNOTATION'], [{ ...marker(a.id, 'verified', { note: 'evidence' }), op: 'remove' }, 'INVALID_ANNOTATION'],
    [{ ...link(a.id, b.id, 'related'), op: 'remove', note: 'n' }, 'INVALID_ANNOTATION'],
    // Malformed add notes, for a warning and for verified: blank, over the bound, non-string, ill-formed, or expanded past the bound by redaction.
    [{ ...marker(a.id, 'outdated'), note: ' ' }, 'INVALID_NOTE'], [{ ...marker(a.id, 'outdated'), note: 'x'.repeat(257) }, 'INVALID_NOTE'],
    [{ ...marker(a.id, 'verified'), note: 0 }, 'INVALID_NOTE'], [{ ...marker(a.id, 'verified'), note: false }, 'INVALID_NOTE'], [{ ...marker(a.id, 'verified'), note: ['evidence'] }, 'INVALID_NOTE'],
    [{ ...marker(a.id, 'verified'), note: '\ud800' }, 'INVALID_NOTE'], [{ ...marker(a.id, 'verified'), note: 'Bearer x '.repeat(28).trim() }, 'INVALID_NOTE'],
    [{ ...marker(a.id, 'outdated'), note: 'password=a '.repeat(22).trim() }, 'INVALID_NOTE'], // 241 units
    // verified is a marker: no target, no type; an unknown marker is refused before its note is even looked at.
    [{ ...marker(a.id, 'verified'), target: { id: b.id } }, 'INVALID_ANNOTATION'], [{ ...marker(a.id, 'verified'), type: 'related' }, 'INVALID_ANNOTATION'],
    [{ ...marker(a.id, 'proven', { note: '   ' }) }, 'INVALID_ANNOTATION'],
    // Stamps and capability are never arguments — on a noted attestation, and on its remove.
    [{ ...marker(a.id, 'verified', { note: 'e' }), sid: 'spoof' }, 'INVALID_ANNOTATION'], [{ ...marker(a.id, 'verified', { note: 'e' }), agent: 'spoof' }, 'INVALID_ANNOTATION'],
    [{ ...marker(a.id, 'verified', { note: 'e' }), ts: '2026-01-01T00:00:00.000Z' }, 'INVALID_ANNOTATION'],
    [{ ...marker(a.id, 'verified'), override: true }, 'INVALID_ANNOTATION'], [{ ...marker(a.id, 'verified'), overrideCapability: true }, 'INVALID_ANNOTATION'],
    [{ ...marker(a.id, 'verified'), op: 'remove', override: true }, 'INVALID_ANNOTATION'], [{ ...marker(a.id, 'verified'), op: 'remove', overrideCapability: Symbol('annotation override') }, 'INVALID_ANNOTATION'],
    // Unresolvable endpoints — another project's home, the wrong namespace, a missing record — for a noted attestation and its remove.
    [{ ...marker(a.id, 'verified', { note: 'e' }), source: { id: a.id, projectKey: other } }, 'ANNOTATION_SOURCE_UNRESOLVABLE'],
    [{ ...marker(a.id, 'verified'), op: 'remove', source: { id: a.id, layer: 'knowledge' } }, 'ANNOTATION_SOURCE_UNRESOLVABLE'],
    [{ ...marker('f'.repeat(64), 'verified', { note: 'e' }) }, 'ANNOTATION_SOURCE_UNRESOLVABLE'],
  ];
  for (const agent of ['lead', 'researcher']) for (const [args, code] of cases) {
    const label = `${agent} ${JSON.stringify(args)}`;
    assert.deepEqual(await annotate(plugin, args, agent, `refused-${agent}`), { ok: false, code }, label);
    assert.ok((await readFile(log)).equals(bytes), `${label}: log byte-identical`);
    assert.deepEqual((await readdir(home)).sort(), listing, `${label}: no lock file, nothing new`);
  }
  // A VALID noted attestation under a hostile context: the store's attribution read fails — the unexpected failure
  // surfaces as JOURNAL_OPERATION_FAILED and nothing is appended, whether the getter always throws or only on its
  // first read (an add has no host role read, so that first read is the attribution itself).
  for (const hostile of [
    () => ({ sessionID: 's', get agent() { throw Error('UNEXPECTED_FAILURE'); } }),
    () => { const reads = []; return { sessionID: 's', get agent() { reads.push(1); if (reads.length === 1) throw Error('UNEXPECTED_FAILURE'); return 'lead'; } }; },
  ]) {
    assert.deepEqual(JSON.parse(await plugin.tool.journal_annotate.execute(marker(a.id, 'verified', { note: 'evidence' }), hostile())), { ok: false, code: 'JOURNAL_OPERATION_FAILED' });
    assert.ok((await readFile(log)).equals(bytes));
    assert.deepEqual((await readdir(home)).sort(), listing);
  }
});

test('annotations disabled: read, search and status do no annotation or rating work and show no overlay key; only the ordinary rating and hit appends take the usage lock', async t => {
  let locks = 0;
  const original = lockfile.lock;
  t.mock.method(lockfile, 'lock', (...args) => { locks++; return original(...args); });
  const { dataDir, plugin } = await fixture(t, { annotations: false, semanticSearch: false }); // usage tracking stays on
  assert.equal('journal_annotate' in plugin.tool, false);
  const write = await call(plugin, 'journal_write', { title: 'x', body: 'y alpha' });
  const key = write.projectKey;
  assert.deepEqual(Object.keys(await call(plugin, 'journal_read', { id: write.id })), ['ok', 'entry', 'layer']);
  assert.equal(locks, 0); // a disabled read replays nothing: no annotation batch, no rating replay
  const before = await call(plugin, 'journal_status'); // one ordinary usage replay for usageEvents (no log yet: zero events)
  assert.deepEqual([before.annotations, before.annotationEvents, before.annotationCoverage, before.usageEvents], [false, null, null, 0]);
  assert.equal(locks, 1);
  // journal_rate appends, then replays its own summary: two more ordinary acquisitions.
  const rated = await call(plugin, 'journal_rate', { id: write.id, score: 4 });
  assert.equal(rated.recorded, true);
  assert.equal(locks, 3);
  const found = await call(plugin, 'journal_search', { query: 'alpha' });
  assert.equal(found.hits.length, 1);
  for (const field of [...ANNOTATION_FIELDS, ...RATING_FIELDS, 'annotationCoverage']) {
    assert.equal(field in found, false, field);
    assert.equal(field in found.hits[0], false, field); // the record IS rated: the aggregate is simply not shown while annotations are off
  }
  assert.deepEqual(Object.keys(found.hits[0]), hitKeys);
  assert.equal(locks, 4); // one hit append, and no replay for any overlay
  assert.deepEqual((await usageLines(dataDir, key)).map(l => l.t), ['rate', 'hit']); // exactly the two ordinary events
  assert.deepEqual(Object.keys(await call(plugin, 'journal_read', { id: write.id })), ['ok', 'entry', 'layer']);
  assert.equal(locks, 4);
  const stats = await call(plugin, 'journal_stats');
  for (const field of RATING_FIELDS) assert.equal(field in stats, false, field); // stats keeps its own shape: no overlay field
  for (const field of RATING_FIELDS) assert.equal(field in rated, false, field);
  const after = await call(plugin, 'journal_status');
  assert.deepEqual([after.annotations, after.annotationEvents, after.annotationCoverage, after.usageEvents], [false, null, null, 2]);
  assert.equal(locks, 6); // stats and status: one ordinary usage replay each
});

test('projectRatingOverlay: one sequential legacy summary per distinct on-page subject project in first-subject order, the first eight only; ratings match the full identity and keep input order', async () => {
  const key = n => n.toString(16).padStart(64, '0');
  const A = 'a'.repeat(64), LAST = { score: 5, agent: 'reader', ts: '2026-12-04T10:05:00.000Z' };
  const subjects = [
    { projectKey: key(0), layer: 'entries', id: 'c'.repeat(64) }, { projectKey: key(0), layer: 'entries', id: A }, { projectKey: key(0), layer: 'knowledge', id: A },
    { projectKey: key(1), layer: 'entries', id: A }, { projectKey: key(2), layer: 'entries', id: 'd'.repeat(64) }, { projectKey: key(0), layer: 'entries', id: 'e'.repeat(64) },
    ...[3, 4, 5, 6, 7, 8, 9].map(n => ({ projectKey: key(n), layer: 'entries', id: A })), // ten distinct projects in page order
  ];
  const summaries = new Map([0, 1, 2, 3, 4, 5, 6, 7].map(n => [key(n), {
    items: n === 0 ? [
      { layer: 'entries', id: A, ratings: { count: 3, avg: 7 / 3, last: LAST } }, // same id, same project, other layer → no match
      { layer: 'entries', id: 'e'.repeat(64), ratings: { count: 1, avg: 3, last: null } },
      { layer: 'knowledge', id: A, ratings: { count: 0, avg: null, last: null } }, // a zero count is no rating
    ] : [],
    coverage: { replayed: n, truncated: false, filesConsidered: n % 3 }, // untouched counters pass through, per project
  }]));
  const calls = []; let active = 0, peak = 0;
  const store = { async usageSummary(k) {
    calls.push(k); active++; peak = Math.max(peak, active);
    await new Promise(done => setImmediate(done)); // a real yield: concurrent replays would overlap here
    active--;
    const summary = summaries.get(k); if (!summary) throw Error('UNEXPECTED_PROJECT'); return summary;
  } };
  const overlay = await projectRatingOverlay(store, subjects);
  assert.deepEqual(calls, [0, 1, 2, 3, 4, 5, 6, 7].map(key)); // each distinct project once, in first-subject order, the first eight only
  assert.equal(peak, 1); // strictly sequential: no concurrent or nested replay
  assert.deepEqual(Object.keys(overlay), ['ratings', 'ratingCoverage']);
  assert.equal(overlay.ratings.length, subjects.length); // input order, one entry per subject
  assert.deepEqual(overlay.ratings.map(r => r === null), subjects.map((_, i) => ![1, 5].includes(i)));
  assert.deepEqual(Object.keys(overlay.ratings[1]), ['count', 'avg', 'last']);
  assert.deepEqual(overlay.ratings[1], { count: 3, avg: 7 / 3, last: LAST }); // the unrounded average, exactly the legacy aggregate
  assert.equal(overlay.ratings[1].avg, 7 / 3);
  assert.deepEqual(overlay.ratings[5], { count: 1, avg: 3, last: null });
  assert.notEqual(overlay.ratings[1], summaries.get(key(0)).items[0].ratings); // a fresh object, never the summary's own
  assert.deepEqual(overlay.ratingCoverage, { projects: [
    ...[0, 1, 2, 3, 4, 5, 6, 7].map(n => ({ projectKey: key(n), status: 'observed', replayed: n, filesConsidered: n % 3 })),
    { projectKey: key(8), status: 'project-limit', replayed: null, filesConsidered: null }, { projectKey: key(9), status: 'project-limit', replayed: null, filesConsidered: null },
  ] });
  // No subjects: nothing attempted, a fresh empty coverage, still zero replay work.
  assert.deepEqual(await projectRatingOverlay(store, []), { ratings: [], ratingCoverage: { projects: [] } });
  assert.equal(calls.length, 8);
});

test('projectRatingOverlay: a rejected or malformed summary is one unavailable project with null counters and no rating — siblings stay healthy, never concurrent — and a capped replay is truncated with its partial aggregate still shown', async () => {
  const key = n => n.toString(16).padStart(64, '0');
  const A = 'a'.repeat(64), B = 'b'.repeat(64), LAST = { score: 2, agent: null, ts: null };
  const subjects = [0, 1, 2, 3, 4, 5, 6].map(n => ({ projectKey: key(n), layer: 'entries', id: A })).concat({ projectKey: key(0), layer: 'entries', id: B });
  const shapes = new Map([
    [key(1), () => { throw Error('EIO'); }], // rejected outright
    [key(2), () => undefined], // malformed: no summary at all
    [key(3), () => ({ items: [] })], // malformed: no coverage
    [key(4), () => ({ coverage: { replayed: 1, truncated: false, filesConsidered: 1 } })], // malformed: no items
    [key(5), () => ({ items: [{ layer: 'entries', id: A, ratings: { count: 4, avg: 2.5, last: LAST } }], coverage: { replayed: 20000, truncated: true, filesConsidered: 4 } })], // a capped replay
  ]);
  const calls = []; let active = 0, peak = 0;
  const store = { async usageSummary(k) {
    calls.push(k); active++; peak = Math.max(peak, active);
    await new Promise(done => setImmediate(done));
    active--;
    const shape = shapes.get(k); return shape ? shape() : { items: [], coverage: { replayed: 0, truncated: false, filesConsidered: 0 } };
  } };
  const overlay = await projectRatingOverlay(store, subjects);
  assert.deepEqual(calls, [0, 1, 2, 3, 4, 5, 6].map(key)); // a failed project never stops the next one
  assert.equal(peak, 1);
  assert.deepEqual(overlay.ratings.map(r => r === null), [true, true, true, true, true, false, true, true]);
  assert.deepEqual(overlay.ratings[5], { count: 4, avg: 2.5, last: LAST }); // the partial aggregate is still shown
  assert.deepEqual(overlay.ratingCoverage, { projects: [
    { projectKey: key(0), status: 'observed', replayed: 0, filesConsidered: 0 },
    ...[1, 2, 3, 4].map(n => ({ projectKey: key(n), status: 'unavailable', replayed: null, filesConsidered: null })),
    { projectKey: key(5), status: 'truncated', replayed: 20000, filesConsidered: 4 }, // the legacy cap flag, with its own counters
    { projectKey: key(6), status: 'observed', replayed: 0, filesConsidered: 0 },
  ] });
  for (const row of overlay.ratingCoverage.projects) assert.deepEqual(Object.keys(row), ['projectKey', 'status', 'replayed', 'filesConsidered']); // no `complete` bit, ever
});

test('projectRatingOverlay: a malformed coverage — dropped, missing, negative or non-integer counters, or a non-boolean truncated flag — or non-array items is an unavailable project with explicit null counters and no rating, beside a healthy sibling; well-formed summaries keep their real counters', async () => {
  const key = n => n.toString(16).padStart(64, '0');
  const A = 'a'.repeat(64), aggregate = { count: 2, avg: 3.5, last: { score: 4, agent: 'reader', ts: '2026-12-04T10:05:00.000Z' } };
  const rated = { layer: 'entries', id: A, ratings: aggregate }; // an otherwise valid items entry: a positive-count aggregate
  const wellFormed = { replayed: 5, filesConsidered: 2, truncated: false };
  // [label, the project's summary, expected status, expected counters]. A malformed summary is never
  // `observed`: an undefined or invalid counter must not serialize away as a missing key or pass as a count.
  const cases = [
    ['coverage {}', { items: [rated], coverage: {} }],
    ['no coverage key', { items: [rated] }],
    ['null coverage', { items: [rated], coverage: null }],
    ['missing replayed', { items: [rated], coverage: { truncated: false, filesConsidered: 2 } }],
    ['missing filesConsidered', { items: [rated], coverage: { replayed: 5, truncated: false } }],
    ['missing truncated', { items: [rated], coverage: { replayed: 5, filesConsidered: 2 } }],
    ['negative replayed', { items: [rated], coverage: { replayed: -1, filesConsidered: 0, truncated: false } }],
    ['negative filesConsidered', { items: [rated], coverage: { replayed: 0, filesConsidered: -2, truncated: false } }],
    ['fractional replayed', { items: [rated], coverage: { replayed: 1.5, filesConsidered: 0, truncated: false } }],
    ['string counter', { items: [rated], coverage: { replayed: '5', filesConsidered: 2, truncated: false } }],
    ['null counter', { items: [rated], coverage: { replayed: null, filesConsidered: 2, truncated: false } }],
    ['non-boolean truncated', { items: [rated], coverage: { replayed: 5, filesConsidered: 2, truncated: 'no' } }],
    ['numeric truncated', { items: [rated], coverage: { replayed: 5, filesConsidered: 2, truncated: 1 } }],
    ['non-array items', { items: { length: 1, 0: rated }, coverage: wellFormed }],
    ['null items', { items: null, coverage: wellFormed }],
    // Well-formed controls: the real counters — observed or truncated — with the rating shown.
    ['observed', { items: [rated], coverage: wellFormed }, 'observed', [5, 2]],
    ['observed zeros', { items: [rated], coverage: { replayed: 0, filesConsidered: 0, truncated: false } }, 'observed', [0, 0]],
    ['truncated', { items: [rated], coverage: { replayed: 20000, filesConsidered: 4, truncated: true } }, 'truncated', [20000, 4]],
  ];
  const healthy = { items: [rated], coverage: { replayed: 7, filesConsidered: 3, truncated: false } };
  const subjects = [{ projectKey: key(0), layer: 'entries', id: A }, { projectKey: key(1), layer: 'entries', id: A }];
  const ROW_KEYS = ['projectKey', 'status', 'replayed', 'filesConsidered'];
  for (const [label, summary, status = 'unavailable', counters = [null, null]] of cases) {
    const calls = [];
    const store = { async usageSummary(k) { calls.push(k); return k === key(0) ? summary : healthy; } };
    const overlay = await projectRatingOverlay(store, subjects);
    assert.deepEqual(calls, [key(0), key(1)], label); // a malformed project never stops the next one
    assert.deepEqual(overlay.ratings, [status === 'unavailable' ? null : aggregate, aggregate], label); // the sibling keeps its rating whatever its neighbor returned
    // As serialized on the wire: both counters are own keys of every row — null exactly when unobserved, the real
    // count otherwise — and nothing is dropped or altered by JSON.stringify.
    const wire = JSON.parse(JSON.stringify(overlay));
    assert.deepEqual(wire, overlay, label);
    assert.deepEqual(wire.ratingCoverage, { projects: [
      { projectKey: key(0), status, replayed: counters[0], filesConsidered: counters[1] },
      { projectKey: key(1), status: 'observed', replayed: 7, filesConsidered: 3 },
    ] }, label);
    for (const [row, expected] of [[wire.ratingCoverage.projects[0], counters], [wire.ratingCoverage.projects[1], [7, 3]]]) {
      assert.deepEqual(Object.keys(row), ROW_KEYS, label);
      assert.equal(Object.hasOwn(row, 'replayed'), true, label);
      assert.equal(Object.hasOwn(row, 'filesConsidered'), true, label);
      assert.equal(row.replayed, expected[0], label);
      assert.equal(row.filesConsidered, expected[1], label);
    }
  }
  // The same through the search join (read and search share the helper): the page is untouched, a malformed
  // summary leaves no `rating` key on any hit and an explicitly unavailable row; a well-formed one shows both.
  const search = async coverage => {
    const store = fakeStore({ entries: varied(), usageSummary: () => ({ items: [{ layer: 'entries', id: '1'.repeat(64), ratings: aggregate }], coverage }) });
    const found = await createSearch({ store, semanticSearch: false, usageTracking: true, annotations: true }).search({ query: 'beta gamma' });
    return { store, wire: JSON.parse(JSON.stringify(found)) };
  };
  for (const [label, coverage] of [['coverage {}', {}], ['negative replayed', { replayed: -1, filesConsidered: 0, truncated: false }]]) {
    const { store, wire } = await search(coverage);
    assert.deepEqual(wire.hits.map(h => h.id[0]), ['1', '3', '2'], label); // the page itself is untouched
    for (const hit of wire.hits) assert.equal(Object.hasOwn(hit, 'rating'), false, label); // no rating survives a malformed summary
    assert.deepEqual(wire.ratingCoverage, { projects: [{ projectKey: PK, status: 'unavailable', replayed: null, filesConsidered: null }] }, label);
    assert.equal(Object.hasOwn(wire.ratingCoverage.projects[0], 'replayed'), true, label);
    assert.equal(wire.ratingCoverage.projects[0].replayed, null, label);
    assert.equal(Object.hasOwn(wire.ratingCoverage.projects[0], 'filesConsidered'), true, label);
    assert.equal(store.calls.filter(c => c[0] === 'usageSummary').length, 1, label); // one attempt, recorded like any replay
    assert.equal(store.calls.filter(c => c[0] === 'appendUsage').length, 3, label); // the hit appends still ran
  }
  const sound = await search(wellFormed);
  assert.deepEqual(sound.wire.hits[0].rating, aggregate); // only the hit with the aggregate carries it ...
  for (const hit of sound.wire.hits.slice(1)) assert.equal(Object.hasOwn(hit, 'rating'), false);
  assert.deepEqual(sound.wire.ratingCoverage, { projects: [{ projectKey: PK, status: 'observed', replayed: 5, filesConsidered: 2 }] }); // ... and the row keeps the real counters
});

test('read and search carry the legacy rating aggregate exactly — repeated votes last-wins, unattributed legacy votes counted — isolated by (projectKey, layer, id), absent from annotate/rate/stats/status, and honest about a byte-truncated replay', async t => {
  const { dataDir, build, plugin } = await fixture(t, { annotations: true, semanticSearch: false }); // both gates on
  const write = await call(plugin, 'journal_write', { title: 'x', body: 'y alpha' });
  const quiet = await call(plugin, 'journal_write', { title: 'z', body: 'z alpha' });
  const key = write.projectKey, id = write.id;
  // No vote yet: coverage present, aggregate omitted — on a read and on a hit.
  assert.equal('rating' in await call(plugin, 'journal_read', { id }), false);
  assert.equal('rating' in (await call(plugin, 'journal_search', { query: 'alpha' })).hits[0], false);
  // Repeated votes: the same session/agent votes twice (last wins), another session votes, and two unattributed
  // legacy lines stand as their own opinions.
  assert.equal((await call(plugin, 'journal_rate', { id, score: 5 })).recorded, true);
  assert.equal((await call(plugin, 'journal_rate', { id, score: 2 })).recorded, true);
  assert.equal((await call(plugin, 'journal_rate', { id, score: 4 }, 'reader', 'session-b')).recorded, true);
  const raw = JSON.stringify({ t: 'rate', id, layer: 'entries', score: 1 }) + '\n';
  await appendFile(usagePath(dataDir, key), raw + raw);
  const expected = { count: 4, avg: 2, last: { score: 1, agent: null, ts: null } }; // [2, 4, 1, 1]
  const legacy = (await call(plugin, 'journal_stats')).items.find(item => item.id === id);
  assert.deepEqual(legacy.ratings, expected); // the legacy reader's own aggregate, unchanged
  const read = await call(plugin, 'journal_read', { id });
  assert.deepEqual(Object.keys(read), ['ok', 'entry', 'layer', ...ANNOTATION_FIELDS, 'annotationCoverage', 'rating', 'ratingCoverage']); // rating after the coverage, ratingCoverage last
  assert.deepEqual(Object.keys(read.rating), ['count', 'avg', 'last']);
  assert.deepEqual(read.rating, expected);
  assert.deepEqual(read.ratingCoverage, coverageOf(key, 'observed', 7, 1)); // five votes and the first search's two hits: all legacy events so far
  const hit = (await call(plugin, 'journal_search', { query: 'alpha' })).hits.find(h => h.id === id);
  assert.deepEqual(Object.keys(hit), [...hitKeys, ...ANNOTATION_FIELDS, 'rating']); // rating after the annotation fields
  assert.deepEqual(hit.rating, expected);
  const unrated = (await call(plugin, 'journal_search', { query: 'alpha' })).hits.find(h => h.id === quiet.id);
  assert.deepEqual(Object.keys(unrated), [...hitKeys, ...ANNOTATION_FIELDS]); // no vote, no rating key — on the same page
  // Isolated by the full identity: a knowledge record's votes never reach the entry with a related id, nor vice versa.
  const k = await call(plugin, 'journal_distill', { title: 'K', body: 'distilled alpha', sources: [id] });
  assert.equal((await call(plugin, 'journal_rate', { id: k.id, layer: 'knowledge', score: 5 }, 'reader', 'session-k')).recorded, true);
  const knowledge = await call(plugin, 'journal_read', { id: k.id, layer: 'knowledge' });
  assert.deepEqual(Object.keys(knowledge.rating), ['count', 'avg', 'last']);
  assert.deepEqual([knowledge.rating.count, knowledge.rating.avg], [1, 5]);
  assert.deepEqual((await call(plugin, 'journal_read', { id })).rating, expected); // the entry's aggregate is untouched
  // No overlay field on the other tools: annotate confirmation, rate result, stats and status.
  assert.equal((await annotate(plugin, marker(id, 'outdated'))).ok, true);
  for (const [name, result] of [
    ['annotate', await annotate(plugin, marker(quiet.id, 'controversial'))], ['rate', await call(plugin, 'journal_rate', { id, score: 3 })],
    ['stats', await call(plugin, 'journal_stats')], ['status', await call(plugin, 'journal_status')],
  ]) for (const field of RATING_FIELDS) assert.equal(field in result, false, `${name} ${field}`);
  // A byte-truncated legacy replay is reported as truncated, and its partial aggregate — exactly what the legacy
  // reader still supports — is shown rather than hidden or faked. The filler is valid legacy hit lines (2,100
  // events: below the event cap) sized so the 4 MiB byte budget binds; the next append rotates the oversized log.
  const filler = (JSON.stringify({ t: 'hit', id, layer: 'entries', q: true, sid: 'x'.repeat(1900), agent: 'filler', ts: '2026-01-01T00:00:00.000Z' }) + '\n').repeat(2100);
  assert.ok(Buffer.byteLength(filler) > 4 * 1024 * 1024);
  await appendFile(usagePath(dataDir, key), filler);
  const newest = await call(plugin, 'journal_rate', { id, score: 5 }, 'reader', 'session-tail');
  const partial = (await call(plugin, 'journal_stats')).items.find(item => item.id === id).ratings;
  assert.deepEqual([partial.count, partial.avg], [1, 5]); // only the vote inside the retained window is observed
  const truncated = await call(plugin, 'journal_read', { id });
  assert.deepEqual(truncated.rating, partial);
  assert.deepEqual([truncated.rating.last.score, truncated.rating.last.agent, truncated.rating.last.ts], [5, 'reader', newest.summary.ratings.last.ts]); // the rate tool's own summary agrees
  assert.deepEqual(Object.keys(truncated.ratingCoverage.projects[0]), ['projectKey', 'status', 'replayed', 'filesConsidered']);
  assert.deepEqual([truncated.ratingCoverage.projects[0].projectKey, truncated.ratingCoverage.projects[0].status, truncated.ratingCoverage.projects[0].filesConsidered], [key, 'truncated', 1]); // the rotated archive alone: the appended vote sits at its tail, and no new tail file exists until the next append
  assert.ok(Number.isInteger(truncated.ratingCoverage.projects[0].replayed) && truncated.ratingCoverage.projects[0].replayed > 0);
  const truncatedSearch = await call(plugin, 'journal_search', { query: 'alpha' });
  assert.deepEqual([truncatedSearch.hits.find(h => h.id === id).rating, truncatedSearch.ratingCoverage.projects[0].status], [partial, 'truncated']); // the search's replay runs before its own hit appends
  assert.equal(newest.summaryUnavailable, undefined); // the rate tool itself still completed its own summary
});
