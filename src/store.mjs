import { createHash, randomUUID } from 'node:crypto';
import { mkdir, writeFile, readFile, appendFile, open, link, unlink, rename, realpath, lstat, opendir } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { homedir } from 'node:os';

export const hash = value => createHash('sha256').update(value).digest('hex');
const ID = /^[a-f0-9]{64}$/;
const MAX_FILE_BYTES = 128 * 1024;
const MAX_USAGE_BYTES = 1024 * 1024;
export const MAX_SOURCES = 32;
export const MAX_SUPERSEDES = 8;
// Reference resolution treats exactly these codes as "target unresolvable" (missing shape,
// corrupt or unreadable record). Anything else — a TypeError, an fs surprise — is a bug and
// must surface verbatim, never mask as a bad reference.
const RECORD_FAILURE = /^(CORRUPT_ENTRY|SYMLINK_DIRECTORY|INVALID_ENTRY_FILE|INVALID_ID|INVALID_PROJECT)$/;
export const DEFAULT_DATA_DIR = join(homedir(), '.config', 'opencode', 'opencode-journal');

export function redact(text) {
  return text.replace(/\bBearer\s+[^\s"']+/gi, 'Bearer [REDACTED]')
    .replace(/\b(api[_-]?key|password|secret|access[_-]?token)\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, '$1=[REDACTED]')
    .replace(/\bsk-[a-zA-Z0-9_-]{16,}/g, '[REDACTED]');
}
export function text(value, name, max) {
  if (typeof value !== 'string' || !value.trim() || value.length > max || !value.isWellFormed()) throw Error(`INVALID_${name}`);
  return value.trim();
}
function strings(value, name, count = 32, length = 512) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > count) throw Error(`INVALID_${name}`);
  return [...new Set(value.map(v => redact(text(v, name, length))))];
}
const contentFields = input => ({
  title: redact(text(input.title, 'TITLE', 512)),
  body: redact(text(input.body, 'BODY', 16000)),
  tags: strings(input.tags, 'TAGS', 16, 128),
  files: strings(input.files, 'FILES'),
});
export function validateInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error('INVALID_INPUT');
  return { ...contentFields(input), artifacts: strings(input.artifacts, 'ARTIFACTS') };
}
// Knowledge records share entry content validation but carry no artifacts.
function knowledgeContent(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error('INVALID_INPUT');
  return contentFields(input);
}
function validateId(id, name = 'ID') {
  if (typeof id !== 'string' || !ID.test(id)) throw Error(`INVALID_${name}`);
  return id;
}
// Reference arrays are set-like: counts are checked before dedup, then values are
// deduplicated and sorted so storage, digests and retry comparisons are order-insensitive.
function normalizeReferences(value, name, max, required) {
  if (value === undefined) {
    if (required) throw Error(`INVALID_${name}`);
    return [];
  }
  if (!Array.isArray(value) || (required && value.length === 0) || value.length > max) throw Error(`INVALID_${name}`);
  return [...new Set(value.map(v => validateId(v, name)))].sort();
}
// On-disk knowledge references with a bad shape mean a corrupt record.
function storedReferences(meta) {
  try {
    return {
      sources: normalizeReferences(meta.sources, 'SOURCES', MAX_SOURCES, true),
      supersedes: normalizeReferences(meta.supersedes, 'SUPERSEDES', MAX_SUPERSEDES, false),
    };
  } catch (e) {
    if (e.message === 'INVALID_SOURCES' || e.message === 'INVALID_SUPERSEDES') throw Error('CORRUPT_ENTRY');
    throw e;
  }
}
async function regularRead(file, max = MAX_FILE_BYTES) {
  try {
    const stat = await lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > max) throw Error('INVALID_ENTRY_FILE');
    return await readFile(file, 'utf8');
  } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
}
async function safeDirectory(dir) {
  await mkdir(dir, { recursive: true });
  if ((await lstat(dir)).isSymbolicLink()) throw Error('SYMLINK_DIRECTORY');
}
async function publish(file, content, replace = false) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  await writeFile(temporary, content, { flag: 'wx', mode: 0o600 });
  try {
    if (replace) await rename(temporary, file);
    else await link(temporary, file); // atomic no-replace publication, including across processes
    return true;
  } catch (e) { if (!replace && e.code === 'EEXIST') return false; throw e; }
  finally { await unlink(temporary).catch(e => { if (e.code !== 'ENOENT') throw e; }); }
}
async function directoryItems(dir, max) {
  const items = [];
  let truncated = false;
  try {
    for await (const item of await opendir(dir)) {
      if (items.length >= max) { truncated = true; break; }
      items.push(item);
    }
  } catch (e) { if (e.code !== 'ENOENT') throw e; }
  // Directory order is OS/filesystem-dependent (NTFS alphabetical, ext4 hash order); sort so
  // bounded scans truncate to the same subset on every machine and tests can predict it.
  items.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { items, truncated };
}
function parseUsageLine(line) {
  try {
    const value = JSON.parse(line);
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    if (typeof value.id !== 'string' || !ID.test(value.id)) return null;
    if (value.layer !== 'entries' && value.layer !== 'knowledge') return null;
    if (value.t === 'hit') {
      if (value.q !== true) return null;
    } else if (value.t === 'rate') {
      if (!Number.isInteger(value.score) || value.score < 1 || value.score > 5) return null;
    } else return null;
    return value;
  } catch { return null; }
}
// Newest lines live at the tail; never read more than the replay budget can inspect.
async function readTail(file, size, budget) {
  const handle = await open(file, 'r');
  try {
    const length = Math.min(size, budget);
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, size - length);
    return { text: buffer.toString('utf8', 0, bytesRead), headSkipped: bytesRead < size };
  } finally { await handle.close(); }
}
// Rotation claims the next free slot exclusively (wx), then atomically renames the log into that
// claim, so concurrent rotators archive exactly once and never overwrite an existing log.
async function rotateUsage(dir) {
  const current = join(dir, 'usage.jsonl');
  for (let n = 1; n < 10000; n++) {
    const target = join(dir, `usage.${n}.jsonl`);
    try {
      const claim = await open(target, 'wx', 0o600);
      // A crash between claim and rename leaves an empty usage.<n>.jsonl: a skipped slot, harmless per best-effort semantics.
      await claim.close();
    } catch (e) {
      if (e.code === 'EEXIST') continue; // slot taken
      throw e;
    }
    try {
      await rename(current, target); // replaces only our own empty claim
      return target;
    } catch (e) {
      await unlink(target).catch(() => {}); // release the claim
      if (e.code === 'ENOENT') return null; // another process rotated first
      throw e;
    }
  }
  return null;
}
const descending = (a, b) => (a < b ? 1 : a > b ? -1 : 0);

