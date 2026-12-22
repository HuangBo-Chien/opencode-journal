import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, parse } from 'node:path';
import test from 'node:test';
import legacy from '../src/index.mjs';

test('v2 loads the journal and preserves v1 records, role checks, and tool permissions', async t => {
  const root = await mkdtemp(join(tmpdir(), 'journal-v2-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const worktree = join(root, 'worktree');
  const directory = join(worktree, 'nested');
  await mkdir(directory, { recursive: true });
  await writeFile(join(worktree, '.git'), 'gitdir: /fixture/worktree');
  const options = { dataDir: join(root, 'store'), annotations: true, semanticSearch: false };
  const author = { sessionID: 'legacy-session', agent: 'lead', messageID: 'msg_legacy', id: 'call_legacy' };
  const original = await legacy({ worktree, directory }, options);
  const old = JSON.parse(await original.tool.journal_write.execute({ title: 'Before', body: 'V1 record' }, author));
  assert.equal(old.ok, true);

  const pluginURL = new URL('../src/v2/index.js', import.meta.url);
  const plugin = await import(pluginURL).then(module => module.default, error => {
    assert.fail(`OpenCode v2 entry could not load: ${error.message}`);
  });
  assert.equal(plugin.id, 'opencode-journal');
  const tools = new Map();
  const hooks = new Map();
  const permissions = [];
  const ctx = {
    options,
    location: { directory, project: { directory: worktree, canonical: worktree } },
    tool: { transform: async register => register({ add: tool => tools.set(tool.name, tool) }) },
    session: { hook: async (name, handler) => hooks.set(name, handler) },
    permission: { assert: async input => permissions.push(input) },
  };
  await plugin.setup(ctx);
  assert.deepEqual([...tools.keys()].sort(), [
    'journal_annotate', 'journal_distill', 'journal_rate', 'journal_read',
    'journal_search', 'journal_stats', 'journal_status', 'journal_write',
  ]);
  const system = [];
  await hooks.get('context')({ system });
  const previous = { system: [] };
  await original['experimental.chat.system.transform']({}, previous);
  assert.deepEqual(system, [{ type: 'text', text: previous.system[0] }]);
  assert.deepEqual(tools.get('journal_write').input.required, ['title', 'body']);
  const invoke = async (name, args, context = author) => JSON.parse((await tools.get(name).execute(args, context)).content);
  const found = await invoke('journal_read', { id: old.id });
  assert.equal(found.entry.body.trim(), 'V1 record');
  const denied = await invoke('journal_write', { title: 'Denied', body: 'Denial test' }, { ...author, agent: 'worker' });
  assert.equal(denied.code, 'JOURNAL_WRITE_ROLE_DENIED');
  const written = await invoke('journal_write', { title: 'After', body: 'V2 record' });
  assert.equal(written.ok, true);
  assert.equal(written.projectKey, old.projectKey);
  assert.equal((await invoke('journal_read', { id: written.id })).entry.body.trim(), 'V2 record');
  assert.deepEqual(permissions.at(-1), {
    sessionID: author.sessionID, agent: author.agent,
    source: { type: 'tool', messageID: author.messageID, id: author.id },
    action: 'journal_read', resources: ['*'], save: ['*'],
  });
  await assert.rejects(
    async () => {
      ctx.permission.assert = async () => { throw Error('Permission denied'); };
      await invoke('journal_write', { title: 'Blocked', body: 'Permission test' });
    }, /Permission denied/,
  );
  const records = await readdir(dirname(written.path));
  assert.equal(records.filter(name => name.endsWith('.md')).length, 2);

  tools.clear();
  hooks.clear();
  await plugin.setup({ ...ctx, options: { enabled: false } });
  assert.equal(tools.size, 0);
  assert.equal(hooks.size, 0);
});

test('v2 keeps the legacy drive-root journal for a location without version control', async t => {
  const root = await mkdtemp(join(tmpdir(), 'journal-v2-nonrepo-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const options = { dataDir: join(root, 'store'), semanticSearch: false, usageTracking: false };
  const author = { sessionID: 'fixture', agent: 'build' };
  const original = await legacy({ worktree: parse(root).root, directory: root }, options);
  const old = JSON.parse(await original.tool.journal_write.execute({ title: 'Before', body: 'Shared legacy record' }, author));
  assert.equal(old.ok, true);

  const { default: plugin } = await import('../src/v2/index.js');
  const tools = new Map();
  await plugin.setup({
    options,
    location: { directory: root, project: { directory: root, canonical: root } },
    tool: { transform: async register => register({ add: tool => tools.set(tool.name, tool) }) },
    session: { hook: async () => {} },
    permission: { assert: async () => {} },
  });
  const { content } = await tools.get('journal_read').execute({ id: old.id }, author);
  assert.equal(JSON.parse(content).entry?.body.trim(), 'Shared legacy record');
});

