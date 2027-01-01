import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getStateDir, resolveLangfuseConfig } from "./config.mjs";
import { resolveExportContext } from "./context.mjs";
import { buildOtlpTracesPayload, postOtlpTraces, redactLangfuseSecrets, redactOtlpPayloadSecrets } from "./otlp.mjs";
import {
  CONVERSATION_ID_RE,
  MAX_NAME_BYTES,
  SKILLS_AVAILABLE_ATTRIBUTE,
  buildConversationUnits,
  groupSubagentSegments,
  groupTranscriptTurns,
  parseTranscriptJsonl,
  truncateUtf8,
} from "./transcript.mjs";

export { CONVERSATION_ID_RE };

/** Serialized size limit (UTF-8 bytes) of the OTLP payload sent by one Stop. Never exceeded. */
export const MAX_EXPORT_BYTES = 1048576;
const MAX_OPENING_BYTES = 512 * 1024;
/** How long a cursor write waits for another Stop's cursor lock before giving up. */
const CURSOR_LOCK_TIMEOUT_MS = 250;
/** A cursor lock file older than this was left behind by a crashed writer and is removed. */
const CURSOR_LOCK_STALE_MS = 30_000;
/** Deepest subagent nesting that is followed (root = 0). */
export const MAX_SUBAGENT_DEPTH = 3;
/** Maximum number of subagent conversations tracked per root conversation cursor. */
export const MAX_TRACKED_SUBAGENTS = 64;

const RESERVED_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const ANCHOR_KINDS = new Set(["invoke", "message", "fallback"]);
const STEP_KEY_RE = /^(?:0|[1-9]\d{0,15})$/;
const TRACE_ID_RE = /^[0-9a-f]{32}$/;
const SPAN_ID_RE = /^[0-9a-f]{16}$/;
/** Attributes holding captured free text: shrunk first when a single unit exceeds the budget. */
const SHRINKABLE_ATTRIBUTES = new Set([
  "langfuse.trace.input",
  "langfuse.trace.output",
  "langfuse.observation.input",
  "langfuse.observation.output",
  "langfuse.observation.metadata.thinking",
  "langfuse.observation.status_message",
]);
/** Halving byte budgets for that text; at 0 only a marker is left and every other value is capped. */
const SHRINK_BUDGETS = [32768, 16384, 8192, 4096, 2048, 1024, 512, 256, 0];
const SLEEP_CELL = new Int32Array(new SharedArrayBuffer(4));

/**
 * @typedef {{
 *   synced: boolean,
 *   turnsCount: number,
 *   spansCount: number,
 *   lastStepIndex: number | null,
 *   skipped?: string,
 *   error?: string,
 * }} SyncResult
 */

/**
 * @typedef {{ traceId: string, anchorStep: number, containerSpanId: string, anchor: "invoke" | "message" | "fallback" }} CursorAnchor
 * @typedef {{ parent: string, depth: number, lastStepIndex: number, anchors: Record<string, CursorAnchor> }} SubagentCursor
 * @typedef {{ lastStepIndex: number, subagents: Record<string, SubagentCursor> }} CursorState
 */

/**
 * Validate a conversationId strictly so it can never escape the cursor directory.
 * @param {unknown} conversationId
 * @returns {boolean}
 */
export function isValidConversationId(conversationId) {
  return typeof conversationId === "string" && CONVERSATION_ID_RE.test(conversationId);
}

