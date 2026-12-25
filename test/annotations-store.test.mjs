import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import lockfile from 'proper-lockfile';
import { createStore, ANNOTATION_WARNINGS, ANNOTATION_MARKERS, ANNOTATION_LINK_TYPES, annotationFields } from '../src/store.mjs';

// Annotation storage, validation, replay, projection and lock/rotation coverage (plan steps 1–4).
// Fixtures are temporary stores on a hard-link capable filesystem; records are published through
// the ordinary write/distill paths; nothing here loads a model.

const ID_A = 'a'.repeat(64);
const ID_B = 'b'.repeat(64);
const ID_C = 'c'.repeat(64);
const TS = '2026-10-17T12:00:00.000Z';
const OLDER = '2026-10-16T00:00:00.000Z';
const context = { agent: 'lead', sessionID: 's1' };
const MEBIBYTE = 1024 * 1024;
const RAISED = { maxEvents: 20000, maxBytes: 16 * 1024 * 1024 }; // inspect physical ordering beyond the production window

async function fixture(t, projectId = 'annotations-store') {
  const root = await fs.mkdtemp(join(tmpdir(), 'journal-annotations-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const store = await createStore({ dataDir: root, directory: root, projectId });
  const other = await createStore({ dataDir: root, directory: root, projectId: 'annotations-other' });
  return { root, store, other };
}
// A store provisioned with a private override capability (a test-only symbol the host would create), over the given home.
const provisioned = (root, projectId, capability) => createStore({ dataDir: root, directory: root, projectId, annotationOverrideCapability: capability });
const usagePath = (store, name = 'usage.jsonl') => join(store.projectDir, name);
const seed = async (store, name, lines) => {
  await fs.mkdir(store.projectDir, { recursive: true }); // seeded-only fixtures publish no record
  await fs.writeFile(usagePath(store, name), lines.map(line => line + '\n').join(''));
};
const rawUsage = (store, name = 'usage.jsonl') => fs.readFile(usagePath(store, name), 'utf8');
const seeded = async (store, name = 'usage.jsonl') => (await rawUsage(store, name)).trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
const noUsage = async store => assert.equal(await rawUsage(store).catch(e => e.code), 'ENOENT');
const endpoint = (record, layer = 'entries', projectKey = record.projectKey) => ({ projectKey, layer, id: record.id });
// `override` — the privileged key-wide remove — is serialized last, after ts: the documented wire order.
// A marker line carries an optional note on an add only, right after the declaration's own keys and before the stamps.
const markerLine = (op, source, marker, { sid = 's1', agent = 'lead', ts = TS, note, override } = {}) => JSON.stringify({ t: 'marker', op, source, marker, ...(note === undefined ? {} : { note }), sid, agent, ts, ...(override === undefined ? {} : { override }) });
const linkLine = (op, source, target, type, { note, sid = 's1', agent = 'lead', ts = TS, override } = {}) => JSON.stringify({ t: 'link', op, source, target, type, ...(note === undefined ? {} : { note }), sid, agent, ts, ...(override === undefined ? {} : { override }) });
const hitLine = (extra = {}) => JSON.stringify({ t: 'hit', id: ID_A, layer: 'entries', q: true, sid: 's1', ts: TS, ...extra });
const rateLine = (extra = {}) => JSON.stringify({ t: 'rate', id: ID_A, layer: 'entries', score: 5, agent: 'lead', sid: 's1', ts: TS, ...extra });
const marker = (id, name, extra = {}) => ({ kind: 'marker', op: 'add', source: { id }, marker: name, ...extra });
const link = (source, target, type, extra = {}) => ({ kind: 'link', op: 'add', source: { id: source }, target: { id: target }, type, ...extra });
// Every Markdown record byte in both layers: an annotation must never change one of them.
async function snapshot(store) {
  const files = {};
  for (const layer of ['entries', 'knowledge']) {
    for (const name of (await fs.readdir(join(store.projectDir, layer)).catch(() => [])).filter(n => n.endsWith('.md'))) {
      files[`${layer}/${name}`] = (await fs.readFile(join(store.projectDir, layer, name))).toString('hex');
    }
  }
  return files;
}
const EMPTY_PROJECT = key => ({ projectKey: key, replayed: 0, truncated: false, filesConsidered: 0, skippedLines: 0, skippedFiles: 0, unavailable: false });
const UNAVAILABLE = key => ({ projectKey: key, replayed: 0, truncated: true, filesConsidered: 0, skippedLines: 0, skippedFiles: 0, unavailable: true });
const SNAPSHOT_FAILED = { scope: 'store', complete: false, listingTruncated: false, listingFailed: true, projectLimitReached: false, projects: [] };
const row = (key, replayed, extra = {}) => ({ projectKey: key, replayed, truncated: false, filesConsidered: 1, skippedLines: 0, skippedFiles: 0, unavailable: false, ...extra });
const storeCoverage = (projects, flags = {}) => ({ scope: 'store', complete: true, listingTruncated: false, listingFailed: false, projectLimitReached: false, projects, ...flags });
// Presentation contract (revision 2): every annotation state carries six fields, in this order after projectKey, layer, id.
// Spelled out here as literals — never a default imported from the module under test — so a dropped field or a changed
// default fails these assertions.
const PRESENTATION_KEYS = ['warnings', 'related', 'relatedTruncated', 'warningDetails', 'verified', 'verifiedTruncated'];
const STATE_KEYS = ['projectKey', 'layer', 'id', ...PRESENTATION_KEYS];
// An expected state: the six presentation fields with their empty defaults, overridden deliberately. A site that names an
// explicit warning must also spell out its detail row: an explicit warning always has one, and an edge-derived one never does.
const presented = (subject, fields = {}) => ({ ...subject, warnings: [], related: [], relatedTruncated: false, warningDetails: [], verified: [], verifiedTruncated: false, ...fields });
// Directory symlinks use junctions on Windows (no privilege needed); file symlinks need privilege
// there, so a platform that refuses one skips that assertion explicitly instead of passing it.
async function symlinkOrSkip(t, target, path, type, what) {
  try { await fs.symlink(target, path, type); }
  catch (error) {
    if (process.platform === 'win32' && ['EPERM', 'EACCES', 'UNKNOWN'].includes(error.code)) t.skip(`file symlinks need privilege on this platform (${what})`);
    throw error;
  }
}

// Removing a directory junction is platform-specific: POSIX rmdir on a symlink fails with
// ENOTDIR, so the link is unlinked; Windows keeps upstream's rmdir - a junction there is a
// directory reparse point removed by rmdir. Either form removes only the link, never the target.
const removeLink = path => (process.platform === 'win32' ? fs.rmdir(path) : fs.unlink(path));

// ---- Step 1: validation and append ----

test('vocabulary exports are frozen in the contract order; markers are the warnings plus verified', () => {
  assert.deepEqual(ANNOTATION_WARNINGS, ['outdated', 'contradictory', 'controversial']); // the warning list stays frozen, unchanged
  assert.deepEqual(ANNOTATION_LINK_TYPES, ['contradicts', 'supersedes', 'related', 'same-task']);
  assert.ok(Object.isFrozen(ANNOTATION_WARNINGS) && Object.isFrozen(ANNOTATION_LINK_TYPES));
  // Markers are everything a reader may declare on one record: the warnings, in their order, then `verified` — a marker value
  // and never a warning (the warnings alone derive the `warnings` projection).
  assert.deepEqual(ANNOTATION_MARKERS, [...ANNOTATION_WARNINGS, 'verified']);
  assert.deepEqual(ANNOTATION_MARKERS, ['outdated', 'contradictory', 'controversial', 'verified']);
  assert.ok(Object.isFrozen(ANNOTATION_MARKERS));
  assert.equal(ANNOTATION_WARNINGS.includes('verified'), false);
});

test('annotationFields is a pure presenter: the six keys in contract order, fresh empty defaults per call, present arrays passed through', () => {
  assert.deepEqual(Object.keys(annotationFields()), PRESENTATION_KEYS);
  const empty = { warnings: [], related: [], relatedTruncated: false, warningDetails: [], verified: [], verifiedTruncated: false };
  assert.deepEqual(annotationFields(undefined), empty);
  const first = annotationFields({}), second = annotationFields({});
  for (const key of ['warnings', 'related', 'warningDetails', 'verified']) assert.notEqual(first[key], second[key], key); // no array is shared between two states
  const state = { warnings: ['outdated'], related: [{ id: ID_B }], relatedTruncated: true, warningDetails: [{ marker: 'outdated' }], verified: [{ agent: 'lead' }], verifiedTruncated: true };
  const before = JSON.stringify(state);
  const fields = annotationFields(state);
  assert.deepEqual(Object.keys(fields), PRESENTATION_KEYS);
  assert.equal(fields.warnings, state.warnings); // present values pass by reference: nothing is copied or rewritten
  assert.equal(fields.verified, state.verified);
  assert.equal(JSON.stringify(state), before); // pure: the input is never mutated
  // A state missing some fields (a partial or failed projection) defaults only those.
  assert.deepEqual(annotationFields({ warnings: ['controversial'], relatedTruncated: true }), { ...empty, warnings: ['controversial'], relatedTruncated: true });
});

test('annotate appends exactly one marker event to the source home with host attribution; records stay byte-identical', async t => {
  const { store, other } = await fixture(t);
  const a = (await store.write({ title: 'decision', body: 'the limit is the concurrency count' }, context)).entry;
  const before = await snapshot(store);
  const result = await store.annotate(marker(a.id, 'outdated'), context);
  assert.deepEqual(Object.keys(result), ['recorded', 'source', 'states', 'annotationCoverage']); // no target for a marker, no ok (the wrapper adds it)
  assert.equal(result.recorded, true);
  assert.deepEqual(result.source, endpoint(a));
  const [line] = await seeded(store);
  const detail = { marker: 'outdated', agent: 'lead', at: line.ts, holderCount: 1 }; // who/when of the one explicit warning: no note key when none was given
  assert.deepEqual(result.states, [presented(endpoint(a), { warnings: ['outdated'], warningDetails: [detail] })]);
  assert.deepEqual(Object.keys(result.states[0]), STATE_KEYS); // identity, then the six presentation fields
  assert.deepEqual(Object.keys(result.states[0].warningDetails[0]), ['marker', 'agent', 'at', 'holderCount']);
  assert.deepEqual(result.annotationCoverage, storeCoverage([row(store.projectKey, 1)]));
  assert.deepEqual(Object.keys(line), ['t', 'op', 'source', 'marker', 'sid', 'agent', 'ts']); // the documented on-disk key order
  assert.deepEqual(Object.keys(line.source), ['projectKey', 'layer', 'id']);
  assert.deepEqual([line.t, line.op, line.source, line.marker, line.sid, line.agent], ['marker', 'add', endpoint(a), 'outdated', 's1', 'lead']);
  assert.equal(new Date(line.ts).toISOString(), line.ts);
  assert.ok(Math.abs(Date.parse(line.ts) - Date.now()) < 60000);
  assert.deepEqual(await snapshot(store), before); // no Markdown update, no tag change
  await noUsage(other);
  // A missing host agent is recorded as an explicit null, never as the string "null" or an absent key.
  const b = (await store.write({ title: 'b', body: 'b' }, { sessionID: 's2' })).entry;
  await store.annotate(marker(b.id, 'controversial'), { sessionID: 's2' });
  const second = (await seeded(store))[1];
  assert.equal('agent' in second, true);
  assert.equal(second.agent, null);
  assert.equal(second.sid, 's2');
  assert.deepEqual((await store.annotate(marker(b.id, 'controversial'), { sessionID: 's2', agent: 'null' })).states[0].warnings, ['controversial']);
  assert.equal((await seeded(store))[2].agent, 'null'); // the literal name null is a string agent
});

test('links live only in the source home — across layers and projects — with independent endpoint defaults; notes are trimmed and redacted', async t => {
  const { store, other } = await fixture(t);
  const a = (await store.write({ title: 'a', body: 'a' }, context)).entry;
  const k = (await store.distill({ title: 'k', body: 'k', sources: [a.id] }, context)).knowledge;
  const q = (await other.write({ title: 'q', body: 'q' }, context)).entry;
  assert.notEqual(q.projectKey, a.projectKey);
  const before = { p: await snapshot(store), q: await snapshot(other) };
  // Same project, cross layer: one event, in the source's (single) home.
  const crossLayer = await store.annotate(link(a.id, k.id, 'related', { target: { id: k.id, layer: 'knowledge' } }), context);
  assert.deepEqual(crossLayer.target, endpoint(k, 'knowledge'));
  assert.deepEqual(crossLayer.states.map(s => [s.layer, s.id, s.related.length]), [['entries', a.id, 1], ['knowledge', k.id, 1]]);
  assert.equal(crossLayer.states[0].related[0].direction, 'outgoing');
  assert.equal(crossLayer.states[1].related[0].direction, 'incoming');
  // Source in the current project, target in another home: still only the current project's log.
  await store.annotate(link(a.id, q.id, 'supersedes', { target: { id: q.id, projectKey: other.projectKey } }), context);
  assert.equal((await seeded(store)).length, 2);
  await noUsage(other);
  // Source in another home: the event lives there even though this store was opened in the current project.
  const fromOther = await store.annotate(link(q.id, a.id, 'related', { source: { id: q.id, projectKey: other.projectKey } }), context);
  assert.equal((await seeded(store)).length, 2);
  assert.deepEqual((await seeded(other)).map(l => [l.source.projectKey, l.target.projectKey]), [[other.projectKey, store.projectKey]]);
  assert.deepEqual(fromOther.source, endpoint(q, 'entries', other.projectKey));
  assert.deepEqual(fromOther.annotationCoverage.projects.map(r => [r.projectKey, r.replayed]), [[other.projectKey, 1], [store.projectKey, 2]]); // source home first
  assert.deepEqual(await snapshot(store), before.p); // no Markdown update in either home
  assert.deepEqual(await snapshot(other), before.q);
  assert.equal((await seeded(store)).length, 2);
  assert.equal((await seeded(other)).length, 1); // one event per declaration: no duplicate backlink in the target home
});

test('a same-home cross-layer link is removed end to end: both endpoints resolve, the state clears and exactly two log lines exist', async t => {
  const { store } = await fixture(t);
  const a = (await store.write({ title: 'a', body: 'a' }, context)).entry;
  const k = (await store.distill({ title: 'k', body: 'k', sources: [a.id] }, context)).knowledge;
  const target = { id: k.id, layer: 'knowledge' };
  const before = await snapshot(store);
  await store.annotate(link(a.id, k.id, 'same-task', { target, note: 'pair' }), context);
  const live = await store.projectAnnotations([endpoint(a), endpoint(k, 'knowledge')]);
  assert.deepEqual(live.states.map(s => s.related), [
    [{ ...endpoint(k, 'knowledge'), type: 'same-task', direction: 'outgoing', note: 'pair' }],
    [{ ...endpoint(a), type: 'same-task', direction: 'incoming', note: 'pair' }],
  ]);
  // The remove resolves both endpoints through the same home and appends a second declaration there.
  const removed = await store.annotate({ kind: 'link', op: 'remove', source: { id: a.id }, target, type: 'same-task' }, context);
  assert.deepEqual(Object.keys(removed), ['recorded', 'source', 'target', 'states', 'annotationCoverage']);
  assert.deepEqual([removed.recorded, removed.source, removed.target], [true, endpoint(a), endpoint(k, 'knowledge')]);
  assert.deepEqual(removed.states, [presented(endpoint(a)), presented(endpoint(k, 'knowledge'))]); // six presentation fields each
  assert.deepEqual(removed.annotationCoverage, storeCoverage([row(store.projectKey, 2)]));
  const lines = await seeded(store);
  assert.deepEqual(lines.map(line => [line.t, line.op, line.type, line.source, line.target, line.note ?? null]), [
    ['link', 'add', 'same-task', endpoint(a), endpoint(k, 'knowledge'), 'pair'],
    ['link', 'remove', 'same-task', endpoint(a), endpoint(k, 'knowledge'), null], // a remove never carries a note
  ]);
  assert.deepEqual(Object.keys(lines[1]), ['t', 'op', 'source', 'target', 'type', 'sid', 'agent', 'ts']); // the documented on-disk key order
  assert.deepEqual([lines[1].sid, lines[1].agent], ['s1', 'lead']);
  assert.deepEqual(await snapshot(store), before); // neither the link nor its removal edits a record
  // A remove is itself a retained declaration: status counts both lines while no edge survives.
  assert.deepEqual(await store.annotationStatus(), { annotationEvents: 2, annotationCoverage: projectCoverage([row(store.projectKey, 2)], true) });
});

test('a target defaults to its own current project, so a foreign id is unresolvable unless its projectKey is supplied', async t => {
  const { store, other } = await fixture(t);
  const a = (await store.write({ title: 'a', body: 'a' }, context)).entry;
  const q = (await other.write({ title: 'q', body: 'q' }, context)).entry;
  await assert.rejects(other.annotate(link(q.id, a.id, 'same-task'), context), /ANNOTATION_TARGET_UNRESOLVABLE/);
  await noUsage(other);
  const ok = await other.annotate(link(q.id, a.id, 'same-task', { target: { id: a.id, projectKey: store.projectKey } }), context);
  assert.equal(ok.recorded, true);
  assert.deepEqual(ok.target, endpoint(a, 'entries', store.projectKey));
});

test('notes are persisted trimmed and redacted; an expanding redaction beyond the bound is INVALID_NOTE', async t => {
  const { store, other } = await fixture(t);
  const a = (await store.write({ title: 'a', body: 'a' }, context)).entry;
  const q = (await other.write({ title: 'q', body: 'q' }, context)).entry;
  const target = { id: q.id, projectKey: other.projectKey };
  const noted = await store.annotate(link(a.id, q.id, 'same-task', { target, note: '  see password: hunter2 and Bearer abcdefgh  ' }), context);
  const [line] = await seeded(store);
  assert.deepEqual(Object.keys(line), ['t', 'op', 'source', 'target', 'type', 'note', 'sid', 'agent', 'ts']);
  assert.equal(line.note, 'see password=[REDACTED] and Bearer [REDACTED]');
  assert.equal(noted.states[0].related[0].note, 'see password=[REDACTED] and Bearer [REDACTED]');
  const plain = await store.annotate(link(a.id, q.id, 'related', { target, note: 'sk-abcdefghijklmnopabcdefghijklmnop keeps nothing' }), context);
  assert.equal(plain.states[0].related.find(r => r.type === 'related').note, '[REDACTED] keeps nothing');
  // 'Bearer x' (8 code units) redacts to 'Bearer [REDACTED]' (17): a 251-unit note expands past 256.
  const expanding = 'Bearer x '.repeat(28).trim();
  assert.equal(expanding.length, 251);
  await assert.rejects(store.annotate(link(a.id, q.id, 'supersedes', { target, note: expanding }), context), /INVALID_NOTE/);
  assert.equal((await seeded(store)).length, 2); // nothing appended by the rejected note
});

test('a marker add may carry a note through the same bounded path: persisted trimmed and redacted before the stamps and shown on its warningDetails row; a verified note is the evidence; an expanding redaction is INVALID_NOTE', async t => {
  const { store, other } = await fixture(t);
  const a = (await store.write({ title: 'a', body: 'a' }, context)).entry;
  const q = (await other.write({ title: 'q', body: 'q' }, context)).entry;
  const before = await snapshot(store);
  const noted = await store.annotate(marker(a.id, 'outdated', { note: '  Recheck the dependency assumptions; password: hunter2  ' }), context);
  const [line] = await seeded(store);
  assert.deepEqual(Object.keys(line), ['t', 'op', 'source', 'marker', 'note', 'sid', 'agent', 'ts']); // t, op, source, marker, [note,] sid, agent, ts
  assert.equal(line.note, 'Recheck the dependency assumptions; password=[REDACTED]'); // trimmed, then redacted
  const detail = { marker: 'outdated', agent: 'lead', at: line.ts, holderCount: 1, note: 'Recheck the dependency assumptions; password=[REDACTED]' };
  assert.deepEqual(noted.states, [presented(endpoint(a), { warnings: ['outdated'], warningDetails: [detail] })]);
  assert.deepEqual(Object.keys(noted.states[0].warningDetails[0]), ['marker', 'agent', 'at', 'holderCount', 'note']); // the note is the row's last key
  // verified: the note names the evidence checked. It is an attestation, so no warning and no warningDetails row appears.
  const verified = await store.annotate(marker(a.id, 'verified', { note: '  Against commit abc; 190/190 tests  ' }), { sessionID: 's2', agent: null });
  const second = (await seeded(store))[1];
  assert.deepEqual([second.marker, second.note, second.sid, second.agent], ['verified', 'Against commit abc; 190/190 tests', 's2', null]);
  assert.deepEqual(verified.states[0].verified, [{ agent: null, at: second.ts, note: 'Against commit abc; 190/190 tests' }]); // {agent, at, note}: the agent may be null
  assert.deepEqual(verified.states[0].warnings, ['outdated']);
  assert.deepEqual(verified.states[0].warningDetails, [detail]);
  // The same expanding redaction the link path refuses is refused for a marker, whichever the marker: nothing is appended.
  const expanding = 'Bearer x '.repeat(28).trim();
  for (const name of ['outdated', 'contradictory', 'controversial', 'verified']) {
    await assert.rejects(store.annotate(marker(a.id, name, { note: expanding }), context), /^Error: INVALID_NOTE$/);
  }
  assert.equal((await seeded(store)).length, 2);
  assert.deepEqual(await snapshot(store), before); // records stay byte-identical
  await noUsage(other);
});

test('invalid declarations fail with exact codes and leave the log bytes untouched', async t => {
  const { store } = await fixture(t);
  const a = (await store.write({ title: 'a', body: 'a' }, context)).entry;
  const id = a.id, ghost = ID_B; // valid hex, no such record: shape validation precedes any resolution
  const base = marker(id, 'outdated'), related = link(id, ghost, 'related');
  const cases = [
    [undefined, 'INVALID_ANNOTATION'], [null, 'INVALID_ANNOTATION'], [[], 'INVALID_ANNOTATION'], ['x', 'INVALID_ANNOTATION'],
    [{ ...base, sid: 'spoof' }, 'INVALID_ANNOTATION'], [{ ...base, agent: 'spoof' }, 'INVALID_ANNOTATION'], [{ ...base, ts: TS }, 'INVALID_ANNOTATION'],
    [{ ...base, projectKey: store.projectKey }, 'INVALID_ANNOTATION'], [{ ...base, extra: 1 }, 'INVALID_ANNOTATION'],
    [{ ...base, kind: 'flag' }, 'INVALID_ANNOTATION'], [{ ...base, op: 'toggle' }, 'INVALID_ANNOTATION'],
    [{ ...base, marker: 'stale' }, 'INVALID_ANNOTATION'], [{ ...base, marker: undefined }, 'INVALID_ANNOTATION'], [{ ...base, marker: ['outdated'] }, 'INVALID_ANNOTATION'],
    [{ ...base, target: { id: ghost } }, 'INVALID_ANNOTATION'], [{ ...base, type: 'related' }, 'INVALID_ANNOTATION'],
    // A note rides on an add of either kind (a valid noted marker add is the previous test); a remove carries none, and the
    // refusal comes before the note's content: a blank note on a remove is still INVALID_ANNOTATION, never INVALID_NOTE.
    [{ ...base, op: 'remove', note: 'n' }, 'INVALID_ANNOTATION'], [{ ...base, op: 'remove', note: '   ' }, 'INVALID_ANNOTATION'],
    [{ ...base, marker: 'verified', op: 'remove', note: 'n' }, 'INVALID_ANNOTATION'],
    // A marker still forbids target and type — verified included — and the marker enum is checked before the note.
    [{ ...base, marker: 'verified', target: { id: ghost } }, 'INVALID_ANNOTATION'], [{ ...base, marker: 'verified', type: 'related' }, 'INVALID_ANNOTATION'],
    [{ ...base, marker: 'stale', note: 'n' }, 'INVALID_ANNOTATION'], [{ ...base, marker: 'stale', note: '   ' }, 'INVALID_ANNOTATION'],
    // A malformed add note on a marker is INVALID_NOTE, whatever the marker: blank, over-long, non-string, null, ill-formed, expanding.
    [{ ...base, note: '   ' }, 'INVALID_NOTE'], [{ ...base, note: 'n'.repeat(257) }, 'INVALID_NOTE'], [{ ...base, note: 5 }, 'INVALID_NOTE'],
    [{ ...base, note: null }, 'INVALID_NOTE'], [{ ...base, note: '\ud800' }, 'INVALID_NOTE'], [{ ...base, note: 'Bearer x '.repeat(28).trim() }, 'INVALID_NOTE'],
    [{ ...base, marker: 'verified', note: '   ' }, 'INVALID_NOTE'], [{ ...base, marker: 'verified', note: 'n'.repeat(257) }, 'INVALID_NOTE'],
    [{ ...base, marker: 'verified', note: '\ud800' }, 'INVALID_NOTE'], [{ ...base, marker: 'verified', note: 'Bearer x '.repeat(28).trim() }, 'INVALID_NOTE'],
    [{ kind: 'marker', op: 'add', source: { id } }, 'INVALID_ANNOTATION'],
    [{ kind: 'link', op: 'add', source: { id }, target: { id: ghost } }, 'INVALID_ANNOTATION'],
    [{ kind: 'link', op: 'add', source: { id }, type: 'related' }, 'INVALID_ANNOTATION'],
    [{ ...related, marker: 'outdated' }, 'INVALID_ANNOTATION'], [{ ...related, op: 'remove', note: 'n' }, 'INVALID_ANNOTATION'],
    [{ ...link(id, ghost, 'duplicate') }, 'INVALID_ANNOTATION'], [{ ...link(id, id, 'related') }, 'INVALID_ANNOTATION'], // an exact full-identity self-link
    [{ kind: 'marker', op: 'add', marker: 'outdated' }, 'INVALID_ANNOTATION'],
    [{ ...base, source: 'not-an-object' }, 'INVALID_ANNOTATION'], [{ ...base, source: null }, 'INVALID_ANNOTATION'], [{ ...base, source: [] }, 'INVALID_ANNOTATION'],
    [{ ...base, source: { id, extra: 1 } }, 'INVALID_ANNOTATION'], [{ ...base, source: { id, sid: 'x' } }, 'INVALID_ANNOTATION'],
    [{ ...related, target: 'x' }, 'INVALID_ANNOTATION'], [{ ...related, target: { id: ghost, extra: 1 } }, 'INVALID_ANNOTATION'],
    [{ ...base, source: { id: 'not-hex' } }, 'INVALID_ID'], [{ ...base, source: { id: id.toUpperCase() } }, 'INVALID_ID'],
    [{ ...base, source: { id: 5 } }, 'INVALID_ID'], [{ ...base, source: {} }, 'INVALID_ID'],
    [{ ...base, source: { id, projectKey: 'not-hex' } }, 'INVALID_PROJECT'], [{ ...base, source: { id, projectKey: null } }, 'INVALID_PROJECT'],
    [{ ...base, source: { id, layer: 'wiki' } }, 'INVALID_LAYER'], [{ ...base, source: { id, layer: null } }, 'INVALID_LAYER'], [{ ...base, source: { id, layer: 'ENTRIES' } }, 'INVALID_LAYER'],
    [{ ...related, note: '   ' }, 'INVALID_NOTE'], [{ ...related, note: 'n'.repeat(257) }, 'INVALID_NOTE'], [{ ...related, note: 5 }, 'INVALID_NOTE'],
    [{ ...related, note: null }, 'INVALID_NOTE'], [{ ...related, note: '\ud800' }, 'INVALID_NOTE'],
  ];
  await seed(store, 'usage.jsonl', [hitLine()]);
  const before = await rawUsage(store);
  for (const [args, code] of cases) {
    await assert.rejects(store.annotate(args, context), error => error.message === code, JSON.stringify(args) ?? String(args));
    await assert.rejects(store.appendUsage(store.projectKey, { t: 'marker', op: 'add', source: endpoint(a), marker: 'outdated', bogus: args }), /INVALID_ANNOTATION/); // the append branch rejects unknown wire keys too
  }
  assert.equal(await rawUsage(store), before); // not a byte changed, and no lock residue
  assert.equal((await fs.readdir(store.projectDir)).includes('usage.lock'), false);
});

test('host attribution is validated, never trimmed and never reclassified: a throwing context getter propagates verbatim', async t => {
  const { store } = await fixture(t);
  const a = (await store.write({ title: 'a', body: 'a' }, context)).entry;
  const bad = [undefined, null, {}, { sessionID: '' }, { sessionID: '   ' }, { sessionID: 'x'.repeat(257) }, { sessionID: 123 }, { sessionID: '\ud800' },
    { sessionID: 's', agent: '' }, { sessionID: 's', agent: 123 }, { sessionID: 's', agent: 'x'.repeat(129) }, { sessionID: 's', agent: '\ud800' }, 'session'];
  for (const ctx of bad) {
    await assert.rejects(store.annotate(marker(a.id, 'outdated'), ctx), error => error.message === 'INVALID_ANNOTATION_CONTEXT', JSON.stringify(ctx));
    await assert.rejects(store.appendUsage(store.projectKey, { t: 'marker', op: 'add', source: endpoint(a), marker: 'outdated' }, ctx), /INVALID_ANNOTATION_CONTEXT/);
  }
  await noUsage(store);
  // Identity keys are recorded exactly as the host supplied them, surrounding whitespace included.
  await store.annotate(marker(a.id, 'outdated'), { sessionID: ' s1 ', agent: ' lead ' });
  assert.deepEqual([(await seeded(store))[0].sid, (await seeded(store))[0].agent], [' s1 ', ' lead ']);
  // An unexpected failure while reading the context is neither INVALID_ANNOTATION_CONTEXT nor a write.
  for (const hostile of [{ get sessionID() { throw Error('UNEXPECTED_FAILURE'); }, agent: 'lead' }, { sessionID: 's1', get agent() { throw new TypeError('AGENT_BLEW_UP'); } }]) {
    await assert.rejects(store.annotate(marker(a.id, 'outdated'), hostile), error => !/INVALID_ANNOTATION_CONTEXT|ANNOTATION_/.test(error.message));
  }
  assert.equal((await seeded(store)).length, 1);
});

test('knowledgeLayer=false refuses an explicitly present endpoint layer key with INVALID_LAYER_OPTION', async t => {
  const { store } = await fixture(t);
  const a = (await store.write({ title: 'a', body: 'a' }, context)).entry;
  for (const bad of [{ id: a.id, layer: 'entries' }, { id: a.id, layer: undefined }, { id: a.id, layer: 'wiki' }]) {
    await assert.rejects(store.annotate(marker(a.id, 'outdated', { source: bad }), context, { knowledgeLayer: false }), /^Error: INVALID_LAYER_OPTION$/);
    await assert.rejects(store.annotate(link(a.id, ID_B, 'related', { target: bad }), context, { knowledgeLayer: false }), /^Error: INVALID_LAYER_OPTION$/);
  }
  await noUsage(store);
  // With knowledge enabled an explicit undefined layer is simply the default.
  const ok = await store.annotate(marker(a.id, 'outdated', { source: { id: a.id, layer: undefined } }), context);
  assert.equal(ok.source.layer, 'entries');
});

test('both endpoints must resolve for add and remove alike: missing, corrupt, wrong namespace or another home', async t => {
  const { store, other } = await fixture(t);
  const savedA = await store.write({ title: 'a', body: 'a' }, context);
  const savedB = await store.write({ title: 'b', body: 'b' }, context);
  const a = savedA.entry, b = savedB.entry;
  const missing = ID_C;
  const cases = [
    [marker(missing, 'outdated'), 'ANNOTATION_SOURCE_UNRESOLVABLE'],
    [{ ...marker(missing, 'outdated'), op: 'remove' }, 'ANNOTATION_SOURCE_UNRESOLVABLE'],
    [link(a.id, missing, 'related'), 'ANNOTATION_TARGET_UNRESOLVABLE'],
    [{ ...link(a.id, missing, 'related'), op: 'remove' }, 'ANNOTATION_TARGET_UNRESOLVABLE'],
    [link(missing, a.id, 'contradicts'), 'ANNOTATION_SOURCE_UNRESOLVABLE'],
    [marker(a.id, 'outdated', { source: { id: a.id, projectKey: other.projectKey } }), 'ANNOTATION_SOURCE_UNRESOLVABLE'],
    [marker(a.id, 'outdated', { source: { id: a.id, layer: 'knowledge' } }), 'ANNOTATION_SOURCE_UNRESOLVABLE'], // the entries id is not a knowledge record
    [link(a.id, a.id, 'related', { target: { id: a.id, layer: 'knowledge' } }), 'ANNOTATION_TARGET_UNRESOLVABLE'],
  ];
  for (const [args, code] of cases) {
    await assert.rejects(store.annotate(args, context), error => error.message === code, JSON.stringify(args));
    // The append branch resolves too (second read, intentional): the same code for a direct wire-shaped append.
    const wire = e => e && { projectKey: e.projectKey ?? store.projectKey, layer: e.layer ?? 'entries', id: e.id };
    const event = { t: args.kind, op: args.op, source: wire(args.source), ...(args.target ? { target: wire(args.target), type: args.type } : { marker: args.marker }) };
    await assert.rejects(store.appendUsage(event.source.projectKey, event, context), error => error.message === code, JSON.stringify(args));
  }
  await noUsage(store);
  await noUsage(other);
  await fs.writeFile(savedB.path, 'corrupt');
  await assert.rejects(store.annotate(link(a.id, b.id, 'contradicts'), context), /^Error: ANNOTATION_TARGET_UNRESOLVABLE$/);
  await assert.rejects(store.annotate({ ...link(a.id, b.id, 'contradicts'), op: 'remove' }, context), /^Error: ANNOTATION_TARGET_UNRESOLVABLE$/);
  await fs.writeFile(savedA.path, 'corrupt');
  await assert.rejects(store.annotate(marker(a.id, 'outdated'), context), /^Error: ANNOTATION_SOURCE_UNRESOLVABLE$/);
  await assert.rejects(store.annotate({ ...marker(a.id, 'outdated'), op: 'remove' }, context), /^Error: ANNOTATION_SOURCE_UNRESOLVABLE$/);
  // A record-shaped directory is not a regular record file.
  await fs.rm(savedA.path);
  await fs.mkdir(savedA.path);
  await assert.rejects(store.annotate(marker(a.id, 'outdated'), context), /^Error: ANNOTATION_SOURCE_UNRESOLVABLE$/);
  await noUsage(store); // no declaration was ever appended
});

test('a symlinked layer directory (junction) makes the endpoint unresolvable', async t => {
  const { store } = await fixture(t);
  const a = (await store.write({ title: 'a', body: 'a' }, context)).entry;
  const layerDir = join(store.projectDir, 'entries'), real = join(store.projectDir, 'entries-real');
  await fs.rename(layerDir, real);
  await fs.symlink(real, layerDir, 'junction');
  assert.equal((await fs.lstat(layerDir)).isSymbolicLink(), true);
  await assert.rejects(store.annotate(marker(a.id, 'outdated'), context), /^Error: ANNOTATION_SOURCE_UNRESOLVABLE$/);
  await assert.rejects(store.annotate(marker(a.id, 'outdated', { op: 'remove' }), context), /^Error: ANNOTATION_SOURCE_UNRESOLVABLE$/);
  await noUsage(store);
});

test('a symlinked record file makes the endpoint unresolvable (file symlink)', async t => {
  const { store } = await fixture(t);
  const saved = await store.write({ title: 'a', body: 'a' }, context);
  const a = saved.entry;
  const real = join(store.projectDir, 'entries', 'real.md');
  await fs.rename(saved.path, real);
  await symlinkOrSkip(t, real, saved.path, 'file', 'record file');
  assert.equal((await fs.lstat(saved.path)).isSymbolicLink(), true);
  await assert.rejects(store.annotate(marker(a.id, 'outdated'), context), /^Error: ANNOTATION_SOURCE_UNRESOLVABLE$/);
  await assert.rejects(store.annotate(marker(a.id, 'outdated', { op: 'remove' }), context), /^Error: ANNOTATION_SOURCE_UNRESOLVABLE$/);
  await noUsage(store);
});

test('unexpected read failures propagate verbatim, are never misclassified as unresolvable, and append nothing', async t => {
  const { store } = await fixture(t);
  const savedA = await store.write({ title: 'a', body: 'a' }, context);
  const savedB = await store.write({ title: 'b', body: 'b' }, context);
  const a = savedA.entry, b = savedB.entry;
  const original = fs.readFile;
  for (const [failure, matches] of [[Object.assign(Error('disk gone'), { code: 'EIO' }), /^Error: disk gone$/], [new TypeError('NOT_AN_FS_ERROR'), /^TypeError: NOT_AN_FS_ERROR$/]]) {
    const mock = t.mock.method(fs, 'readFile', async (file, ...args) => { if (file === savedA.path || file === savedB.path) throw failure; return original(file, ...args); });
    syncBuiltinESMExports();
    try {
      for (const args of [marker(a.id, 'outdated'), link(b.id, a.id, 'related'), link(a.id, b.id, 'related')]) { // failure on source and on target
        await assert.rejects(store.annotate(args, context), error => matches.test(String(error)));
        await assert.rejects(store.appendUsage(store.projectKey, { t: 'marker', op: 'add', source: endpoint(a), marker: 'outdated' }, context), error => matches.test(String(error)));
      }
    } finally { mock.mock.restore(); syncBuiltinESMExports(); }
  }
  await noUsage(store);
  // Sanity: with the filesystem back, the same declaration resolves and records.
  assert.equal((await store.annotate(marker(a.id, 'outdated'), context)).recorded, true);
});

test('defense in depth: annotate() and the append branch each resolve every endpoint', async t => {
  const { store } = await fixture(t);
  const savedA = await store.write({ title: 'a', body: 'a' }, context);
  const savedB = await store.write({ title: 'b', body: 'b' }, context);
  const a = savedA.entry, b = savedB.entry;
  const original = fs.readFile;
  const reads = new Map();
  const mock = t.mock.method(fs, 'readFile', async (file, ...args) => { reads.set(file, (reads.get(file) ?? 0) + 1); return original(file, ...args); });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  await store.annotate(marker(a.id, 'outdated'), context);
  assert.equal(reads.get(savedA.path), 2); // once in annotate(), once in the append branch
  await store.annotate(link(a.id, b.id, 'related'), context);
  assert.equal(reads.get(savedA.path), 4);
  assert.equal(reads.get(savedB.path), 2);
});

test('the append branch revalidates: a direct appendUsage cannot bypass home, shape, attribution or existence checks', async t => {
  const { store, other } = await fixture(t);
  const a = (await store.write({ title: 'a', body: 'a' }, context)).entry;
  const S = endpoint(a);
  const event = { t: 'marker', op: 'add', source: S, marker: 'outdated' };
  await assert.rejects(store.appendUsage(other.projectKey, event, context), /^Error: INVALID_ANNOTATION$/); // wrong home for this source
  await assert.rejects(store.appendUsage(store.projectKey, { ...event, source: { ...S, projectKey: other.projectKey } }, context), /^Error: INVALID_ANNOTATION$/);
  await assert.rejects(store.appendUsage('bad-key', event, context), /^Error: INVALID_PROJECT$/);
  await assert.rejects(store.appendUsage(store.projectKey, { ...event, sid: 'spoof', ts: TS, agent: 'x' }, context), /^Error: INVALID_ANNOTATION$/); // attribution comes from the host
  await assert.rejects(store.appendUsage(store.projectKey, { ...event, source: { projectKey: S.projectKey, layer: 'entries' } }, context), /^Error: INVALID_ANNOTATION$/); // wire endpoints are exact
  await assert.rejects(store.appendUsage(store.projectKey, { ...event, marker: 'stale' }, context), /^Error: INVALID_ANNOTATION$/);
  await assert.rejects(store.appendUsage(store.projectKey, { ...event, op: 'toggle' }, context), /^Error: INVALID_ANNOTATION$/);
  await assert.rejects(store.appendUsage(store.projectKey, { kind: 'marker', op: 'add', source: S, marker: 'outdated' }, context), /^Error: INVALID_EVENT$/); // API kind is not a wire t
  await assert.rejects(store.appendUsage(store.projectKey, { t: 'open', id: ID_A, layer: 'entries' }, context), /^Error: INVALID_EVENT$/); // the legacy contract is intact
  await assert.rejects(store.appendUsage(store.projectKey, event, { agent: 'lead' }), /^Error: INVALID_ANNOTATION_CONTEXT$/);
  await assert.rejects(store.appendUsage(store.projectKey, { ...event, source: { ...S, id: ID_B } }, context), /^Error: ANNOTATION_SOURCE_UNRESOLVABLE$/);
  await noUsage(store);
  await noUsage(other);
  // A valid direct append writes exactly the event annotate() would have written.
  const appended = await store.appendUsage(store.projectKey, event, context);
  assert.deepEqual(Object.keys(appended), ['t', 'op', 'source', 'marker', 'sid', 'agent', 'ts']);
  assert.deepEqual((await seeded(store))[0], appended);
  assert.deepEqual((await store.projectAnnotations([S], {})).states[0].warnings, ['outdated']);
});

test('the largest legal declaration stays under the 4,608-byte line cap and replays; an over-cap line is rejected on write and skipped on replay', async t => {
  const { store } = await fixture(t);
  const a = (await store.write({ title: 'a', body: 'a' }, context)).entry;
  const k = (await store.distill({ title: 'k', body: 'k', sources: [a.id] }, context)).knowledge;
  // Every bounded text field at its maximum with control characters: six-byte JSON escapes per code unit.
  const widest = { sessionID: '\u0001'.repeat(256), agent: '\u0002'.repeat(128) };
  const note = '\u0003'.repeat(256);
  assert.equal((await store.annotate(link(a.id, k.id, 'supersedes', { target: { id: k.id, layer: 'knowledge' }, note }), widest)).recorded, true);
  const bytes = Buffer.byteLength((await rawUsage(store)).trim());
  assert.ok(bytes > 4096, `widest line ${bytes}`); // above the plan's original 4,096 figure: the critic's correction is necessary
  assert.ok(bytes <= 4608, `widest line ${bytes}`);
  assert.deepEqual(await store.annotationStatus(), { annotationEvents: 1, annotationCoverage: { scope: 'project', complete: true, listingTruncated: false, listingFailed: false, projectLimitReached: false, projects: [row(store.projectKey, 1)] } });
  // Write side (defensive, unreachable through the input bounds): force the serialized length over the cap.
  const forced = t.mock.method(Buffer, 'byteLength', () => 4609);
  t.after(() => forced.mock.restore());
  await assert.rejects(store.annotate(marker(a.id, 'outdated'), context), /^Error: INVALID_ANNOTATION$/);
  forced.mock.restore();
  assert.equal((await seeded(store)).length, 1);
  // Replay side: an over-cap complete line is a malformed line — skipped, counted, never fatal.
  const over = JSON.stringify({ t: 'marker', op: 'add', source: endpoint(a), marker: 'controversial', padding: 'x'.repeat(4700), sid: 's1', agent: 'lead', ts: TS });
  assert.ok(Buffer.byteLength(over) > 4608);
  await fs.appendFile(usagePath(store), over + '\n');
  const status = await store.annotationStatus();
  assert.equal(status.annotationEvents, 1);
  assert.deepEqual(status.annotationCoverage.projects[0], row(store.projectKey, 1, { skippedLines: 1 }));
  assert.equal(status.annotationCoverage.complete, false);
  // The cap bounds annotation lines only: a valid legacy line longer than the cap is irrelevant, never malformed.
  const longLegacy = JSON.stringify({ t: 'hit', id: ID_A, layer: 'entries', q: true, sid: 'x'.repeat(5000), ts: TS });
  assert.ok(Buffer.byteLength(longLegacy) > 4608);
  await fs.appendFile(usagePath(store), longLegacy + '\n');
  assert.deepEqual((await store.annotationStatus()).annotationCoverage.projects[0], row(store.projectKey, 1, { skippedLines: 1 }));
  assert.equal((await store.readUsage(store.projectKey)).coverage.replayed, 1);
});

// ---- Step 2: bounded replay and status summary ----

const projectCoverage = (projects, complete) => ({ scope: 'project', complete, listingTruncated: false, listingFailed: false, projectLimitReached: false, projects });
const SUBJECT = (key, id = ID_A, layer = 'entries') => ({ projectKey: key, layer, id });

test('annotation replay accepts only valid declaration lines: legacy hit/rate are irrelevant, every other complete line is skipped and counted', async t => {
  const { store, other } = await fixture(t);
  const S = SUBJECT(store.projectKey), T = SUBJECT(store.projectKey, ID_B);
  const malformed = [
    'not json {{{',
    '', // an empty line
    JSON.stringify({ t: 'flag', op: 'add', source: S, sid: 's1', agent: 'lead', ts: TS }), // unknown t
    JSON.stringify({ op: 'add', source: S, marker: 'outdated', sid: 's1', agent: 'lead', ts: TS }), // missing t
    markerLine('add', S, 'stale'), // unknown marker
    linkLine('add', S, T, 'duplicate'), // unknown type
    linkLine('add', { ...S, projectKey: other.projectKey }, T, 'related'), // the source home is not this log's home
    linkLine('add', S, S, 'related'), // self-link
    markerLine('toggle', S, 'outdated'), // bad op
    markerLine('add', S, 'outdated', { sid: '' }), // blank session
    markerLine('add', S, 'outdated', { agent: 123 }), // non-string agent
    markerLine('add', S, 'outdated', { ts: '2026-10-17' }), // non-canonical timestamp
    markerLine('add', S, 'outdated', { ts: '2026-10-17T12:00:00Z' }), // ... even a parseable one
    JSON.stringify({ t: 'marker', op: 'add', source: S, marker: 'outdated', sid: 's1', agent: 'lead' }), // missing ts
    JSON.stringify({ t: 'marker', op: 'add', source: S, marker: 'outdated', sid: 's1', ts: TS }), // missing agent
    JSON.stringify({ t: 'marker', op: 'add', source: { projectKey: S.projectKey, layer: 'entries' }, marker: 'outdated', sid: 's1', agent: null, ts: TS }), // endpoint missing id
    JSON.stringify({ t: 'marker', op: 'add', source: { ...S, extra: 1 }, marker: 'outdated', sid: 's1', agent: null, ts: TS }), // endpoint extra key
    linkLine('add', S, T, 'related', { note: ' untrimmed ' }), // untrimmed note
    linkLine('add', S, T, 'related', { note: 'x'.repeat(257) }), // over-long note
    linkLine('remove', S, T, 'related', { note: 'x' }), // note on a link remove
    JSON.stringify({ t: 'marker', op: 'add', source: S, marker: 'outdated', type: 'related', sid: 's1', agent: null, ts: TS }), // mismatched field
    JSON.stringify({ t: 'marker', op: 'add', source: S, marker: 'outdated', sid: 's1', agent: 'lead', ts: TS, id: ID_A, layer: 'entries' }), // legacy-shaped extras
    JSON.stringify({ t: 'rate', id: ID_A, layer: 'entries', score: 9, sid: 's1', agent: 'lead', ts: TS }), // invalid legacy line
    JSON.stringify({ t: 'hit', id: ID_A, layer: 'entries', q: false, sid: 's1', ts: TS }),
    JSON.stringify({ t: 'hit', id: 'not-hex', layer: 'entries', q: true, sid: 's1', ts: TS }),
    // Revision 2. A marker note obeys the same wire shape, on an add only; no remove carries one — a marker's, verified's or
    // an override's. A noted marker add is VALID and has left this set.
    markerLine('remove', S, 'outdated', { note: 'x' }), // note on a marker remove
    markerLine('remove', S, 'verified', { note: 'x' }), // ... on a verified remove
    markerLine('remove', S, 'verified', { note: 'x', override: true }), // ... on an override remove
    markerLine('add', S, 'outdated', { note: ' untrimmed ' }), // untrimmed marker note
    markerLine('add', S, 'verified', { note: 'x'.repeat(257) }), // over-long marker note
    markerLine('add', S, 'verified', { note: '' }), // blank
    markerLine('add', S, 'verified', { note: 5 }), // non-string
    markerLine('add', S, 'verified', { note: null }),
    markerLine('add', S, 'verified', { note: '\ud800' }), // ill-formed
    JSON.stringify({ t: 'marker', op: 'add', source: S, marker: 'verified', target: T, sid: 's1', agent: 'lead', ts: TS }), // a marker carries no target
    JSON.stringify({ t: 'marker', op: 'add', source: S, marker: 'verified', type: 'related', sid: 's1', agent: 'lead', ts: TS }), // ... nor a type
    markerLine('add', S, 'verified', { override: true }), // override on an add, verified included
    markerLine('remove', S, 'verified', { override: false }), // only the literal true
    JSON.stringify({ t: 'marker', op: 'add', source: S, marker: 'verified', sid: 's1', agent: 'lead', ts: TS, extra: 1 }), // extra key
  ];
  // Valid: a noted warning add, a noted and an unnoted verified attestation and a noted link, then the two legacy lines, then
  // the two verified withdrawals — an ordinary remove by its own actor and a writer's override remove.
  const accepted = [
    markerLine('add', S, 'outdated', { note: 'Recheck the dependency assumptions' }),
    markerLine('add', S, 'verified', { note: 'Against commit abc; 190/190 tests' }),
    markerLine('add', S, 'verified', { sid: 's2', agent: 'researcher' }),
    linkLine('add', S, T, 'related', { note: 'why' }),
    markerLine('remove', S, 'verified', { sid: 's2', agent: 'researcher' }),
    markerLine('remove', S, 'verified', { sid: 's3', agent: 'loop-orchestrator', override: true }),
  ];
  await seed(store, 'usage.jsonl', [...accepted.slice(0, 4), hitLine(), rateLine(), ...malformed, ...accepted.slice(4)]);
  const status = await store.annotationStatus();
  assert.equal(status.annotationEvents, accepted.length);
  assert.deepEqual(status.annotationCoverage, projectCoverage([row(store.projectKey, accepted.length, { skippedLines: malformed.length })], false));
  // The legacy view is untouched by every declaration line, valid or malformed: its exact coverage shape, only the two valid
  // legacy lines, and no annotation group.
  const legacy = await store.readUsage(store.projectKey);
  assert.deepEqual(legacy.coverage, { replayed: 2, truncated: false, filesConsidered: 1 });
  assert.deepEqual(legacy.events.map(e => e.t), ['hit', 'rate']);
  const summary = await store.usageSummary(store.projectKey);
  assert.deepEqual(summary.coverage, { replayed: 2, truncated: false, filesConsidered: 1 });
  assert.equal(summary.items.length, 1);
  assert.deepEqual([summary.items[0].hits, summary.items[0].ratings.count, summary.items[0].ratings.avg], [1, 1, 5]);
  assert.deepEqual([Object.keys(summary.items[0]), Object.keys(summary.items[0].ratings), Object.keys(summary.items[0].ratings.last)],
    [['projectKey', 'layer', 'id', 'hits', 'distinctSessions', 'ratings', 'lastSeenAt'], ['count', 'avg', 'last'], ['score', 'agent', 'ts']]); // the legacy summary shapes
  // The internal replay returns exactly the accepted declarations in append order, the notes and the override preserved.
  const { events } = await store.readAnnotationUsage(store.projectKey);
  assert.deepEqual(events, accepted.map(line => JSON.parse(line)));
  assert.deepEqual(events.map(e => [e.t, e.op, e.marker ?? e.type, e.note ?? null, e.override ?? null]), [
    ['marker', 'add', 'outdated', 'Recheck the dependency assumptions', null],
    ['marker', 'add', 'verified', 'Against commit abc; 190/190 tests', null],
    ['marker', 'add', 'verified', null, null],
    ['link', 'add', 'related', 'why', null],
    ['marker', 'remove', 'verified', null, null],
    ['marker', 'remove', 'verified', null, true],
  ]);
  // The same log through projection: the noted warning keeps its provenance while coverage is honestly incomplete, and both
  // verified attestations are gone — one withdrawn by its own actor, one cleared key-wide by the override.
  const projected = await store.projectAnnotations([S, T]);
  assert.deepEqual(projected.states, [
    presented(S, { warnings: ['outdated'], related: [{ ...T, type: 'related', direction: 'outgoing', note: 'why' }], warningDetails: [{ marker: 'outdated', agent: 'lead', at: TS, holderCount: 1, note: 'Recheck the dependency assumptions' }] }),
    presented(T, { related: [{ ...S, type: 'related', direction: 'incoming', note: 'why' }] }),
  ]);
  assert.equal(projected.annotationCoverage.complete, false);
  // Proof by control: a log holding the two legacy lines alone replays and summarizes to exactly the same legacy result.
  await seed(other, 'usage.jsonl', [hitLine(), rateLine()]);
  const control = await other.usageSummary(other.projectKey);
  assert.deepEqual([summary.coverage, control.coverage], [{ replayed: 2, truncated: false, filesConsidered: 1 }, { replayed: 2, truncated: false, filesConsidered: 1 }]);
  assert.deepEqual(summary.items.map(({ projectKey, ...item }) => item), control.items.map(({ projectKey, ...item }) => item));
  assert.deepEqual(await other.readUsage(other.projectKey), legacy);
});

test('a known malformed partial tail counts once unless it is the byte-cut head; an empty log is complete', async t => {
  const { store } = await fixture(t);
  const S = SUBJECT(store.projectKey);
  const valid = markerLine('add', S, 'outdated');
  await fs.mkdir(store.projectDir, { recursive: true });
  // Crash-truncated tail after a complete line: one skipped line, no truncation.
  await fs.writeFile(usagePath(store), `${valid}\n{"t":"marker","op":"add"`);
  assert.deepEqual(await store.readAnnotationUsage(store.projectKey), { events: [JSON.parse(valid)], row: row(store.projectKey, 1, { skippedLines: 1 }) });
  // A complete JSON object without its newline is still a partial write: never an event.
  await fs.writeFile(usagePath(store), `${valid}\n${markerLine('add', S, 'controversial')}`);
  assert.deepEqual((await store.readAnnotationUsage(store.projectKey)).row, row(store.projectKey, 1, { skippedLines: 1 }));
  // The whole fragment is the byte-cut head: covered by truncation, never counted or parsed.
  await fs.writeFile(usagePath(store), 'x'.repeat(500));
  assert.deepEqual(await store.readAnnotationUsage(store.projectKey, { maxBytes: 100 }), { events: [], row: row(store.projectKey, 0, { truncated: true }) });
  // A cut head before complete lines is dropped unparsed and is not a skipped line.
  await fs.writeFile(usagePath(store), `${'x'.repeat(300)}\n${valid}\n`);
  const cut = await store.readAnnotationUsage(store.projectKey, { maxBytes: Buffer.byteLength(valid) + 1 + 100 });
  assert.deepEqual(cut.row, row(store.projectKey, 1, { truncated: true }));
  // A cut head followed by a partial tail: only the tail is a skipped line.
  await fs.writeFile(usagePath(store), `${'x'.repeat(300)}\n${valid}\n{"t":"link"`);
  const both = await store.readAnnotationUsage(store.projectKey, { maxBytes: Buffer.byteLength(valid) + 1 + 100 + 10 });
  assert.deepEqual(both.row, row(store.projectKey, 1, { truncated: true, skippedLines: 1 }));
  // An empty log is a complete, empty observation.
  await fs.writeFile(usagePath(store), '');
  assert.deepEqual(await store.annotationStatus(), { annotationEvents: 0, annotationCoverage: projectCoverage([row(store.projectKey, 0)], true) });
});

test('skipped lines consume physical bytes and can cut either view; the event cap counts accepted annotations only', async t => {
  const { store } = await fixture(t);
  const S = SUBJECT(store.projectKey);
  const garbage = i => `corrupt ${i} ` + 'x'.repeat(1000);
  const valid = i => markerLine('add', S, 'outdated', { sid: `s${i}` });
  const lines = [...Array.from({ length: 400 }, (_, i) => garbage(i)), ...Array.from({ length: 5 }, (_, i) => valid(i))];
  await seed(store, 'usage.jsonl', lines);
  const tail = Buffer.byteLength(lines.slice(-5).join('\n')) + 1;
  // Budget for the five valid lines plus ten garbage bytes: those bytes are a cut head, not a skipped line.
  assert.deepEqual((await store.readAnnotationUsage(store.projectKey, { maxBytes: tail + 10 })).row, row(store.projectKey, 5, { truncated: true }));
  // Ten more bytes leave the whole garbage line before them inside the window: one skipped line.
  const wider = tail + 10 + Buffer.byteLength(garbage(399)) + 1 + 10;
  assert.deepEqual((await store.readAnnotationUsage(store.projectKey, { maxBytes: wider })).row, row(store.projectKey, 5, { truncated: true, skippedLines: 1 }));
  // Annotation lines can cut the legacy view the same way: they consume bytes but never event slots.
  await seed(store, 'usage.jsonl', [...Array.from({ length: 5 }, (_, i) => valid(i)), hitLine(), rateLine(), hitLine({ id: ID_B })]);
  const legacyBytes = Buffer.byteLength([hitLine(), rateLine(), hitLine({ id: ID_B })].join('\n')) + 1;
  const cutLegacy = await store.readUsage(store.projectKey, { maxBytes: legacyBytes + 1 });
  assert.deepEqual(cutLegacy.coverage, { replayed: 3, truncated: true, filesConsidered: 1 });
  // The annotation event cap applies to accepted declarations; exactly at the cap is not truncation.
  const many = Array.from({ length: 30 }, (_, i) => markerLine('add', S, 'outdated', { sid: `s${String(i).padStart(2, '0')}` }));
  await seed(store, 'usage.jsonl', many);
  assert.deepEqual((await store.readAnnotationUsage(store.projectKey, { maxEvents: 5 })).row, row(store.projectKey, 5, { truncated: true }));
  assert.deepEqual((await store.readAnnotationUsage(store.projectKey, { maxEvents: 30 })).row, row(store.projectKey, 30));
  // Newer legacy and malformed lines consume no annotation slot, so the same 30 still fit under the cap.
  await seed(store, 'usage.jsonl', [...many, hitLine(), 'garbage', hitLine()]);
  const capped = await store.readAnnotationUsage(store.projectKey, { maxEvents: 30 });
  assert.deepEqual(capped.row, row(store.projectKey, 30, { skippedLines: 1 }));
  assert.deepEqual(capped.events.map(e => e.sid), many.map((_, i) => `s${String(i).padStart(2, '0')}`));
});

test('a complete line that is not well-formed UTF-8 is malformed on its raw bytes before decoding can repair it; a genuine U+FFFD still replays', async t => {
  const { store } = await fixture(t);
  const key = store.projectKey, S = SUBJECT(key), T = SUBJECT(key, ID_B);
  // Overwrite the first byte after `needle` with an invalid one; the line stays complete (newline kept).
  const corrupt = (line, needle, byte = 0xff) => {
    const bytes = Buffer.from(line, 'utf8');
    const at = bytes.indexOf(Buffer.from(needle, 'utf8'));
    assert.ok(at >= 0, needle);
    bytes[at + needle.length] = byte;
    return Buffer.concat([bytes, Buffer.from('\n')]);
  };
  const good = markerLine('add', S, 'controversial', { sid: 's9' });
  const bad = [
    corrupt(markerLine('add', S, 'outdated'), '"sid":"'), // corrupt session id: not an identity anybody owns
    corrupt(markerLine('add', S, 'outdated'), '"agent":"'), // corrupt agent
    corrupt(markerLine('add', S, 'outdated'), '"marker":"'), // corrupt marker name
    corrupt(linkLine('add', S, T, 'related', { note: 'why' }), '"note":"'), // corrupt note text
    corrupt(linkLine('add', S, T, 'related'), '"type":"'), // corrupt link type
    corrupt(linkLine('add', S, T, 'related', { note: 'café' }), '"note":"caf', 0xa9), // an orphan continuation byte inside a value
    corrupt(markerLine('add', S, 'outdated'), '"sid":"', 0x80), // a stray continuation byte
    corrupt(markerLine('add', S, 'outdated'), '"sid":"', 0xc0), // an overlong lead byte
    corrupt(markerLine('add', S, 'outdated'), '"sid":"', 0xf5), // a lead byte beyond U+10FFFF
    corrupt(hitLine(), '"sid":"'), // legacy-shaped lines are complete lines too: malformed here, not irrelevant
    corrupt(rateLine(), '"agent":"'),
  ];
  await fs.mkdir(store.projectDir, { recursive: true });
  await fs.writeFile(usagePath(store), Buffer.concat([Buffer.from(good + '\n'), ...bad]));
  // Every corrupt line is skipped and counted; none becomes a declaration and nothing throws.
  const { events, row: replayed } = await store.readAnnotationUsage(key);
  assert.deepEqual(events, [JSON.parse(good)]);
  assert.deepEqual(replayed, row(key, 1, { skippedLines: bad.length }));
  const projected = await store.projectAnnotations([S, T]);
  assert.deepEqual(projected.states, [
    presented(S, { warnings: ['controversial'], warningDetails: [{ marker: 'controversial', agent: 'lead', at: TS, holderCount: 1 }] }), // no repaired "outdated" opinion, so no row for it
    presented(T), // no repaired edge
  ]);
  assert.equal(projected.annotationCoverage.complete, false); // corruption is never a complete observation
  assert.deepEqual(await store.annotationStatus(), { annotationEvents: 1, annotationCoverage: projectCoverage([row(key, 1, { skippedLines: bad.length })], false) });
  // Folding identity: a remove whose session id is corrupt is nobody's withdrawal, so the add survives.
  const addLine = markerLine('add', S, 'outdated', { sid: 's1' });
  await fs.writeFile(usagePath(store), Buffer.concat([Buffer.from(addLine + '\n'), corrupt(markerLine('remove', S, 'outdated', { sid: 's1' }), '"sid":"')]));
  const folded = await store.projectAnnotations([S]);
  assert.deepEqual(folded.states[0].warnings, ['outdated']);
  assert.deepEqual(folded.annotationCoverage.projects, [row(key, 1, { skippedLines: 1 })]);
  // A genuine U+FFFD (EF BF BD) is well-formed UTF-8 and replays exactly as before.
  const genuine = [linkLine('add', S, T, 'related', { note: 'replaced \uFFFD here', sid: 's\uFFFD1' }), markerLine('add', S, 'outdated', { sid: 's\uFFFD1', agent: 'le\uFFFDad' })];
  await seed(store, 'usage.jsonl', genuine);
  assert.deepEqual(await store.readAnnotationUsage(key), { events: genuine.map(line => JSON.parse(line)), row: row(key, 2) });
  const kept = await store.projectAnnotations([S, T]);
  assert.deepEqual(kept.states[0], presented(S, { warnings: ['outdated'], related: [{ ...T, type: 'related', direction: 'outgoing', note: 'replaced \uFFFD here' }], warningDetails: [{ marker: 'outdated', agent: 'le\uFFFDad', at: TS, holderCount: 1 }] }));
  assert.equal(kept.annotationCoverage.complete, true);
  // Physical-byte accounting is unchanged: an equally long corrupt line occupies the same window as a
  // valid one, so the head cut and truncation are identical and only the replay/skip counts differ.
  const fill = i => `corrupt ${i} ` + 'x'.repeat(1000);
  const valid = markerLine('add', S, 'outdated', { sid: 'sv' });
  const corruptLine = corrupt(valid, '"sid":"');
  assert.equal(corruptLine.length, Buffer.byteLength(valid) + 1); // the same bytes plus the newline
  const window = Buffer.byteLength(valid) + 1 + Buffer.byteLength(fill(1)) + 1 + 10; // ten bytes of the older fill line, the middle line, the newer fill line
  await fs.writeFile(usagePath(store), `${fill(0)}\n${valid}\n${fill(1)}\n`);
  assert.deepEqual((await store.readAnnotationUsage(key, { maxBytes: window })).row, row(key, 1, { truncated: true, skippedLines: 1 }));
  await fs.writeFile(usagePath(store), Buffer.concat([Buffer.from(`${fill(0)}\n`), corruptLine, Buffer.from(`${fill(1)}\n`)]));
  assert.deepEqual((await store.readAnnotationUsage(key, { maxBytes: window })).row, row(key, 0, { truncated: true, skippedLines: 2 }));
  // A corrupt unterminated tail is still one skipped partial write, never decoded.
  await fs.writeFile(usagePath(store), Buffer.concat([Buffer.from(valid + '\n'), corruptLine.subarray(0, -1)]));
  assert.deepEqual((await store.readAnnotationUsage(key)).row, row(key, 1, { skippedLines: 1 }));
  // Legacy replay is untouched: it keeps its permissive decode, so the same corrupt lines still repair
  // to U+FFFD and count as legacy events exactly as before the raw-byte check existed.
  await fs.writeFile(usagePath(store), Buffer.concat([corrupt(hitLine(), '"sid":"'), corrupt(rateLine(), '"agent":"')]));
  const legacy = await store.readUsage(key);
  assert.deepEqual(legacy.coverage, { replayed: 2, truncated: false, filesConsidered: 1 });
  assert.deepEqual(legacy.events, [{ ...JSON.parse(hitLine()), sid: '\uFFFD1' }, { ...JSON.parse(rateLine()), agent: '\uFFFDead' }]);
  const summary = await store.usageSummary(key);
  assert.deepEqual(summary.coverage, { replayed: 2, truncated: false, filesConsidered: 1 });
  assert.deepEqual([summary.items[0].hits, summary.items[0].ratings.count, summary.items[0].ratings.avg], [1, 1, 5]);
});

test('unsafe and noncanonical log candidates are skipped files that are never followed; canonical generations replay newest-first into append order', async t => {
  const { store, root } = await fixture(t);
  const S = SUBJECT(store.projectKey), T = SUBJECT(store.projectKey, ID_B), key = store.projectKey;
  await seed(store, 'usage.1.jsonl', [markerLine('add', S, 'outdated', { ts: TS })]); // oldest generation, newest timestamp
  await seed(store, 'usage.2.jsonl', [markerLine('add', S, 'controversial', { ts: OLDER })]);
  await seed(store, 'usage.jsonl', [linkLine('add', S, T, 'related')]);
  const fresh = await store.readAnnotationUsage(store.projectKey);
  assert.deepEqual(fresh.events.map(e => e.marker ?? e.type), ['outdated', 'controversial', 'related']); // append order across generations, never timestamp order
  assert.deepEqual(fresh.row, row(key, 3, { filesConsidered: 3 }));
  // Numeric but noncanonical names, a directory and a junction are skipped files; their content is never replayed.
  await seed(store, 'usage.01.jsonl', [markerLine('add', S, 'outdated')]);
  await seed(store, 'usage.0.jsonl', [markerLine('add', S, 'outdated')]);
  await seed(store, 'usage.99999999999999999999.jsonl', [markerLine('add', S, 'outdated')]);
  await fs.mkdir(usagePath(store, 'usage.3.jsonl'));
  const elsewhere = join(root, 'elsewhere');
  await fs.mkdir(elsewhere);
  await fs.writeFile(join(elsewhere, 'usage.4.jsonl'), markerLine('add', S, 'outdated') + '\n');
  await fs.symlink(elsewhere, usagePath(store, 'usage.4.jsonl'), 'junction');
  const unsafe = await store.readAnnotationUsage(store.projectKey);
  assert.deepEqual(unsafe.row, row(key, 3, { filesConsidered: 3, skippedFiles: 5 }));
  // Missing usage.jsonl when not enumerated is normal (e.g. after rotation); an empty reservation is harmless.
  await fs.rm(usagePath(store));
  await fs.writeFile(usagePath(store, 'usage.5.jsonl'), '');
  const rotated = await store.readAnnotationUsage(store.projectKey);
  assert.deepEqual(rotated.row, row(key, 2, { filesConsidered: 3, skippedFiles: 5 }));
  assert.equal((await store.annotationStatus()).annotationCoverage.complete, false); // the unsafe files remain an omission
  await fs.rm(usagePath(store, 'usage.01.jsonl')); await fs.rm(usagePath(store, 'usage.0.jsonl'));
  await fs.rm(usagePath(store, 'usage.99999999999999999999.jsonl')); await fs.rmdir(usagePath(store, 'usage.3.jsonl'));
  await removeLink(usagePath(store, 'usage.4.jsonl'));
  assert.deepEqual(await store.annotationStatus(), { annotationEvents: 2, annotationCoverage: projectCoverage([row(key, 2, { filesConsidered: 3 })], true) });
  assert.deepEqual(await fs.readdir(elsewhere), ['usage.4.jsonl']); // the junction target was never touched
});

test('a symlinked usage log (file symlink) is a skipped file and is never followed', async t => {
  const { store, root } = await fixture(t);
  const S = SUBJECT(store.projectKey);
  await fs.mkdir(store.projectDir, { recursive: true });
  const real = join(root, 'real-log.jsonl');
  await fs.writeFile(real, markerLine('add', S, 'outdated') + '\n');
  await symlinkOrSkip(t, real, usagePath(store), 'file', 'usage log');
  assert.deepEqual(await store.readAnnotationUsage(store.projectKey), { events: [], row: row(store.projectKey, 0, { filesConsidered: 0, skippedFiles: 1 }) }); // never read, never followed
  await fs.rm(usagePath(store));
  await seed(store, 'usage.1.jsonl', [markerLine('add', S, 'controversial')]);
  await symlinkOrSkip(t, real, usagePath(store, 'usage.2.jsonl'), 'file', 'archive log');
  assert.deepEqual((await store.readAnnotationUsage(store.projectKey)).row, row(store.projectKey, 1, { skippedFiles: 1 }));
});

test('an archive listing cut marks the project truncated while usage.jsonl is still probed by name', { timeout: 90000 }, async t => {
  const { store } = await fixture(t);
  const S = SUBJECT(store.projectKey);
  await fs.mkdir(store.projectDir, { recursive: true });
  // Filler names sort before usage.jsonl, so the bounded listing is cut before ever enumerating it.
  const fillers = Array.from({ length: 4096 }, (_, i) => `f${String(i).padStart(4, '0')}.txt`);
  for (let i = 0; i < fillers.length; i += 256) await Promise.all(fillers.slice(i, i + 256).map(name => fs.writeFile(join(store.projectDir, name), '')));
  await seed(store, 'usage.jsonl', [markerLine('add', S, 'outdated')]);
  assert.deepEqual((await store.readAnnotationUsage(store.projectKey)).row, row(store.projectKey, 1, { truncated: true }));
  const status = await store.annotationStatus();
  assert.equal(status.annotationEvents, 1); // still observed through the probe
  assert.equal(status.annotationCoverage.complete, false); // but the listing cut is an omission
});

test('status is current-project only: a not-yet-created home is a normal empty result with no directory or lock; knowledge-off suppresses only the visible count', async t => {
  const { store, other } = await fixture(t);
  let locks = 0;
  const original = lockfile.lock;
  t.mock.method(lockfile, 'lock', (...args) => { locks++; return original(...args); });
  assert.deepEqual(await store.annotationStatus(), { annotationEvents: 0, annotationCoverage: projectCoverage([EMPTY_PROJECT(store.projectKey)], true) });
  assert.equal(locks, 0);
  assert.equal(await fs.readdir(join(store.dataDir, 'projects')).catch(e => e.code), 'ENOENT'); // no directory, no lock was created
  const a = (await store.write({ title: 'a', body: 'a' }, context)).entry;
  const q = (await other.write({ title: 'q', body: 'q' }, context)).entry;
  const k = (await store.distill({ title: 'k', body: 'k', sources: [a.id] }, context)).knowledge;
  await other.annotate(link(q.id, a.id, 'related', { target: { id: a.id, projectKey: store.projectKey } }), context); // an incoming edge, declared from the other home
  assert.equal((await store.annotationStatus()).annotationEvents, 0); // it is the other project's event, not this status
  assert.equal((await store.projectAnnotations([endpoint(a)])).states[0].related.length, 1); // yet visible to a's projection
  await store.annotate(marker(a.id, 'outdated'), context);
  await store.annotate(marker(k.id, 'controversial', { source: { id: k.id, layer: 'knowledge' } }), context);
  await store.annotate(link(a.id, k.id, 'related', { target: { id: k.id, layer: 'knowledge' } }), context);
  await store.annotate(link(a.id, q.id, 'same-task', { target: { id: q.id, projectKey: other.projectKey } }), context);
  assert.deepEqual(await store.annotationStatus(), { annotationEvents: 4, annotationCoverage: projectCoverage([row(store.projectKey, 4)], true) });
  // Knowledge off: only the two entries-only events are visible, while coverage still counts every replayed line.
  const scoped = await store.annotationStatus({ knowledgeLayer: false });
  assert.deepEqual(scoped, { annotationEvents: 2, annotationCoverage: projectCoverage([row(store.projectKey, 4)], true) });
});

test('a symlinked project home or projects root (junctions) is an unavailable replay and is never followed', async t => {
  const { store, root } = await fixture(t);
  const a = (await store.write({ title: 'a', body: 'a' }, context)).entry;
  await store.annotate(marker(a.id, 'outdated'), context);
  const key = store.projectKey, projects = join(root, 'projects'), home = join(projects, key), realHome = join(root, 'home-real');
  await fs.rename(home, realHome);
  await fs.symlink(realHome, home, 'junction');
  assert.equal((await fs.readdir(realHome)).includes('usage.jsonl'), true);
  assert.deepEqual(await store.annotationStatus(), { annotationEvents: null, annotationCoverage: projectCoverage([UNAVAILABLE(key)], false) });
  const projected = await store.projectAnnotations([endpoint(a)]);
  assert.deepEqual(projected.states, [presented(endpoint(a))]);
  assert.deepEqual(projected.annotationCoverage, storeCoverage([UNAVAILABLE(key)], { complete: false }));
  await assert.rejects(store.annotate(marker(a.id, 'outdated'), context), /^Error: ANNOTATION_SOURCE_UNRESOLVABLE$/);
  await removeLink(home); // removes the junction only
  assert.equal((await fs.readdir(realHome)).length, 2); // entries/ and usage.jsonl survived
  await fs.rename(realHome, home);
  // The projects root itself as a junction: the catalog listing is refused and the priority replay is unavailable.
  const realRoot = join(root, 'projects-real');
  await fs.rename(projects, realRoot);
  await fs.symlink(realRoot, projects, 'junction');
  assert.deepEqual(await store.annotationStatus(), { annotationEvents: null, annotationCoverage: projectCoverage([UNAVAILABLE(key)], false) });
  const rooted = await store.projectAnnotations([endpoint(a)]);
  assert.deepEqual(rooted.annotationCoverage, storeCoverage([UNAVAILABLE(key)], { complete: false, listingFailed: true }));
  await removeLink(projects);
  await fs.rename(realRoot, projects);
});

test('valid-key symlink and non-directory entries are catalog candidates: ordered, selected into an unavailable replay, never followed', async t => {
  const { store, root } = await fixture(t);
  const a = (await store.write({ title: 'a', body: 'a' }, context)).entry;
  await store.annotate(marker(a.id, 'outdated'), context);
  const projects = join(root, 'projects');
  const linkKey = '0'.repeat(64), fileKey = '1'.repeat(64);
  // A decoy home behind a junction holds an opinion about the subject: it must never be replayed through the link.
  const decoy = join(root, 'decoy');
  await fs.mkdir(decoy);
  await fs.writeFile(join(decoy, 'usage.jsonl'), markerLine('add', endpoint(a), 'controversial') + '\n');
  try { await fs.symlink(decoy, join(projects, linkKey), 'junction'); }
  catch (error) {
    if (process.platform === 'win32' && ['EPERM', 'EACCES', 'UNKNOWN', 'ENOTSUP'].includes(error.code)) return t.skip(`directory symlinks need privilege on this platform (${error.code})`);
    throw error;
  }
  await fs.writeFile(join(projects, fileKey), 'not a directory');
  await fs.mkdir(join(projects, '2'.repeat(64)));
  // Unselected, both entries are still listed in lexical order after the subject home, as unavailable rows.
  const listed = await store.projectAnnotations([endpoint(a)]);
  assert.deepEqual(listed.annotationCoverage, storeCoverage(
    [row(store.projectKey, 1), UNAVAILABLE(linkKey), UNAVAILABLE(fileKey), EMPTY_PROJECT('2'.repeat(64))],
    { complete: false }, // an unavailable candidate is never "fully observed"
  ));
  assert.deepEqual(listed.states, [presented(endpoint(a), { warnings: ['outdated'], warningDetails: [{ marker: 'outdated', agent: 'lead', at: (await seeded(store))[0].ts, holderCount: 1 }] })]); // the decoy opinion never surfaced
  assert.deepEqual(await fs.readdir(decoy), ['usage.jsonl']); // never followed: no lock file, nothing written through the link
  assert.equal(await fs.readFile(join(projects, fileKey), 'utf8'), 'not a directory'); // never turned into a home
  // Selected by subjects they are the same unavailable rows, in priority order — not missing rows.
  const selected = await store.projectAnnotations([{ projectKey: linkKey, layer: 'entries', id: ID_A }, { projectKey: fileKey, layer: 'entries', id: ID_A }]);
  assert.deepEqual(selected.annotationCoverage.projects, [UNAVAILABLE(linkKey), UNAVAILABLE(fileKey), EMPTY_PROJECT('2'.repeat(64)), row(store.projectKey, 1)]);
  assert.deepEqual(selected.states.map(s => s.warnings), [[], []]);
  assert.equal(selected.annotationCoverage.complete, false);
  // A symlink candidate takes a real slot in the bounded selection: with it present the last real home is a
  // known omission (the subject home, the junction and six real homes fill the eight slots); without it
  // that home replays and the catalog is complete again.
  await fs.unlink(join(projects, fileKey));
  for (const c of '2345678') await fs.mkdir(join(projects, c.repeat(64)), { recursive: true });
  const withLink = await store.projectAnnotations([endpoint(a)]);
  assert.deepEqual(withLink.annotationCoverage, storeCoverage(
    [row(store.projectKey, 1), UNAVAILABLE(linkKey), ...Array.from('234567', c => EMPTY_PROJECT(c.repeat(64)))],
    { complete: false, projectLimitReached: true }, // home '8' was bumped by the junction
  ));
  await removeLink(join(projects, linkKey)); // removes the junction only
  assert.deepEqual(await fs.readdir(decoy), ['usage.jsonl']);
  assert.deepEqual((await store.projectAnnotations([endpoint(a)])).annotationCoverage, storeCoverage([row(store.projectKey, 1), ...Array.from('2345678', c => EMPTY_PROJECT(c.repeat(64)))]));
});

test('lock and I/O failures make that replay unavailable without aborting sibling replays; status reports null events', async t => {
  const { store, other } = await fixture(t);
  const a = (await store.write({ title: 'a', body: 'a' }, context)).entry;
  const q = (await other.write({ title: 'q', body: 'q' }, context)).entry;
  await store.annotate(marker(a.id, 'outdated'), context);
  await other.annotate(marker(q.id, 'controversial'), context);
  const locked = Object.assign(Error('ELOCKED'), { code: 'ELOCKED' });
  const original = lockfile.lock;
  const lockMock = t.mock.method(lockfile, 'lock', (...args) => args[0] === store.projectDir ? Promise.reject(locked) : original(...args));
  const subjects = [endpoint(a), endpoint(q, 'entries', other.projectKey)];
  const mixed = await store.projectAnnotations(subjects);
  assert.deepEqual(mixed.annotationCoverage, storeCoverage([UNAVAILABLE(store.projectKey), row(other.projectKey, 1)], { complete: false }));
  assert.deepEqual(mixed.states.map(s => s.warnings), [[], ['controversial']]); // the healthy sibling stays visible
  assert.deepEqual(await store.annotationStatus(), { annotationEvents: null, annotationCoverage: projectCoverage([UNAVAILABLE(store.projectKey)], false) });
  lockMock.mock.restore();
  // An unclassified I/O failure inside the replay is unavailable too, never a throw and never a sibling failure.
  const open = fs.open;
  const ioMock = t.mock.method(fs, 'open', async (file, flags, ...args) => {
    if (file === usagePath(store) && flags === 'r') throw Object.assign(Error('EIO'), { code: 'EIO' });
    return open(file, flags, ...args);
  });
  syncBuiltinESMExports();
  t.after(() => { ioMock.mock.restore(); syncBuiltinESMExports(); });
  const failed = await store.projectAnnotations(subjects);
  assert.deepEqual(failed.annotationCoverage, storeCoverage([UNAVAILABLE(store.projectKey), row(other.projectKey, 1)], { complete: false }));
  assert.equal((await store.annotationStatus()).annotationEvents, null);
});

// ---- Step 3: fold and project a bounded neighborhood ----

test('fold: distinct session/agent opinions, actor-only removal, duplicate adds, independent reverse edges and the note of the most recent surviving add', async t => {
  const { store } = await fixture(t);
  const key = store.projectKey, S = SUBJECT(key), T = SUBJECT(key, ID_B);
  await seed(store, 'usage.jsonl', [
    markerLine('add', S, 'outdated', { sid: 's1', agent: 'lead' }),
    markerLine('add', S, 'outdated', { sid: 's2', agent: 'researcher' }),
    markerLine('remove', S, 'outdated', { sid: 's1', agent: 'lead' }), // withdraws only s1's opinion
    markerLine('add', S, 'controversial', { sid: 's3', agent: 'lead' }),
    markerLine('remove', S, 'controversial', { sid: 's3', agent: 'lead' }), // withdrawn by its only opinion
    markerLine('remove', S, 'controversial', { sid: 's4', agent: 'lead' }), // a remove without a prior add creates no state
    markerLine('add', S, 'controversial', { sid: 's3', agent: 'other' }), // same session, other agent: a distinct opinion
    markerLine('add', S, 'controversial', { sid: 's3', agent: 'other' }), // identical repeat: one visible effect
    linkLine('add', S, T, 'related', { sid: 's1', agent: 'lead', note: 'n1' }),
    linkLine('add', S, T, 'related', { sid: 's2', agent: 'lead', note: 'n2' }),
    linkLine('remove', S, T, 'related', { sid: 's1', agent: 'lead' }), // s1 withdraws; s2 keeps the edge alive
    linkLine('add', T, S, 'related', { sid: 's5', agent: 'lead' }), // an independently declared reverse edge is never merged
    linkLine('add', T, S, 'related', { sid: 's5', agent: 'lead' }), // duplicate
  ]);
  const first = await store.projectAnnotations([S, T]);
  assert.deepEqual(first.annotationCoverage, storeCoverage([row(key, 13)])); // one replay for the whole page
  // Provenance: one row per explicit warning in enum order — the latest surviving add of each key (s2's outdated, s3/other's
  // repeated controversial) with its holder count. s1's withdrawn adds are gone, and `other`'s identical repeat counts once.
  assert.deepEqual(first.states, [
    presented(S, { warnings: ['outdated', 'controversial'], related: [{ ...T, type: 'related', direction: 'outgoing', note: 'n2' }, { ...T, type: 'related', direction: 'incoming' }], warningDetails: [{ marker: 'outdated', agent: 'researcher', at: TS, holderCount: 1 }, { marker: 'controversial', agent: 'other', at: TS, holderCount: 1 }] }), // the reverse edge is visible from both ends
    presented(T, { related: [{ ...S, type: 'related', direction: 'outgoing' }, { ...S, type: 'related', direction: 'incoming', note: 'n2' }] }),
  ]);
  await fs.appendFile(usagePath(store), [
    markerLine('remove', S, 'outdated', { sid: 's2', agent: 'researcher' }), // the last opinion goes, so the warning goes
    linkLine('add', S, T, 'related', { sid: 's1', agent: 'lead' }), // a later note-less add: the newest surviving add owns the note
    linkLine('add', S, T, 'supersedes', { sid: 's1', agent: 'lead', note: 'old' }),
    linkLine('remove', S, T, 'supersedes', { sid: 's1', agent: 'lead' }),
    linkLine('add', S, T, 'supersedes', { sid: 's2', agent: 'lead' }), // a remove never hands its older note to a later add
  ].map(line => line + '\n').join(''));
  const second = await store.projectAnnotations([S]);
  assert.deepEqual(second.states[0].warnings, ['controversial']); // outdated lost its last opinion; controversial keeps s3/other's
  assert.deepEqual(second.states[0].warningDetails, [{ marker: 'controversial', agent: 'other', at: TS, holderCount: 1 }]); // and so its row goes with it
  assert.deepEqual(second.states[0].related, [
    { ...T, type: 'supersedes', direction: 'outgoing' }, // no note: s1's older noted add was withdrawn
    { ...T, type: 'related', direction: 'outgoing' }, // no note: the newest surviving add carries none
    { ...T, type: 'related', direction: 'incoming' }, // the independently declared reverse edge
  ]);
});

test('fold gaps: a repeated remove is harmless, withdrawing the newest note owner reveals the older surviving note, and an explicit contradictory marker stands apart from a projected one', async t => {
  const { store } = await fixture(t);
  const key = store.projectKey, S = SUBJECT(key), T = SUBJECT(key, ID_B), N = SUBJECT(key, 'e'.repeat(64));
  const append = async lines => fs.appendFile(usagePath(store), lines.map(line => line + '\n').join(''));
  // (i) A repeated remove by the same actor adds no visible state and is no negative opinion of its own.
  await seed(store, 'usage.jsonl', [markerLine('add', S, 'outdated', { sid: 's1' }), markerLine('remove', S, 'outdated', { sid: 's1' }), markerLine('remove', S, 'outdated', { sid: 's1' })]);
  const twice = await store.projectAnnotations([S]);
  assert.deepEqual(twice.states[0], presented(S)); // six presentation fields, all at their empty defaults
  assert.deepEqual(twice.annotationCoverage, storeCoverage([row(key, 3)])); // both removes are retained declarations
  // (ii) The note belongs to the most recent surviving add: withdrawing that owner reveals the older note.
  await seed(store, 'usage.jsonl', [linkLine('add', S, T, 'related', { sid: 's1', agent: 'lead', note: 'old' }), linkLine('add', S, T, 'related', { sid: 's2', agent: 'lead', note: 'new' })]);
  const related = async () => (await store.projectAnnotations([S])).states[0].related;
  assert.deepEqual(await related(), [{ ...T, type: 'related', direction: 'outgoing', note: 'new' }]);
  await append([linkLine('remove', S, T, 'related', { sid: 's2', agent: 'lead' })]);
  assert.deepEqual(await related(), [{ ...T, type: 'related', direction: 'outgoing', note: 'old' }]);
  await append([linkLine('remove', S, T, 'related', { sid: 's1', agent: 'lead' })]);
  assert.deepEqual(await related(), []);
  // (iii) An explicit contradictory marker and a contradicts edge coexist as one warning; withdrawing the
  // last edge opinion leaves the independent marker, and withdrawing the marker leaves the edge's projection.
  await seed(store, 'usage.jsonl', [markerLine('add', S, 'contradictory', { sid: 's1', agent: 'lead' }), linkLine('add', S, N, 'contradicts', { sid: 's1', agent: 'lead' }), linkLine('add', N, S, 'contradicts', { sid: 's2', agent: 'lead' })]);
  const warnings = async () => (await store.projectAnnotations([S])).states[0];
  const both = await warnings();
  assert.deepEqual(both.warnings, ['contradictory']); // listed once
  assert.deepEqual(both.related.map(r => [r.id, r.direction]), [[N.id, 'outgoing'], [N.id, 'incoming']]);
  await append([linkLine('remove', S, N, 'contradicts', { sid: 's1', agent: 'lead' }), linkLine('remove', N, S, 'contradicts', { sid: 's2', agent: 'lead' })]);
  const markerOnly = await warnings();
  assert.deepEqual(markerOnly.warnings, ['contradictory']); // the explicit marker stands on its own
  assert.deepEqual(markerOnly.related, []);
  await append([markerLine('remove', S, 'contradictory', { sid: 's1', agent: 'lead' })]);
  assert.deepEqual((await warnings()).warnings, []);
  await append([linkLine('add', S, N, 'contradicts', { sid: 's1', agent: 'lead' })]);
  assert.deepEqual((await warnings()).warnings, ['contradictory']); // and the edge alone projects it again
});

test('warnings follow the enum order; related sorts by type, then outgoing before incoming, then identity; contradictory is deduplicated with explicit markers', async t => {
  const { store } = await fixture(t);
  const key = store.projectKey;
  const X = SUBJECT(key, 'e'.repeat(64)), Xk = SUBJECT(key, 'e'.repeat(64), 'knowledge');
  const N = c => SUBJECT(key, c.repeat(64));
  await seed(store, 'usage.jsonl', [
    markerLine('add', X, 'controversial', { sid: 's1' }),
    markerLine('add', X, 'outdated', { sid: 's1' }),
    markerLine('add', X, 'controversial', { sid: 's2' }), // listed once
    linkLine('add', X, N('1'), 'contradicts', { sid: 's1' }),
    linkLine('add', N('2'), X, 'contradicts', { sid: 's1' }),
    linkLine('add', N('7'), X, 'contradicts', { sid: 's1' }),
    linkLine('add', N('3'), X, 'supersedes', { sid: 's1' }),
    linkLine('add', X, N('4'), 'supersedes', { sid: 's1' }),
    linkLine('add', X, N('5'), 'related', { sid: 's1' }),
    linkLine('add', N('6'), X, 'same-task', { sid: 's1' }),
    linkLine('add', X, Xk, 'related', { sid: 's1' }), // the same id in another layer is a different identity, not a self-link
    markerLine('add', Xk, 'outdated', { sid: 's1' }), // it belongs to the knowledge identity alone
    linkLine('add', Xk, N('9'), 'contradicts', { sid: 's1' }),
  ]);
  const { states } = await store.projectAnnotations([X, Xk]);
  assert.deepEqual(states, [
    {
      ...X, warnings: ['outdated', 'contradictory', 'controversial'],
      // Rows for the explicit markers only, in enum order: `contradictory` here is edge-derived alone and has no row.
      warningDetails: [{ marker: 'outdated', agent: 'lead', at: TS, holderCount: 1 }, { marker: 'controversial', agent: 'lead', at: TS, holderCount: 2 }],
      related: [
        { ...N('1'), type: 'contradicts', direction: 'outgoing' },
        { ...N('2'), type: 'contradicts', direction: 'incoming' },
        { ...N('7'), type: 'contradicts', direction: 'incoming' },
        { ...N('4'), type: 'supersedes', direction: 'outgoing' },
        { ...N('3'), type: 'supersedes', direction: 'incoming' },
        { ...N('5'), type: 'related', direction: 'outgoing' },
        { ...Xk, type: 'related', direction: 'outgoing' }, // same project, entries layer sorts before knowledge
        { ...N('6'), type: 'same-task', direction: 'incoming' },
      ],
      relatedTruncated: false,
      verified: [],
      verifiedTruncated: false,
    },
    {
      ...Xk, warnings: ['outdated', 'contradictory'], // the entries-layer markers never leak into the knowledge identity
      warningDetails: [{ marker: 'outdated', agent: 'lead', at: TS, holderCount: 1 }], // explicit-only, as on the entries identity
      related: [{ ...N('9'), type: 'contradicts', direction: 'outgoing' }, { ...X, type: 'related', direction: 'incoming' }],
      relatedTruncated: false,
      verified: [],
      verifiedTruncated: false,
    },
  ]);
  // Withdrawing every contradicts edge at X removes the projected warning, never the explicit markers.
  await fs.appendFile(usagePath(store), [
    linkLine('remove', X, N('1'), 'contradicts', { sid: 's1' }), linkLine('remove', N('2'), X, 'contradicts', { sid: 's1' }), linkLine('remove', N('7'), X, 'contradicts', { sid: 's1' }),
  ].map(line => line + '\n').join(''));
  assert.deepEqual((await store.projectAnnotations([X])).states[0].warnings, ['outdated', 'controversial']);
  // Conversely an explicit contradictory marker survives the withdrawal of every contradicts edge.
  await fs.appendFile(usagePath(store), linkLine('remove', Xk, N('9'), 'contradicts', { sid: 's1' }) + '\n' + markerLine('add', X, 'contradictory', { sid: 's1' }) + '\n');
  const after = await store.projectAnnotations([X, Xk]);
  assert.deepEqual(after.states.map(state => state.warnings), [['outdated', 'contradictory', 'controversial'], ['outdated']]);
});

test('related is clipped to 20 distinct relations with relatedTruncated — a display bound apart from replay completeness — while contradictory is still projected from a clipped edge', async t => {
  const { store } = await fixture(t);
  const key = store.projectKey, X = SUBJECT(key, 'e'.repeat(64));
  const ids = Array.from({ length: 25 }, (_, i) => i.toString(16).padStart(2, '0').repeat(32)); // lexical order equals numeric order
  await seed(store, 'usage.jsonl', ids.map(id => linkLine('add', X, SUBJECT(key, id), 'contradicts', { sid: 's1' })));
  const clipped = await store.projectAnnotations([X]);
  assert.equal(clipped.annotationCoverage.complete, true); // the replay itself was complete: clipping is display-only
  assert.deepEqual(clipped.states[0].warnings, ['contradictory']);
  assert.equal(clipped.states[0].relatedTruncated, true);
  assert.deepEqual(clipped.states[0].related.map(r => r.id), ids.slice(0, 20));
  // The five clipped edges were observed all along: once the first twenty are withdrawn they surface.
  await fs.appendFile(usagePath(store), ids.slice(0, 20).map(id => linkLine('remove', X, SUBJECT(key, id), 'contradicts', { sid: 's1' }) + '\n').join(''));
  const surfaced = await store.projectAnnotations([X]);
  assert.deepEqual(surfaced.states[0].warnings, ['contradictory']);
  assert.equal(surfaced.states[0].relatedTruncated, false);
  assert.deepEqual(surfaced.states[0].related.map(r => r.id), ids.slice(20));
});

test('incoming edges from a project with no page hit are visible; subjects dedupe to one sequential replay per project under one lock at a time', async t => {
  const { store, other } = await fixture(t);
  const a = (await store.write({ title: 'a', body: 'a' }, context)).entry;
  const b = (await store.write({ title: 'b', body: 'b' }, context)).entry;
  const k = (await store.distill({ title: 'k', body: 'k', sources: [a.id] }, context)).knowledge;
  const q = (await other.write({ title: 'q', body: 'q' }, context)).entry;
  const foreign = { id: a.id, projectKey: store.projectKey };
  await other.annotate(link(q.id, a.id, 'contradicts', { target: foreign }), context); // declared in the other home, pointing here
  await other.annotate(link(q.id, k.id, 'related', { target: { id: k.id, layer: 'knowledge', projectKey: store.projectKey } }), context);
  let locks = 0;
  const original = lockfile.lock;
  t.mock.method(lockfile, 'lock', (...args) => { locks++; return original(...args); });
  const page = await store.projectAnnotations([endpoint(a), endpoint(k, 'knowledge'), endpoint(b)]);
  assert.equal(locks, 2); // the subject home once for three subjects, then the neighbor home: never once per hit
  assert.deepEqual(page.annotationCoverage, storeCoverage([EMPTY_PROJECT(store.projectKey), row(other.projectKey, 2)])); // subjects first, then the catalog
  const from = { ...endpoint(q, 'entries', other.projectKey) };
  assert.deepEqual(page.states, [
    presented(endpoint(a), { warnings: ['contradictory'], related: [{ ...from, type: 'contradicts', direction: 'incoming' }] }), // edge-only contradictory: the warning, no warningDetails row
    presented(endpoint(k, 'knowledge'), { related: [{ ...from, type: 'related', direction: 'incoming' }] }), // cross-layer, cross-project
    presented(endpoint(b)),
  ]);
  assert.equal((await store.annotationStatus()).annotationEvents, 0); // status never discovers incoming relations from other projects
});

test('at most 8 projects replay — subjects first, then the catalog in lexical order — and every omission is flagged', async t => {
  const { store, root } = await fixture(t);
  const a = (await store.write({ title: 'a', body: 'a' }, context)).entry;
  const projects = join(root, 'projects');
  const home = async i => {
    const key = i.toString(16).padStart(64, '0');
    await fs.mkdir(join(projects, key), { recursive: true });
    await fs.writeFile(join(projects, key, 'usage.jsonl'), linkLine('add', SUBJECT(key, String(i % 10).repeat(64)), endpoint(a), 'related', { sid: 's1' }) + '\n');
  };
  for (let i = 0; i < 10; i++) await home(i); // ten neighbor homes, each declaring one incoming edge
  const capped = await store.projectAnnotations([endpoint(a)]);
  assert.deepEqual(capped.annotationCoverage, storeCoverage(
    [EMPTY_PROJECT(store.projectKey), ...Array.from({ length: 7 }, (_, i) => row(i.toString(16).padStart(64, '0'), 1))],
    { complete: false, projectLimitReached: true },
  )); // the subject home plus seven catalog homes: 8 in total
  assert.deepEqual(capped.states[0].related.map(r => r.id), Array.from({ length: 7 }, (_, i) => String(i).repeat(64))); // homes 7, 8, 9 were omitted: known, flagged, not "no annotations"
  // A cut catalog listing is a separate omission, and a subject home beyond the cut is still probed by its key.
  for (let i = 10; i < 110; i++) await fs.mkdir(join(projects, i.toString(16).padStart(64, '0')), { recursive: true }); // 111 entries: the listing stops at 100
  const far = 'f'.repeat(64);
  await fs.mkdir(join(projects, far), { recursive: true });
  await fs.writeFile(join(projects, far, 'usage.jsonl'), markerLine('add', SUBJECT(far, 'f'.repeat(64)), 'outdated', { sid: 's1' }) + '\n');
  const probed = await store.projectAnnotations([SUBJECT(far, 'f'.repeat(64))]);
  assert.equal(probed.annotationCoverage.listingTruncated, true);
  assert.equal(probed.annotationCoverage.projectLimitReached, true);
  assert.equal(probed.annotationCoverage.complete, false);
  assert.equal(probed.annotationCoverage.projects.length, 8);
  assert.deepEqual(probed.annotationCoverage.projects[0], row(far, 1)); // replayed first, beyond the listing cut
  assert.deepEqual(probed.states[0].warnings, ['outdated']);
});

test('knowledge-off hides every event involving a knowledge endpoint, including the contradiction it would project, while coverage stays physical', async t => {
  const { store } = await fixture(t);
  const key = store.projectKey;
  const X = SUBJECT(key, 'e'.repeat(64)), Xk = SUBJECT(key, 'e'.repeat(64), 'knowledge'), Yk = SUBJECT(key, 'd'.repeat(64), 'knowledge'), Z = SUBJECT(key, 'c'.repeat(64));
  await seed(store, 'usage.jsonl', [
    markerLine('add', X, 'outdated', { sid: 's1' }),
    markerLine('add', Xk, 'controversial', { sid: 's1' }),
    linkLine('add', X, Yk, 'contradicts', { sid: 's1' }), // the only contradiction is a cross-layer one
    linkLine('add', X, Z, 'related', { sid: 's1' }), // an entries-only edge stays visible either way
    linkLine('add', Xk, Z, 'related', { sid: 's1' }),
  ]);
  const on = await store.projectAnnotations([X, Xk]);
  assert.deepEqual(on.states[0].warnings, ['outdated', 'contradictory']); // projected from the cross-layer edge
  assert.deepEqual(on.states[0].related.map(r => [r.id[0], r.layer, r.direction]), [['d', 'knowledge', 'outgoing'], ['c', 'entries', 'outgoing']]);
  assert.deepEqual(on.states[1].warnings, ['controversial']);
  assert.deepEqual(on.states[1].related.map(r => [r.id[0], r.direction]), [['c', 'outgoing']]); // Xk's own edge; X's edges never cross identities
  const off = await store.projectAnnotations([X, Xk], { knowledgeLayer: false });
  assert.deepEqual(off.annotationCoverage, on.annotationCoverage); // the hidden events were replayed and their bytes counted
  assert.deepEqual(off.states, [
    presented(X, { warnings: ['outdated'], related: [{ ...Z, type: 'related', direction: 'outgoing' }], warningDetails: [{ marker: 'outdated', agent: 'lead', at: TS, holderCount: 1 }] }), // no contradictory: its only source was the hidden edge
    presented(Xk), // no knowledge identity is rendered at all
  ]);
});

test('an empty page is vacuous — no listing, no replay, no lock — and malformed subjects are a programming error', async t => {
  const { store, root } = await fixture(t);
  let locks = 0;
  const original = lockfile.lock;
  t.mock.method(lockfile, 'lock', (...args) => { locks++; return original(...args); });
  const bare = await createStore({ dataDir: join(root, 'nowhere'), directory: root, projectId: 'bare' }); // a data root that does not exist
  assert.deepEqual(await bare.projectAnnotations([]), { states: [], annotationCoverage: storeCoverage([]) });
  assert.deepEqual(await bare.annotationStatus(), { annotationEvents: 0, annotationCoverage: projectCoverage([EMPTY_PROJECT(bare.projectKey)], true) });
  assert.equal(await fs.readdir(join(root, 'nowhere')).catch(e => e.code), 'ENOENT'); // nothing was created
  assert.equal(locks, 0);
  for (const bad of [undefined, null, 'x', [null], [{ id: 'not-hex' }], [{ id: ID_A, layer: 'wiki' }], [{ id: ID_A, projectKey: 'x' }]]) {
    await assert.rejects(store.projectAnnotations(bad), /^Error: INVALID_(ANNOTATION|ID|LAYER|PROJECT)$/);
  }
});

test('linked records are not revalidated at read time: a deleted record leaves a dangling link, never a read failure', async t => {
  const { store } = await fixture(t);
  const savedA = await store.write({ title: 'a', body: 'a' }, context);
  const savedB = await store.write({ title: 'b', body: 'b' }, context);
  await store.annotate(link(savedA.entry.id, savedB.entry.id, 'supersedes', { note: 'replaced' }), context);
  await fs.rm(savedB.path);
  const projected = await store.projectAnnotations([endpoint(savedA.entry)]);
  assert.deepEqual(projected.states[0].related, [{ ...endpoint(savedB.entry), type: 'supersedes', direction: 'outgoing', note: 'replaced' }]);
  assert.equal(projected.annotationCoverage.complete, true);
});

test('annotate confirmation degrades honestly after a successful append: the append alone is success, never a retry instruction', async t => {
  const { store } = await fixture(t);
  const a = (await store.write({ title: 'a', body: 'a' }, context)).entry;
  // The projection itself throws: recorded, empty observations, the shared fallback coverage.
  const broken = t.mock.method(store, 'projectAnnotations', async () => { throw Error('REPLAY_FAILED'); });
  assert.deepEqual(await store.annotate(marker(a.id, 'outdated'), context), {
    recorded: true, source: endpoint(a), states: [presented(endpoint(a))], annotationCoverage: SNAPSHOT_FAILED, // the write is confirmed; the state carries the six default presentation fields
  });
  assert.equal((await seeded(store)).length, 1);
  broken.mock.restore();
  // The append took its lock, but the projection's lock is refused: recorded, an unavailable row, healthy-looking emptiness flagged.
  const original = lockfile.lock;
  let locks = 0;
  const refused = t.mock.method(lockfile, 'lock', (...args) => (++locks === 1 ? original(...args) : Promise.reject(Object.assign(Error('ELOCKED'), { code: 'ELOCKED' }))));
  const contended = await store.annotate(marker(a.id, 'controversial'), context);
  assert.equal(contended.recorded, true);
  assert.deepEqual(contended.annotationCoverage, storeCoverage([UNAVAILABLE(store.projectKey)], { complete: false }));
  assert.deepEqual(contended.states[0], presented(endpoint(a)));
  refused.mock.restore();
  assert.equal((await seeded(store)).length, 2); // each declaration appended exactly once
  // A lock cleanup failure after the append never turns into a write failure or a retry.
  const cleanup = t.mock.method(lockfile, 'lock', async (...args) => { const release = await original(...args); return async () => { await release(); throw Error('CLEANUP_FAILED'); }; });
  const released = await store.annotate(marker(a.id, 'outdated', { op: 'remove' }), context);
  assert.equal(released.recorded, true);
  assert.deepEqual(released.states[0].warnings, ['controversial']); // the owner withdrew its outdated marker
  cleanup.mock.restore();
  assert.equal((await seeded(store)).length, 3);
  // A global failure inside the projection (here a malformed replay result reaching the fold)
  // returns the shared fallback instead of throwing; a merely failing replay stays a per-project row.
  const nothing = t.mock.method(store, 'readAnnotationUsage', async () => ({ events: [{}], row: row(store.projectKey, 1) }));
  assert.deepEqual(await store.projectAnnotations([endpoint(a)]), { states: [presented(endpoint(a))], annotationCoverage: SNAPSHOT_FAILED });
  nothing.mock.restore();
  // An append failure propagates as the write failure it is, and nothing is recorded.
  const diskFull = t.mock.method(store, 'appendUsage', async () => { throw Error('DISK_FULL'); });
  await assert.rejects(store.annotate(marker(a.id, 'outdated'), context), /^Error: DISK_FULL$/);
  assert.equal((await seeded(store)).length, 3);
});

// ---- Privileged override (delta plan), step 1: capability handshake, wire shape, append and replay ----

test('override authority is identity with the provisioned symbol alone: no token, a boolean, a same-description or foreign symbol, a null, a boxed symbol or a token on add is INVALID_ANNOTATION before any I/O', async t => {
  const { store, root } = await fixture(t);
  const capability = Symbol('annotation override');
  const privileged = await provisioned(root, 'annotations-store', capability); // a provisioned twin over the same home
  const foreignToken = Symbol('annotation override');
  const twin = await provisioned(root, 'annotations-store', foreignToken);
  assert.equal(foreignToken.description, capability.description); // the description is identical; the identity is not
  const a = (await store.write({ title: 'a', body: 'a' }, context)).entry;
  await store.annotate(marker(a.id, 'outdated'), context); // s1's opinion, to be withdrawn
  const remove = marker(a.id, 'outdated', { op: 'remove' });
  const before = await rawUsage(store);
  const spoofs = [
    true, false, 'true', null, 0, {}, [], () => {}, capability.description, Object(capability), // a boxed symbol is still not the symbol
    Symbol('annotation override'), Symbol.for('annotation override'), foreignToken, // unrelated, registered, another store's
  ];
  for (const [index, spoof] of spoofs.entries()) { // a label by index: a boxed Symbol cannot be stringified
    await assert.rejects(privileged.annotate(remove, context, { overrideCapability: spoof }), error => error.message === 'INVALID_ANNOTATION', `spoof #${index} (${typeof spoof})`);
  }
  // A token on an add is refused like any other non-remove, before the source is even looked up.
  await assert.rejects(privileged.annotate(marker(a.id, 'controversial'), context, { overrideCapability: capability }), /^Error: INVALID_ANNOTATION$/);
  // An unprovisioned store has nothing to match: not the real symbol, not a boolean, not a look-alike.
  for (const spoof of [capability, true, Symbol('annotation override')]) {
    await assert.rejects(store.annotate(remove, context, { overrideCapability: spoof }), /^Error: INVALID_ANNOTATION$/);
  }
  // A configured capability that is not a symbol can never be matched, not even by the very same value.
  const bogus = await provisioned(root, 'annotations-store', true);
  await assert.rejects(bogus.annotate(remove, context, { overrideCapability: true }), /^Error: INVALID_ANNOTATION$/);
  assert.equal(await rawUsage(store), before); // nothing was appended by any refused attempt
  assert.equal((await fs.readdir(store.projectDir)).includes('usage.lock'), false);
  // An omitted or undefined per-call capability is an ordinary actor-only remove — on the provisioned store, and
  // whatever the host agent is named: the store has no role list, the host alone decides who presents the symbol.
  const named = [[{ agent: 'lead', sessionID: 's2' }, undefined], [{ agent: 'loop-orchestrator', sessionID: 's3' }, {}], [{ agent: 'loop-orchestrator', sessionID: 's4' }, { overrideCapability: undefined }], [{ agent: 'build', sessionID: 's5' }, { knowledgeLayer: true }]];
  for (const [ctx, options] of named) {
    const plain = await privileged.annotate(remove, ctx, options);
    assert.equal('override' in plain, false);
    assert.deepEqual(plain.states[0].warnings, ['outdated']); // s1's add survives every other actor's remove
  }
  const plainLines = (await seeded(store)).slice(1);
  assert.deepEqual(plainLines.map(line => [line.op, line.sid, line.agent]), [['remove', 's2', 'lead'], ['remove', 's3', 'loop-orchestrator'], ['remove', 's4', 'loop-orchestrator'], ['remove', 's5', 'build']]);
  assert.deepEqual(plainLines.map(line => Object.keys(line)), Array.from({ length: 4 }, () => ['t', 'op', 'source', 'marker', 'sid', 'agent', 'ts'])); // no override key, the old key order
  // The matching symbol alone authorizes the key-wide withdrawal.
  const authorized = await privileged.annotate(remove, { agent: 'loop-orchestrator', sessionID: 's6' }, { overrideCapability: capability });
  assert.deepEqual([authorized.override, authorized.states[0].warnings], [true, []]); // s1's opinion went with it
  assert.deepEqual((await seeded(store)).at(-1), { t: 'marker', op: 'remove', source: endpoint(a), marker: 'outdated', sid: 's6', agent: 'loop-orchestrator', ts: (await seeded(store)).at(-1).ts, override: true });
  // A token is bound to its store instance, not to the home: the twin's token works on the twin and nowhere else.
  await store.annotate(marker(a.id, 'controversial'), context);
  assert.equal((await twin.annotate(marker(a.id, 'controversial', { op: 'remove' }), context, { overrideCapability: foreignToken })).override, true);
  await assert.rejects(privileged.annotate(marker(a.id, 'controversial', { op: 'remove' }), context, { overrideCapability: foreignToken }), /^Error: INVALID_ANNOTATION$/);
  assert.equal((await seeded(store)).length, 8); // 1 add, 4 plain removes, 1 override, 1 add, 1 override by the twin
});

test('authority never comes from tool args or host context: override and overrideCapability in args — even as undefined — are INVALID_ANNOTATION on any store, with nothing appended', async t => {
  const { store, root } = await fixture(t);
  const capability = Symbol('annotation override');
  const privileged = await provisioned(root, 'annotations-store', capability);
  const a = (await store.write({ title: 'a', body: 'a' }, context)).entry;
  await seed(store, 'usage.jsonl', [hitLine()]);
  const before = await rawUsage(store);
  const forged = [
    { ...marker(a.id, 'outdated'), override: true }, { ...marker(a.id, 'outdated'), override: false }, { ...marker(a.id, 'outdated'), override: undefined },
    { ...marker(a.id, 'outdated', { op: 'remove' }), override: true }, { ...marker(a.id, 'outdated', { op: 'remove' }), override: undefined },
    { ...marker(a.id, 'outdated'), overrideCapability: capability }, { ...marker(a.id, 'outdated'), overrideCapability: undefined },
    { ...marker(a.id, 'outdated', { op: 'remove' }), overrideCapability: capability },
    { ...link(a.id, ID_B, 'related'), override: true }, { ...link(a.id, ID_B, 'related'), overrideCapability: capability },
    { ...link(a.id, ID_B, 'related', { op: 'remove' }), override: true }, { ...link(a.id, ID_B, 'related', { op: 'remove' }), overrideCapability: capability },
  ];
  // A spoofed request is refused, never silently downgraded — not even when a genuine token accompanies it.
  for (const target of [store, privileged]) for (const args of forged) {
    await assert.rejects(target.annotate(args, context, { overrideCapability: capability }), error => error.message === 'INVALID_ANNOTATION', JSON.stringify(args) ?? String(args));
  }
  assert.equal(await rawUsage(store), before); // not a byte changed, and no lock residue
  assert.equal((await fs.readdir(store.projectDir)).includes('usage.lock'), false);
  // Fields on the host context that merely look like the capability grant nothing: the declaration stays ordinary.
  const decorated = await privileged.annotate(marker(a.id, 'outdated', { op: 'remove' }), { ...context, override: true, overrideCapability: capability, writerAgents: ['lead'] });
  assert.equal('override' in decorated, false);
  const [line] = (await seeded(store)).slice(1);
  assert.equal('override' in line, false);
  assert.deepEqual(Object.keys(line), ['t', 'op', 'source', 'marker', 'sid', 'agent', 'ts']);
});

test('the raw appendUsage branch never records an override: a pre-stamped marker or link event is INVALID_ANNOTATION whatever the value, and a fourth argument is not forwarded', async t => {
  const { store, root } = await fixture(t);
  const capability = Symbol('annotation override');
  const privileged = await provisioned(root, 'annotations-store', capability);
  const a = (await store.write({ title: 'a', body: 'a' }, context)).entry;
  const b = (await store.write({ title: 'b', body: 'b' }, context)).entry;
  const S = endpoint(a), T = endpoint(b);
  await seed(store, 'usage.jsonl', [hitLine()]);
  const before = await rawUsage(store);
  const markerEvent = { t: 'marker', op: 'remove', source: S, marker: 'outdated' };
  const linkEvent = { t: 'link', op: 'remove', source: S, target: T, type: 'related' };
  const stamped = [
    { ...markerEvent, override: true }, { ...markerEvent, override: false }, { ...markerEvent, override: null }, { ...markerEvent, override: 'true' }, { ...markerEvent, override: 1 }, { ...markerEvent, override: undefined },
    { ...markerEvent, op: 'add', override: true }, { ...markerEvent, op: 'add', override: false }, // the key is forbidden on an add regardless of value
    { ...linkEvent, override: true }, { ...linkEvent, override: false }, { ...linkEvent, override: true, note: 'x' }, // ... and no remove carries a note
    { ...linkEvent, op: 'add', override: true }, { ...linkEvent, op: 'add', override: true, note: 'n' },
  ];
  for (const target of [store, privileged]) for (const event of stamped) { // a provisioned store refuses raw stamps exactly like a plain one
    await assert.rejects(target.appendUsage(store.projectKey, event, context), error => error.message === 'INVALID_ANNOTATION', JSON.stringify(event));
  }
  assert.equal(await rawUsage(store), before);
  // A fourth argument is ignored, never forwarded to the stamping route: the remove lands as an ordinary one.
  const appended = await privileged.appendUsage(store.projectKey, markerEvent, context, true);
  assert.deepEqual(Object.keys(appended), ['t', 'op', 'source', 'marker', 'sid', 'agent', 'ts']);
  assert.equal('override' in appended, false);
  assert.deepEqual((await seeded(store)).slice(1), [appended]);
});

// An own but NON-enumerable property: invisible to Object.keys, to JSON.stringify and to a spread, yet
// present on the object the raw API receives. `{ ...event, override }` can never build one.
const hidden = (event, key, value) => {
  const copy = { ...event };
  Object.defineProperty(copy, key, { value, enumerable: false, writable: true, configurable: true });
  return copy;
};
const isHidden = (event, key) => Object.hasOwn(event, key) && !Object.keys(event).includes(key) && !Object.hasOwn(JSON.parse(JSON.stringify(event)), key);

test('a raw event cannot hide its override: an own non-enumerable override — any value, on a remove or an add, marker or link — is INVALID_ANNOTATION on any store, before any endpoint resolution, directory, lock or append', async t => {
  const { store, root } = await fixture(t);
  const capability = Symbol('annotation override');
  const privileged = await provisioned(root, 'annotations-store', capability);
  const a = (await store.write({ title: 'a', body: 'a' }, context)).entry;
  const b = (await store.write({ title: 'b', body: 'b' }, context)).entry;
  const S = endpoint(a), T = endpoint(b);
  await seed(store, 'usage.jsonl', [hitLine()]);
  await store.annotate(marker(a.id, 'outdated'), { agent: 'researcher', sessionID: 's0' }); // another actor's opinion, which only an override can withdraw
  const before = await rawUsage(store);
  const markerRemove = { t: 'marker', op: 'remove', source: S, marker: 'outdated' };
  const linkRemove = { t: 'link', op: 'remove', source: S, target: T, type: 'related' };
  const cases = [];
  for (const value of [true, false, undefined, null, 'true', 1, {}]) for (const base of [markerRemove, linkRemove, { ...markerRemove, op: 'add' }, { ...linkRemove, op: 'add', note: 'n' }]) cases.push(hidden(base, 'override', value));
  assert.equal(cases.length, 28);
  for (const event of cases) assert.ok(isHidden(event, 'override')); // the fixture is what it claims: carried, never enumerated, never serialized
  for (const target of [store, privileged]) for (const event of cases) { // a provisioned store refuses a hidden stamp exactly like a plain one
    await assert.rejects(target.appendUsage(store.projectKey, event, context), error => error.message === 'INVALID_ANNOTATION', `hidden override ${String(event.override)} on a ${event.t} ${event.op}`);
  }
  assert.equal(await rawUsage(store), before); // not a byte changed: no ordinary remove was recorded in its place, and no lock residue
  assert.equal((await fs.readdir(store.projectDir)).includes('usage.lock'), false);
  // The refusal precedes every filesystem step. On a home that was never created, a well-formed endpoint is
  // never resolved: the shape error comes back, not the unresolvable-endpoint error a lookup would raise,
  // the endpoint objects are never so much as inspected, and no directory, log or lock comes into existence.
  const virgin = await createStore({ dataDir: root, directory: root, projectId: 'annotations-virgin' });
  const watched = [];
  const guard = value => new Proxy(value, {
    get(target, key, receiver) { watched.push(`get ${String(key)}`); return Reflect.get(target, key, receiver); },
    has(target, key) { watched.push(`has ${String(key)}`); return Reflect.has(target, key); },
    ownKeys(target) { watched.push('ownKeys'); return Reflect.ownKeys(target); },
    getOwnPropertyDescriptor(target, key) { watched.push(`descriptor ${String(key)}`); return Reflect.getOwnPropertyDescriptor(target, key); },
  });
  const ghost = guard({ projectKey: virgin.projectKey, layer: 'entries', id: ID_C });
  for (const event of [hidden({ t: 'marker', op: 'remove', source: ghost, marker: 'outdated' }, 'override', true), hidden({ t: 'link', op: 'remove', source: ghost, target: guard({ projectKey: virgin.projectKey, layer: 'entries', id: ID_B }), type: 'related' }, 'override', false)]) {
    await assert.rejects(virgin.appendUsage(virgin.projectKey, event, context), error => error.message === 'INVALID_ANNOTATION');
  }
  assert.deepEqual(watched, []); // neither endpoint object was read, tested or listed
  assert.equal(await fs.readdir(virgin.projectDir).catch(e => e.code), 'ENOENT'); // no directory, no log, no lock was created
  // What the stricter enumeration must not disturb. The ordinary raw remove still records, key-less and
  // actor-only: the researcher's opinion survives it ...
  const ordinary = await store.appendUsage(store.projectKey, markerRemove, context);
  assert.deepEqual(Object.keys(ordinary), ['t', 'op', 'source', 'marker', 'sid', 'agent', 'ts']);
  assert.deepEqual((await store.projectAnnotations([S])).states[0].warnings, ['outdated']);
  // ... and the authorized route — the only writer of the field — still stamps it after the raw validation,
  // confirms it, and the line replays as the key-wide withdrawal it is.
  assert.equal((await privileged.annotate(marker(a.id, 'outdated', { op: 'remove' }), { agent: 'loop-orchestrator', sessionID: 's9' }, { overrideCapability: capability })).override, true);
  const stamped = (await seeded(store)).at(-1);
  assert.deepEqual([stamped.op, stamped.sid, stamped.agent, stamped.override, Object.keys(stamped).at(-1)], ['remove', 's9', 'loop-orchestrator', true, 'override']);
  assert.deepEqual((await store.projectAnnotations([S])).states[0].warnings, []);
});

test('the raw allowlist sees every own key: a hidden sid, agent, ts or unknown key — and a note hidden on a remove — is refused exactly like an enumerable one, with nothing appended', async t => {
  const { store } = await fixture(t);
  const a = (await store.write({ title: 'a', body: 'a' }, context)).entry;
  const b = (await store.write({ title: 'b', body: 'b' }, context)).entry;
  await seed(store, 'usage.jsonl', [hitLine()]);
  const before = await rawUsage(store);
  const add = { t: 'marker', op: 'add', source: endpoint(a), marker: 'outdated' };
  const cases = [
    [hidden(add, 'sid', 'spoof'), 'sid'], [hidden(add, 'agent', 'spoof'), 'agent'], [hidden(add, 'ts', TS), 'ts'], [hidden(add, 'bogus', 1), 'bogus'], // attribution comes from the host; no key outside the shape
    [hidden({ t: 'link', op: 'remove', source: endpoint(a), target: endpoint(b), type: 'related' }, 'note', 'x'), 'note'], // no remove carries a note, hidden or not
  ];
  for (const [event, key] of cases) {
    assert.ok(isHidden(event, key));
    await assert.rejects(store.appendUsage(store.projectKey, event, context), error => error.message === 'INVALID_ANNOTATION', `hidden ${key}`);
  }
  assert.equal(await rawUsage(store), before); // not a byte changed, and no lock residue
  assert.equal((await fs.readdir(store.projectDir)).includes('usage.lock'), false);
  // The branch's own stamping is untouched: the same keys are legal on the complete line it writes and replays.
  const recorded = await store.appendUsage(store.projectKey, add, context);
  assert.deepEqual(Object.keys(recorded), ['t', 'op', 'source', 'marker', 'sid', 'agent', 'ts']);
  assert.deepEqual((await seeded(store)).slice(1), [recorded]);
});

test('an authorized override appends exactly one attributed source-home line — override:true written last, after ts — with real sid/agent and a canonical server ts, and never touches a record byte', async t => {
  const { store, other, root } = await fixture(t);
  const capability = Symbol('annotation override');
  const privileged = await provisioned(root, 'annotations-store', capability);
  const a = (await store.write({ title: 'a', body: 'a' }, context)).entry;
  const k = (await store.distill({ title: 'k', body: 'k', sources: [a.id] }, context)).knowledge;
  const q = (await other.write({ title: 'q', body: 'q' }, context)).entry;
  const before = { p: await snapshot(store), q: await snapshot(other) };
  const orch = { agent: 'loop-orchestrator', sessionID: 'ses_orch' };
  // Marker: one line in the source home; the override is the last key on disk and in the confirmation.
  const flagged = await privileged.annotate(marker(a.id, 'outdated'), context); // an opinion to withdraw, by an ordinary add
  assert.deepEqual(Object.keys(flagged), ['recorded', 'source', 'states', 'annotationCoverage']); // a provisioned store adds nothing to an ordinary result
  const withdrawn = await privileged.annotate(marker(a.id, 'outdated', { op: 'remove' }), orch, { overrideCapability: capability });
  assert.deepEqual(Object.keys(withdrawn), ['recorded', 'source', 'states', 'annotationCoverage', 'override']); // override last; no target for a marker
  assert.deepEqual([withdrawn.recorded, withdrawn.override, withdrawn.source], [true, true, endpoint(a)]);
  assert.deepEqual(withdrawn.states, [presented(endpoint(a))]); // the cleared key leaves no warning and no detail row
  // The other home exists in the fixture (q below), so the catalog replays it too: an empty row after the subject home.
  assert.deepEqual(withdrawn.annotationCoverage, storeCoverage([row(store.projectKey, 2), EMPTY_PROJECT(other.projectKey)]));
  const lines = await seeded(store);
  assert.equal(lines.length, 2);
  assert.deepEqual(Object.keys(lines[1]), ['t', 'op', 'source', 'marker', 'sid', 'agent', 'ts', 'override']); // the documented on-disk key order
  assert.deepEqual([lines[1].t, lines[1].op, lines[1].source, lines[1].marker, lines[1].override], ['marker', 'remove', endpoint(a), 'outdated', true]);
  assert.deepEqual([lines[1].sid, lines[1].agent], ['ses_orch', 'loop-orchestrator']); // the removing actor, from the host context alone
  assert.equal(new Date(lines[1].ts).toISOString(), lines[1].ts);
  assert.ok(Math.abs(Date.parse(lines[1].ts) - Date.now()) < 60000);
  // The exact tail of the line: attribution, then the stamp, then nothing else.
  assert.ok((await rawUsage(store)).endsWith(`,"sid":"ses_orch","agent":"loop-orchestrator","ts":"${lines[1].ts}","override":true}\n`));
  // Link across layers: still one line, in the source home only; an absent host agent is recorded as null.
  const kTarget = { id: k.id, layer: 'knowledge' };
  await store.annotate(link(a.id, k.id, 'related', { target: kTarget, note: 'pair' }), context);
  const cut = await privileged.annotate({ kind: 'link', op: 'remove', source: { id: a.id }, target: kTarget, type: 'related' }, { sessionID: 's-anon' }, { overrideCapability: capability });
  assert.deepEqual(Object.keys(cut), ['recorded', 'source', 'target', 'states', 'annotationCoverage', 'override']);
  assert.deepEqual([cut.override, cut.source, cut.target], [true, endpoint(a), endpoint(k, 'knowledge')]);
  assert.deepEqual(cut.states, [presented(endpoint(a)), presented(endpoint(k, 'knowledge'))]);
  const cutLine = (await seeded(store))[3];
  assert.deepEqual(Object.keys(cutLine), ['t', 'op', 'source', 'target', 'type', 'sid', 'agent', 'ts', 'override']);
  assert.deepEqual([cutLine.sid, cutLine.agent, cutLine.override, 'note' in cutLine], ['s-anon', null, true, false]);
  // Link into another home: the event lives in the source home alone, never in the target's.
  const foreign = { id: q.id, projectKey: other.projectKey };
  const abroad = await store.annotate(link(a.id, q.id, 'supersedes', { target: foreign }), context);
  assert.deepEqual(Object.keys(abroad), ['recorded', 'source', 'target', 'states', 'annotationCoverage']); // an ordinary add never reports override
  await privileged.annotate({ kind: 'link', op: 'remove', source: { id: a.id }, target: foreign, type: 'supersedes' }, orch, { overrideCapability: capability });
  assert.equal((await seeded(store)).length, 6);
  await noUsage(other); // one event per declaration: no second line in the target's home
  assert.deepEqual(await snapshot(store), before.p); // raw and knowledge Markdown bytes are untouched
  assert.deepEqual(await snapshot(other), before.q);
  // The widest legal override line — every identity field at its maximum with six-byte escapes — stays under the unchanged cap.
  const widest = { sessionID: '\u0001'.repeat(256), agent: '\u0002'.repeat(128) };
  await privileged.annotate(link(a.id, k.id, 'contradicts', { target: kTarget }), widest);
  await privileged.annotate({ kind: 'link', op: 'remove', source: { id: a.id }, target: kTarget, type: 'contradicts' }, widest, { overrideCapability: capability });
  const wideLine = (await rawUsage(store)).trim().split('\n').at(-1);
  assert.ok(Buffer.byteLength(wideLine) <= 4608, `widest override line ${Buffer.byteLength(wideLine)}`);
  assert.ok(wideLine.endsWith('","override":true}'));
  assert.equal(',"override":true'.length, 16); // all the delta adds to a line, and a remove never carries a note
  // Every line is a retained declaration; the widest one replays under the production window.
  assert.deepEqual(await store.annotationStatus(), { annotationEvents: 8, annotationCoverage: projectCoverage([row(store.projectKey, 8)], true) });
  assert.deepEqual((await store.projectAnnotations([endpoint(k, 'knowledge')])).states[0], presented(endpoint(k, 'knowledge')));
  assert.equal((await fs.readdir(store.projectDir)).includes('usage.lock'), false);
});

test('the confirmation reports override:true only for a successfully appended override: it survives a failed projection, takes the private append route, keeps the strict endpoint checks, and a failed append records nothing', async t => {
  const { root } = await fixture(t);
  const capability = Symbol('annotation override');
  const store = await provisioned(root, 'annotations-store', capability);
  const a = (await store.write({ title: 'a', body: 'a' }, context)).entry;
  const b = (await store.write({ title: 'b', body: 'b' }, context)).entry;
  const authorized = { overrideCapability: capability };
  const remove = marker(a.id, 'outdated', { op: 'remove' });
  const unlink = { kind: 'link', op: 'remove', source: { id: a.id }, target: { id: b.id }, type: 'related' };
  await store.annotate(marker(a.id, 'outdated'), context);
  await store.annotate(link(a.id, b.id, 'related'), context);
  const empty = [presented(endpoint(a))];
  // The projection throws after the append: recorded, the shared fallback — and still an override.
  const broken = t.mock.method(store, 'projectAnnotations', async () => { throw Error('REPLAY_FAILED'); });
  assert.deepEqual(await store.annotate(remove, context, authorized), { recorded: true, source: endpoint(a), states: empty, annotationCoverage: SNAPSHOT_FAILED, override: true });
  assert.deepEqual(await store.annotate(unlink, context, authorized), { recorded: true, source: endpoint(a), target: endpoint(b), states: [...empty, presented(endpoint(b))], annotationCoverage: SNAPSHOT_FAILED, override: true });
  assert.equal((await seeded(store)).length, 4); // each appended exactly once
  broken.mock.restore();
  // Routing: the authorized override takes the private append route and never store.appendUsage ...
  const sealed = t.mock.method(store, 'appendUsage', async () => { throw Error('DISK_FULL'); });
  assert.equal((await store.annotate(remove, context, authorized)).override, true);
  await assert.rejects(store.annotate(remove, context), /^Error: DISK_FULL$/); // ... while an ordinary remove keeps the public path and its failure
  sealed.mock.restore();
  assert.equal((await seeded(store)).length, 5);
  // An override append that fails is the write failure it was: no result, no override, not a byte appended, no lock left.
  const before = await rawUsage(store);
  const originalOpen = fs.open;
  const diskFull = t.mock.method(fs, 'open', async (file, flags, ...args) => {
    if (file === usagePath(store) && flags === 'a+') throw Object.assign(Error('DISK_FULL'), { code: 'ENOSPC' });
    return originalOpen(file, flags, ...args);
  });
  syncBuiltinESMExports();
  t.after(() => { diskFull.mock.restore(); syncBuiltinESMExports(); });
  await assert.rejects(store.annotate(remove, context, authorized), /^Error: DISK_FULL$/);
  diskFull.mock.restore(); syncBuiltinESMExports();
  assert.equal(await rawUsage(store), before);
  assert.equal((await fs.readdir(store.projectDir)).includes('usage.lock'), false);
  // The authorized line passes the same final self-check as an ordinary one: a forced over-cap line is refused before the append.
  const forced = t.mock.method(Buffer, 'byteLength', () => 4609);
  t.after(() => forced.mock.restore());
  await assert.rejects(store.annotate(remove, context, authorized), /^Error: INVALID_ANNOTATION$/);
  forced.mock.restore();
  assert.equal(await rawUsage(store), before);
  // Strict endpoints hold for a privileged remove: both resolve before any append, source first.
  const ghost = ID_C;
  await assert.rejects(store.annotate(marker(ghost, 'outdated', { op: 'remove' }), context, authorized), /^Error: ANNOTATION_SOURCE_UNRESOLVABLE$/);
  await assert.rejects(store.annotate(link(ghost, a.id, 'related', { op: 'remove' }), context, authorized), /^Error: ANNOTATION_SOURCE_UNRESOLVABLE$/);
  await assert.rejects(store.annotate(link(a.id, ghost, 'related', { op: 'remove' }), context, authorized), /^Error: ANNOTATION_TARGET_UNRESOLVABLE$/);
  // Error precedence is unchanged: declaration, then context, then the capability, then I/O.
  await assert.rejects(store.annotate(marker(a.id, 'stale', { op: 'remove' }), context, authorized), /^Error: INVALID_ANNOTATION$/);
  await assert.rejects(store.annotate(marker('not-hex', 'outdated', { op: 'remove' }), context, authorized), /^Error: INVALID_ID$/);
  await assert.rejects(store.annotate(remove, { sessionID: '' }, authorized), /^Error: INVALID_ANNOTATION_CONTEXT$/);
  await assert.rejects(store.annotate(marker(ghost, 'outdated'), context, authorized), /^Error: INVALID_ANNOTATION$/); // a token on an add is refused before the lookup
  assert.equal(await rawUsage(store), before);
  // Defense in depth is kept on the authorized route too: annotate() and the private append branch each resolve every endpoint.
  const originalRead = fs.readFile;
  const reads = new Map();
  const counting = t.mock.method(fs, 'readFile', async (file, ...args) => { reads.set(file, (reads.get(file) ?? 0) + 1); return originalRead(file, ...args); });
  syncBuiltinESMExports();
  t.after(() => { counting.mock.restore(); syncBuiltinESMExports(); });
  assert.equal((await store.annotate(unlink, context, authorized)).override, true);
  assert.deepEqual([reads.get(join(store.projectDir, 'entries', `${a.id}.md`)), reads.get(join(store.projectDir, 'entries', `${b.id}.md`))], [2, 2]);
  assert.equal((await seeded(store)).at(-1).override, true);
});

test('replay is strict about override: legal true removes are accepted in append order; true on adds, non-true on removes and an override link remove with a note are skipped and make coverage incomplete; legacy replay and the usage summary equal the same log without the override', async t => {
  const { store } = await fixture(t);
  const key = store.projectKey, S = SUBJECT(key), T = SUBJECT(key, ID_B);
  const withOverride = [
    markerLine('add', S, 'outdated', { sid: 's1' }),
    markerLine('remove', S, 'outdated', { sid: 's2', agent: 'loop-orchestrator' }), // an old, field-less remove: actor-only whatever the agent is named
    markerLine('remove', S, 'outdated', { sid: 's3', agent: 'lead', override: true }), // legal
    linkLine('remove', S, T, 'related', { sid: 's3', agent: null, override: true }), // legal, a null host agent included
    hitLine(),
    rateLine(),
    markerLine('add', S, 'controversial', { override: true }), // illegal: override on an add
    linkLine('add', S, T, 'related', { override: true }), // illegal
    markerLine('add', S, 'controversial', { override: false }), // illegal: the key is forbidden on an add regardless of value
    markerLine('remove', S, 'outdated', { override: false }), // illegal: only the literal true
    markerLine('remove', S, 'outdated', { override: null }),
    markerLine('remove', S, 'outdated', { override: 'true' }),
    markerLine('remove', S, 'outdated', { override: 1 }),
    linkLine('remove', S, T, 'related', { note: 'x', override: true }), // illegal: no note on any remove, override or not
    linkLine('add', S, T, 'supersedes', { note: 'kept', sid: 's4' }), // an old-shape add that survives
    hitLine({ id: ID_B, sid: 's9' }),
  ];
  const illegal = 8, accepted = [0, 1, 2, 3, 14];
  await seed(store, 'usage.jsonl', withOverride);
  // The internal replay returns exactly the accepted declarations in append order, the valid override field preserved.
  const { events, row: replayed } = await store.readAnnotationUsage(key, RAISED);
  assert.deepEqual(events, accepted.map(i => JSON.parse(withOverride[i])));
  assert.deepEqual(events.map(event => event.override ?? null), [null, null, true, true, null]);
  assert.deepEqual(replayed, row(key, 5, { skippedLines: illegal })); // valid legacy lines neither skip nor take an annotation slot
  assert.deepEqual((await store.readAnnotationUsage(key, { ...RAISED, maxEvents: 5 })).row, row(key, 5, { skippedLines: illegal })); // exactly at the cap: not truncated
  // Projection and status: the override cleared s1's add key-wide; the skipped lines make both incomplete.
  const projected = await store.projectAnnotations([S, T]);
  assert.deepEqual(projected.states, [ // the override cleared s1's outdated add key-wide: no warning and no detail row survives it
    presented(S, { related: [{ ...T, type: 'supersedes', direction: 'outgoing', note: 'kept' }] }),
    presented(T, { related: [{ ...S, type: 'supersedes', direction: 'incoming', note: 'kept' }] }),
  ]);
  assert.equal(projected.annotationCoverage.complete, false);
  assert.deepEqual(await store.annotationStatus(), { annotationEvents: 5, annotationCoverage: projectCoverage([row(key, 5, { skippedLines: illegal })], false) });
  const legacy = await store.readUsage(key, RAISED);
  const summary = await store.usageSummary(key, RAISED);
  assert.deepEqual([legacy.events.map(event => event.t), legacy.coverage], [['hit', 'rate', 'hit'], { replayed: 3, truncated: false, filesConsidered: 1 }]);
  assert.deepEqual(summary.items.map(item => [item.id, item.hits, item.ratings.count, item.ratings.avg]), [[ID_A, 1, 1, 5], [ID_B, 1, 0, null]]);
  // The same log with the two legal overrides as plain removes: legacy replay and the usage summary are byte-for-byte the same ...
  await seed(store, 'usage.jsonl', withOverride.map((line, i) => i === 2 ? markerLine('remove', S, 'outdated', { sid: 's3', agent: 'lead' }) : i === 3 ? linkLine('remove', S, T, 'related', { sid: 's3', agent: null }) : line));
  assert.deepEqual(await store.readUsage(key, RAISED), legacy);
  assert.deepEqual(await store.usageSummary(key, RAISED), summary);
  // ... while the annotation fold differs exactly by the override: without it the same removes are actor-only, so a
  // writer-named agent's plain remove never withdraws s1's add, and the withdrawn opinion is still visible.
  assert.deepEqual((await store.projectAnnotations([S])).states[0].warnings, ['outdated']);
});

// ---- Privileged override (delta plan), step 2: the per-key reset in the fold ----

test('fold — marker override: one key-wide remove withdraws every session/agent opinion for that exact marker; other markers and identities survive; any actor declares again; empty and repeated removes change nothing visible', async t => {
  const { store, root } = await fixture(t);
  const capability = Symbol('annotation override');
  const privileged = await provisioned(root, 'annotations-store', capability);
  const a = (await store.write({ title: 'a', body: 'a' }, context)).entry;
  const b = (await store.write({ title: 'b', body: 'b' }, context)).entry;
  const k = (await store.distill({ title: 'k', body: 'k', sources: [a.id] }, context)).knowledge;
  const A = endpoint(a), B = endpoint(b), K = endpoint(k, 'knowledge');
  const as = (sessionID, agent) => ({ sessionID, agent });
  const show = async () => (await store.projectAnnotations([A, B, K])).states.map(state => state.warnings);
  // Three distinct opinions on (a, outdated), repeat adds included, beside other keys that must survive.
  await store.annotate(marker(a.id, 'outdated'), as('s1', 'lead'));
  await store.annotate(marker(a.id, 'outdated'), as('s2', 'researcher'));
  await store.annotate(marker(a.id, 'outdated'), as('s1', 'loop-implementer')); // the same session, another agent: another opinion
  await store.annotate(marker(a.id, 'outdated'), as('s2', 'researcher')); // a repeat add by the same actor
  await store.annotate(marker(a.id, 'controversial'), as('s2', 'researcher')); // another marker on the same record
  await store.annotate(marker(b.id, 'outdated'), as('s1', 'lead')); // the same marker on another record
  await store.annotate(marker(k.id, 'outdated', { source: { id: k.id, layer: 'knowledge' } }), as('s3', 'lead')); // the same id in another layer
  assert.deepEqual(await show(), [['outdated', 'controversial'], ['outdated'], ['outdated']]);
  const before = await snapshot(store);
  // One call from a fourth session clears all three opinions on (a, outdated) — and nothing else. The confirmation
  // covers the declaration's own subjects (a marker: its source), so the three-record view comes from the projection.
  const controversialAt = (await seeded(store))[4].ts; // the fifth line: researcher's surviving controversial add
  const override = await privileged.annotate(marker(a.id, 'outdated', { op: 'remove' }), as('s4', 'loop-orchestrator'), { overrideCapability: capability });
  // The cleared key leaves no warning and no row; the surviving controversial add keeps who and when; verified stays empty.
  assert.deepEqual([override.override, override.states], [true, [presented(A, { warnings: ['controversial'], warningDetails: [{ marker: 'controversial', agent: 'researcher', at: controversialAt, holderCount: 1 }] })]]);
  assert.deepEqual(await show(), [['controversial'], ['outdated'], ['outdated']]);
  // Knowledge off hides only the knowledge-identity events: the override on the entries identity is still in force, and
  // every line is still replayed and counted.
  const off = await store.projectAnnotations([A, K], { knowledgeLayer: false });
  assert.deepEqual(off.annotationCoverage, storeCoverage([row(store.projectKey, 8)]));
  assert.deepEqual(off.states.map(state => state.warnings), [['controversial'], []]);
  // The retained lines are untouched: seven adds, then one attributed override remove.
  const lines = await seeded(store);
  assert.equal(lines.length, 8);
  assert.ok(lines.slice(0, -1).every(line => line.op === 'add' && !('override' in line)));
  assert.deepEqual(lines.at(-1), { t: 'marker', op: 'remove', source: A, marker: 'outdated', sid: 's4', agent: 'loop-orchestrator', ts: lines.at(-1).ts, override: true });
  assert.deepEqual(await snapshot(store), before);
  // An ordinary remove by one of the cleared actors neither adds nor withdraws anything now.
  await store.annotate(marker(a.id, 'outdated', { op: 'remove' }), as('s2', 'researcher'));
  assert.deepEqual((await show())[0], ['controversial']);
  // Redclaration: a cleared actor and a brand-new agent are live again, as one visible effect.
  await store.annotate(marker(a.id, 'outdated'), as('s1', 'lead'));
  assert.deepEqual((await show())[0], ['outdated', 'controversial']);
  await store.annotate(marker(a.id, 'outdated'), as('s9', 'newcomer'));
  assert.deepEqual((await show())[0], ['outdated', 'controversial']);
  // The newcomer's own remove withdraws only the newcomer; the cleared actor's re-add stays.
  await store.annotate(marker(a.id, 'outdated', { op: 'remove' }), as('s9', 'newcomer'));
  assert.deepEqual((await show())[0], ['outdated', 'controversial']);
  // A repeated override clears that re-add; an empty override (nothing active) is a harmless no-op. Both append and both report.
  const repeated = await privileged.annotate(marker(a.id, 'outdated', { op: 'remove' }), as('s4', 'loop-orchestrator'), { overrideCapability: capability });
  assert.deepEqual([repeated.override, await show()], [true, [['controversial'], ['outdated'], ['outdated']]]);
  const empty = await privileged.annotate(marker(a.id, 'outdated', { op: 'remove' }), as('s5', 'loop-orchestrator'), { overrideCapability: capability });
  assert.deepEqual([empty.override, await show()], [true, [['controversial'], ['outdated'], ['outdated']]]);
  // Every remove is a retained declaration, visible or not: fourteen lines, all replayed, coverage complete.
  assert.equal((await seeded(store)).length, 14);
  assert.deepEqual(await store.annotationStatus(), { annotationEvents: 14, annotationCoverage: projectCoverage([row(store.projectKey, 14)], true) });
  assert.equal((await fs.readdir(store.projectDir)).includes('usage.lock'), false);
});

test('fold — link override: one directed edge is cleared for every actor while its reverse edge and other types survive; redeclaration is live and no overridden note ever resurfaces', async t => {
  const { store } = await fixture(t);
  const key = store.projectKey, S = SUBJECT(key), T = SUBJECT(key, ID_B);
  const append = async lines => fs.appendFile(usagePath(store), lines.map(line => line + '\n').join(''));
  await seed(store, 'usage.jsonl', [
    linkLine('add', S, T, 'related', { sid: 's1', agent: 'lead', note: 'old-1' }),
    linkLine('add', S, T, 'related', { sid: 's2', agent: 'researcher', note: 'old-2' }),
    linkLine('add', S, T, 'related', { sid: 's1', agent: 'other' }), // the same session, another agent: another opinion
    linkLine('add', T, S, 'related', { sid: 's3', agent: 'lead', note: 'reverse' }), // the reverse edge is another key
    linkLine('add', S, T, 'supersedes', { sid: 's1', agent: 'lead', note: 'other type' }), // another type is another key
    linkLine('remove', S, T, 'related', { sid: 's4', agent: 'loop-orchestrator', override: true }),
  ]);
  const view = await store.projectAnnotations([S, T]);
  assert.deepEqual(view.annotationCoverage, storeCoverage([row(key, 6)]));
  assert.deepEqual(view.states, [
    presented(S, { related: [{ ...T, type: 'supersedes', direction: 'outgoing', note: 'other type' }, { ...T, type: 'related', direction: 'incoming', note: 'reverse' }] }),
    presented(T, { related: [{ ...S, type: 'supersedes', direction: 'incoming', note: 'other type' }, { ...S, type: 'related', direction: 'outgoing', note: 'reverse' }] }),
  ]);
  // Redclaration by a cleared actor and by a newcomer: live again, the latest surviving add owning the note.
  await append([
    linkLine('add', S, T, 'related', { sid: 's1', agent: 'lead' }), // the cleared actor, this time without a note
    linkLine('add', S, T, 'related', { sid: 's9', agent: 'newcomer', note: 'fresh' }),
  ]);
  assert.deepEqual((await store.projectAnnotations([S])).states[0].related, [
    { ...T, type: 'supersedes', direction: 'outgoing', note: 'other type' },
    { ...T, type: 'related', direction: 'outgoing', note: 'fresh' },
    { ...T, type: 'related', direction: 'incoming', note: 'reverse' },
  ]);
  // Withdrawing the newcomer's add reveals the cleared actor's note-less re-add — never 'old-1' or 'old-2'.
  await append([linkLine('remove', S, T, 'related', { sid: 's9', agent: 'newcomer' })]);
  assert.deepEqual((await store.projectAnnotations([S])).states[0].related.filter(relation => relation.type === 'related' && relation.direction === 'outgoing'), [{ ...T, type: 'related', direction: 'outgoing' }]);
});

test('fold — post-override note precedence: an unnoted later add hides a noted survivor, actor-removing it reveals that survivor, and no pre-override note resurfaces', async t => {
  const { store } = await fixture(t);
  const key = store.projectKey, S = SUBJECT(key), T = SUBJECT(key, ID_B);
  const append = async lines => fs.appendFile(usagePath(store), lines.map(line => line + '\n').join(''));
  const outgoing = async () => (await store.projectAnnotations([S])).states[0].related.filter(relation => relation.type === 'related');
  await seed(store, 'usage.jsonl', [
    linkLine('add', S, T, 'related', { sid: 's1', agent: 'lead', note: 'pre' }), // pre-override: gone for good
    linkLine('remove', S, T, 'related', { sid: 's4', agent: 'loop-orchestrator', override: true }),
    linkLine('add', S, T, 'related', { sid: 's2', agent: 'researcher', note: 'post' }), // a surviving post-override add
    linkLine('add', S, T, 'related', { sid: 's3', agent: 'lead' }), // a later, unnoted add hides it
  ]);
  assert.deepEqual(await outgoing(), [{ ...T, type: 'related', direction: 'outgoing' }]); // no note at all: never a fallback to an overridden add
  await append([linkLine('remove', S, T, 'related', { sid: 's3', agent: 'lead' })]); // actor-only: reveals the surviving post-override note
  assert.deepEqual(await outgoing(), [{ ...T, type: 'related', direction: 'outgoing', note: 'post' }]);
  await append([linkLine('remove', S, T, 'related', { sid: 's2', agent: 'researcher' })]); // the last opinion goes
  assert.deepEqual(await outgoing(), []);
  // Neither remove kind hands a note on: an override between a noted add and a later unnoted one leaves the later one note-less.
  await seed(store, 'usage.jsonl', [
    linkLine('add', S, T, 'related', { sid: 's5', agent: 'lead', note: 'kept' }),
    linkLine('remove', S, T, 'related', { sid: 's4', agent: 'loop-orchestrator', override: true }),
    linkLine('add', S, T, 'related', { sid: 's6', agent: 'lead' }),
  ]);
  assert.deepEqual(await outgoing(), [{ ...T, type: 'related', direction: 'outgoing' }]);
  assert.equal((await store.projectAnnotations([S])).annotationCoverage.complete, true);
});

test('fold — append order across generations beats timestamps for an override and for the re-add that follows it', async t => {
  const { store } = await fixture(t);
  const key = store.projectKey, S = SUBJECT(key), T = SUBJECT(key, ID_B);
  const stamp = (extra = {}) => ({ sid: 's4', agent: 'loop-orchestrator', override: true, ...extra });
  const edges = async () => (await store.projectAnnotations([S, T])).states.map(state => [state.warnings, state.related.length]);
  // The newer timestamps sit in the older generation: the overrides in the newer generation still win.
  await seed(store, 'usage.1.jsonl', [linkLine('add', S, T, 'related', { sid: 's1', ts: TS }), markerLine('add', S, 'outdated', { sid: 's1', ts: TS })]);
  await seed(store, 'usage.jsonl', [linkLine('remove', S, T, 'related', stamp({ ts: OLDER })), markerLine('remove', S, 'outdated', stamp({ ts: OLDER }))]);
  const physical = await store.readAnnotationUsage(key, RAISED);
  assert.deepEqual(physical.events.map(event => [event.op, event.override ?? null, event.ts]), [['add', null, TS], ['add', null, TS], ['remove', true, OLDER], ['remove', true, OLDER]]); // append order across generations, never timestamp order
  assert.deepEqual(physical.row, row(key, 4, { filesConsidered: 2 }));
  assert.deepEqual(await edges(), [[[], 0], [[], 0]]);
  // The mirror image: the override in the older generation, a later add carrying an older timestamp in the newer one.
  await seed(store, 'usage.1.jsonl', [linkLine('remove', S, T, 'related', stamp({ ts: TS }))]);
  await seed(store, 'usage.jsonl', [linkLine('add', S, T, 'related', { sid: 's1', ts: OLDER })]);
  assert.deepEqual(await edges(), [[[], 1], [[], 1]]); // the later add is live again whatever its timestamp says
  // Inside one archive: an add, its override, and a re-add — with the current log empty.
  await seed(store, 'usage.1.jsonl', [linkLine('add', S, T, 'related', { sid: 's1', ts: TS }), linkLine('remove', S, T, 'related', stamp({ ts: OLDER })), linkLine('add', S, T, 'related', { sid: 's2', ts: OLDER })]);
  await fs.writeFile(usagePath(store), '');
  assert.deepEqual(await edges(), [[[], 1], [[], 1]]);
});

test('fold — contradictory under overrides: a surviving contradicts edge projects on both endpoints, an explicit marker and an edge never clear each other, and a clipped edge still projects', async t => {
  const { store } = await fixture(t);
  const key = store.projectKey, S = SUBJECT(key), N = SUBJECT(key, 'e'.repeat(64));
  const append = async lines => fs.appendFile(usagePath(store), lines.map(line => line + '\n').join(''));
  const withdrawEdge = (source, target) => linkLine('remove', source, target, 'contradicts', { sid: 's9', agent: 'loop-orchestrator', override: true });
  const withdrawMarker = () => markerLine('remove', S, 'contradictory', { sid: 's9', agent: 'loop-orchestrator', override: true });
  const both = async () => (await store.projectAnnotations([S, N])).states.map(state => [state.warnings, state.related.map(relation => relation.direction)]);
  await seed(store, 'usage.jsonl', [
    markerLine('add', S, 'contradictory', { sid: 's1', agent: 'lead' }), // an explicit marker on S alone
    linkLine('add', S, N, 'contradicts', { sid: 's1', agent: 'lead' }),
    linkLine('add', N, S, 'contradicts', { sid: 's2', agent: 'researcher' }), // the reverse edge is another key
  ]);
  assert.deepEqual(await both(), [[['contradictory'], ['outgoing', 'incoming']], [['contradictory'], ['outgoing', 'incoming']]]); // listed once on each
  // Withdrawing one direction leaves the other: both endpoints still warn.
  await append([withdrawEdge(S, N)]);
  assert.deepEqual(await both(), [[['contradictory'], ['incoming']], [['contradictory'], ['outgoing']]]);
  // Withdrawing the other direction drops the edge-derived warning everywhere; the explicit marker on S stands alone.
  await append([withdrawEdge(N, S)]);
  assert.deepEqual(await both(), [[['contradictory'], []], [[], []]]);
  // A re-declared edge projects the warning on both endpoints again — N included, where no marker was ever declared
  // (S→N is outgoing from S and incoming to N).
  await append([linkLine('add', S, N, 'contradicts', { sid: 's3', agent: 'newcomer' })]);
  assert.deepEqual(await both(), [[['contradictory'], ['outgoing']], [['contradictory'], ['incoming']]]);
  // Overriding the explicit marker cannot clear the edge-derived warning ...
  await append([withdrawMarker()]);
  assert.deepEqual(await both(), [[['contradictory'], ['outgoing']], [['contradictory'], ['incoming']]]);
  // ... so the link-derived warning outlives its explicit marker's override; only withdrawing the edge removes it.
  await append([withdrawEdge(S, N)]);
  assert.deepEqual(await both(), [[[], []], [[], []]]);
  // And the explicit marker outlives the edge's withdrawal: declared again, it is the sole source.
  await append([markerLine('add', S, 'contradictory', { sid: 's4', agent: 'lead' }), linkLine('add', S, N, 'contradicts', { sid: 's4', agent: 'lead' }), withdrawEdge(S, N)]);
  assert.deepEqual(await both(), [[['contradictory'], []], [[], []]]);
  // The display bound is by exact key: clearing the twenty visible edges surfaces the five clipped ones, contradictory throughout.
  const X = SUBJECT(key, 'c'.repeat(64));
  const ids = Array.from({ length: 25 }, (_, i) => i.toString(16).padStart(2, '0').repeat(32)); // lexical order equals numeric order
  await seed(store, 'usage.jsonl', ids.map(id => linkLine('add', X, SUBJECT(key, id), 'contradicts', { sid: 's1' })));
  const clipped = await store.projectAnnotations([X]);
  assert.deepEqual([clipped.states[0].warnings, clipped.states[0].relatedTruncated, clipped.states[0].related.length], [['contradictory'], true, 20]);
  await append(ids.slice(0, 20).map(id => linkLine('remove', X, SUBJECT(key, id), 'contradicts', { sid: 's9', agent: 'loop-orchestrator', override: true })));
  const surfaced = await store.projectAnnotations([X]);
  assert.deepEqual([surfaced.states[0].warnings, surfaced.states[0].relatedTruncated, surfaced.states[0].related.map(relation => relation.id)], [['contradictory'], false, ids.slice(20)]);
  assert.deepEqual(surfaced.annotationCoverage, storeCoverage([row(key, 45)])); // the display bound never touches coverage
});

// ---- Step 4: mixed-log lock and rotation behavior ----

test('append order across generations wins over timestamps', async t => {
  const { store } = await fixture(t);
  const S = SUBJECT(store.projectKey), T = SUBJECT(store.projectKey, ID_B);
  await seed(store, 'usage.1.jsonl', [linkLine('add', S, T, 'related', { ts: TS })]); // the older file carries the newer timestamp
  await seed(store, 'usage.jsonl', [linkLine('remove', S, T, 'related', { ts: OLDER })]);
  const physical = await store.readAnnotationUsage(store.projectKey, RAISED);
  assert.deepEqual(physical.events.map(e => [e.op, e.ts]), [['add', TS], ['remove', OLDER]]); // physical append order across generations
  assert.deepEqual(physical.row, row(store.projectKey, 2, { filesConsidered: 2 }));
  assert.deepEqual((await store.projectAnnotations([S, T])).states.map(s => s.related), [[], []]); // the later remove wins
  await seed(store, 'usage.1.jsonl', [linkLine('remove', S, T, 'related', { ts: TS })]);
  await seed(store, 'usage.jsonl', [linkLine('add', S, T, 'related', { ts: OLDER })]);
  assert.deepEqual((await store.projectAnnotations([S, T])).states.map(s => s.related.length), [1, 1]); // the later add wins
});

test('an annotation replay holds a stable snapshot while a declaring writer waits for the shared lock', { timeout: 10000 }, async t => {
  const { store } = await fixture(t);
  const a = (await store.write({ title: 'a', body: 'a' }, context)).entry;
  await store.annotate(marker(a.id, 'outdated'), context);
  const entered = Promise.withResolvers(), resume = Promise.withResolvers();
  const original = fs.open;
  let paused = false;
  const mock = t.mock.method(fs, 'open', async (file, flags, ...args) => {
    const handle = await original(file, flags, ...args);
    if (file === usagePath(store) && flags === 'r' && !paused) { paused = true; entered.resolve(); await resume.promise; }
    return handle;
  });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  const replay = store.projectAnnotations([endpoint(a)]);
  await entered.promise;
  let finished = false;
  const writer = store.annotate(marker(a.id, 'controversial'), context).then(() => { finished = true; });
  try {
    await Promise.race([writer, delay(150)]);
    assert.equal(finished, false, 'the writer must wait for the replay snapshot: the lock is never bypassed');
  } finally { resume.resolve(); }
  const snapshot = await replay;
  await writer;
  assert.deepEqual(snapshot.states[0].warnings, ['outdated']); // the snapshot predates the second declaration
  assert.deepEqual((await store.projectAnnotations([endpoint(a)])).states[0].warnings, ['outdated', 'controversial']);
});

test('an abandoned stale usage lock is recovered without changing retained declarations', async t => {
  const { store } = await fixture(t);
  const a = (await store.write({ title: 'a', body: 'a' }, context)).entry;
  await store.annotate(marker(a.id, 'outdated'), context);
  const path = join(store.projectDir, 'usage.lock');
  await fs.mkdir(path);
  const stale = new Date(Date.now() - 60000);
  await fs.utimes(path, stale, stale);
  const result = await store.annotate(marker(a.id, 'controversial'), context);
  assert.equal(result.recorded, true);
  assert.deepEqual(result.states[0].warnings, ['outdated', 'controversial']); // the retained declaration survived the recovery
  assert.equal(await fs.stat(path).catch(error => error.code), 'ENOENT');
  assert.equal((await seeded(store)).length, 2);
});

test('independent processes preserve every annotation and legacy append with per-writer order across rotations', { timeout: 120000 }, async t => {
  const root = await fs.mkdtemp(join(tmpdir(), 'journal-annotations-workers-'));
  const projectId = 'annotations-workers';
  const store = await createStore({ dataDir: root, directory: root, projectId });
  const moduleURL = new URL('../src/store.mjs', import.meta.url).href;
  const children = [];
  t.after(async () => {
    for (const child of children) if (child.exitCode === null) child.kill(); // terminate workers on failure
    await Promise.all(children.filter(child => child.exitCode === null).map(child => new Promise(resolve => child.once('exit', resolve))));
    await fs.rm(root, { recursive: true, force: true });
  });
  // Fixture records exist before any worker starts; a near-threshold current log forces rotation.
  const records = [];
  for (const w of [1, 2, 3]) records.push((await store.write({ title: `r${w}`, body: 'fixture record', idempotencyKey: `worker-${w}` }, { agent: 'lead', sessionID: 'fixture' })).entry);
  await fs.writeFile(usagePath(store), 'x'.repeat(MEBIBYTE) + '\n');
  const before = await snapshot(store);
  const steps = 41;
  await Promise.all([1, 2, 3].map(w => new Promise((resolve, reject) => {
    const code = `
      import assert from 'node:assert/strict';
      import { createStore } from ${JSON.stringify(moduleURL)};
      const store = await createStore({ directory: ${JSON.stringify(root)}, dataDir: ${JSON.stringify(root)}, projectId: ${JSON.stringify(projectId)} });
      const source = { id: ${JSON.stringify(records[w - 1].id)} };
      const subject = { projectKey: store.projectKey, layer: 'entries', id: source.id };
      for (let step = 0; step < ${steps}; step++) {
        await store.appendUsage(store.projectKey, { t: 'hit', id: source.id, layer: 'entries', q: true },
          { sessionID: 'worker-${w}-' + 'x'.repeat(9000), agent: String(step) });
        await store.annotate({ kind: 'marker', op: step % 2 ? 'remove' : 'add', source, marker: 'outdated' }, { sessionID: 'worker-${w}', agent: 'worker' });
        if (step % 10 === 0) {
          const { events } = await store.readAnnotationUsage(store.projectKey, { maxEvents: 20000, maxBytes: 32 * 1024 * 1024 });
          const mine = events.filter(event => event.sid === 'worker-${w}');
          assert.deepEqual(mine.map(event => event.op), mine.map((_, i) => i % 2 ? 'remove' : 'add')); // replay during writes: in order, none lost, none doubled
          await store.projectAnnotations([subject]); // the production projection under contention never throws
        }
      }
    `;
    const child = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'pipe'] });
    children.push(child);
    let output = '';
    child.stdout.on('data', data => { output += data; });
    child.stderr.on('data', data => { output += data; });
    child.once('error', reject);
    child.once('exit', code => code === 0 ? resolve() : reject(Error(`worker ${w} exited ${code}: ${output}`)));
  })));
  const total = 3 * steps;
  // Legacy view: every hit exactly once, each writer's steps in order, no annotation group and no truncation.
  const legacy = await store.readUsage(store.projectKey);
  assert.deepEqual(legacy.coverage, { replayed: total, truncated: false, filesConsidered: (await fs.readdir(store.projectDir)).filter(name => /^usage(\.\d+)?\.jsonl$/.test(name)).length });
  assert.equal(legacy.events.length, total);
  assert.equal(legacy.events.every(event => event.t === 'hit'), true);
  for (const record of records) {
    assert.deepEqual(legacy.events.filter(event => event.id === record.id).map(event => Number(event.agent)), Array.from({ length: steps }, (_, i) => i));
  }
  assert.deepEqual((await store.usageSummary(store.projectKey)).items.map(item => [item.hits, item.ratings.count]), records.map(() => [steps, 0]));
  // Annotation view beyond the production window: every declaration exactly once, per-writer order, across generations.
  const archives = (await fs.readdir(store.projectDir)).filter(name => /^usage\.\d+\.jsonl$/.test(name));
  assert.ok(archives.length >= 2, `archives: ${archives.length}`); // the preseed rotation plus at least one under load
  const replay = await store.readAnnotationUsage(store.projectKey, RAISED);
  assert.equal(replay.row.truncated, false);
  assert.equal(replay.row.skippedLines, 1); // only the preseeded garbage line
  assert.deepEqual([replay.events.length, new Set(replay.events.map(event => JSON.stringify(event))).size], [total, total]);
  for (const w of [1, 2, 3]) {
    const mine = replay.events.filter(event => event.sid === `worker-${w}`);
    assert.deepEqual(mine.map(event => event.op), mine.map((_, i) => i % 2 ? 'remove' : 'add'));
  }
  // Physical ordering on disk: every annotation line appears exactly once across all generations, in replay order.
  const physical = [];
  for (const name of ['usage.jsonl', ...archives.sort((a, b) => Number(b.slice(6, -6)) - Number(a.slice(6, -6)))]) {
    const text = await fs.readFile(usagePath(store, name), 'utf8');
    assert.ok(text.endsWith('\n'), `${name} ends on a line boundary`);
    for (const line of text.split('\n').slice(0, -1).reverse()) if (line.startsWith('{"t":"marker"')) physical.push(line);
  }
  assert.equal(new Set(physical).size, total);
  assert.deepEqual(physical, replay.events.map(event => JSON.stringify(event)).reverse()); // newest→oldest on disk equals the replay's append order reversed
  // Production view: each writer's newest declaration (an add) sits inside the 1 MiB window; older ones are cut and coverage says so.
  const view = await store.projectAnnotations(records.map(record => endpoint(record)));
  assert.deepEqual(view.states.map(state => state.warnings), records.map(() => ['outdated'])); // last-wins per writer is visible inside the window
  const logFiles = (await fs.readdir(store.projectDir)).filter(name => /^usage(\.\d+)?\.jsonl$/.test(name)).length;
  const { projects, ...flags } = view.annotationCoverage;
  assert.deepEqual([flags, projects.length], [{ scope: 'store', complete: false, listingTruncated: false, listingFailed: false, projectLimitReached: false }, 1]);
  const [seen] = projects;
  assert.deepEqual([seen.projectKey, seen.unavailable, seen.skippedFiles, seen.skippedLines], [store.projectKey, false, 0, 0]);
  assert.equal(seen.truncated, true); // the non-garbage log alone exceeds the 1 MiB production window: older declarations are cut, honestly flagged
  assert.ok(seen.replayed < total && seen.replayed >= records.length, `replayed ${seen.replayed} of ${total}`);
  assert.ok(seen.filesConsidered >= 1 && seen.filesConsidered <= logFiles);
  assert.equal((await fs.readdir(store.projectDir)).includes('usage.lock'), false); // no lock left behind
  assert.deepEqual(await snapshot(store), before); // the fixture records were never touched
});

