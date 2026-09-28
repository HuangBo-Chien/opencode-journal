import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Plugin from '../src/index.mjs';

async function fixture(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'opencode-journal-plugin-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  return { root, plugin: await Plugin({ directory: root, worktree: root }, { dataDir: join(root, 'data'), semanticSearch: false, ...options }) };
}
const call = async (plugin, name, args = {}, agent = 'lead') => JSON.parse(await plugin.tool[name].execute(args, { agent, sessionID: 'test-session' }));

test('exactly four journal tools; fixed system note survives writes unchanged', async t => {
  const { root, plugin } = await fixture(t);
  assert.deepEqual(Object.keys(plugin.tool).sort(), ['journal_read', 'journal_search', 'journal_status', 'journal_write']);
  assert.deepEqual(await readdir(root), []); // no startup memory/journal/model initialization
  const before = { system: ['provider'] };
  const hook = plugin['experimental.chat.system.transform'];
  await hook({}, before);
  await hook({}, before);
  assert.equal(before.system.length, 2);
  const write = await call(plugin, 'journal_write', { title: '決策', body: 'worker 上限是並行數，不是任務總數', tags: ['decision'] });
  assert.equal(write.ok, true);
  const after = { system: ['provider'] };
  await hook({}, after);
  assert.deepEqual(after, before);
  const found = await call(plugin, 'journal_search', { query: '並行數' });
  assert.equal(found.hits.length, 1);
  assert.equal((await call(plugin, 'journal_read', { id: write.id })).entry.agent, 'lead');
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
  const { plugin } = await fixture(t, { writerAgents: ['custom-lead'] });
  assert.equal((await call(plugin, 'journal_write', { title: 'x', body: 'y' })).ok, false);
  assert.equal((await call(plugin, 'journal_write', { title: 'x', body: 'y' }, 'custom-lead')).ok, true);
});