/** A valid ID that is also safe as a key of the cursor's `subagents` map. */
function isTrackableId(id) {
  return isValidConversationId(id) && !RESERVED_KEYS.has(id);
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function ownValue(object, key) {
  return Object.hasOwn(object, key) ? object[key] : undefined;
}

/**
 * Directory for per-conversation export cursors:
 * `${XDG_STATE_HOME:-~/.local/state}/antigravity-langfuse-plugin/langfuse-cursors`.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function getCursorDir(env = process.env) {
  return path.join(getStateDir(env), "langfuse-cursors");
}

/**
 * Cursor file path for a validated conversationId.
 * @param {string} conversationId
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function getCursorPath(conversationId, env = process.env) {
  if (!isValidConversationId(conversationId)) {
    throw new Error("Invalid conversationId: must match /^[A-Za-z0-9_-]{1,128}$/.");
  }
  const resolvedDir = path.resolve(getCursorDir(env));
  const resolvedPath = path.resolve(resolvedDir, `${conversationId}.json`);
  if (path.dirname(resolvedPath) !== resolvedDir) {
    throw new Error("Invalid conversationId: path traversal rejected.");
  }
  return resolvedPath;
}

/**
 * Brain directory (`<brainDir>/<conversationId>/.system_generated/logs/transcript.jsonl`) of a
 * root transcript, after resolving symlinks. Null when the transcript is missing or its real path
 * does not have exactly that layout for this conversation; subagents are then not followed.
 * @param {unknown} transcriptPath
 * @param {string} conversationId
 * @returns {string | null}
 */
export function getBrainDir(transcriptPath, conversationId) {
  if (typeof transcriptPath !== "string" || transcriptPath.length === 0 || !isValidConversationId(conversationId)) {
    return null;
  }
  let real;
  try {
    real = fs.realpathSync(transcriptPath);
  } catch {
    return null;
  }
  const logsDir = path.dirname(real);
  const systemDir = path.dirname(logsDir);
  const conversationDir = path.dirname(systemDir);
  if (
    path.basename(real) !== "transcript.jsonl" ||
    path.basename(logsDir) !== "logs" ||
    path.basename(systemDir) !== ".system_generated" ||
    path.basename(conversationDir) !== conversationId
  ) {
    return null;
  }
  return path.dirname(conversationDir);
}

/**
 * Transcript path of a subagent conversation inside a (real) brain directory. Null unless the file
 * exists at exactly `<brainDir>/<childId>/.system_generated/logs/transcript.jsonl` with no symlink
 * anywhere below `brainDir`. The `logAbsoluteUri` reported by `invoke_subagent` is never used.
 * @param {string | null} brainDir
 * @param {unknown} childId
 * @returns {string | null}
 */
export function resolveSubagentTranscriptPath(brainDir, childId) {
  if (typeof brainDir !== "string" || brainDir.length === 0 || !isTrackableId(childId)) {
    return null;
  }
  const expected = path.join(brainDir, childId, ".system_generated", "logs", "transcript.jsonl");
  let real;
  try {
    real = fs.realpathSync(expected);
  } catch {
    return null;
  }
  return real === expected ? expected : null;
}

/**
 * Well-formed anchors keyed by segment start step. Anchors of segments starting after
 * `maxStepIndex` (not exported yet, so nothing was ever placed with them) are dropped.
 */
function normalizeAnchors(raw, maxStepIndex = Number.POSITIVE_INFINITY) {
  const anchors = Object.create(null);
  if (!isPlainObject(raw)) {
    return anchors;
  }
  for (const key of Object.keys(raw)) {
    const value = raw[key];
    if (!STEP_KEY_RE.test(key) || !Number.isSafeInteger(Number(key)) || Number(key) > maxStepIndex || !isPlainObject(value)) {
      continue;
    }
    const traceId = ownValue(value, "traceId");
    const anchorStep = ownValue(value, "anchorStep");
    const containerSpanId = ownValue(value, "containerSpanId");
    const anchor = ownValue(value, "anchor");
    if (
      typeof traceId === "string" &&
      TRACE_ID_RE.test(traceId) &&
      !/^0+$/.test(traceId) &&
      Number.isSafeInteger(anchorStep) &&
      anchorStep >= 0 &&
      typeof containerSpanId === "string" &&
      SPAN_ID_RE.test(containerSpanId) &&
      !/^0+$/.test(containerSpanId) &&
      ANCHOR_KINDS.has(anchor)
    ) {
      anchors[key] = { traceId, anchorStep, containerSpanId, anchor };
    }
  }
  return anchors;
}

/**
 * Keep only well-formed subagent entries whose parent chain reaches `rootId` in exactly `depth`
 * steps (so no cycles), at most `MAX_TRACKED_SUBAGENTS`, in their original order.
 * @param {unknown} raw
 * @param {string} rootId
 * @returns {Record<string, SubagentCursor>}
 */
function normalizeSubagents(raw, rootId) {
  const result = Object.create(null);
  if (!isPlainObject(raw)) {
    return result;
  }
  const candidates = Object.create(null);
  const order = [];
  for (const id of Object.keys(raw)) {
    const entry = raw[id];
    if (!isTrackableId(id) || id === rootId || !isPlainObject(entry)) {
      continue;
    }
    const parent = ownValue(entry, "parent");
    const depth = ownValue(entry, "depth");
    const lastStepIndex = ownValue(entry, "lastStepIndex");
    if (
      typeof parent !== "string" ||
      !(parent === rootId || isTrackableId(parent)) ||
      parent === id ||
      !Number.isInteger(depth) ||
      depth < 1 ||
      depth > MAX_SUBAGENT_DEPTH ||
      !Number.isInteger(lastStepIndex) ||
      lastStepIndex < -1
    ) {
      continue;
    }
    candidates[id] = { parent, depth, lastStepIndex, anchors: normalizeAnchors(ownValue(entry, "anchors"), lastStepIndex) };
    order.push(id);
  }

  // Depth strictly decreases along a valid chain, so this terminates within MAX_SUBAGENT_DEPTH steps.
  const chainIsValid = (id, kept) => {
    const entry = candidates[id];
    if (entry.depth === 1) {
      return entry.parent === rootId;
    }
    const parent = Object.hasOwn(candidates, entry.parent) ? candidates[entry.parent] : null;
    return parent !== null && kept.has(entry.parent) && parent.depth === entry.depth - 1 && chainIsValid(entry.parent, kept);
  };
  const all = new Set(order);
  let kept = new Set(order.filter((id) => chainIsValid(id, all)).slice(0, MAX_TRACKED_SUBAGENTS));
  // Drop children whose parent did not survive the cap (repeat until stable; at most depth passes).
  for (let pass = 0; pass < MAX_SUBAGENT_DEPTH; pass += 1) {
    const next = new Set([...kept].filter((id) => chainIsValid(id, kept)));
    if (next.size === kept.size) {
      break;
    }
    kept = next;
  }
  for (const id of order) {
    if (kept.has(id)) {
      result[id] = candidates[id];
    }
  }
  return result;
}

/**
 * Read a cursor; missing, unreadable or invalid parts start fresh (`lastStepIndex: -1`, no
 * subagents). Invalid subagent entries or anchors are dropped individually; reserved keys
 * (`__proto__`, `constructor`, `prototype`) are never used.
 * @param {string} cursorPath
 * @param {string} [rootConversationId] defaults to the cursor file's base name
 * @returns {CursorState}
 */
export function readCursor(cursorPath, rootConversationId = path.basename(cursorPath, ".json")) {
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(cursorPath, "utf8"));
  } catch {
    // Missing or unreadable cursor: start fresh. Deterministic IDs make a re-export idempotent.
    return { lastStepIndex: -1, subagents: Object.create(null) };
  }
  if (!isPlainObject(parsed)) {
    return { lastStepIndex: -1, subagents: Object.create(null) };
  }
  const lastStepIndex = ownValue(parsed, "lastStepIndex");
  return {
    lastStepIndex: Number.isInteger(lastStepIndex) && lastStepIndex >= -1 ? lastStepIndex : -1,
    subagents: normalizeSubagents(ownValue(parsed, "subagents"), rootConversationId),
  };
}