// ---- Revision 2: marker provenance (warningDetails), verified attestations, and notes on a marker ----

// A timestamp newer than TS, so "the latest surviving add" (by append ordinal) and "the newest timestamp" can disagree.
const NEWER = '2026-10-18T00:00:00.000Z';

test('fold — warningDetails: one row per explicit warning in enum order with the exact keys {marker, agent, at, holderCount, note?}; the latest surviving add is chosen by append ordinal, never by timestamp or map order; identical display agents from other sessions count separately; agent may be null; sid never appears', async t => {
  const { store } = await fixture(t);
  const S = SUBJECT(store.projectKey);
  const state = async () => (await store.projectAnnotations([S])).states[0];
  const append = async lines => fs.appendFile(usagePath(store), lines.map(line => line + '\n').join(''));
  await seed(store, 'usage.jsonl', [
    markerLine('add', S, 'outdated', { sid: 'session-one', agent: 'lead', ts: TS }),
    markerLine('add', S, 'outdated', { sid: 'session-two', agent: 'lead', ts: TS }), // the same display agent from another session: a second holder
    markerLine('add', S, 'outdated', { sid: 'session-three', agent: null, ts: TS }), // a null host agent
    markerLine('add', S, 'outdated', { sid: 'session-four', agent: 'auditor', ts: OLDER }), // appended last, yet carrying an OLDER timestamp
  ]);
  // The last append wins whatever its timestamp says: the auditor's add is the latest surviving add of the key.
  assert.deepEqual((await state()).warningDetails, [{ marker: 'outdated', agent: 'auditor', at: OLDER, holderCount: 4 }]);
  // Never map order: the FIRST actor adds again, last. Its key keeps the first map slot, yet its add is now the latest one.
  await append([markerLine('add', S, 'outdated', { sid: 'session-one', agent: 'lead', ts: NEWER })]);
  assert.deepEqual((await state()).warningDetails, [{ marker: 'outdated', agent: 'lead', at: NEWER, holderCount: 4 }]);
  // Exact row keys and order, no note key when the add carried none — and the session id is never part of a projection.
  const shown = await state();
  assert.deepEqual(Object.keys(shown), STATE_KEYS);
  assert.deepEqual(shown.warningDetails.map(row => Object.keys(row)), [['marker', 'agent', 'at', 'holderCount']]);
  assert.equal(JSON.stringify(shown).includes('session-'), false);
  // Enum order with one row per warning, whatever the append order of the warnings themselves.
  await append([
    markerLine('add', S, 'controversial', { sid: 'session-five', agent: 'researcher', ts: NEWER }),
    markerLine('add', S, 'contradictory', { sid: 'session-five', agent: 'researcher' }),
  ]);
  assert.deepEqual((await state()).warningDetails.map(row => row.marker), ['outdated', 'contradictory', 'controversial']);
});

