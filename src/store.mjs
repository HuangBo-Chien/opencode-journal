import { createHash, randomUUID } from 'node:crypto';
import { mkdir, writeFile, readFile, open, link, unlink, rename, realpath, lstat, opendir } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { homedir } from 'node:os';
import lockfile from 'proper-lockfile';

export const hash = value => createHash('sha256').update(value).digest('hex');
const ID = /^[a-f0-9]{64}$/;
const MAX_FILE_BYTES = 128 * 1024;
const MAX_USAGE_BYTES = 1024 * 1024;
export const MAX_SOURCES = 32;
export const MAX_SUPERSEDES = 8;
// Knowledge provenance vocabulary, frozen: `owner-declared` is a statement the user made (its
// source entry quotes it verbatim), `distilled` an agent's inference. It is validated metadata,
// never authority, and is never inferred from tags; omitted or undefined means distilled.
export const KNOWLEDGE_KINDS = Object.freeze(['distilled', 'owner-declared']);
// Reference resolution treats exactly these codes as "target unresolvable" (missing shape,
// corrupt or unreadable record). Anything else — a TypeError, an fs surprise — is a bug and
// must surface verbatim, never mask as a bad reference.
const RECORD_FAILURE = /^(CORRUPT_ENTRY|SYMLINK_DIRECTORY|INVALID_ENTRY_FILE|INVALID_ID|INVALID_PROJECT)$/;
export const DEFAULT_DATA_DIR = join(homedir(), '.config', 'opencode', 'opencode-journal');