function sameAnchor(a, b) {
  return (
    a.traceId === b.traceId && a.anchorStep === b.anchorStep && a.containerSpanId === b.containerSpanId && a.anchor === b.anchor
  );
}

/**
 * Monotonic merge: step indexes only move forward, and a recorded anchor is never replaced,
 * except an anchor listed in `next.replaceAnchors` (one this Stop read and found invalid): while
 * the cursor still holds exactly that anchor, it is removed and `next`'s anchor, if any, takes
 * its place. An anchor another Stop recorded in the meantime is kept.
 */
function mergeCursorStates(existing, next, rootId) {
  const nextLast = Number.isInteger(next?.lastStepIndex) && next.lastStepIndex >= -1 ? next.lastStepIndex : -1;
  const replace = isPlainObject(next?.replaceAnchors) ? next.replaceAnchors : {};
  const merged = Object.create(null);
  for (const id of Object.keys(existing.subagents)) {
    const entry = existing.subagents[id];
    merged[id] = { ...entry, anchors: Object.assign(Object.create(null), entry.anchors) };
  }
  const nextSubagents = normalizeSubagents(next?.subagents, rootId);
  for (const id of Object.keys(nextSubagents)) {
    const entry = nextSubagents[id];
    if (!Object.hasOwn(merged, id)) {
      merged[id] = entry;
      continue;
    }
    const target = merged[id];
    target.lastStepIndex = Math.max(target.lastStepIndex, entry.lastStepIndex);
    const invalid = normalizeAnchors(ownValue(replace, id));
    for (const key of Object.keys(invalid)) {
      if (Object.hasOwn(target.anchors, key) && sameAnchor(target.anchors[key], invalid[key])) {
        delete target.anchors[key];
      }
    }
    for (const key of Object.keys(entry.anchors)) {
      if (!Object.hasOwn(target.anchors, key)) {
        target.anchors[key] = entry.anchors[key];
      }
    }
  }
  return {
    lastStepIndex: Math.max(existing.lastStepIndex, nextLast),
    subagents: normalizeSubagents(merged, rootId),
  };
}

/**
 * Take the advisory lock `<cursorPath>.lock`: created exclusively (mode 0600) with a token unique
 * to this call written into it. Waits with backoff up to `CURSOR_LOCK_TIMEOUT_MS`, checked after
 * every failed attempt; a lock entry (file or symlink, judged by `lstat`) older than
 * `CURSOR_LOCK_STALE_MS` is removed first. Throws when the lock stays taken, so the caller never
 * writes around another writer.
 * @param {string} lockPath
 * @returns {string} the token, needed to release the lock
 */