test('fold — warningDetails follow the surviving adds: a same-actor re-add replaces attribution and note entirely, an owner remove reveals the older surviving add, an unrelated remove changes nothing, and a writer override clears exactly that key while other markers and links survive and a later add is live', async t => {
  const { store, root } = await fixture(t);
  const capability = Symbol('annotation override');
  const privileged = await provisioned(root, 'annotations-store', capability);
  const a = (await store.write({ title: 'a', body: 'a' }, context)).entry;
  const b = (await store.write({ title: 'b', body: 'b' }, context)).entry;
  const A = endpoint(a), B = endpoint(b);
  const state = async () => (await store.projectAnnotations([A])).states[0];
  const append = async lines => fs.appendFile(usagePath(store), lines.map(line => line + '\n').join(''));
  await seed(store, 'usage.jsonl', [
    markerLine('add', A, 'controversial', { sid: 's1', agent: 'lead', note: 'first reason' }),
    markerLine('add', A, 'controversial', { sid: 's2', agent: 'researcher', note: 'other reason' }),
    markerLine('add', A, 'outdated', { sid: 's1', agent: 'lead' }), // another marker key on the same record
    linkLine('add', A, B, 'related', { sid: 's1', agent: 'lead', note: 'pair' }), // and a link
  ]);
  // A later add by the same actor replaces attribution and note entirely: none of its older note is kept.
  await append([markerLine('add', A, 'controversial', { sid: 's1', agent: 'lead' })]);
  assert.deepEqual((await state()).warningDetails, [
    { marker: 'outdated', agent: 'lead', at: TS, holderCount: 1 },
    { marker: 'controversial', agent: 'lead', at: TS, holderCount: 2 }, // no note key
  ]);
  await append([markerLine('add', A, 'controversial', { sid: 's1', agent: 'lead', note: 'second reason', ts: NEWER })]);
  assert.deepEqual((await state()).warningDetails[1], { marker: 'controversial', agent: 'lead', at: NEWER, holderCount: 2, note: 'second reason' });
  // An unrelated actor's remove changes nothing; the owner's remove deletes its own live add, so the older surviving add shows again.
  await append([markerLine('remove', A, 'controversial', { sid: 's9', agent: 'newcomer' })]);
  assert.deepEqual((await state()).warningDetails[1], { marker: 'controversial', agent: 'lead', at: NEWER, holderCount: 2, note: 'second reason' });
  await append([markerLine('remove', A, 'controversial', { sid: 's1', agent: 'lead' })]);
  assert.deepEqual((await state()).warningDetails, [
    { marker: 'outdated', agent: 'lead', at: TS, holderCount: 1 },
    { marker: 'controversial', agent: 'researcher', at: TS, holderCount: 1, note: 'other reason' },
  ]);
  // A writer's override clears exactly (A, controversial): the other marker key and the link survive, and the result says so.
  const override = await privileged.annotate(marker(a.id, 'controversial', { op: 'remove' }), { agent: 'loop-orchestrator', sessionID: 'orch' }, { overrideCapability: capability });
  assert.deepEqual([override.override, Object.keys(override).at(-1)], [true, 'override']); // the indicator stays the last key
  assert.deepEqual(override.states, [presented(A, { warnings: ['outdated'], related: [{ ...B, type: 'related', direction: 'outgoing', note: 'pair' }], warningDetails: [{ marker: 'outdated', agent: 'lead', at: TS, holderCount: 1 }] })]);
  // A later add, by anyone, is live again.
  await append([markerLine('add', A, 'controversial', { sid: 's7', agent: 'latecomer', note: 'rechecked' })]);
  assert.deepEqual((await state()).warningDetails.map(row => [row.marker, row.agent, row.holderCount]), [['outdated', 'lead', 1], ['controversial', 'latecomer', 1]]);
});

