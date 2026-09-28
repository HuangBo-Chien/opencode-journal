import { createHash, randomUUID } from 'node:crypto';
import { mkdir, writeFile, readFile, link, unlink, rename, realpath, lstat, opendir } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { homedir } from 'node:os';

export const hash = value => createHash('sha256').update(value).digest('hex');
const ID = /^[a-f0-9]{64}$/;
const MAX_FILE_BYTES = 128 * 1024;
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
export function validateInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error('INVALID_INPUT');
  return {
    title: redact(text(input.title, 'TITLE', 512)),
    body: redact(text(input.body, 'BODY', 16000)),
    tags: strings(input.tags, 'TAGS', 16, 128),
    files: strings(input.files, 'FILES'),
    artifacts: strings(input.artifacts, 'ARTIFACTS'),
  };
}
function validateId(id, name = 'ID') {
  if (typeof id !== 'string' || !ID.test(id)) throw Error(`INVALID_${name}`);
  return id;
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
  return { items, truncated };
}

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
  async function read(id, key = projectKey) {
    validateId(id);
    const dir = await projectPath(key);
    try { if ((await lstat(join(dir, 'entries'))).isSymbolicLink()) throw Error('SYMLINK_DIRECTORY'); }
    catch (e) { if (e.code === 'ENOENT') return null; throw e; }
    const raw = await regularRead(join(dir, 'entries', `${id}.md`));
    if (raw === null) return null;
    const end = raw.indexOf('\n---\n', 4);
    if (!raw.startsWith('---\n') || end < 0) throw Error('CORRUPT_ENTRY');
    const meta = JSON.parse(raw.slice(4, end));
    const body = raw.slice(end + 5);
    if (meta.version !== 1 || meta.id !== id || meta.projectKey !== key || !Number.isFinite(Date.parse(meta.createdAt))) throw Error('CORRUPT_ENTRY');
    validateInput({ ...meta, body });
    return { ...meta, body };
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
    const { body, ...meta } = entry;
    await safeDirectory(projects);
    await safeDirectory(await projectPath(projectKey));
    await safeDirectory(join(projectDir, 'entries'));
    const path = join(projectDir, 'entries', `${id}.md`);
    const created = await publish(path, `---\n${JSON.stringify(meta, null, 2)}\n---\n${body}`);
    if (!created) {
      const existing = await read(id);
      const { title, body: oldBody, tags, files, artifacts, projectKey: pk, sessionId: sid, agent: a } = existing;
      const actual = hash(JSON.stringify({ title, body: oldBody, tags, files, artifacts, projectKey: pk, sessionId: sid, agent: a }));
      if (actual !== contentDigest) throw Error('IDEMPOTENCY_CONFLICT');
      return { created, entry: existing, path };
    }
    return { created, entry, path };
  }
  async function scan({ scope = 'project', maxEntries = 2000, maxBytes = 8 * 1024 * 1024 } = {}) {
    if (!['project', 'all'].includes(scope)) throw Error('INVALID_SCOPE');
    const listed = scope === 'all' ? await directoryItems(projects, 100) : null;
    const keys = listed ? listed.items.filter(d => d.isDirectory() && ID.test(d.name)).map(d => d.name) : [projectKey];
    const entries = [];
    let bytes = 0, inspected = 0, corrupt = 0, truncated = listed?.truncated ?? false;
    outer: for (const key of keys) {
      const dir = join(await projectPath(key), 'entries');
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
          const entry = await read(item.name.slice(0, -3), key);
          if (entry) entries.push(entry);
        } catch { corrupt++; }
      }
    }
    return { entries, inspected, bytes, corrupt, truncated };
  }
  async function readIndex(key, id) {
    const dir = join(await projectPath(key), 'index');
    try {
      if ((await lstat(dir)).isSymbolicLink()) return null;
      const raw = await regularRead(join(dir, `${validateId(id)}.json`));
      return raw === null ? null : JSON.parse(raw);
    } catch { return null; }
  }
  async function writeIndex(key, id, value) {
    const dir = join(await projectPath(key), 'index');
    await safeDirectory(dir);
    await publish(join(dir, `${validateId(id)}.json`), JSON.stringify(value), true);
  }
  return { projectKey, projectDir, dataDir: root, write, read, scan, readIndex, writeIndex };
}