function acquireCursorLock(lockPath) {
  const token = `${process.pid}:${crypto.randomBytes(8).toString("hex")}`;
  const deadline = performance.now() + CURSOR_LOCK_TIMEOUT_MS;
  let delayMs = 2;
  for (;;) {
    let fd = null;
    try {
      fd = fs.openSync(lockPath, "wx", 0o600);
    } catch (err) {
      if (err?.code !== "EEXIST") {
        throw err;
      }
    }
    if (fd !== null) {
      try {
        fs.writeSync(fd, token);
      } catch (err) {
        fs.closeSync(fd);
        fs.rmSync(lockPath, { force: true });
        throw err;
      }
      fs.closeSync(fd);
      return token;
    }

    let removedStale = false;
    try {
      if (Date.now() - fs.lstatSync(lockPath).mtimeMs > CURSOR_LOCK_STALE_MS) {
        fs.unlinkSync(lockPath); // Left behind by a writer that crashed.
        removedStale = true;
      }
    } catch (err) {
      if (err?.code !== "ENOENT") {
        throw err;
      }
      removedStale = true; // Released in the meantime: retry at once.
    }
    const remainingMs = deadline - performance.now();
    if (remainingMs <= 0) {
      throw new Error("Cursor is locked by another Stop; the cursor was not updated.");
    }
    if (!removedStale) {
      Atomics.wait(SLEEP_CELL, 0, 0, Math.min(delayMs, remainingMs));
      delayMs = Math.min(delayMs * 2, 50);
    }
  }
}

/** Remove the lock only while it still holds this call's token (it may have been taken over). */
function releaseCursorLock(lockPath, token) {
  try {
    if (fs.readFileSync(lockPath, "utf8") === token) {
      fs.unlinkSync(lockPath);
    }
  } catch {
    // Already gone, or unreadable: nothing of ours to release.
  }
}

/**
 * Atomically write a cursor file (directory mode 0700, file mode 0600) via temp file + rename.
 * Under the advisory lock `<cursorPath>.lock`, the cursor on disk is re-read and merged
 * monotonically first (see `mergeCursorStates`), so a concurrent writer can never move a step
 * index backwards or replace a valid recorded subagent anchor. Throws (writing nothing) when
 * another writer holds the lock for longer than `CURSOR_LOCK_TIMEOUT_MS`.
 * Format: `{ lastStepIndex, subagents?: { <id>: { parent, depth, lastStepIndex, anchors? } }, updatedAt }`.
 * `nextState.replaceAnchors` (`{ <id>: { <segmentStart>: anchor } }`, not stored) lists recorded
 * anchors found invalid that may be replaced.
 * @param {string} cursorPath
 * @param {number | {
 *   lastStepIndex: number,
 *   subagents?: Record<string, SubagentCursor>,
 *   replaceAnchors?: Record<string, Record<string, CursorAnchor>>,
 * }} nextState
 * @param {string} [rootConversationId] defaults to the cursor file's base name
 */
export function writeCursorAtomic(cursorPath, nextState, rootConversationId = path.basename(cursorPath, ".json")) {
  const cursorDir = path.dirname(cursorPath);
  fs.mkdirSync(cursorDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(cursorDir, 0o700);

  const lockPath = `${cursorPath}.lock`;
  const token = acquireCursorLock(lockPath);
  try {
    writeMergedCursor(cursorPath, nextState, rootConversationId);
  } finally {
    releaseCursorLock(lockPath, token);
  }
}

function writeMergedCursor(cursorPath, nextState, rootConversationId) {
  const cursorDir = path.dirname(cursorPath);
  const next = typeof nextState === "number" ? { lastStepIndex: nextState } : nextState;
  const merged = mergeCursorStates(readCursor(cursorPath, rootConversationId), next, rootConversationId);
  const subagents = {};
  for (const id of Object.keys(merged.subagents)) {
    const { parent, depth, lastStepIndex, anchors } = merged.subagents[id];
    subagents[id] = { parent, depth, lastStepIndex, ...(Object.keys(anchors).length > 0 ? { anchors: { ...anchors } } : {}) };
  }

  const tmpPath = path.join(
    cursorDir,
    `.${path.basename(cursorPath, ".json")}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`,
  );
  const body = `${JSON.stringify(
    {
      lastStepIndex: merged.lastStepIndex,
      ...(Object.keys(subagents).length > 0 ? { subagents } : {}),
      updatedAt: new Date().toISOString(),
    },
    null,
    2,
  )}\n`;
  try {
    fs.writeFileSync(tmpPath, body, { mode: 0o600 });
    fs.chmodSync(tmpPath, 0o600);
    fs.renameSync(tmpPath, cursorPath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup errors; the original error is what matters.
    }
    throw err;
  }
}

function result(fields) {
  return { synced: false, turnsCount: 0, spansCount: 0, lastStepIndex: null, ...fields };
}

function filterStepEntries(text) {
  return parseTranscriptJsonl(text).filter((entry) => Number.isInteger(entry.step_index));
}

function readTranscriptEntries(transcriptPath) {
  return filterStepEntries(fs.readFileSync(transcriptPath, "utf8"));
}

/**
 * Read a subagent transcript or a bounded prefix of the root's full transcript.
 * The file is opened without following a final-component symlink (`O_NOFOLLOW`) and without
 * blocking on a FIFO (`O_NONBLOCK`), must be a regular file, and is read only if, after opening,
 * the path still resolves to itself and still names the very file that was opened (same device
 * and inode). This narrows, but cannot fully close, the window for a local user who can swap
 * directories inside the brain directory while it is being read.
 * @param {string} transcriptPath
 * @param {number} [maxBytes]
 */
function readVerifiedTranscriptEntries(transcriptPath, maxBytes) {
  const { O_RDONLY, O_NOFOLLOW = 0, O_NONBLOCK = 0 } = fs.constants;
  const fd = fs.openSync(transcriptPath, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isFile()) {
      throw new Error("Transcript is not a regular file.");
    }
    const current = fs.lstatSync(transcriptPath);
    if (fs.realpathSync(transcriptPath) !== transcriptPath || current.dev !== opened.dev || current.ino !== opened.ino) {
      throw new Error("Transcript changed while it was opened.");
    }
    if (maxBytes === undefined) return filterStepEntries(fs.readFileSync(fd, "utf8"));

    const prefix = Buffer.alloc(Math.min(maxBytes, opened.size));
    let offset = 0;
    while (offset < prefix.length) {
      const read = fs.readSync(fd, prefix, offset, prefix.length - offset, offset);
      if (!read) break;
      offset += read;
    }
    return filterStepEntries(prefix.toString("utf8", 0, offset));
  } finally {
    fs.closeSync(fd);
  }
}