test('fold — verified is a positive, time-scoped attestation: rows are {agent, at, note?} newest append first; it coexists with outdated and neither withdraws the other; an ordinary remove withdraws only its actor; an override clears that key alone; a later attestation is live', async t => {
  const { store, root } = await fixture(t);
  const capability = Symbol('annotation override');
  const privileged = await provisioned(root, 'annotations-store', capability);
  const a = (await store.write({ title: 'a', body: 'a' }, context)).entry;
  const b = (await store.write({ title: 'b', body: 'b' }, context)).entry;
  const A = endpoint(a);
  const state = async () => (await store.projectAnnotations([A])).states[0];
  const as = (sessionID, agent) => ({ sessionID, agent });
  const orch = as('orch', 'loop-orchestrator');
  const noted = await store.annotate(marker(a.id, 'verified', { note: 'Against commit abc; 190/190 tests' }), as('s1', 'reviewer'));
  const stamps = (await seeded(store)).map(line => line.ts);
  assert.deepEqual([noted.recorded, noted.states[0].warnings, noted.states[0].verified], [true, [], [{ agent: 'reviewer', at: stamps[0], note: 'Against commit abc; 190/190 tests' }]]); // never a warning
  await store.annotate(marker(a.id, 'verified'), as('s2', 'reviewer')); // the same display agent from another session: a separate attestation
  await store.annotate(marker(a.id, 'verified'), { sessionID: 's3' }); // no host agent: null
  await store.annotate(marker(a.id, 'outdated'), as('s4', 'auditor'));
  stamps.push(...(await seeded(store)).slice(1).map(line => line.ts));
  const current = await state();
  assert.deepEqual(current.verified, [{ agent: null, at: stamps[2] }, { agent: 'reviewer', at: stamps[1] }, { agent: 'reviewer', at: stamps[0], note: 'Against commit abc; 190/190 tests' }]); // newest append first
  assert.deepEqual([current.warnings, current.verifiedTruncated], [['outdated'], false]); // verified and outdated coexist: neither clears the other
  // An unrelated actor's ordinary remove withdraws nothing; the owner's withdraws only its own attestation.
  await store.annotate(marker(a.id, 'verified', { op: 'remove' }), as('s9', 'newcomer'));
  assert.equal((await state()).verified.length, 3);
  await store.annotate(marker(a.id, 'verified', { op: 'remove' }), as('s3'));
  assert.deepEqual((await state()).verified.map(row => row.agent), ['reviewer', 'reviewer']);
  // A writer's override of `outdated` clears that key alone: every attestation and the link survive ...
  await store.annotate(link(a.id, b.id, 'related'), as('s1', 'reviewer'));
  const flagged = await privileged.annotate(marker(a.id, 'outdated', { op: 'remove' }), orch, { overrideCapability: capability });
  assert.deepEqual([flagged.override, flagged.states[0].warnings, flagged.states[0].verified.length, flagged.states[0].related.length], [true, [], 2, 1]);
  // ... and an override of `verified` clears the attestations alone: a re-declared outdated and the link stay intact.
  await store.annotate(marker(a.id, 'outdated'), as('s5', 'auditor'));
  const cleared = await privileged.annotate(marker(a.id, 'verified', { op: 'remove' }), orch, { overrideCapability: capability });
  assert.deepEqual([cleared.override, cleared.states[0].warnings, cleared.states[0].verified, cleared.states[0].verifiedTruncated, cleared.states[0].related.length], [true, ['outdated'], [], false, 1]);
  assert.deepEqual(cleared.states[0].warningDetails.map(row => [row.marker, row.agent, row.holderCount]), [['outdated', 'auditor', 1]]);
  // The ten retained lines so far: every add field-less, exactly the two writer removes stamped.
  const lines = await seeded(store);
  assert.deepEqual([lines.length, ...lines.map(line => [line.t, line.op, line.marker ?? line.type, line.override ?? null])], [
    10,
    ['marker', 'add', 'verified', null], ['marker', 'add', 'verified', null], ['marker', 'add', 'verified', null], ['marker', 'add', 'outdated', null],
    ['marker', 'remove', 'verified', null], ['marker', 'remove', 'verified', null], ['link', 'add', 'related', null],
    ['marker', 'remove', 'outdated', true], ['marker', 'add', 'outdated', null], ['marker', 'remove', 'verified', true],
  ]);
  // A later attestation is live again.
  const again = await store.annotate(marker(a.id, 'verified'), as('s6', 'latecomer'));
  assert.deepEqual(again.states[0].verified.map(row => row.agent), ['latecomer']);
});