export async function createStore({ directory, projectId, dataDir = DEFAULT_DATA_DIR } = {}) {
  if (typeof directory !== 'string' || !directory.length) throw Error('PROJECT_DIRECTORY_REQUIRED');
  const canonical = await realpath(resolve(directory));
  const identity = projectId === undefined
    ? `path:${process.platform === 'win32' ? canonical.toLowerCase() : canonical}`
    : `id:${text(projectId, 'PROJECT_ID', 512)}`;
  const projectKey = hash(identity);
  const root = resolve(dataDir);
  const projects = join(root, 'projects');
  const projectDir = join(projects, projectKey);
  // No startup writes. Config/data directories must be owned by the user.
  async function projectPath(key) {
    validateId(key, 'PROJECT');
    const dir = join(projects, key);
    for (const candidate of [projects, dir]) {
      try { if ((await lstat(candidate)).isSymbolicLink()) throw Error('SYMLINK_DIRECTORY'); }
      catch (e) { if (e.code !== 'ENOENT') throw e; }
    }
    return dir;
  }
  // Layer-aware record core: entries and knowledge share the frontmatter+body format;
  // knowledge adds sources/supersedes validation and carries no artifacts.
  async function readRecord(id, key, layer) {
    validateId(id);
    if (layer !== 'entries' && layer !== 'knowledge') throw Error('INVALID_LAYER');
    const dir = await projectPath(key);
    try { if ((await lstat(join(dir, layer))).isSymbolicLink()) throw Error('SYMLINK_DIRECTORY'); }
    catch (e) { if (e.code === 'ENOENT') return null; throw e; }
    const raw = await regularRead(join(dir, layer, `${id}.md`));
    if (raw === null) return null;
    const end = raw.indexOf('\n---\n', 4);
    if (!raw.startsWith('---\n') || end < 0) throw Error('CORRUPT_ENTRY');
    let meta;
    try { meta = JSON.parse(raw.slice(4, end)); } catch { throw Error('CORRUPT_ENTRY'); } // broken-JSON frontmatter is a corrupt record, never a SyntaxError
    if (!meta || typeof meta !== 'object' || Array.isArray(meta)) throw Error('CORRUPT_ENTRY'); // e.g. `null`/`[]` frontmatter, not a TypeError
    const body = raw.slice(end + 5);
    if (meta.version !== 1 || meta.id !== id || meta.projectKey !== key || !Number.isFinite(Date.parse(meta.createdAt))) throw Error('CORRUPT_ENTRY');
    if (layer === 'knowledge') {
      const { sources, supersedes, ...rest } = meta;
      knowledgeContent({ ...rest, body });
      return { ...rest, body, ...storedReferences(meta) };
    }
    validateInput({ ...meta, body });
    return { ...meta, body };
  }
  async function read(id, key = projectKey) { return readRecord(id, key, 'entries'); }
  // Layer-aware read for the knowledge namespace: journal_read layer=knowledge and rate's
  // knowledge branch resolve here, superseded records included (supersession is a search filter).
  async function readKnowledge(id, key = projectKey) { return readRecord(id, key, 'knowledge'); }
  // Shared publication for both layers: identical atomic no-replace write, different directory.
  async function publishRecord(layer, record) {
    if (layer !== 'entries' && layer !== 'knowledge') throw Error('INVALID_LAYER');
    const { body, ...meta } = record;
    await safeDirectory(projects);
    await safeDirectory(await projectPath(projectKey));
    await safeDirectory(join(projectDir, layer));
    const path = join(projectDir, layer, `${record.id}.md`);
    return { created: await publish(path, `---\n${JSON.stringify(meta, null, 2)}\n---\n${body}`), path };
  }
  async function write(input, context = {}) {
    const content = validateInput(input);
    const sessionId = typeof context.sessionID === 'string' ? context.sessionID : null;
    const agent = typeof context.agent === 'string' ? context.agent : null;
    const payload = { ...content, projectKey, sessionId, agent };
    const contentDigest = hash(JSON.stringify(payload));
    const key = input.idempotencyKey === undefined ? randomUUID() : text(input.idempotencyKey, 'IDEMPOTENCY_KEY', 256);
    const id = hash(JSON.stringify([projectKey, sessionId, key]));
    const entry = { version: 1, id, createdAt: new Date().toISOString(), ...payload, contentDigest };
    const { created, path } = await publishRecord('entries', entry);
    if (!created) {
      const existing = await read(id);
      const { title, body: oldBody, tags, files, artifacts, projectKey: pk, sessionId: sid, agent: a } = existing;
      const actual = hash(JSON.stringify({ title, body: oldBody, tags, files, artifacts, projectKey: pk, sessionId: sid, agent: a }));
      if (actual !== contentDigest) throw Error('IDEMPOTENCY_CONFLICT');
      return { created, entry: existing, path };
    }
    return { created, entry, path };
  }
  // Knowledge write path. Sources are fully validated (shape then resolution) before any
  // supersedes check, and all reference validation completes before any directory creation
  // or publication — a failed distill leaves zero new files. References resolve strictly
  // within the current project: sources to raw entries, supersedes to knowledge records.
  async function distill(input, context = {}) {
    const content = knowledgeContent(input);
    const sources = normalizeReferences(input.sources, 'SOURCES', MAX_SOURCES, true);
    for (const id of sources) {
      let resolved = null;
      try { resolved = await read(id); } catch (e) { if (!RECORD_FAILURE.test(e.message)) throw e; }
      if (resolved === null) throw Error('INVALID_SOURCES');
    }
    const supersedes = normalizeReferences(input.supersedes, 'SUPERSEDES', MAX_SUPERSEDES, false);
    for (const id of supersedes) {
      let resolved = null;
      try { resolved = await readKnowledge(id); } catch (e) { if (!RECORD_FAILURE.test(e.message)) throw e; }
      if (resolved === null) throw Error('INVALID_SUPERSEDES');
    }
    const sessionId = typeof context.sessionID === 'string' ? context.sessionID : null;
    const agent = typeof context.agent === 'string' ? context.agent : null;
    const payload = { ...content, sources, supersedes, projectKey, sessionId, agent };
    const contentDigest = hash(JSON.stringify(payload));
    const key = input.idempotencyKey === undefined ? randomUUID() : text(input.idempotencyKey, 'IDEMPOTENCY_KEY', 256);
    const id = hash(JSON.stringify([projectKey, sessionId, key]));
    const knowledge = { version: 1, id, createdAt: new Date().toISOString(), ...payload, contentDigest };
    const { created, path } = await publishRecord('knowledge', knowledge);
    if (!created) {
      const existing = await readKnowledge(id);
      const { title, body: oldBody, tags, files, sources: src, supersedes: sup, projectKey: pk, sessionId: sid, agent: a } = existing;
      const actual = hash(JSON.stringify({ title, body: oldBody, tags, files, sources: src, supersedes: sup, projectKey: pk, sessionId: sid, agent: a }));
      if (actual !== contentDigest) throw Error('IDEMPOTENCY_CONFLICT');
      return { created, knowledge: existing, path };
    }
    return { created, knowledge, path };
  }
  // Layer routes the scan target: entries/ or knowledge/. Corrupt knowledge records are
  // counted and skipped exactly like corrupt entries, and the bounded shape is identical.
  async function scan({ scope = 'project', layer = 'entries', maxEntries = 2000, maxBytes = 8 * 1024 * 1024 } = {}) {
    if (!['project', 'all'].includes(scope)) throw Error('INVALID_SCOPE');
    if (layer !== 'entries' && layer !== 'knowledge') throw Error('INVALID_LAYER');
    const listed = scope === 'all' ? await directoryItems(projects, 100) : null;
    const keys = listed ? listed.items.filter(d => d.isDirectory() && ID.test(d.name)).map(d => d.name) : [projectKey];
    const entries = [];
    let bytes = 0, inspected = 0, corrupt = 0, truncated = listed?.truncated ?? false;
    outer: for (const key of keys) {
      const dir = join(await projectPath(key), layer);
      try { if ((await lstat(dir)).isSymbolicLink()) { corrupt++; continue; } }
      catch (e) { if (e.code === 'ENOENT') continue; throw e; }
      const found = await directoryItems(dir, maxEntries + 1);
      truncated ||= found.truncated;
      for (const item of found.items) {
        if (++inspected > maxEntries || bytes >= maxBytes) { truncated = true; break outer; }
        if (!item.isFile() || !/^[a-f0-9]{64}\.md$/.test(item.name)) continue;
        try {
          const size = (await lstat(join(dir, item.name))).size;
          if (bytes + size > maxBytes) { truncated = true; break outer; }
          bytes += size;
          const record = await readRecord(item.name.slice(0, -3), key, layer);
          if (record) entries.push(record);
        } catch { corrupt++; }
      }
    }
    return { entries, inspected, bytes, corrupt, truncated };
  }
  // Vector sidecars live in per-layer namespaces: entry and knowledge ids are both 64-hex
  // and would collide in one directory (design: index/ vs knowledge-index/).
  const indexDir = layer => {
    if (layer !== 'entries' && layer !== 'knowledge') throw Error('INVALID_LAYER');
    return layer === 'knowledge' ? 'knowledge-index' : 'index';
  };
  async function readIndex(key, id, layer = 'entries') {
    const dir = join(await projectPath(key), indexDir(layer));
    try {
      if ((await lstat(dir)).isSymbolicLink()) return null;
      const raw = await regularRead(join(dir, `${validateId(id)}.json`));
      return raw === null ? null : JSON.parse(raw);
    } catch { return null; }
  }
  async function writeIndex(key, id, value, layer = 'entries') {
    const dir = join(await projectPath(key), indexDir(layer));
    await safeDirectory(dir);
    await publish(join(dir, `${validateId(id)}.json`), JSON.stringify(value), true);
  }
  async function appendUsage(key, event, context = {}) {
    if (!event || typeof event !== 'object' || Array.isArray(event)) throw Error('INVALID_EVENT');
    if (event.t !== 'hit' && event.t !== 'rate') throw Error('INVALID_EVENT');
    validateId(event.id);
    if (event.layer !== 'entries' && event.layer !== 'knowledge') throw Error('INVALID_LAYER');
    const record = { t: event.t, id: event.id, layer: event.layer };
    if (event.t === 'hit') {
      if (event.q !== true) throw Error('INVALID_EVENT');
      record.q = true;
    } else {
      if (!Number.isInteger(event.score) || event.score < 1 || event.score > 5) throw Error('INVALID_SCORE');
      record.score = event.score;
    }
    if (typeof context.sessionID === 'string') record.sid = context.sessionID;
    if (typeof context.agent === 'string') record.agent = context.agent;
    record.ts = new Date().toISOString();
    const dir = await projectPath(key);
    await safeDirectory(projects);
    await safeDirectory(dir);
    const file = join(dir, 'usage.jsonl');
    try { if ((await lstat(file)).isSymbolicLink()) throw Error('SYMLINK_DIRECTORY'); }
    catch (e) { if (e.code !== 'ENOENT') throw e; }
    await appendFile(file, `${JSON.stringify(record)}\n`, { flag: 'a', mode: 0o600 });
    // Rotation is best-effort housekeeping: never fail the call once the event is durably appended (decision 11).
    try { if ((await lstat(file)).size > MAX_USAGE_BYTES) await rotateUsage(dir); } catch {}
    return record;
  }
  // Events are returned in append order (oldest→newest) so consumers fold last-wins in one pass.
  async function readUsage(key, { maxEvents = 20000, maxBytes = 4 * 1024 * 1024 } = {}) {
    const dir = await projectPath(key);
    const found = await directoryItems(dir, 4096);
    const generations = [];
    for (const item of found.items) {
      const match = /^usage\.(\d+)\.jsonl$/.exec(item.name);
      if (match && item.isFile()) generations.push(Number(match[1]));
    }
    generations.sort((a, b) => b - a);
    const events = [];
    let bytes = 0;
    let truncated = found.truncated;
    let filesConsidered = 0;
    outer: for (const name of ['usage.jsonl', ...generations.map(n => `usage.${n}.jsonl`)]) {
      const file = join(dir, name);
      let text = '', headSkipped = false;
      try {
        const stat = await lstat(file);
        if (!stat.isFile() || stat.isSymbolicLink()) continue;
        // Tail-read within the REMAINING budget: total physical inspection stays ≤ maxBytes, not per-file.
        ({ text, headSkipped } = await readTail(file, stat.size, maxBytes - bytes));
      } catch (e) { if (e.code === 'ENOENT') continue; throw e; }
      filesConsidered++;
      truncated ||= headSkipped;
      const lines = text.split('\n');
      if (text.endsWith('\n')) lines.pop();
      else if (lines.length) bytes += Buffer.byteLength(lines.pop()); // trailing partial write: never an event, bytes still count
      for (let i = lines.length - 1; i >= 0; i--) {
        const cost = Buffer.byteLength(lines[i]) + 1;
        if (events.length >= maxEvents || bytes + cost > maxBytes) { truncated = true; break outer; }
        bytes += cost;
        const parsed = parseUsageLine(lines[i]);
        if (parsed) events.push(parsed);
      }
    }
    events.reverse();
    return { events, coverage: { replayed: events.length, truncated, filesConsidered } };
  }
  async function usageSummary(key, limits) {
    const { events, coverage } = await readUsage(key, limits);
    const records = new Map();
    for (const event of events) {
      const identity = `${event.layer}\u0000${event.id}`;
      let record = records.get(identity);
      if (!record) {
        record = { layer: event.layer, id: event.id, hits: 0, sessions: new Set(), opinions: new Map(), unattributed: [], lastRate: null, lastSeenAt: null };
        records.set(identity, record);
      }
      const session = typeof event.sid === 'string' && event.sid ? event.sid : null;
      if (event.t === 'hit') {
        record.hits++;
        if (session !== null) record.sessions.add(session);
      } else {
        // Agent identity coerces exactly like lastRate: a tampered non-string agent must
        // never stringify into the same opinion key as its string spelling.
        const agent = typeof event.agent === 'string' ? event.agent : null;
        if (session !== null) record.opinions.set(`${session}\u0000${agent}`, event.score);
        else record.unattributed.push(event.score); // a rating without a session id stands as its own opinion
        record.lastRate = { score: event.score, agent, ts: typeof event.ts === 'string' ? event.ts : null };
      }
      if (typeof event.ts === 'string') record.lastSeenAt = event.ts;
    }
    const items = [...records.values()].map(record => {
      const scores = [...record.opinions.values(), ...record.unattributed];
      return {
        projectKey: key,
        layer: record.layer,
        id: record.id,
        hits: record.hits,
        distinctSessions: record.sessions.size,
        ratings: { count: scores.length, avg: scores.length ? scores.reduce((a, b) => a + b, 0) / scores.length : null, last: record.lastRate },
        lastSeenAt: record.lastSeenAt,
      };
    });
    items.sort((a, b) =>
      b.distinctSessions - a.distinctSessions ||
      b.hits - a.hits ||
      descending(a.lastSeenAt ?? '', b.lastSeenAt ?? '') ||
      (a.layer < b.layer ? -1 : a.layer > b.layer ? 1 : 0) ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return { items, coverage };
  }
  // rate routes its sibling calls through the store object itself so each step stays
  // individually replaceable in tests (t.mock.method(store, 'usageSummary', ...));
  // closure-internal callers bypass property mocks (write → closure read, usageSummary →
  // closure readUsage), so only rate's siblings route through the object.
  const store = {
    projectKey, projectDir, dataDir: root, write, read, readKnowledge, distill, scan, readIndex, writeIndex, appendUsage, readUsage, usageSummary,
    rate: async (key, id, layer, score, context = {}) => {
      if (layer !== 'entries' && layer !== 'knowledge') throw Error('INVALID_LAYER');
      if (!Number.isInteger(score) || score < 1 || score > 5) throw Error('INVALID_SCORE');
      // Resolve the target before appending: an explicit rating is an intentional act, never a blind event.
      // Corrupt targets propagate CORRUPT_ENTRY from either layer's read.
      if (layer === 'entries') {
        if ((await store.read(id, key)) === null) throw Error('JOURNAL_NOT_FOUND');
      } else if ((await store.readKnowledge(id, key)) === null) throw Error('JOURNAL_NOT_FOUND');
      await store.appendUsage(key, { t: 'rate', id, layer, score }, context);
      try {
        const { items, coverage } = await store.usageSummary(key);
        const summary = items.find(item => item.layer === layer && item.id === id) ?? null;
        // A durably appended event can still be invisible to replay (e.g. a crash-truncated tail
        // glues onto the next append): any null summary carries summaryUnavailable, never a silent absence.
        if (summary === null) return { recorded: true, summary: null, summaryUnavailable: true, coverage };
        return { recorded: true, summary, coverage };
      } catch {
        // Decision 11: the swallow is intentionally total — any post-append summary-completion
        // failure degrades to summaryUnavailable; the durable append alone defines success.
        return { recorded: true, summary: null, summaryUnavailable: true };
      }
    },
  };
  return store;
}