// Annotation vocabulary, frozen, in output/display order. Warnings are reader opinions declared
// on a record; link types order the `related` list. `contradictory` is also projected from an
// observed active `contradicts` edge at either endpoint. Markers are everything a reader may
// declare on one record: the warnings in their order plus `verified`, a positive time-scoped
// attestation that is a marker value and never a warning (`warnings` derives from the warnings
// alone). Both runtime and replay validation accept exactly the marker list.
export const ANNOTATION_WARNINGS = Object.freeze(['outdated', 'contradictory', 'controversial']);
export const ANNOTATION_MARKERS = Object.freeze([...ANNOTATION_WARNINGS, 'verified']);
export const ANNOTATION_LINK_TYPES = Object.freeze(['contradicts', 'supersedes', 'related', 'same-task']);
// One serialized annotation line may not exceed this many UTF-8 bytes excluding the newline.
// The declared field bounds serialize to at most ≈4,314 bytes (six-byte JSON escapes per code
// unit), so the write-side check is defensive; on replay an over-cap line is simply malformed.
const MAX_ANNOTATION_LINE_BYTES = 4608;
const MAX_ANNOTATION_NOTE = 256;
const MAX_ANNOTATION_SESSION = 256;
const MAX_ANNOTATION_AGENT = 128;
const MAX_ANNOTATION_PROJECTS = 8;
const MAX_RELATED = 20;
const MAX_VERIFIED = 20; // displayed surviving `verified` attestations per subject, newest append first
const ANNOTATION_ARGS = ['kind', 'op', 'source', 'target', 'marker', 'type', 'note'];
const CANONICAL_ARCHIVE = /^usage\.([1-9]\d*)\.jsonl$/; // positive canonical decimal generation
const ARCHIVE_SHAPED = /^usage\.\d+\.jsonl$/; // numeric but possibly noncanonical: a skipped file
// Fail-open coverage when the whole store projection fails (read, search and annotate share it).
const SNAPSHOT_FAILED = Object.freeze({ scope: 'store', complete: false, listingTruncated: false, listingFailed: true, projectLimitReached: false, projects: [] });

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
// Input provenance: omitted or undefined is distilled; anything outside the exact enum — null,
// a differently cased or padded string, a non-string — is INVALID_KIND, before any I/O.
function knowledgeKind(value) {
  if (value === undefined) return 'distilled';
  if (!KNOWLEDGE_KINDS.includes(value)) throw Error('INVALID_KIND');
  return value;
}
// Knowledge records share entry content validation, carry no artifacts and add provenance.
function knowledgeContent(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error('INVALID_INPUT');
  return { ...contentFields(input), kind: knowledgeKind(input.kind) };
}
// The one canonical ordered payload behind the knowledge content digest — title, body, tags,
// files, kind, sources, supersedes, projectKey, sessionId, agent. The digest of a new record and
// the collision reconstruction both hash exactly this shape, so provenance participates in a
// retry exactly like content and references.
const canonicalKnowledge = ({ title, body, tags, files, kind, sources, supersedes, projectKey, sessionId, agent }) =>
  ({ title, body, tags, files, kind, sources, supersedes, projectKey, sessionId, agent });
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
// `text` is the permissive decode the legacy replay has always used (invalid bytes become U+FFFD);
// `buffer` is the same bytes undecoded, for callers that must classify well-formedness first.
async function readTail(file, size, budget) {
  const handle = await open(file, 'r');
  try {
    const length = Math.min(size, budget);
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, size - length);
    return { text: buffer.toString('utf8', 0, bytesRead), buffer: buffer.subarray(0, bytesRead), bytesRead, headSkipped: length < size };
  } finally { await handle.close(); }
}
// Annotation replay classifies raw bytes, never the repaired text: a complete line that is not
// well-formed UTF-8 is malformed before any decoding can substitute U+FFFD, which would otherwise
// turn a corrupt session id or note into a plausible declaration (and change the identity used
// for opinion folding). A genuine U+FFFD (EF BF BD) is well-formed and is accepted as before.
// ignoreBOM keeps the output identical to the permissive decode for well-formed input, so a
// BOM-prefixed line stays unparseable exactly as it was.
const WELL_FORMED_UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
// Byte-wise equivalent of text.split('\n'): 0x0A never occurs inside a multi-byte sequence, so
// the segmentation is identical while each complete line keeps its own bytes. The final segment
// is empty when the buffer ends with a newline, else it is the unterminated partial tail.
function splitLines(buffer) {
  const segments = [];
  let start = 0;
  for (let i = 0; i < buffer.length; i++) {
    if (buffer[i] === 0x0a) { segments.push(buffer.subarray(start, i)); start = i + 1; }
  }
  segments.push(buffer.subarray(start));
  return segments;
}
// Append, rotation and replay share a cross-process lock: reserving archive names alone
// cannot order renames or prevent an already-open appender from writing to an old generation.
// A heartbeat lets another process recover a crash-abandoned lock after 30 seconds.
async function withUsageLock(dir, operation) {
  let compromised;
  const release = await lockfile.lock(dir, {
    lockfilePath: join(dir, 'usage.lock'),
    stale: 30000, update: 10000,
    retries: { retries: 100, factor: 1.2, minTimeout: 10, maxTimeout: 50, randomize: true },
    onCompromised: error => { compromised = error; }, // never crash the host for observational data
  });
  const assertHeld = () => { if (compromised) throw compromised; };
  try { return await operation(assertHeld); }
  finally {
    // Cleanup failure must not turn a completed append into a retryable write failure.
    // An abandoned lock expires under the same stale-lock policy.
    await release().catch(() => {});
  }
}
// Called under the usage lock. Always advance beyond the highest generation: filling a
// deleted/failed reservation's hole would place newer events before existing older logs.
async function rotateUsage(dir, assertHeld) {
  const current = join(dir, 'usage.jsonl');
  const listed = await directoryItems(dir, 10000);
  if (listed.truncated) return null; // cannot safely choose a generation from a partial listing
  let newest = 0;
  for (const item of listed.items) {
    const match = /^usage\.(\d+)\.jsonl$/.exec(item.name);
    if (match) newest = Math.max(newest, Number(match[1]));
  }
  for (let n = newest + 1; Number.isSafeInteger(n); n++) {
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
      assertHeld();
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

// ---- Annotations (plan §§1–4): append-only reader opinions in the per-project usage log ----
// Nothing here touches record publication, the on-disk record format or embeddings. Identity is
// the serialized [projectKey, layer, id] tuple, never a bare id: the same id exists per layer.
const isPlainObject = value => !!value && typeof value === 'object' && !Array.isArray(value);
const sameEndpoint = (a, b) => a.projectKey === b.projectKey && a.layer === b.layer && a.id === b.id;
const endpointKey = endpoint => JSON.stringify([endpoint.projectKey, endpoint.layer, endpoint.id]);
const codePointOrder = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const unavailableRow = key => ({ projectKey: key, replayed: 0, truncated: true, filesConsidered: 0, skippedLines: 0, skippedFiles: 0, unavailable: true });
// With the knowledge layer disabled, an event involving either knowledge endpoint is suppressed
// from projection and the visible count; its replayed bytes still count toward coverage.
const visibleUnder = (event, knowledgeLayer) => knowledgeLayer !== false || (event.source.layer !== 'knowledge' && event.target?.layer !== 'knowledge');
// Identity keys (session id, agent) come from the host context: validated, never trimmed.
const validIdentity = (value, max) => typeof value === 'string' && !!value.trim() && value.length <= max && value.isWellFormed();
function canonicalTimestamp(value) {
  if (typeof value !== 'string') return false;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString() === value;
}
function annotationLayer(layer) {
  if (layer !== 'entries' && layer !== 'knowledge') throw Error('INVALID_LAYER');
  return layer;
}
// Wire endpoint: exactly {projectKey, layer, id} — nothing missing, nothing extra.
function wireEndpoint(value) {
  if (!isPlainObject(value) || Object.keys(value).length !== 3 || !('projectKey' in value) || !('layer' in value) || !('id' in value)) throw Error('INVALID_ANNOTATION');
  return { projectKey: validateId(value.projectKey, 'PROJECT'), layer: annotationLayer(value.layer), id: validateId(value.id) };
}
// Shared wire-shape check for the declaration part (no filesystem access), so the append branch
// and replay can never disagree about what is a valid declaration. attribution='none' validates
// the normalized event handed to appendUsage (caller-supplied sid/agent/ts are refused);
// 'required' validates a complete replayed line. Throws the coded errors; replay wraps it.
// The one optional key, override, marks a key-wide withdrawal. It is legal on a replayed remove
// ('required') alone and only as the literal true: the capability-checked annotate route stamps it
// after this raw validation, so no raw append can pre-stamp it — not even as a non-enumerable
// property — and no add carries it whatever the value. Its absence is the ordinary actor-only
// behavior every field-less line keeps. The other optional key, note, rides on an add of either
// kind alone (never a remove, ordinary or override) and sits right after the declaration's own
// keys, before the stamps: marker line order t, op, source, marker, [note,] sid, agent, ts
// [, override].
function wireDeclaration(value, attribution) {
  if (!isPlainObject(value)) throw Error('INVALID_ANNOTATION');
  if (value.t !== 'marker' && value.t !== 'link') throw Error('INVALID_ANNOTATION');
  if (value.op !== 'add' && value.op !== 'remove') throw Error('INVALID_ANNOTATION');
  const required = value.t === 'marker' ? ['t', 'op', 'source', 'marker'] : ['t', 'op', 'source', 'target', 'type'];
  const attributionKeys = attribution === 'required' ? ['sid', 'agent', 'ts'] : [];
  const override = attribution === 'required' && value.op === 'remove' && 'override' in value;
  if (override && value.override !== true) throw Error('INVALID_ANNOTATION');
  const allowed = new Set([...required, ...(value.op === 'add' ? ['note'] : []), ...attributionKeys, ...(override ? ['override'] : [])]);
  // Every own key, enumerable or not: Object.keys would let a hidden property — an override, which the
  // raw branch must always refuse — slip past the allowlist. Replayed lines are JSON, whose own keys
  // all enumerate, so this changes nothing there.
  for (const key of Reflect.ownKeys(value)) if (!allowed.has(key)) throw Error('INVALID_ANNOTATION');
  for (const key of [...required, ...attributionKeys]) if (!(key in value)) throw Error('INVALID_ANNOTATION');
  const source = wireEndpoint(value.source);
  let declaration;
  if (value.t === 'marker') {
    if (!ANNOTATION_MARKERS.includes(value.marker)) throw Error('INVALID_ANNOTATION');
    declaration = { t: 'marker', op: value.op, source, marker: value.marker, ...(override ? { override: true } : {}) };
  } else {
    const target = wireEndpoint(value.target);
    if (!ANNOTATION_LINK_TYPES.includes(value.type)) throw Error('INVALID_ANNOTATION');
    if (sameEndpoint(source, target)) throw Error('INVALID_ANNOTATION'); // an exact full-identity self-link
    declaration = { t: 'link', op: value.op, source, target, type: value.type, ...(override ? { override: true } : {}) };
  }
  if (value.note !== undefined) {
    // A stored note is exactly the trimmed, redacted, bounded text; anything else is not a note.
    if (typeof value.note !== 'string' || !value.note.trim() || value.note !== value.note.trim() || value.note.length > MAX_ANNOTATION_NOTE || !value.note.isWellFormed()) throw Error('INVALID_NOTE');
    declaration.note = value.note;
  }
  return declaration;
}
// Complete-line classifier for annotation replay. Returns a valid declaration event, 'legacy' for
// a valid hit/rate line (irrelevant: no slot, not a skip) or null for any malformed line. Never throws.
// The line cap is an annotation-line bound: legacy lines were never bounded by it, so a long valid
// hit/rate line stays irrelevant instead of being miscounted as malformed.
function parseAnnotationLine(line) {
  let value;
  try { value = JSON.parse(line); } catch { return null; }
  if (!isPlainObject(value)) return null;
  if (value.t === 'hit' || value.t === 'rate') return parseUsageLine(line) ? 'legacy' : null;
  if (Buffer.byteLength(line) > MAX_ANNOTATION_LINE_BYTES) return null; // an over-cap declaration line is malformed
  if (value.t !== 'marker' && value.t !== 'link') return null;
  try {
    const event = wireDeclaration(value, 'required');
    if (!validIdentity(value.sid, MAX_ANNOTATION_SESSION)) return null;
    if (value.agent !== null && !validIdentity(value.agent, MAX_ANNOTATION_AGENT)) return null;
    if (!canonicalTimestamp(value.ts)) return null;
    return { ...event, sid: value.sid, agent: value.agent, ts: value.ts };
  } catch { return null; }
}
// Host attribution for annotations: the session id is required (retraction needs a stable owner),
// the agent is the exact host agent or null. Never read from tool args. A throwing getter on the
// context is an unexpected failure and propagates verbatim; it is never reclassified.
function annotationContext(context) {
  if (!validIdentity(context?.sessionID, MAX_ANNOTATION_SESSION)) throw Error('INVALID_ANNOTATION_CONTEXT');
  const agent = context.agent;
  if (agent !== undefined && agent !== null && !validIdentity(agent, MAX_ANNOTATION_AGENT)) throw Error('INVALID_ANNOTATION_CONTEXT');
  return { sid: context.sessionID, agent: agent === undefined || agent === null ? null : agent };
}
// Annotation replay mode: the same lock and generation order as the legacy replay (current tail,
// then descending archives) with its own slot budget. Only valid declaration lines for this home
// consume annotation slots; valid legacy hit/rate lines are irrelevant; every other complete line
// is malformed and counted — including one that is not well-formed UTF-8, which is refused on its
// raw bytes before decoding could repair it. Unsafe or missing log candidates are omissions
// (skippedFiles), never errors, and are never followed. Physical bytes count for every read,
// skipped lines included.
async function replayAnnotations(dir, key, maxEvents, maxBytes) {
  const found = await directoryItems(dir, 4096);
  const generations = [];
  const row = { projectKey: key, replayed: 0, truncated: found.truncated, filesConsidered: 0, skippedLines: 0, skippedFiles: 0, unavailable: false };
  let currentListed = false;
  for (const item of found.items) {
    if (item.name === 'usage.jsonl') currentListed = true;
    else if (ARCHIVE_SHAPED.test(item.name)) {
      if (CANONICAL_ARCHIVE.test(item.name) && Number.isSafeInteger(Number(item.name.slice(6, -6)))) generations.push(Number(item.name.slice(6, -6)));
      else row.skippedFiles++; // archive-shaped but noncanonical: usage.01.jsonl, usage.0.jsonl, unsafe integers
    }
  }
  generations.sort(descending);
  const events = [];
  let bytes = 0;
  // usage.jsonl is always probed by name (the listing may have been cut before it); it is only an
  // omission when it was enumerated and then disappeared.
  outer: for (const [name, listed] of [['usage.jsonl', currentListed], ...generations.map(n => [`usage.${n}.jsonl`, true])]) {
    const file = join(dir, name);
    let text = '', buffer = Buffer.alloc(0), headSkipped = false, bytesRead = 0;
    try {
      const stat = await lstat(file);
      if (!stat.isFile() || stat.isSymbolicLink()) { row.skippedFiles++; continue; } // symlink or nonregular: never followed
      // Tail-read within the REMAINING budget: total physical inspection stays ≤ maxBytes.
      ({ text, buffer, headSkipped, bytesRead } = await readTail(file, stat.size, maxBytes - bytes));
    } catch (e) { if (e.code === 'ENOENT') { if (listed) row.skippedFiles++; continue; } throw e; }
    row.filesConsidered++;
    bytes += bytesRead; // physical bytes, not UTF-8 re-encoding of possibly split characters
    row.truncated ||= headSkipped;
    const lines = buffer.length ? splitLines(buffer) : [];
    if (headSkipped) lines.shift(); // a byte-cut head is never parsed; truncation already covers it
    if (text.endsWith('\n')) lines.pop();
    else if (lines.length) { lines.pop(); row.skippedLines++; } // a known malformed partial tail: one skipped line
    for (let i = lines.length - 1; i >= 0; i--) {
      let line;
      try { line = WELL_FORMED_UTF8.decode(lines[i]); }
      catch { row.skippedLines++; continue; } // not well-formed UTF-8: malformed, never repaired into an event, never throws
      const parsed = parseAnnotationLine(line);
      if (parsed === null) { row.skippedLines++; continue; }
      if (parsed !== 'legacy') {
        if (parsed.source.projectKey !== key) { row.skippedLines++; continue; } // the source home owns the event: a foreign line is malformed here
        if (events.length >= maxEvents) { row.truncated = true; break outer; } // a further valid annotation beyond the cap
        events.push(parsed);
      }
    }
    if (headSkipped) break; // the newest file already exhausted the byte budget
  }
  events.reverse();
  row.replayed = events.length;
  return { events, row };
}

// Presentation fields of one annotation state, in their exact order and with fresh defaults for a
// state that lacks them (an empty, failed or partial projection). Pure: it reads `state` and
// writes nothing. Every presentation path shares it — store initialization and reset, the annotate
// confirmation, the host read and the search join — so the six keys never diverge. The three
// provenance fields fail open to [], [] and false exactly like the original three; the existing
// coverage, not these defaults, distinguishes a failed replay from an observed absence.
export function annotationFields(state) {
  return {
    warnings: state?.warnings ?? [],
    related: state?.related ?? [],
    relatedTruncated: state?.relatedTruncated ?? false,
    warningDetails: state?.warningDetails ?? [],
    verified: state?.verified ?? [],
    verifiedTruncated: state?.verifiedTruncated ?? false,
  };
}

// annotationOverrideCapability is the private symbol the host provisions for this store. Identity
// with it — presented per call, for a remove — is the only thing that authorizes a key-wide
// override; a store built without one can never record one. It is not a public plugin option.
export async function createStore({ directory, projectId, dataDir = DEFAULT_DATA_DIR, annotationOverrideCapability } = {}) {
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
    try {
      if (layer === 'knowledge') {
        const { sources, supersedes, kind, ...rest } = meta;
        // Stored provenance is validated exactly like input and always normalized: a record written
        // before kind existed (absent key) reads as distilled — never rewritten, never inferred from
        // tags — and any other value outside the enum is a corrupt record like bad content or
        // references. Unrelated frontmatter spreads through untouched.
        const content = knowledgeContent({ ...rest, kind, body });
        return { ...rest, body, kind: content.kind, ...storedReferences(meta) };
      }
      validateInput({ ...meta, body });
    } catch (error) {
      // These fields came from disk, not this tool call. Preserve unexpected I/O or
      // programming errors, but classify invalid stored content as a corrupt record.
      if (/^INVALID_(TITLE|BODY|TAGS|FILES|KIND|ARTIFACTS|INPUT)$/.test(error.message)) throw Error('CORRUPT_ENTRY');
      throw error;
    }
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
    const contentDigest = hash(JSON.stringify(canonicalKnowledge(payload)));
    const key = input.idempotencyKey === undefined ? randomUUID() : text(input.idempotencyKey, 'IDEMPOTENCY_KEY', 256);
    const id = hash(JSON.stringify([projectKey, sessionId, key]));
    const knowledge = { version: 1, id, createdAt: new Date().toISOString(), ...payload, contentDigest };
    const { created, path } = await publishRecord('knowledge', knowledge);
    if (!created) {
      // Rebuild the payload from the actual normalized fields of the record read back from disk,
      // never the stored digest: a retry that changes only kind conflicts exactly like changed
      // content or references, while a record written before kind existed (absent on disk, read
      // as distilled) retries as omitted or explicit distilled without a byte changing.
      const existing = await readKnowledge(id);
      if (hash(JSON.stringify(canonicalKnowledge(existing))) !== contentDigest) throw Error('IDEMPOTENCY_CONFLICT');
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
        if (!/^[a-f0-9]{64}\.md$/.test(item.name)) continue;
        if (!item.isFile()) { corrupt++; continue; }
        try {
          const size = (await lstat(join(dir, item.name))).size;
          if (bytes + size > maxBytes) { truncated = true; break outer; }
          bytes += size;
          const record = await readRecord(item.name.slice(0, -3), key, layer);
          if (record) entries.push(record);
          else corrupt++; // disappeared after enumeration: replacement state is incomplete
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
    // Declarations carry the internal t (marker/link), never the API kind: same lock, same log.
    if (event.t === 'marker' || event.t === 'link') return appendAnnotation(key, event, context);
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
    return appendUsageRecord(key, record);
  }
  // Shared append path for legacy and annotation events: the record is fully validated and
  // stamped; this only assures the directories and runs the locked append plus rotation.
  async function appendUsageRecord(key, record) {
    const dir = await projectPath(key);
    await safeDirectory(projects);
    await safeDirectory(dir);
    return withUsageLock(dir, async assertHeld => {
      const file = join(dir, 'usage.jsonl');
      try {
        const stat = await lstat(file);
        if (stat.isSymbolicLink()) throw Error('SYMLINK_DIRECTORY');
        if (!stat.isFile()) throw Error('INVALID_USAGE_FILE');
      } catch (e) { if (e.code !== 'ENOENT') throw e; }
      const handle = await open(file, 'a+', 0o600);
      let appended = false;
      try {
        const { size } = await handle.stat();
        let prefix = '';
        if (size) {
          const tail = Buffer.alloc(1);
          await handle.read(tail, 0, 1, size - 1);
          if (tail[0] !== 10) prefix = '\n'; // separate a crash-truncated tail from the new event
        }
        assertHeld();
        await handle.appendFile(`${prefix}${JSON.stringify(record)}\n`);
        appended = true;
      } finally {
        try { await handle.close(); } catch (error) { if (!appended) throw error; }
      }
      // Rotation is best-effort housekeeping: never fail once the event is appended (decision 11).
      try { if ((await lstat(file)).size > MAX_USAGE_BYTES) await rotateUsage(dir, assertHeld); } catch {}
      return record;
    });
  }
  // Events are returned in append order (oldest→newest) so consumers fold last-wins in one pass.
  async function readUsage(key, { maxEvents = 20000, maxBytes = 4 * 1024 * 1024 } = {}) {
    const dir = await projectPath(key);
    try { await lstat(dir); }
    catch (error) {
      if (error.code === 'ENOENT') return { events: [], coverage: { replayed: 0, truncated: false, filesConsidered: 0 } };
      throw error;
    }
    return withUsageLock(dir, async assertHeld => {
      const result = await replayUsage(dir, maxEvents, maxBytes);
      assertHeld();
      return result;
    });
  }
  async function replayUsage(dir, maxEvents, maxBytes) {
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
      let text = '', headSkipped = false, bytesRead = 0;
      try {
        const stat = await lstat(file);
        if (!stat.isFile() || stat.isSymbolicLink()) continue;
        // Tail-read within the REMAINING budget: total physical inspection stays ≤ maxBytes, not per-file.
        ({ text, headSkipped, bytesRead } = await readTail(file, stat.size, maxBytes - bytes));
      } catch (e) { if (e.code === 'ENOENT') continue; throw e; }
      filesConsidered++;
      bytes += bytesRead; // physical bytes, not UTF-8 re-encoding of possibly split characters
      truncated ||= headSkipped;
      const lines = text.split('\n');
      // If the byte budget cuts into a line, its suffix is not a complete JSONL event,
      // even if that suffix happens to parse as valid JSON. All its bytes still count.
      if (headSkipped) lines.shift();
      if (text.endsWith('\n')) lines.pop();
      else lines.pop(); // trailing partial write: never an event
      for (let i = lines.length - 1; i >= 0; i--) {
        if (events.length >= maxEvents) { truncated = true; break outer; }
        const parsed = parseUsageLine(lines[i]);
        if (parsed) events.push(parsed);
      }
      if (headSkipped) break; // the newest file already exhausted the byte budget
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
      } else if (event.t === 'rate') {
        // Annotation events never reach this fold (parseUsageLine rejects them: no top-level
        // id/layer); keying on the explicit kind guarantees no other event type is ever a rating.
        // Agent identity coerces exactly like lastRate: a tampered non-string agent must
        // never stringify into the same opinion key as its string spelling.
        const agent = typeof event.agent === 'string' ? event.agent : null;
        if (session !== null) record.opinions.set(JSON.stringify([session, agent]), event.score);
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
  // ---- Annotation endpoints, writes and projection ----
  // API endpoint (tool args or a direct call): {id, projectKey?, layer?}. Each endpoint defaults
  // independently to the current project and the entries layer. With the knowledge layer disabled
  // an explicitly present layer key is refused, exactly like the other layer arguments.
  function endpointArg(value, knowledgeLayer) {
    if (!isPlainObject(value)) throw Error('INVALID_ANNOTATION');
    for (const key of Object.keys(value)) if (key !== 'id' && key !== 'projectKey' && key !== 'layer') throw Error('INVALID_ANNOTATION');
    if (!knowledgeLayer && 'layer' in value) throw Error('INVALID_LAYER_OPTION');
    return {
      projectKey: value.projectKey === undefined ? projectKey : validateId(value.projectKey, 'PROJECT'),
      layer: value.layer === undefined ? 'entries' : annotationLayer(value.layer),
      id: validateId(value.id),
    };
  }
  // Subjects derive from records already read or scanned, so only their identity is validated.
  function subjectEndpoint(value) {
    if (!isPlainObject(value)) throw Error('INVALID_ANNOTATION');
    return {
      projectKey: value.projectKey === undefined ? projectKey : validateId(value.projectKey, 'PROJECT'),
      layer: value.layer === undefined ? 'entries' : annotationLayer(value.layer),
      id: validateId(value.id),
    };
  }
  // API-level normalization (no I/O): kind → internal t, strict top-level keys, per-kind
  // required/exclusive fields, enums, the exact full-identity self-link and the trimmed redacted
  // bounded note. Attribution is never accepted from args.
  function declarationArg(args, knowledgeLayer) {
    if (!isPlainObject(args)) throw Error('INVALID_ANNOTATION');
    for (const key of Object.keys(args)) if (!ANNOTATION_ARGS.includes(key)) throw Error('INVALID_ANNOTATION');
    if (args.kind !== 'marker' && args.kind !== 'link') throw Error('INVALID_ANNOTATION');
    if (args.op !== 'add' && args.op !== 'remove') throw Error('INVALID_ANNOTATION');
    const present = key => args[key] !== undefined;
    const source = endpointArg(args.source, knowledgeLayer);
    let declaration;
    if (args.kind === 'marker') {
      if (present('target') || present('type')) throw Error('INVALID_ANNOTATION');
      if (!ANNOTATION_MARKERS.includes(args.marker)) throw Error('INVALID_ANNOTATION');
      declaration = { t: 'marker', op: args.op, source, marker: args.marker };
    } else {
      if (present('marker')) throw Error('INVALID_ANNOTATION');
      const target = endpointArg(args.target, knowledgeLayer);
      if (!ANNOTATION_LINK_TYPES.includes(args.type)) throw Error('INVALID_ANNOTATION');
      if (sameEndpoint(source, target)) throw Error('INVALID_ANNOTATION');
      declaration = { t: 'link', op: args.op, source, target, type: args.type };
    }
    // One bounded note path for an add of either kind (a marker's reason or the evidence a
    // `verified` attestation checked). A retraction carries none, ordinary or override.
    if (present('note')) {
      if (args.op === 'remove') throw Error('INVALID_ANNOTATION');
      const note = redact(text(args.note, 'NOTE', MAX_ANNOTATION_NOTE));
      if (note.length > MAX_ANNOTATION_NOTE) throw Error('INVALID_NOTE'); // redaction may expand
      declaration.note = note;
    }
    return declaration;
  }
  // Reference resolution for annotation endpoints: a null read or exactly RECORD_FAILURE means
  // unresolvable; any other exception is a bug or fs surprise and propagates verbatim.
  async function resolveEndpoint(endpoint, code) {
    let record = null;
    try { record = await readRecord(endpoint.id, endpoint.projectKey, endpoint.layer); }
    catch (e) { if (!RECORD_FAILURE.test(e.message)) throw e; record = null; }
    if (record === null) throw Error(code);
  }
  // Annotation branch of appendUsage: a direct store append gets the same validation as the tool
  // path, so nothing can bypass shape, attribution, home or existence checks. annotate() already
  // resolved both endpoints; the second read per endpoint here is intentional defense in depth.
  // The private fourth parameter is the only way an override is stamped, and only annotate()'s
  // capability-checked route passes it: appendUsage never forwards one, so the raw marker/link
  // branch (wireDeclaration 'none') refuses a pre-stamped event outright.
  async function appendAnnotation(key, event, context, override = false) {
    validateId(key, 'PROJECT');
    const declaration = wireDeclaration(event, 'none');
    if (declaration.source.projectKey !== key) throw Error('INVALID_ANNOTATION'); // the source's home owns the event
    const { sid, agent } = annotationContext(context);
    // A raw note of either kind (marker or link) is redacted again and must still fit the bound;
    // this completes before any endpoint is resolved.
    if (declaration.note !== undefined) {
      declaration.note = redact(declaration.note);
      if (declaration.note.length > MAX_ANNOTATION_NOTE) throw Error('INVALID_NOTE');
    }
    await resolveEndpoint(declaration.source, 'ANNOTATION_SOURCE_UNRESOLVABLE');
    if (declaration.target) await resolveEndpoint(declaration.target, 'ANNOTATION_TARGET_UNRESOLVABLE');
    // The branch constructs the attribution itself: exact host identity and the server clock.
    // An override is the last key on the line, after ts, so every field-less line keeps its exact bytes.
    const record = { ...declaration, sid, agent, ts: new Date().toISOString(), ...(override ? { override: true } : {}) };
    const line = JSON.stringify(record);
    const parsed = parseAnnotationLine(line);
    // Line cap (defensive: the input bounds stay below it) and a self-check that replay will
    // accept exactly what is about to be written — an override too: only a remove carrying the
    // literal true replays, and a line replay would skip must never be written.
    if (Buffer.byteLength(line) > MAX_ANNOTATION_LINE_BYTES || parsed === null || parsed === 'legacy') throw Error('INVALID_ANNOTATION');
    return appendUsageRecord(key, record);
  }
  // The third argument is host-supplied, never tool args: knowledgeLayer scopes the endpoint layer
  // key and the projection; overrideCapability authorizes one key-wide override remove.
  async function annotate(args, context, { knowledgeLayer = true, overrideCapability } = {}) {
    // The whole declaration and the host context are validated before any filesystem access.
    const declaration = declarationArg(args, knowledgeLayer !== false);
    annotationContext(context);
    // Privileged retraction is granted by identity alone, before any I/O: the caller must present
    // the exact symbol this store was provisioned with, and only for a remove. A boolean, a symbol
    // description, a context field or an imported constant grants nothing; an omitted capability is
    // an ordinary actor-only declaration whatever the host agent is named (the store has no role list).
    const override = overrideCapability !== undefined;
    if (override && (declaration.op !== 'remove' || typeof annotationOverrideCapability !== 'symbol' || overrideCapability !== annotationOverrideCapability)) throw Error('INVALID_ANNOTATION');
    // Both endpoints must resolve for add and remove alike, source first (first of two reads).
    await resolveEndpoint(declaration.source, 'ANNOTATION_SOURCE_UNRESOLVABLE');
    if (declaration.target) await resolveEndpoint(declaration.target, 'ANNOTATION_TARGET_UNRESOLVABLE');
    // Ordinary declarations keep the public append path; only the authorized override takes the
    // private stamping route.
    if (override) await appendAnnotation(declaration.source.projectKey, declaration, context, true);
    else await store.appendUsage(declaration.source.projectKey, declaration, context);
    const subjects = [declaration.source, ...(declaration.target ? [declaration.target] : [])];
    // The append alone defines success: a projection failure degrades to the shared fallback and
    // never becomes a write failure or a retry instruction. The fallback states carry all six
    // presentation fields, freshly defaulted.
    let projected;
    try { projected = await store.projectAnnotations(subjects, { knowledgeLayer }); }
    catch { projected = { states: subjects.map(subject => ({ ...subject, ...annotationFields() })), annotationCoverage: SNAPSHOT_FAILED }; }
    // override is reported last, for a successfully appended override only — after a failed projection too.
    return { recorded: true, source: declaration.source, ...(declaration.target ? { target: declaration.target } : {}), ...projected, ...(override ? { override: true } : {}) };
  }
  // Internal per-project annotation replay (not a tool surface): checks the home without ever
  // creating one, then replays under the shared usage lock. A home that is missing, a symlink or
  // not a directory is a known-unavailable replay; unexpected I/O or lock failures throw and are
  // caught at the projection boundary.
  async function readAnnotationUsage(key, { maxEvents = 5000, maxBytes = 1024 * 1024 } = {}) {
    let dir;
    try { dir = await projectPath(key); }
    catch (e) { if (e.message === 'SYMLINK_DIRECTORY') return { events: [], row: unavailableRow(key) }; throw e; }
    try { if (!(await lstat(dir)).isDirectory()) return { events: [], row: unavailableRow(key) }; }
    catch (e) { if (e.code !== 'ENOENT') throw e; return { events: [], row: unavailableRow(key) }; }
    return withUsageLock(dir, async assertHeld => {
      const result = await replayAnnotations(dir, key, maxEvents, maxBytes);
      assertHeld();
      return result;
    });
  }
  // Fold the incident declarations in append order per home (every marker or edge key lives in
  // exactly one home, so no cross-log ordering is needed). Links keep last op wins per opinion key
  // JSON.stringify([sid, agent]), like usageSummary: a remove withdraws only that opinion and
  // never inherits an older note. A marker key instead keeps its surviving adds, each with its
  // append ordinal: a later add by the same actor replaces the attribution and the note entirely,
  // and an ordinary remove deletes only that actor's live add (an older surviving add by another
  // actor then shows again). An override remove (override:true) instead clears every opinion for
  // that one exact key at that point — never another marker, type, endpoint or the reverse edge —
  // so a later add by any actor, one it cleared included, is live again. `outdated` and `verified`
  // are separate keys: neither clears the other. Opinions are observational overlays only.
  function foldAnnotations(subjects, states, replayed, knowledgeLayer) {
    const wanted = new Set(subjects.map(endpointKey));
    const markers = new Map(); // subject key → Map(marker → Map(actor key → surviving add))
    const edges = new Map(); // edge key → { source, target, sourceKey, targetKey, type, opinions }
    let index = 0; // append ordinal within what the bounded replays retained: oldest first
    for (const events of replayed.values()) for (const event of events) {
      if (!visibleUnder(event, knowledgeLayer)) continue;
      const sourceKey = endpointKey(event.source);
      if (event.t === 'marker') {
        if (!wanted.has(sourceKey)) continue;
        let byMarker = markers.get(sourceKey);
        if (!byMarker) markers.set(sourceKey, byMarker = new Map());
        let opinions = byMarker.get(event.marker);
        if (!opinions) byMarker.set(event.marker, opinions = new Map());
        const actor = JSON.stringify([event.sid, event.agent]);
        if (event.override) opinions.clear(); // this exact marker on this exact identity, nothing else
        else if (event.op === 'remove') opinions.delete(actor); // that actor's live add only
        else opinions.set(actor, { index, agent: event.agent, ts: event.ts, note: event.note });
      } else {
        const targetKey = endpointKey(event.target);
        if (!wanted.has(sourceKey) && !wanted.has(targetKey)) continue;
        const key = JSON.stringify([sourceKey, targetKey, event.type]);
        let edge = edges.get(key);
        if (!edge) edges.set(key, edge = { source: event.source, target: event.target, sourceKey, targetKey, type: event.type, opinions: new Map() });
        if (event.override) edge.opinions.clear(); // this directed edge only: never its reverse or another type
        else edge.opinions.set(JSON.stringify([event.sid, event.agent]), { op: event.op, note: event.note, index });
      }
      index++;
    }
    // Defense in depth: a note from disk is redacted again and never displayed past the bound. One
    // that would expand past it is omitted and no older or other note is substituted for it.
    const withNote = (row, add) => {
      if (add.note !== undefined) {
        const note = redact(add.note);
        if (note.length <= MAX_ANNOTATION_NOTE) row.note = note;
      }
      return row;
    };
    // The surviving adds of one marker key, newest append first — chosen by append ordinal alone,
    // never by a timestamp, which may repeat or run backwards, nor by map order, which a
    // same-actor re-add does not move.
    const surviving = (byMarker, marker) => [...(byMarker.get(marker) ?? new Map()).values()].sort((a, b) => b.index - a.index);
    subjects.forEach((subject, i) => {
      const key = endpointKey(subject), state = states[i], warnings = new Set(), related = [];
      const byMarker = markers.get(key) ?? new Map();
      // One row per explicit warning in the fixed enum order: its latest surviving add plus the
      // number of observed surviving actor keys. An edge-only `contradictory` has no row, and a
      // row's detail is explicit-marker-only even when the edge form is present as well.
      state.warningDetails = [];
      for (const marker of ANNOTATION_WARNINGS) {
        const holds = surviving(byMarker, marker);
        if (!holds.length) continue;
        warnings.add(marker);
        const [add] = holds;
        state.warningDetails.push(withNote({ marker, agent: add.agent, at: add.ts, holderCount: holds.length }, add));
      }
      for (const edge of edges.values()) {
        const active = [...edge.opinions.values()].filter(opinion => opinion.op === 'add');
        if (!active.length) continue; // withdrawn by every declaring opinion: no visible state
        const outgoing = edge.sourceKey === key;
        if (!outgoing && edge.targetKey !== key) continue;
        if (edge.type === 'contradicts') warnings.add('contradictory'); // projected before any clipping
        // The most recent surviving add owns the note; if that add has none, the edge shows none.
        const newest = active.reduce((a, b) => (b.index > a.index ? b : a));
        const relation = { ...(outgoing ? edge.target : edge.source), type: edge.type, direction: outgoing ? 'outgoing' : 'incoming' };
        withNote(relation, newest);
        related.push(relation);
      }
      // `verified` is an attestation, never a warning: at most 20 surviving holders, newest append
      // first, and a flag whenever one more was observed. The session id is identity only and is
      // never displayed, so identical-looking stamps from different sessions stay separate.
      const attestations = surviving(byMarker, 'verified');
      state.verified = attestations.slice(0, MAX_VERIFIED).map(add => withNote({ agent: add.agent, at: add.ts }, add));
      state.verifiedTruncated = attestations.length > MAX_VERIFIED; // a display bound, apart from replay completeness
      state.warnings = ANNOTATION_WARNINGS.filter(warning => warnings.has(warning));
      related.sort((a, b) => ANNOTATION_LINK_TYPES.indexOf(a.type) - ANNOTATION_LINK_TYPES.indexOf(b.type)
        || (a.direction === b.direction ? 0 : a.direction === 'outgoing' ? -1 : 1)
        || codePointOrder(a.projectKey, b.projectKey) || codePointOrder(a.layer, b.layer) || codePointOrder(a.id, b.id));
      const distinct = new Set();
      const unique = related.filter(relation => {
        const identity = JSON.stringify([relation.type, relation.direction, relation.projectKey, relation.layer, relation.id]);
        if (distinct.has(identity)) return false;
        distinct.add(identity);
        return true;
      });
      state.relatedTruncated = unique.length > MAX_RELATED; // a display bound, apart from replay completeness
      state.related = unique.slice(0, MAX_RELATED);
    });
  }
  // Batch projection for one read/search page or an annotate confirmation: the subjects'
  // projects first (deduplicated, caller order), then a bounded catalog so incoming edges from
  // projects with no page hit stay visible. Replays are sequential, one existing lock at a time,
  // and no neighbor record is ever read.
  async function projectAnnotations(subjects, { knowledgeLayer = true } = {}) {
    if (!Array.isArray(subjects)) throw Error('INVALID_ANNOTATION');
    const list = subjects.map(subjectEndpoint); // internal callers pass record identities; malformed is a bug
    // State key order: projectKey, layer, id, then the six presentation fields.
    const states = list.map(subject => ({ ...subject, ...annotationFields() }));
    const annotationCoverage = { scope: 'store', complete: true, listingTruncated: false, listingFailed: false, projectLimitReached: false, projects: [] };
    if (!list.length) return { states, annotationCoverage }; // empty page: vacuous coverage, no filesystem work
    try {
      const priority = [...new Set(list.map(subject => subject.projectKey))];
      let catalog = [];
      try {
        // Same symlink policy as projectPath: never list through a symlinked projects root.
        try { if ((await lstat(projects)).isSymbolicLink()) throw Error('SYMLINK_DIRECTORY'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
        const found = await directoryItems(projects, 100);
        annotationCoverage.listingTruncated = found.truncated;
        // Catalog candidates are the valid-key entries of the projects root in lexical order,
        // whatever their type. A symlinked or non-directory home is still a candidate — it takes
        // part in the order and in the bounded selection — and when selected it is an unavailable
        // replay that is never followed, rather than silently disappearing from the catalog.
        catalog = found.items.filter(item => ID.test(item.name)).map(item => item.name);
      } catch { annotationCoverage.listingFailed = true; } // the priority projects are still attempted
      const candidates = [...priority, ...catalog.filter(key => !priority.includes(key))];
      annotationCoverage.projectLimitReached = candidates.length > MAX_ANNOTATION_PROJECTS; // known candidates omitted
      const replayed = new Map();
      // A failed replay never aborts its siblings: that project is unavailable, the rest stay healthy.
      for (const key of candidates.slice(0, MAX_ANNOTATION_PROJECTS)) {
        try { const { events, row } = await store.readAnnotationUsage(key); replayed.set(key, events); annotationCoverage.projects.push(row); }
        catch { annotationCoverage.projects.push(unavailableRow(key)); }
      }
      annotationCoverage.complete = !annotationCoverage.listingTruncated && !annotationCoverage.listingFailed && !annotationCoverage.projectLimitReached
        && annotationCoverage.projects.every(row => !row.unavailable && !row.truncated && row.skippedLines === 0 && row.skippedFiles === 0);
      foldAnnotations(list, states, replayed, knowledgeLayer);
      return { states, annotationCoverage };
    } catch {
      // Global snapshot failure: fresh empty observations plus the shared fail-open coverage, never a throw.
      for (const state of states) Object.assign(state, annotationFields());
      return { states, annotationCoverage: { ...SNAPSHOT_FAILED } };
    }
  }
  // Current-project-only status snapshot within the same limits: scope 'project' with one row.
  // A not-yet-created home is a normal empty result and never creates a directory or a lock.
  async function annotationStatus({ knowledgeLayer = true } = {}) {
    const annotationCoverage = { scope: 'project', complete: false, listingTruncated: false, listingFailed: false, projectLimitReached: false, projects: [] };
    let annotationEvents = 0;
    try {
      const dir = await projectPath(projectKey);
      let present;
      try { present = (await lstat(dir)).isDirectory(); } catch (e) { if (e.code !== 'ENOENT') throw e; present = 'missing'; }
      if (present === 'missing') {
        // Not yet created: a normal empty status, with no lock and no directory creation.
        annotationCoverage.projects = [{ projectKey, replayed: 0, truncated: false, filesConsidered: 0, skippedLines: 0, skippedFiles: 0, unavailable: false }];
      } else {
        const { events, row } = await store.readAnnotationUsage(projectKey);
        annotationCoverage.projects = [row];
        // Retained valid declarations visible under the enabled layers; null when replay failed.
        annotationEvents = row.unavailable ? null : events.filter(event => visibleUnder(event, knowledgeLayer)).length;
      }
    } catch { annotationCoverage.projects = [unavailableRow(projectKey)]; annotationEvents = null; }
    const [row] = annotationCoverage.projects;
    annotationCoverage.complete = !row.unavailable && !row.truncated && row.skippedLines === 0 && row.skippedFiles === 0;
    return { annotationEvents, annotationCoverage };
  }
  // rate routes its sibling calls through the store object itself so each step stays
  // individually replaceable in tests (t.mock.method(store, 'usageSummary', ...));
  // closure-internal callers bypass property mocks (write → closure read, usageSummary →
  // closure readUsage), so only rate's siblings route through the object.
  const store = {
    projectKey, projectDir, dataDir: root, write, read, readKnowledge, distill, scan, readIndex, writeIndex, appendUsage, readUsage, usageSummary,
    annotate, projectAnnotations, annotationStatus, readAnnotationUsage,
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
        // Other writers can advance the log between append and summary, placing this record
        // outside bounded replay coverage. A null summary is explicitly unavailable.
        if (summary === null) return { recorded: true, summary: null, summaryUnavailable: true, coverage };
        return { recorded: true, summary, coverage };
      } catch {
        // Decision 11: the swallow is intentionally total — any post-append summary-completion
        // failure degrades to summaryUnavailable; the completed append alone defines success.
        return { recorded: true, summary: null, summaryUnavailable: true };
      }
    },
  };
  return store;
}