test('fold — verified is capped at exactly 20 surviving holders, newest append first across generations and whatever the timestamps; verifiedTruncated flags one more; a withdrawn holder surfaces the cut one', async t => {
  const { store } = await fixture(t);
  const key = store.projectKey, S = SUBJECT(key);
  const holder = i => `holder-${String(i).padStart(2, '0')}`;
  // Exactly twenty holders over two generations: the OLDER generation carries the NEWER timestamps, and inside the current log
  // the OLDER timestamp is appended last. One display agent for all of them: every row differs by its note alone.
  await seed(store, 'usage.1.jsonl', Array.from({ length: 10 }, (_, i) => markerLine('add', S, 'verified', { sid: holder(i), agent: 'reviewer', ts: TS, note: `evidence-${i}` })));
  await seed(store, 'usage.jsonl', [
    ...Array.from({ length: 9 }, (_, i) => markerLine('add', S, 'verified', { sid: holder(i + 10), agent: 'reviewer', ts: OLDER, note: `evidence-${i + 10}` })),
    markerLine('add', S, 'verified', { sid: holder(19), agent: 'reviewer', ts: TS, note: 'evidence-19' }),
  ]);
  const page = await store.projectAnnotations([S]);
  const current = page.states[0];
  assert.deepEqual([current.verified.length, current.verifiedTruncated, page.annotationCoverage.complete], [20, false, true]); // exactly twenty: not truncated, and a complete replay
  assert.deepEqual(current.verified.map(row => row.note), Array.from({ length: 20 }, (_, i) => `evidence-${19 - i}`)); // append order across generations, never timestamp order
  assert.ok(current.verified.every(row => row.agent === 'reviewer' && Object.keys(row).join() === 'agent,at,note'));
  assert.deepEqual([current.warnings, current.warningDetails], [[], []]); // twenty attestations are still no warning
  const notes = async () => {
    const { verified, verifiedTruncated } = (await store.projectAnnotations([S])).states[0];
    return [verified.map(row => row.note), verifiedTruncated];
  };
  const append = line => fs.appendFile(usagePath(store), line + '\n');
  // A twenty-first holder: still twenty rows, now flagged — and the one cut is the OLDEST append (holder 0).
  await append(markerLine('add', S, 'verified', { sid: holder(20), agent: 'reviewer', note: 'evidence-20' }));
  assert.deepEqual(await notes(), [Array.from({ length: 20 }, (_, i) => `evidence-${20 - i}`), true]);
  // The newest holder withdraws its own attestation: the cut one surfaces again and the flag drops.
  await append(markerLine('remove', S, 'verified', { sid: holder(20), agent: 'reviewer' }));
  assert.deepEqual(await notes(), [Array.from({ length: 20 }, (_, i) => `evidence-${19 - i}`), false]);
  // Identical-looking rows are still separate attestations: twenty anonymous holders sharing one stamp.
  await fs.rm(usagePath(store, 'usage.1.jsonl'));
  await seed(store, 'usage.jsonl', Array.from({ length: 20 }, (_, i) => markerLine('add', S, 'verified', { sid: holder(i), ts: TS })));
  const alike = (await store.projectAnnotations([S])).states[0];
  assert.deepEqual([alike.verified.length, alike.verifiedTruncated, new Set(alike.verified.map(row => JSON.stringify(row))).size], [20, false, 1]);
  assert.deepEqual(alike.verified[0], { agent: 'lead', at: TS }); // {agent, at}: no note key when none was given
});