function hasTruncatedContent(turn) {
  const fields = turn.userEntry.truncated_fields;
  return (Array.isArray(fields) && fields.includes("content")) || /\r?\n<truncated \d+/i.test(turn.userText);
}

/** Recover attribution only. Exported prompts and cursor positions still come from the compact transcript. */
function readOpeningUserInput(transcriptPath, opening) {
  if (!opening || !hasTruncatedContent(opening)) return;
  try {
    const real = fs.realpathSync(transcriptPath);
    if (path.basename(real) !== "transcript.jsonl") return;
    const sibling = path.join(path.dirname(real), "transcript_full.jsonl");
    const [full] = groupTranscriptTurns(readVerifiedTranscriptEntries(sibling, MAX_OPENING_BYTES));
    if (full?.startStepIndex === opening.startStepIndex && !hasTruncatedContent(full)) return full.userText;
  } catch {
    // The optional full transcript may be absent or unreadable. Keep the compact transcript usable.
  }
}

/** `text` cut to `budget` UTF-8 bytes; at budget 0 replaced by a marker when that is shorter. */
function shrinkText(text, budget) {
  const total = Buffer.byteLength(text, "utf8");
  if (budget > 0) {
    return total > budget ? truncateUtf8(text, budget) : text;
  }
  const marker = `[truncated by antigravity-langfuse-plugin: ${total} bytes total]`;
  return total > marker.length ? marker : text;
}

/**
 * Copy of an OTLP span whose captured free text (`SHRINKABLE_ATTRIBUTES` and `status.message`)
 * is cut to `budget` bytes. At budget 0 that text is reduced to a marker and every other string
 * (span name, attribute values, array items) is capped at `MAX_NAME_BYTES`, which bounds the
 * span's serialized size whatever the content or configuration. The available-skills list is
 * JSON that a cut would break, so at budget 0 that attribute is removed instead.
 */
function shrinkSpan(span, budget) {
  const cap = (text) => (budget === 0 ? shrinkText(text, MAX_NAME_BYTES) : text);
  const kept = budget === 0 ? span.attributes.filter(({ key }) => key !== SKILLS_AVAILABLE_ATTRIBUTE) : span.attributes;
  const attributes = kept.map(({ key, value }) => {
    if (typeof value?.stringValue === "string") {
      return { key, value: { stringValue: SHRINKABLE_ATTRIBUTES.has(key) ? shrinkText(value.stringValue, budget) : cap(value.stringValue) } };
    }
    if (Array.isArray(value?.arrayValue?.values)) {
      const values = value.arrayValue.values.map((item) =>
        typeof item?.stringValue === "string" ? { stringValue: cap(item.stringValue) } : item,
      );
      return { key, value: { arrayValue: { values } } };
    }
    return { key, value };
  });
  const status = typeof span.status?.message === "string" ? { ...span.status, message: shrinkText(span.status.message, budget) } : span.status;
  return { ...span, name: cap(span.name), attributes, status };
}

/**
 * Spans selected for one POST, kept within `MAX_EXPORT_BYTES` of serialized (and redacted) OTLP
 * JSON. The size is tracked exactly: `JSON.stringify` of the payload is the empty envelope plus
 * each span's JSON and one comma between spans. A unit that does not fit in an empty batch on
 * its own (JSON escaping can make text up to six times larger) has its captured text shrunk,
 * halving the budget until it fits, so a Stop never sends more than `MAX_EXPORT_BYTES` and a
 * large unit never stalls the export.
 */
