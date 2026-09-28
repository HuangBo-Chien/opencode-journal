import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chunks } from '../src/embeddings.mjs';
import { createStore } from '../src/store.mjs';

test('token-aware chunks preserve full multilingual text and surrogate pairs', () => {
  const tokenizer = { encode: s => Array(Array.from(s).length * 2 + 2).fill(1) };
  const text = '這是修復經驗😀'.repeat(300);
  const output = chunks(tokenizer, text);
  assert.equal(output.join(''), text);
  assert.ok(output.every(s => s.isWellFormed() && tokenizer.encode(s).length <= 128));
});

test('bounded scans disclose incomplete results', async t => {
  const root = await mkdtemp(join(tmpdir(), 'journal-bounds-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = await createStore({ directory: root, dataDir: root });
  await store.write({ title: 'one', body: 'body' });
  await store.write({ title: 'two', body: 'body' });
  const scan = await store.scan({ maxEntries: 1 });
  assert.equal(scan.entries.length, 1);
  assert.equal(scan.truncated, true);
});