test('fold — contradictory detail is explicit-marker-only: an edge-derived warning has no row, a clipped or withdrawn edge never touches the row, the row never describes the edge, and related keeps its exact link shape', async t => {
  const { store } = await fixture(t);
  const key = store.projectKey, S = SUBJECT(key), N = SUBJECT(key, 'e'.repeat(64));
  const ids = Array.from({ length: 25 }, (_, i) => i.toString(16).padStart(2, '0').repeat(32)); // lexical order equals numeric order
  const append = async lines => fs.appendFile(usagePath(store), lines.map(line => line + '\n').join(''));
  const view = async () => (await store.projectAnnotations([S])).states[0];
  await seed(store, 'usage.jsonl', [linkLine('add', S, N, 'contradicts', { sid: 's1', agent: 'lead', note: 'edge note' })]);
  const edgeOnly = await view();
  assert.deepEqual([edgeOnly.warnings, edgeOnly.warningDetails, edgeOnly.related], [['contradictory'], [], [{ ...N, type: 'contradicts', direction: 'outgoing', note: 'edge note' }]]); // edge-only: the warning, no row, and the note stays on the link
  // An explicit marker beside twenty-six contradicts edges (six of them clipped): exactly one row, about the marker alone.
  await append(ids.map(id => linkLine('add', S, SUBJECT(key, id), 'contradicts', { sid: 's1', agent: 'lead' })));
  await append([markerLine('add', S, 'contradictory', { sid: 's2', agent: 'researcher', ts: NEWER, note: 'claim conflicts with the design' })]);
  let current = await view();
  assert.deepEqual([current.warnings, current.relatedTruncated, current.related.length], [['contradictory'], true, 20]);
  assert.deepEqual(current.warningDetails, [{ marker: 'contradictory', agent: 'researcher', at: NEWER, holderCount: 1, note: 'claim conflicts with the design' }]);
  assert.ok(current.related.every(relation => relation.note !== 'claim conflicts with the design')); // the marker's note never leaks into a relation
  for (const relation of current.related) assert.deepEqual(Object.keys(relation).filter(name => name !== 'note'), ['projectKey', 'layer', 'id', 'type', 'direction']); // the link shape is unchanged: no agent, at or holderCount
  // Withdrawing the marker leaves the edge-derived warning — with no row again.
  await append([markerLine('remove', S, 'contradictory', { sid: 's2', agent: 'researcher' })]);
  assert.deepEqual([(await view()).warnings, (await view()).warningDetails], [['contradictory'], []]);
  // Withdrawing every edge (a writer's override on each) leaves the re-declared marker and its row, relation-free.
  await append([
    markerLine('add', S, 'contradictory', { sid: 's3', agent: 'auditor' }),
    ...[N, ...ids.map(id => SUBJECT(key, id))].map(target => linkLine('remove', S, target, 'contradicts', { sid: 'orch', agent: 'loop-orchestrator', override: true })),
  ]);
  current = await view();
  assert.deepEqual([current.warnings, current.warningDetails, current.related, current.relatedTruncated], [['contradictory'], [{ marker: 'contradictory', agent: 'auditor', at: TS, holderCount: 1 }], [], false]);
  assert.equal((await store.projectAnnotations([S])).annotationCoverage.complete, true); // the display bound never touched coverage
});