function createExportBatch(config) {
  const spans = [];
  const headerKeys = new Set();
  const measure = (value) => Buffer.byteLength(JSON.stringify(redactOtlpPayloadSecrets(value, config)), "utf8");
  let bytes = measure(buildOtlpTracesPayload([]));
  const sizeOf = (list) => list.reduce((sum, span) => sum + measure(span), spans.length === 0 ? list.length - 1 : list.length);
  return {
    spans,
    /** Add a unit (and its header span if not yet in the batch); false when it does not fit. */
    add(unit) {
      // Redacted before measuring and shrinking, so cutting a value (e.g. workspace paths at
      // budget 0) can never split a key and leave a fragment that redaction no longer matches.
      let candidate = (headerKeys.has(unit.turnKey) ? [unit.span] : [unit.headerSpan, unit.span]).map((span) =>
        redactOtlpPayloadSecrets(span, config),
      );
      let extra = sizeOf(candidate);
      if (bytes + extra > MAX_EXPORT_BYTES) {
        if (spans.length > 0) {
          return false; // Sent first by a later Stop.
        }
        for (const budget of SHRINK_BUDGETS) {
          const shrunk = candidate.map((span) => shrinkSpan(span, budget));
          extra = sizeOf(shrunk);
          if (bytes + extra <= MAX_EXPORT_BYTES) {
            candidate = shrunk;
            break;
          }
        }
        if (bytes + extra > MAX_EXPORT_BYTES) {
          return false; // Not reachable: budget 0 bounds every value of the two spans.
        }
      }
      bytes += extra;
      spans.push(...candidate);
      headerKeys.add(unit.turnKey);
      return true;
    },
  };
}

/** Whether a recorded anchor points at exactly this parent tool span (step, trace and container). */
function sameLocation(anchor, location) {
  return (
    Boolean(location) &&
    anchor.anchorStep === location.anchorStep &&
    anchor.traceId === location.traceId &&
    anchor.containerSpanId === location.containerSpanId
  );
}

/**
 * Anchors (trace + parent span) for a child's segments. Segment 0 hangs under the parent's
 * `invoke_subagent` tool span.
 *
 * A `send_message` can only have delivered segment i if it was sent no later than segment i
 * started and after segment i - 1 started (otherwise it belongs to an earlier segment); a
 * delivery without a usable timestamp is not restricted.
 *
 * Segment i >= 1 reuses the anchor recorded in the cursor (anchors never move once exported) when
 * the parent transcript confirms it: an `invoke` / `fallback` anchor must be the parent's invoke
 * of this child; a `message` anchor must be one of the parent's `send_message`s to it that fits
 * the segment's time window and that no earlier segment's recorded anchor already uses. Anything
 * else (a modified cursor) is returned in `rejected` and the segment is resolved afresh: it takes
 * the parent's earliest unused `send_message` that fits its window. Without one, the segment and
 * all later ones wait, unless the parent has already moved past the segment's start, in which
 * case it falls back to the invoke anchor. (Anchors of segments that were never exported are
 * already dropped when the cursor is read.)
 * @returns {{
 *   anchors: Array<{ traceId: string, anchorStep: number, containerSpanId: string, anchor: string }>,
 *   rejected: Map<string, CursorAnchor>,
 * }}
 */
function resolveSegmentAnchors(segments, childId, state, invoke, parentIndex) {
  const anchors = [];
  const rejected = new Map();
  if (!invoke || typeof invoke.traceId !== "string") {
    return { anchors, rejected }; // The invoking turn/segment is itself not exportable yet.
  }
  const fromInvoke = { traceId: invoke.traceId, anchorStep: invoke.anchorStep, containerSpanId: invoke.containerSpanId };
  const deliveries = parentIndex.deliveries.get(childId) ?? [];
  const startMs = segments.map((segment) => Date.parse(segment.entries[0]?.created_at));
  const fitsWindow = (delivery, i) =>
    delivery.timestampMs === null ||
    ((!Number.isFinite(startMs[i]) || delivery.timestampMs <= startMs[i]) &&
      (!Number.isFinite(startMs[i - 1]) || delivery.timestampMs > startMs[i - 1]));

  const recorded = new Map();
  const usedDeliverySteps = new Set();
  for (let i = 1; i < segments.length; i += 1) {
    const key = String(segments[i].startStepIndex);
    if (!Object.hasOwn(state.anchors, key)) {
      continue;
    }
    const anchor = state.anchors[key];
    let confirmed = false;
    if (anchor.anchor === "message") {
      const delivery = deliveries.find((candidate) => sameLocation(anchor, candidate));
      confirmed = Boolean(delivery) && !usedDeliverySteps.has(delivery.anchorStep) && fitsWindow(delivery, i);
    } else {
      confirmed = sameLocation(anchor, fromInvoke);
    }
    if (confirmed) {
      recorded.set(key, anchor);
      if (anchor.anchor === "message") {
        usedDeliverySteps.add(anchor.anchorStep);
      }
    } else {
      rejected.set(key, anchor);
    }
  }

  for (let i = 0; i < segments.length; i += 1) {
    if (i === 0) {
      anchors.push({ ...fromInvoke, anchor: "invoke" });
      continue;
    }
    const key = String(segments[i].startStepIndex);
    if (recorded.has(key)) {
      anchors.push(recorded.get(key));
      continue;
    }
    const segmentStartMs = startMs[i];
    const delivery = deliveries.find((candidate) => !usedDeliverySteps.has(candidate.anchorStep) && fitsWindow(candidate, i));
    if (delivery) {
      if (typeof delivery.traceId !== "string") {
        break;
      }
      usedDeliverySteps.add(delivery.anchorStep);
      anchors.push({
        traceId: delivery.traceId,
        anchorStep: delivery.anchorStep,
        containerSpanId: delivery.containerSpanId,
        anchor: "message",
      });
      continue;
    }
    if (Number.isFinite(parentIndex.maxTimestampMs) && Number.isFinite(segmentStartMs) && parentIndex.maxTimestampMs > segmentStartMs) {
      anchors.push({ ...fromInvoke, anchor: "fallback" });
      continue;
    }
    break; // Wait for the parent's send_message so the segment never lands in the wrong trace.
  }
  return { anchors, rejected };
}

