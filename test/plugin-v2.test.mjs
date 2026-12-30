import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, parse } from 'node:path';
import test from 'node:test';
import legacy from '../src/index.mjs';

// Pinned owner-declared guidance (2026-12-30): literals copied from the plan's "Stage 1 exact wording", never imported
// from src, so the V2 adapter is checked against the same bytes the V1 NOTE and description carry.
const KNOWLEDGE_NOTE = [
  'Distilled knowledge (kind=distilled) is derived and lossy — verify critical decisions against its sources. An owner-declared record (kind=owner-declared) identifies the user’s own statement — check the quoted source entry, not just the label.',
  'Before recording a rule or know-how the user mentions in passing, ask “要把這個記下來嗎？” and wait for consent. If the user explicitly asks you to remember this in the same turn, do not ask again.',
  'In the consent turn, the authorized lead must first use journal_write to quote the user verbatim, tagging the entry owner-declared plus rule or know-how. Then use journal_distill with kind=owner-declared, the same tags, only that entry ID in sources, and any knowledge IDs it replaces in supersedes.',
  'Only agents in distillerAgents may use journal_distill; on JOURNAL_DISTILL_ROLE_DENIED, pass findings to the lead or an authorized distiller instead of retrying.',
];
const DISTILL_DESCRIPTION = 'Create a durable knowledge record for the current project. Only agents in distillerAgents may use this tool. Set kind to distilled (default) for an inference from history or owner-declared for a user statement recorded with consent. Kind describes provenance, not authority. Every source must resolve to a raw entry in this project; for owner-declared knowledge, cite the entry quoting the user verbatim. Every supersedes target must resolve to knowledge in this project. Superseded records remain readable. Reuse idempotencyKey for an exact retry in the same session.';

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