test('defense in depth on marker notes: a disk note that is legal on the wire but would expand past the bound under projection redaction is omitted without dropping its row — no older note substituted — and a short secret-like disk note is re-redacted for display', async t => {
  const { store } = await fixture(t);
  const S = SUBJECT(store.projectKey);
  // 'Bearer x' (8 units) redacts to 'Bearer [REDACTED]' (17): twenty-eight of them are 251 units on disk and 503 once redacted.
  const expanding = 'Bearer x '.repeat(28).trim();
  assert.equal(expanding.length, 251);
  await seed(store, 'usage.jsonl', [
    markerLine('add', S, 'outdated', { sid: 's1', agent: 'lead', note: 'fine' }),
    markerLine('add', S, 'outdated', { sid: 's2', agent: 'researcher', note: expanding }), // the latest surviving add: its note cannot be displayed
    markerLine('add', S, 'verified', { sid: 's3', agent: 'auditor', note: expanding }),
    markerLine('add', S, 'controversial', { sid: 's1', agent: 'lead', note: 'see password: hunter2' }), // secret-like text that was never redacted on disk
  ]);
  const projected = await store.projectAnnotations([S]);
  assert.equal(projected.annotationCoverage.complete, true); // every line is valid: the omission is display-only, never a coverage signal
  const [state] = projected.states;
  assert.deepEqual(state.warningDetails, [
    { marker: 'outdated', agent: 'researcher', at: TS, holderCount: 2 }, // the row stays, its note is omitted, and NOT replaced by the older 'fine'
    { marker: 'controversial', agent: 'lead', at: TS, holderCount: 1, note: 'see password=[REDACTED]' },
  ]);
  assert.deepEqual(state.verified, [{ agent: 'auditor', at: TS }]); // the attestation row stays too, its note omitted
  assert.equal('note' in state.warningDetails[0], false);
  // Projection never writes: the stored lines keep their notes exactly as written.
  assert.deepEqual((await seeded(store)).map(line => line.note), ['fine', expanding, expanding, 'see password: hunter2']);
  // Once the expanding note's owner withdraws, the older surviving add shows again — with its own fine note.
  await fs.appendFile(usagePath(store), markerLine('remove', S, 'outdated', { sid: 's2', agent: 'researcher' }) + '\n');
  assert.deepEqual((await store.projectAnnotations([S])).states[0].warningDetails[0], { marker: 'outdated', agent: 'lead', at: TS, holderCount: 1, note: 'fine' });
});