/**
 * Export the transcript turns that are new since the conversation's cursor to Langfuse, followed
 * by new activity of the subagents it invoked (up to `MAX_SUBAGENT_DEPTH` levels and
 * `MAX_TRACKED_SUBAGENTS` conversations), within `MAX_EXPORT_BYTES` per Stop; the rest follows on
 * later Stops. The cursor advances only after Langfuse cleanly accepts the spans, so failed
 * exports are retried on the next Stop. Never throws; errors are returned credential-redacted.
 *
 * When a release or skill directories are configured, they are resolved once per Stop (see
 * `resolveExportContext`) and attached to the spans. That step is fail-open and time-limited:
 * whatever goes wrong in it, the export itself goes ahead.
 * @param {{
 *   conversationId?: string,
 *   transcriptPath?: string,
 *   workspacePaths?: string[],
 *   modelName?: string,
 *   lastUserInput?: string,
 *   hookEventName?: string,
 * }} payload Antigravity Stop hook payload
 * @param {{ env?: NodeJS.ProcessEnv, lookupBudgetMs?: number }} [options] `lookupBudgetMs`
 *   replaces the default time limit of the release and skill lookups (0 or less: no lookup request)
 * @returns {Promise<SyncResult>}
 */
export async function syncTranscriptToLangfuse(payload, { env = process.env, lookupBudgetMs } = {}) {
  let config = null;
  try {
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      return result({ skipped: "invalid_payload" });
    }

    // Resolve configuration first so an unconfigured or disabled plugin stays completely silent.
    const resolved = resolveLangfuseConfig(env);
    if (!resolved.config) {
      return result({ skipped: resolved.skipped });
    }
    config = resolved.config;

    const { conversationId, transcriptPath, workspacePaths, modelName, lastUserInput } = payload;
    if (!isValidConversationId(conversationId)) {
      return result({ skipped: "invalid_conversation_id", error: "Invalid conversationId: rejected." });
    }
    if (typeof transcriptPath !== "string" || transcriptPath.trim().length === 0) {
      return result({ skipped: "missing_transcript" });
    }

    const cursorPath = getCursorPath(conversationId, env);
    const cursor = readCursor(cursorPath, conversationId);

    let entries;
    try {
      entries = readTranscriptEntries(transcriptPath);
    } catch (err) {
      return result({
        lastStepIndex: cursor.lastStepIndex,
        skipped: "unreadable_transcript",
        error: redactLangfuseSecrets(`Cannot read transcript (${err?.code || "unknown error"}).`, config),
      });
    }

    let exportContext = {};
    try {
      exportContext = await resolveExportContext(config, { env, lookupBudgetMs });
    } catch {
      exportContext = {}; // Fail-open: a failed lookup never stops the export.
    }

    // Group the whole transcript before applying the cursor: a Stop can fire several times
    // within one user turn, and responses or tool results appended after an earlier export still
    // belong to the turn that started before the cursor.
    const turns = groupTranscriptTurns(entries);
    const openingUserInput = readOpeningUserInput(transcriptPath, turns[0]);
    const root = buildConversationUnits(
      turns,
      { conversationId, workspacePaths, modelName, lastUserInput, openingUserInput },
      { ...config, afterStepIndex: cursor.lastStepIndex, exportContext },
    );

    const batch = createExportBatch(config);
    const tracked = Object.create(null);
    for (const id of Object.keys(cursor.subagents)) {
      const entry = cursor.subagents[id];
      tracked[id] = { ...entry, anchors: Object.assign(Object.create(null), entry.anchors) };
    }
    const adopt = (unit, ownerDepth) => {
      const childId = unit.invokedSubagentId;
      if (
        !isTrackableId(childId) ||
        childId === conversationId ||
        Object.hasOwn(tracked, childId) ||
        ownerDepth + 1 > MAX_SUBAGENT_DEPTH ||
        Object.keys(tracked).length >= MAX_TRACKED_SUBAGENTS
      ) {
        return;
      }
      // Adopted as soon as the invoke is exported, even before the child transcript exists.
      tracked[childId] = { parent: unit.conversationId, depth: ownerDepth + 1, lastStepIndex: -1, anchors: Object.create(null) };
    };
    /** Recorded anchors found invalid this Stop, which the cursor write may replace. */
    const replaceAnchors = Object.create(null);

    let nextLastStepIndex = cursor.lastStepIndex;
    const rootTurns = new Set();
    let full = false;
    for (const unit of root.units) {
      if (!batch.add(unit)) {
        full = true;
        break;
      }
      nextLastStepIndex = unit.stepIndex;
      rootTurns.add(unit.turnKey);
      adopt(unit, 0);
    }

    const brainDir = !full && Object.keys(tracked).length > 0 ? getBrainDir(transcriptPath, conversationId) : null;
    if (brainDir) {
      // Breadth-first by depth, so a parent's index always exists before its children are read.
      const indexes = new Map([[conversationId, root.index]]);
      for (let depth = 1; depth <= MAX_SUBAGENT_DEPTH && !full; depth += 1) {
        for (const childId of Object.keys(tracked).filter((id) => tracked[id].depth === depth)) {
          const state = tracked[childId];
          const parentIndex = indexes.get(state.parent);
          // Only follow children the parent's own transcript invoked (a tampered cursor cannot
          // make the hook read unrelated conversations).
          const invoke = parentIndex?.invokes.get(childId);
          const childPath = invoke ? resolveSubagentTranscriptPath(brainDir, childId) : null;
          if (!childPath) {
            continue;
          }
          let childEntries;
          try {
            childEntries = readVerifiedTranscriptEntries(childPath);
          } catch {
            continue; // Not readable (yet), or no longer a regular file; retried on the next Stop.
          }
          const segments = groupSubagentSegments(childEntries, state.parent);
          const { anchors, rejected } = resolveSegmentAnchors(segments, childId, state, invoke, parentIndex);
          if (rejected.size > 0) {
            // Replace recorded anchors the parent transcript does not confirm (a modified cursor)
            // with the placement worked out again, or drop them when there is none yet.
            const invalid = (replaceAnchors[childId] ??= Object.create(null));
            segments.forEach((segment, i) => {
              const key = String(segment.startStepIndex);
              if (!rejected.has(key)) {
                return;
              }
              invalid[key] = rejected.get(key);
              delete state.anchors[key];
              if (anchors[i]) {
                const { traceId, anchorStep, containerSpanId, anchor } = anchors[i];
                state.anchors[key] = { traceId, anchorStep, containerSpanId, anchor };
              }
            });
          }
          const child = buildConversationUnits(
            segments,
            {
              conversationId: childId,
              rootConversationId: conversationId,
              parentConversationId: state.parent,
              depth: state.depth,
              role: invoke.role,
              typeName: invoke.typeName,
            },
            { ...config, afterStepIndex: state.lastStepIndex, anchors, exportContext },
          );
          indexes.set(childId, child.index);
          for (const unit of child.units) {
            if (!batch.add(unit)) {
              full = true;
              break;
            }
            state.lastStepIndex = unit.stepIndex;
            const key = String(unit.segmentStartStepIndex);
            if (unit.segmentIndex >= 1 && !Object.hasOwn(state.anchors, key)) {
              // Record the anchor once exported so the segment never moves on later Stops.
              const { traceId, anchorStep, containerSpanId, anchor } = anchors[unit.segmentIndex];
              state.anchors[key] = { traceId, anchorStep, containerSpanId, anchor };
            }
            adopt(unit, state.depth);
          }
          if (full) {
            break;
          }
        }
      }
    }

    if (batch.spans.length === 0) {
      return result({ lastStepIndex: cursor.lastStepIndex, skipped: "no_new_turns" });
    }

    // Throws on transport errors, non-2xx and unclean 2xx acknowledgements: the cursor
    // advances ONLY after Langfuse cleanly accepts the spans.
    await postOtlpTraces(config, buildOtlpTracesPayload(batch.spans));
    writeCursorAtomic(cursorPath, { lastStepIndex: nextLastStepIndex, subagents: tracked, replaceAnchors }, conversationId);

    return { synced: true, turnsCount: rootTurns.size, spansCount: batch.spans.length, lastStepIndex: nextLastStepIndex };
  } catch (err) {
    return result({ error: redactLangfuseSecrets(err instanceof Error ? err.message : String(err), config) });
  }
}