// Invariant 23 (V2 side): the adapter forwards the owner guidance and the optional kind argument generically — draft-7
// without $schema, names and descriptions preserved, permission asserted before the legacy execute, the V1 JSON string
// wrapped as { content }, the NOTE emitted as context text parts — and a disabled layer registers exactly what V1 does.
test('V2 forwards owner guidance and optional kind with permission-first execution', async t => {
  const root = await mkdtemp(join(tmpdir(), 'journal-v2-owner-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const worktree = join(root, 'worktree');
  const directory = join(worktree, 'nested');
  await mkdir(directory, { recursive: true });
  await writeFile(join(worktree, '.git'), 'gitdir: /fixture/worktree');
  const options = { dataDir: join(root, 'store'), annotations: true, semanticSearch: false };
  const original = await legacy({ worktree, directory }, options);
  const { default: plugin } = await import('../src/v2/index.js');
  const setup = async opts => {
    const tools = new Map(), hooks = new Map(), permissions = [];
    const ctx = {
      options: opts,
      location: { directory, project: { directory: worktree, canonical: worktree } },
      tool: { transform: async register => register({ add: tool => tools.set(tool.name, tool) }) },
      session: { hook: async (name, handler) => hooks.set(name, handler) },
      permission: { assert: async input => permissions.push(input) },
    };
    await plugin.setup(ctx);
    return { ctx, tools, hooks, permissions };
  };
  const v2 = await setup(options);
  const distill = v2.tools.get('journal_distill');
  // Optional enum forwarded in the draft-7 input schema: no $schema, `kind` present with both values and not required.
  assert.equal('$schema' in distill.input, false);
  assert.deepEqual(distill.input.properties.kind, { type: 'string', enum: ['distilled', 'owner-declared'] });
  assert.deepEqual(distill.input.required, ['title', 'body', 'sources']);
  assert.deepEqual(v2.tools.get('journal_search').input.properties.offset, { type: 'integer', minimum: 0, maximum: 4000 });
  assert.deepEqual(v2.tools.get('journal_search').input.properties.layer, { type: 'string', enum: ['entries', 'knowledge'] });
  // Names, descriptions and codemode are preserved verbatim from V1, including the exact distill text and the search contract.
  assert.deepEqual([...v2.tools.keys()].sort(), Object.keys(original.tool).sort());
  for (const [name, definition] of Object.entries(original.tool)) {
    assert.equal(v2.tools.get(name).name, name);
    assert.equal(v2.tools.get(name).description, definition.description, name);
    assert.deepEqual(v2.tools.get(name).options, { codemode: false }, name);
  }
  assert.equal(distill.description, DISTILL_DESCRIPTION);
  assert.ok(v2.tools.get('journal_search').description.includes('layer=knowledge'));
  // NOTE parity as context text parts: the V2 context hook emits exactly the V1 NOTE, consent question included.
  const system = [];
  await v2.hooks.get('context')({ system });
  const previous = { system: [] };
  await original['experimental.chat.system.transform']({}, previous);
  assert.deepEqual(system, [{ type: 'text', text: previous.system[0] }]);
  assert.ok(system[0].text.includes(KNOWLEDGE_NOTE.join(' ')));
  // Permission-first: the host permission is asserted BEFORE the legacy execute runs, so a denial rejects and nothing
  // reaches the store — for the verbatim-quote write and for the owner-declared distill alike.
  const author = { sessionID: 'consent-session', agent: 'lead', messageID: 'msg_consent', id: 'call_consent' };
  const quote = { title: 'User rule (verbatim)', body: 'User said: run npm ci at the root only', tags: ['owner-declared', 'know-how'] };
  const owner = { title: 'npm ci at the root', body: 'run npm ci at the root only', tags: ['owner-declared', 'know-how'], kind: 'owner-declared', sources: ['a'.repeat(64)] };
  const deny = async (name, args) => {
    v2.ctx.permission.assert = async () => { throw Error('Permission denied'); };
    await assert.rejects(v2.tools.get(name).execute(args, author), /Permission denied/);
  };
  await deny('journal_write', quote);
  await deny('journal_distill', owner);
  assert.equal(await readdir(join(root, 'store')).catch(e => e.code), 'ENOENT'); // no store directory at all
  v2.ctx.permission.assert = async input => v2.permissions.push(input);
  const content = await v2.tools.get('journal_write').execute(quote, author);
  const written = JSON.parse(content.content); // the V1 JSON string wrapped as { content }
  assert.deepEqual([typeof content.content, written.ok, Object.keys(content).sort()], ['string', true, ['content']]);
  assert.deepEqual(v2.permissions.at(-1), {
    sessionID: author.sessionID, agent: author.agent,
    source: { type: 'tool', messageID: author.messageID, id: author.id },
    action: 'journal_write', resources: ['*'], save: ['*'],
  });
  // A role denial after a granted permission is the V1 code object, wrapped — not a throw — and writes nothing.
  const denied = JSON.parse((await distill.execute({ ...owner, sources: [written.id] }, { ...author, agent: 'worker' })).content);
  assert.deepEqual(denied, { ok: false, code: 'JOURNAL_DISTILL_ROLE_DENIED' });
  assert.equal(v2.permissions.at(-1).action, 'journal_distill');
  assert.equal(await readdir(join(dirname(dirname(written.path)), 'knowledge')).catch(e => e.code), 'ENOENT');
  // The authorized consent turn through V2: write, then distill citing that entry.
  const created = JSON.parse((await distill.execute({ ...owner, sources: [written.id] }, author)).content);
  assert.deepEqual([created.ok, created.created, created.projectKey === written.projectKey], [true, true, true]);
  await t.test('owner kind and the default mixed search round-trip through V2 (WP-1/WP-2 contract)', async () => {
    const read = JSON.parse((await v2.tools.get('journal_read').execute({ id: created.id, layer: 'knowledge' }, author)).content);
    assert.deepEqual([read.ok, read.layer, read.entry.kind, read.entry.sources], [true, 'knowledge', 'owner-declared', [written.id]]);
    const found = JSON.parse((await v2.tools.get('journal_search').execute({ query: 'npm ci' }, author)).content);
    assert.deepEqual(found.hits.map(h => `${h.layer}:${h.id === written.id ? 'quote' : 'knowledge'}`).sort(), ['entries:quote', 'knowledge:knowledge']);
  });
  // Disabled registration is identical to V1: no distill, no kind, offset 2000, no layer, no owner guidance, same NOTE.
  const offOptions = { ...options, knowledgeLayer: false };
  const originalOff = await legacy({ worktree, directory }, offOptions);
  const off = await setup(offOptions);
  assert.deepEqual([...off.tools.keys()].sort(), Object.keys(originalOff.tool).sort());
  assert.equal(off.tools.has('journal_distill'), false);
  assert.deepEqual(off.tools.get('journal_search').input.properties.offset, { type: 'integer', minimum: 0, maximum: 2000 });
  assert.equal('layer' in off.tools.get('journal_search').input.properties, false);
  for (const [name, definition] of Object.entries(originalOff.tool)) assert.equal(off.tools.get(name).description, definition.description, name);
  const offSystem = [];
  await off.hooks.get('context')({ system: offSystem });
  const offPrevious = { system: [] };
  await originalOff['experimental.chat.system.transform']({}, offPrevious);
  assert.deepEqual(offSystem, [{ type: 'text', text: offPrevious.system[0] }]);
  for (const text of ['kind=owner-declared', '要把這個記下來嗎', 'journal_distill', 'layer=knowledge', 'distillerAgents']) assert.equal(offSystem[0].text.includes(text), false, text);
});