test('fold — identity is the full (projectKey, layer, id): the same id in another layer or another project carries its own warnings, details and attestations, and knowledgeLayer=false hides the knowledge identity alone', async t => {
  const { store, other } = await fixture(t);
  const id = 'e'.repeat(64);
  const X = SUBJECT(store.projectKey, id), Xk = SUBJECT(store.projectKey, id, 'knowledge'), Xo = SUBJECT(other.projectKey, id);
  await seed(store, 'usage.jsonl', [
    markerLine('add', X, 'verified', { sid: 's1', agent: 'lead', note: 'entries evidence' }),
    markerLine('add', X, 'outdated', { sid: 's1', agent: 'lead', note: 'entries reason' }),
    markerLine('add', Xk, 'verified', { sid: 's2', agent: 'researcher', note: 'knowledge evidence' }),
    markerLine('add', Xk, 'controversial', { sid: 's2', agent: 'researcher' }),
  ]);
  await seed(other, 'usage.jsonl', [
    markerLine('add', Xo, 'verified', { sid: 's3', agent: 'auditor', note: 'other project evidence' }),
    markerLine('add', Xo, 'outdated', { sid: 's3', agent: 'auditor', note: 'other project reason' }),
  ]);
  const on = await store.projectAnnotations([X, Xk]);
  assert.deepEqual(on.states, [
    presented(X, { warnings: ['outdated'], warningDetails: [{ marker: 'outdated', agent: 'lead', at: TS, holderCount: 1, note: 'entries reason' }], verified: [{ agent: 'lead', at: TS, note: 'entries evidence' }] }),
    presented(Xk, { warnings: ['controversial'], warningDetails: [{ marker: 'controversial', agent: 'researcher', at: TS, holderCount: 1 }], verified: [{ agent: 'researcher', at: TS, note: 'knowledge evidence' }] }),
  ]); // the other project's home was replayed as a catalog candidate and matched neither subject
  assert.deepEqual(on.annotationCoverage.projects.map(row => row.projectKey), [store.projectKey, other.projectKey]);
  const abroad = await store.projectAnnotations([Xo]);
  assert.deepEqual([abroad.states[0].warnings, abroad.states[0].warningDetails, abroad.states[0].verified], [
    ['outdated'], [{ marker: 'outdated', agent: 'auditor', at: TS, holderCount: 1, note: 'other project reason' }], [{ agent: 'auditor', at: TS, note: 'other project evidence' }],
  ]);
  // Knowledge off hides the knowledge identity alone: the entries identity keeps its provenance, and coverage stays physical.
  const off = await store.projectAnnotations([X, Xk], { knowledgeLayer: false });
  assert.deepEqual(off.annotationCoverage, on.annotationCoverage);
  assert.deepEqual(off.states, [on.states[0], presented(Xk)]);
});

test('the raw append branch accepts a noted marker add: the note is re-redacted and must still fit the bound before any endpoint is resolved; the line serializes note before the stamps with override still last; a stamp, a capability or an unknown own key is refused before any I/O', async t => {
  const { store, root } = await fixture(t);
  const capability = Symbol('annotation override');
  const privileged = await provisioned(root, 'annotations-store', capability);
  const a = (await store.write({ title: 'a', body: 'a' }, context)).entry;
  const S = endpoint(a);
  const before = await snapshot(store);
  // A raw note with a secret is wire-valid (trimmed, bounded, well-formed) and is redacted again on the way in.
  const raw = await store.appendUsage(store.projectKey, { t: 'marker', op: 'add', source: S, marker: 'outdated', note: 'see password: hunter2' }, context);
  assert.deepEqual(Object.keys(raw), ['t', 'op', 'source', 'marker', 'note', 'sid', 'agent', 'ts']); // t, op, source, marker, [note,] sid, agent, ts
  assert.equal(raw.note, 'see password=[REDACTED]');
  const verified = await store.appendUsage(store.projectKey, { t: 'marker', op: 'add', source: S, marker: 'verified', note: 'Against commit abc' }, { sessionID: 's2', agent: null });
  assert.deepEqual([verified.marker, verified.note, verified.agent], ['verified', 'Against commit abc', null]);
  // An override remove of verified through the authorized route: override is still the last key, and no remove carries a note.
  const stamped = await privileged.annotate(marker(a.id, 'verified', { op: 'remove' }), context, { overrideCapability: capability });
  assert.equal(stamped.override, true);
  const lines = await seeded(store);
  assert.deepEqual(lines.map(line => Object.keys(line)), [
    ['t', 'op', 'source', 'marker', 'note', 'sid', 'agent', 'ts'],
    ['t', 'op', 'source', 'marker', 'note', 'sid', 'agent', 'ts'],
    ['t', 'op', 'source', 'marker', 'sid', 'agent', 'ts', 'override'],
  ]);
  assert.deepEqual([stamped.recorded, stamped.states[0].verified, stamped.states[0].warningDetails], [true, [], [{ marker: 'outdated', agent: 'lead', at: lines[0].ts, holderCount: 1, note: 'see password=[REDACTED]' }]]);
  assert.deepEqual(await snapshot(store), before); // record bytes untouched by all three declarations
  const log = await rawUsage(store);
  const expanding = 'Bearer x '.repeat(28).trim(); // 251 units on the wire, past the bound once redacted
  const ghost = { projectKey: S.projectKey, layer: 'entries', id: ID_C }; // well-formed, but no such record
  // The note bound is enforced before endpoint I/O: an expanding note fails INVALID_NOTE on an unresolvable source ...
  await assert.rejects(store.appendUsage(store.projectKey, { t: 'marker', op: 'add', source: ghost, marker: 'verified', note: expanding }, context), /^Error: INVALID_NOTE$/);
  // ... while a legal note on the same ghost source does reach the lookup.
  await assert.rejects(store.appendUsage(store.projectKey, { t: 'marker', op: 'add', source: ghost, marker: 'verified', note: 'fine' }, context), /^Error: ANNOTATION_SOURCE_UNRESOLVABLE$/);
  // Stamps, a capability and unknown own keys are refused before the endpoint object is so much as inspected.
  const watched = [];
  const guard = value => new Proxy(value, {
    get(target, key, receiver) { watched.push(`get ${String(key)}`); return Reflect.get(target, key, receiver); },
    has(target, key) { watched.push(`has ${String(key)}`); return Reflect.has(target, key); },
    ownKeys(target) { watched.push('ownKeys'); return Reflect.ownKeys(target); },
    getOwnPropertyDescriptor(target, key) { watched.push(`descriptor ${String(key)}`); return Reflect.getOwnPropertyDescriptor(target, key); },
  });
  const event = { t: 'marker', op: 'add', source: guard(ghost), marker: 'verified', note: 'n' };
  for (const refused of [
    { ...event, sid: 'spoof' }, { ...event, agent: 'spoof' }, { ...event, ts: TS }, { ...event, override: true }, { ...event, overrideCapability: capability },
    { ...event, kind: 'marker' }, hidden({ ...event, op: 'remove' }, 'note', 'n'),
  ]) {
    await assert.rejects(store.appendUsage(store.projectKey, refused, context), error => error.message === 'INVALID_ANNOTATION');
  }
  assert.deepEqual(watched, []); // neither endpoint object was read, tested or listed
  // The same shape without the offending key passes validation and fails only at the lookup (a fourth argument is not forwarded).
  await assert.rejects(privileged.appendUsage(store.projectKey, { ...event, marker: 'verified' }, context, true), /^Error: ANNOTATION_SOURCE_UNRESOLVABLE$/);
  assert.equal(await rawUsage(store), log); // exactly the three accepted lines: not a byte more
  assert.equal((await fs.readdir(store.projectDir)).includes('usage.lock'), false); // and no lock residue
});

test('a noted marker declaration is confirmed by its append alone: a late projection failure still returns recorded:true with the six default presentation fields, and the noted line is on disk', async t => {
  const { store } = await fixture(t);
  const a = (await store.write({ title: 'a', body: 'a' }, context)).entry;
  const broken = t.mock.method(store, 'projectAnnotations', async () => { throw Error('REPLAY_FAILED'); });
  const result = await store.annotate(marker(a.id, 'outdated', { note: 'why' }), context);
  assert.deepEqual([result.recorded, result.states, result.annotationCoverage, Object.keys(result)], [true, [presented(endpoint(a))], SNAPSHOT_FAILED, ['recorded', 'source', 'states', 'annotationCoverage']]);
  const [line] = await seeded(store); // exactly one line, carrying its note
  assert.deepEqual([line.op, line.marker, line.note], ['add', 'outdated', 'why']);
  broken.mock.restore();
  assert.deepEqual((await store.projectAnnotations([endpoint(a)])).states[0].warningDetails, [{ marker: 'outdated', agent: 'lead', at: line.ts, holderCount: 1, note: 'why' }]);
});
