import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getStateDir, isValidReleaseName } from "./config.mjs";
import { redactLangfuseSecrets } from "./otlp.mjs";

/** Size cap (bytes) for every local file read for release or skill matching. */
export const MAX_LOCAL_FILE_BYTES = 1048576;
/** Size cap (bytes) for the body of one Langfuse lookup response. */
export const MAX_RESPONSE_BYTES = 2 * 1048576;
/** Size cap (bytes) for the lookup cache file, read or written. */
export const MAX_CACHE_BYTES = 1048576;
/** How long a prompt or skill listing is trusted before it is fetched again. */
export const LIST_TTL_MS = 60_000;
/** Only the newest versions are compared: 50 per prompt, 20 per skill. */
export const PROMPT_VERSION_WINDOW = 50;
export const SKILL_VERSION_WINDOW = 20;
/** Langfuse skill names; only local skills named like this can have a registered version. */
export const LANGFUSE_SKILL_NAME_RE = /^(?=.{1,64}$)[a-z0-9]+(?:-[a-z0-9]+)*$/;

const CACHE_SCHEMA = 1;
const MAX_FUTURE_SKEW_MS = 5 * 60_000;
const MAX_CACHED_PROMPTS = 8;
const MAX_CACHED_SKILLS = 100;
const PROMPT_LIST_MAX_PAGES = 5;
const SKILL_LIST_MAX_PAGES = 10;
const PAGE_LIMIT = 100;
const SKILL_LOOKUP_CONCURRENCY = 4;
const MAX_VERSION = 2_147_483_647;
const MAX_SKILL_FILES = 200;
/** Longest skill file path Langfuse accepts, counted in characters (code points). */
export const MAX_SKILL_PATH_LENGTH = 512;
const READ_CHUNK_BYTES = 65536;
const HEX_SHA256_RE = /^[0-9a-f]{64}$/;
/** Canonical base64 of a SHA-256 digest, as Langfuse stores it in `files[].sha256Hash`. */
const BASE64_SHA256_RE = /^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$/;
const ISO_DATE_TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const PROMPT_REFERENCE_TAG = "@@@langfusePrompt:";

/** A lookup step that failed; the message is fixed text written here, never remote or file content. */
export class LookupError extends Error {}

/** A transport, authentication or server failure that stops new version fetches. */
class LookupNetworkError extends LookupError {}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isVersionNumber(value) {
  return Number.isSafeInteger(value) && value >= 1 && value <= MAX_VERSION;
}

function sha256(text, encoding) {
  return crypto.createHash("sha256").update(text, "utf8").digest(encoding);
}

/**
 * Rule text as it is compared: a leading byte-order mark removed, CRLF turned into LF and
 * trailing whitespace dropped.
 * @param {string} text
 * @returns {string}
 */
export function normalizeRuleText(text) {
  return text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").trimEnd();
}

/**
 * Hex SHA-256 of the normalized rule text; a local rule file and a Langfuse text prompt version
 * are the same version when these are equal.
 * @param {string} text
 * @returns {string}
 */
export function ruleTextHash(text) {
  return sha256(normalizeRuleText(text), "hex");
}

/**
 * Langfuse's `files[].sha256Hash` of one skill file: base64 SHA-256 of the UTF-8 text with
 * leading byte-order marks removed and line endings left as they are.
 * @param {string} text
 * @returns {string}
 */
export function skillFileHash(text) {
  return sha256(text.replace(/^\uFEFF+/, ""), "base64");
}

/** A relative POSIX path Langfuse accepts for a skill file (extension not considered). */
function isSkillFilePath(filePath) {
  return (
    typeof filePath === "string" &&
    filePath.length >= 1 &&
    Array.from(filePath).length <= MAX_SKILL_PATH_LENGTH &&
    !filePath.includes("\\") &&
    !/[\u0000-\u001f\u007f]/.test(filePath) &&
    filePath.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..")
  );
}

/**
 * One value standing for a skill version's whole file set: hex SHA-256 over its
 * `(path, sha256Hash)` pairs sorted by path. Two file sets are the same version exactly when
 * these are equal. Null when the set cannot be a Langfuse skill version (no root `SKILL.md`,
 * more than 200 files, a duplicate or malformed path, or a hash that is not canonical base64).
 * @param {Array<[unknown, unknown]>} pairs
 * @returns {string | null}
 */
export function skillFileSetKey(pairs) {
  if (!Array.isArray(pairs) || pairs.length < 1 || pairs.length > MAX_SKILL_FILES) {
    return null;
  }
  const seen = new Set();
  for (const pair of pairs) {
    const [filePath, hash] = Array.isArray(pair) ? pair : [];
    if (!isSkillFilePath(filePath) || typeof hash !== "string" || !BASE64_SHA256_RE.test(hash) || seen.has(filePath)) {
      return null;
    }
    seen.add(filePath);
  }
  if (!seen.has("SKILL.md")) {
    return null;
  }
  const lines = pairs.map(([filePath, hash]) => `${filePath}\n${hash}\n`).sort();
  return sha256(lines.join(""), "hex");
}

/**
 * Whether text contains a configured Langfuse key in any form `redactLangfuseSecrets` knows.
 * @param {string} text
 * @param {{ publicKey?: string, secretKey?: string } | null | undefined} config
 * @returns {boolean}
 */
export function containsLangfuseSecret(text, config) {
  return redactLangfuseSecrets(text, config) !== text;
}

/**
 * One time limit shared by every step of a context resolution. `race` settles a promise or
 * rejects when the limit passes, whichever is first; `onLate` then receives a value that arrives
 * afterwards so it can be released. A limit of 0 or less is already over. `expired` and `check`
 * go by the clock as well as the timer, so the limit also counts as passed while the timer has
 * not had its turn yet. Call `dispose` when done so the timer never outlives the work.
 * @param {number} budgetMs
 */
export function createDeadline(budgetMs) {
  const controller = new AbortController();
  let timer = null;
  let expiresAt = 0;
  if (Number.isFinite(budgetMs) && budgetMs > 0) {
    expiresAt = Date.now() + budgetMs;
    timer = setTimeout(() => controller.abort(), budgetMs);
    timer.unref?.();
  } else {
    controller.abort();
  }
  const { signal } = controller;
  const overdue = () => new LookupError("Langfuse lookup ran out of time.");
  const isOver = () => signal.aborted || Date.now() >= expiresAt;
  return {
    signal,
    get expired() {
      return isOver();
    },
    check() {
      if (isOver()) {
        throw overdue();
      }
    },
    race(promise, onLate) {
      return new Promise((resolve, reject) => {
        let settled = false;
        const onAbort = () => {
          if (settled) {
            return;
          }
          settled = true;
          reject(overdue());
        };
        if (signal.aborted) {
          onAbort();
        } else {
          signal.addEventListener("abort", onAbort, { once: true });
        }
        promise.then(
          (value) => {
            if (settled) {
              onLate?.(value);
              return;
            }
            settled = true;
            signal.removeEventListener("abort", onAbort);
            resolve(value);
          },
          (err) => {
            if (settled) {
              return;
            }
            settled = true;
            signal.removeEventListener("abort", onAbort);
            reject(err);
          },
        );
      });
    },
    dispose() {
      clearTimeout(timer);
    },
  };
}

function closeQuietly(handle) {
  handle.close().catch(() => {});
}

/**
 * Read a whole regular file of at most `maxBytes`. The file is opened read-only and
 * non-blocking, so a FIFO can never stall the read, and must be a regular file once opened;
 * with `noFollow` a symlink as the file itself is refused. It is read to its end in chunks, up
 * to one byte more than allowed, and the bytes read must be exactly as many as the opened file
 * reported: a file that grows or shrinks while it is read is refused, never returned in part.
 * Throws a `LookupError` (or the file-system error) otherwise.
 * @param {string} filePath
 * @param {{ maxBytes: number, deadline: ReturnType<typeof createDeadline>, noFollow?: boolean }} options
 * @returns {Promise<{ bytes: Buffer, stat: fs.Stats }>}
 */
export async function readBoundedFile(filePath, { maxBytes, deadline, noFollow = false }) {
  const { O_RDONLY, O_NONBLOCK = 0, O_NOFOLLOW = 0 } = fs.constants;
  const handle = await deadline.race(fs.promises.open(filePath, O_RDONLY | O_NONBLOCK | (noFollow ? O_NOFOLLOW : 0)), closeQuietly);
  try {
    const stat = await deadline.race(handle.stat());
    if (!stat.isFile()) {
      throw new LookupError("Not a regular file.");
    }
    if (stat.size > maxBytes) {
      throw new LookupError("File is too large.");
    }
    const chunks = [];
    let total = 0;
    while (total <= maxBytes) {
      const chunk = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, maxBytes + 1 - total));
      const { bytesRead } = await deadline.race(handle.read(chunk, 0, chunk.length, total));
      if (bytesRead === 0) {
        break;
      }
      chunks.push(chunk.subarray(0, bytesRead));
      total += bytesRead;
    }
    if (total > maxBytes) {
      throw new LookupError("File is too large.");
    }
    if (total !== stat.size) {
      throw new LookupError("File changed while it was read.");
    }
    return { bytes: Buffer.concat(chunks, total), stat };
  } finally {
    closeQuietly(handle);
  }
}

/**
 * Whether a file or directory is private to the user running the hook: owned by that user and
 * not writable by its group or by others. Always true where uids do not exist (Windows), since
 * the mode bits mean nothing there.
 */
function isPrivateToCurrentUser(stat) {
  return typeof process.getuid !== "function" || (stat.uid === process.getuid() && (stat.mode & 0o022) === 0);
}

/**
 * @typedef {{ listedAt: number, versions: number[], hashes: Map<number, string | null> }} PromptCacheEntry
 * @typedef {{ latestVersion: number, latestCreatedAt: string, versions: Map<number, string> }} SkillCacheEntry
 * @typedef {{
 *   prompts: Map<string, PromptCacheEntry>,
 *   skills: { listedAt: number | null, items: Map<string, SkillCacheEntry> },
 *   dirty: boolean,
 * }} LookupCache
 */

/** @returns {LookupCache} */
export function emptyLookupCache() {
  return { prompts: new Map(), skills: { listedAt: null, items: new Map() }, dirty: false };
}

/**
 * Lookup cache file of one Langfuse project:
 * `<state dir>/langfuse-lookup/<first 16 hex of sha256(baseUrl + "\n" + publicKey)>.json`.
 * @param {{ baseUrl: string, publicKey: string }} config
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function getLookupCachePath(config, env = process.env) {
  const id = sha256(`${config.baseUrl}\n${config.publicKey}`, "hex").slice(0, 16);
  return path.join(getStateDir(env), "langfuse-lookup", `${id}.json`);
}

/** A listing time is usable unless it is malformed or more than 5 minutes ahead of the clock. */
function isUsableListedAt(value, now) {
  return Number.isFinite(value) && value >= 0 && value <= now + MAX_FUTURE_SKEW_MS;
}

/**
 * Well-formed `[version, value]` pairs as a map; malformed pairs are dropped one by one. A null
 * value (a version known not to be comparable) is kept only with `allowNull`.
 */
function versionPairs(raw, valueRe, isAllowed, limit, allowNull) {
  const pairs = new Map();
  if (!Array.isArray(raw)) {
    return pairs;
  }
  for (const pair of raw) {
    if (pairs.size >= limit) {
      break;
    }
    if (!Array.isArray(pair) || pair.length !== 2) {
      continue;
    }
    const [version, value] = pair;
    if (isVersionNumber(version) && isAllowed(version) && (value === null ? allowNull : typeof value === "string" && valueRe.test(value))) {
      pairs.set(version, value);
    }
  }
  return pairs;
}

/**
 * Keep only the well-formed parts of a parsed cache file; anything else is ignored entry by
 * entry, and a file with another schema is treated as empty. Names are never used as object
 * keys, so a crafted cache cannot reach prototypes.
 * @param {unknown} parsed
 * @param {number} now epoch milliseconds
 * @returns {LookupCache}
 */
function normalizeLookupCache(parsed, now) {
  const cache = emptyLookupCache();
  if (!isPlainObject(parsed) || parsed.schema !== CACHE_SCHEMA) {
    return cache;
  }
  if (Array.isArray(parsed.prompts)) {
    for (const entry of parsed.prompts) {
      if (cache.prompts.size >= MAX_CACHED_PROMPTS) {
        break;
      }
      if (
        !isPlainObject(entry) ||
        !isValidReleaseName(entry.name) ||
        cache.prompts.has(entry.name) ||
        !isUsableListedAt(entry.listedAt, now) ||
        !Array.isArray(entry.versions) ||
        entry.versions.length > PROMPT_VERSION_WINDOW ||
        !entry.versions.every(isVersionNumber) ||
        new Set(entry.versions).size !== entry.versions.length
      ) {
        continue;
      }
      const versions = [...entry.versions].sort((a, b) => b - a);
      const listed = new Set(versions);
      cache.prompts.set(entry.name, {
        listedAt: entry.listedAt,
        versions,
        hashes: versionPairs(entry.hashes, HEX_SHA256_RE, (version) => listed.has(version), PROMPT_VERSION_WINDOW, true),
      });
    }
  }
  const skills = parsed.skills;
  if (isPlainObject(skills) && isUsableListedAt(skills.listedAt, now) && Array.isArray(skills.items)) {
    cache.skills.listedAt = skills.listedAt;
    for (const item of skills.items) {
      if (cache.skills.items.size >= MAX_CACHED_SKILLS) {
        break;
      }
      if (
        !isPlainObject(item) ||
        typeof item.name !== "string" ||
        !LANGFUSE_SKILL_NAME_RE.test(item.name) ||
        cache.skills.items.has(item.name) ||
        !isVersionNumber(item.latestVersion) ||
        !isCreatedAt(item.latestCreatedAt)
      ) {
        continue;
      }
      cache.skills.items.set(item.name, {
        latestVersion: item.latestVersion,
        latestCreatedAt: item.latestCreatedAt,
        versions: versionPairs(item.versions, HEX_SHA256_RE, (version) => version <= item.latestVersion, SKILL_VERSION_WINDOW, false),
      });
    }
  }
  return cache;
}

/** An ISO-8601 date-time as Langfuse returns it; nothing else is kept from a response or the cache. */
function isCreatedAt(value) {
  return typeof value === "string" && ISO_DATE_TIME_RE.test(value) && Number.isFinite(Date.parse(value));
}

/**
 * Read the lookup cache. Anything unexpected yields an empty cache instead of an error: a
 * missing file, a cache directory that is a symlink, not ours or writable by group or others, a
 * file that is a symlink, FIFO or other non-regular file, not ours, writable by group or others,
 * larger than `MAX_CACHE_BYTES`, not JSON or of another schema.
 * @param {string} cachePath
 * @param {ReturnType<typeof createDeadline>} deadline
 * @returns {Promise<LookupCache>}
 */
export async function readLookupCache(cachePath, deadline) {
  try {
    const dirStat = await deadline.race(fs.promises.lstat(path.dirname(cachePath)));
    if (!dirStat.isDirectory() || !isPrivateToCurrentUser(dirStat)) {
      return emptyLookupCache();
    }
    const { bytes, stat } = await readBoundedFile(cachePath, { maxBytes: MAX_CACHE_BYTES, deadline, noFollow: true });
    if (!isPrivateToCurrentUser(stat)) {
      return emptyLookupCache();
    }
    return normalizeLookupCache(JSON.parse(bytes.toString("utf8")), Date.now());
  } catch {
    return emptyLookupCache();
  }
}

/**
 * Write the lookup cache atomically: a uniquely named temp file created exclusively with mode
 * 0600, then renamed over the cache. The cache directory is created with mode 0700 and must be
 * a real directory of ours that neither group nor others can write to (a symlink or such a
 * directory is refused, not repaired). The cache holds names, version numbers, times and hashes
 * only; a cache whose text would contain a configured key in any form, or exceed
 * `MAX_CACHE_BYTES`, is not written (returns false). Throws on file-system errors.
 * @param {string} cachePath
 * @param {LookupCache} cache
 * @param {{ publicKey?: string, secretKey?: string }} config
 * @returns {boolean} whether the cache was written
 */
export function writeLookupCacheAtomic(cachePath, cache, config) {
  const body = {
    schema: CACHE_SCHEMA,
    prompts: [...cache.prompts].slice(-MAX_CACHED_PROMPTS).map(([name, entry]) => ({
      name,
      listedAt: entry.listedAt,
      versions: entry.versions,
      hashes: [...entry.hashes],
    })),
    ...(cache.skills.listedAt === null
      ? {}
      : {
          skills: {
            listedAt: cache.skills.listedAt,
            items: [...cache.skills.items].slice(0, MAX_CACHED_SKILLS).map(([name, item]) => ({
              name,
              latestVersion: item.latestVersion,
              latestCreatedAt: item.latestCreatedAt,
              versions: [...item.versions],
            })),
          },
        }),
  };
  const text = `${JSON.stringify(body)}\n`;
  if (Buffer.byteLength(text, "utf8") > MAX_CACHE_BYTES || containsLangfuseSecret(text, config)) {
    return false;
  }

  const cacheDir = path.dirname(cachePath);
  fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
  const dirStat = fs.lstatSync(cacheDir);
  if (!dirStat.isDirectory() || !isPrivateToCurrentUser(dirStat)) {
    throw new LookupError("Lookup cache directory is not a private directory of the current user.");
  }
  if ((dirStat.mode & 0o777) !== 0o700) {
    fs.chmodSync(cacheDir, 0o700);
  }

  const { O_CREAT, O_EXCL, O_WRONLY } = fs.constants;
  const tmpPath = path.join(cacheDir, `.${path.basename(cachePath, ".json")}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`);
  let created = false;
  try {
    const fd = fs.openSync(tmpPath, O_CREAT | O_EXCL | O_WRONLY, 0o600);
    created = true;
    try {
      fs.writeSync(fd, text);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmpPath, cachePath);
  } catch (err) {
    if (created) {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // Ignore cleanup errors; the original error is what matters.
      }
    }
    throw err;
  }
  return true;
}

/**
 * GET a Langfuse public API path and return the parsed JSON body of a 200 response. The request
 * carries the keys only in the Basic `Authorization` header and is not sent at all when its
 * whole URL (the base URL included) would contain a configured key. Redirects are never followed
 * (a 3xx fails), the body is read up to `MAX_RESPONSE_BYTES`, and the deadline aborts the request
 * and the body read. Every failure, a 404 included, throws a `LookupError` whose message is
 * fixed text plus at most the HTTP status, never response content.
 * @param {{ baseUrl: string, publicKey: string, secretKey: string }} config
 * @param {string} pathAndQuery starting with `/api/public/`
 * @param {ReturnType<typeof createDeadline>} deadline
 * @returns {Promise<unknown>}
 */
export async function getLangfuseJson(config, pathAndQuery, deadline) {
  const url = `${config.baseUrl}${pathAndQuery}`;
  if (containsLangfuseSecret(url, config)) {
    throw new LookupError("Langfuse lookup skipped: the request URL would contain a configured key.");
  }
  deadline.check();
  const auth = Buffer.from(`${config.publicKey}:${config.secretKey}`, "utf8").toString("base64");
  let res;
  try {
    res = await deadline.race(
      fetch(url, {
        method: "GET",
        headers: { Authorization: `Basic ${auth}`, Accept: "application/json" },
        // Never follow redirects: a 3xx fails below instead of replaying the keys elsewhere.
        redirect: "manual",
        signal: deadline.signal,
      }),
      (late) => late.body?.cancel().catch(() => {}),
    );
  } catch {
    throw new LookupNetworkError("Langfuse lookup request failed.");
  }
  if (res.status !== 200) {
    try {
      await res.body?.cancel();
    } catch {
      // The status alone decides the outcome.
    }
    const ErrorType = res.status === 401 || res.status === 403 || (res.status >= 500 && res.status < 600)
      ? LookupNetworkError
      : LookupError;
    throw new ErrorType(`Langfuse lookup failed with HTTP ${res.status}.`);
  }

  const chunks = [];
  let total = 0;
  const reader = res.body?.getReader();
  try {
    for (;;) {
      const { done, value } = reader ? await deadline.race(reader.read()) : { done: true };
      if (done) {
        break;
      }
      total += value.byteLength;
      if (total > MAX_RESPONSE_BYTES) {
        break;
      }
      chunks.push(value);
    }
  } catch {
    reader?.cancel().catch(() => {});
    throw new LookupNetworkError("Langfuse lookup response could not be read or is too large.");
  }
  if (total > MAX_RESPONSE_BYTES) {
    reader?.cancel().catch(() => {});
    throw new LookupError("Langfuse lookup response could not be read or is too large.");
  }
  try {
    const buf = Buffer.concat(chunks);
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buf));
  } catch {
    throw new LookupError("Langfuse lookup returned a non-JSON response.");
  }
}

function malformed() {
  return new LookupError("Langfuse lookup returned an unexpected response.");
}

/** Whether a listing time is recent enough to be trusted without asking Langfuse again. */
function isFresh(listedAt) {
  const age = Date.now() - listedAt;
  return age >= 0 && age < LIST_TTL_MS;
}

/**
 * Whether pages follow page `page` of a Langfuse list, from its `meta`. `meta.page`
 * must be the page that was asked for; `meta.totalPages` (a non-negative integer, 0 for an empty
 * result) and `meta.hasNextPage` (a boolean) must each be valid when given, at least one of them
 * must be given, and when both are they must agree. Anything else throws: pagination that cannot
 * be trusted could end a search before the page that holds the answer.
 * @param {unknown} meta
 * @param {number} page
 * @returns {boolean}
 */
function hasMorePages(meta, page) {
  if (!isPlainObject(meta)) {
    throw malformed();
  }
  const given = (value) => value !== undefined;
  const { totalPages, hasNextPage } = meta;
  if (
    meta.page !== page ||
    (given(totalPages) && !(Number.isSafeInteger(totalPages) && totalPages >= 0)) ||
    (given(hasNextPage) && typeof hasNextPage !== "boolean") ||
    (!given(totalPages) && !given(hasNextPage))
  ) {
    throw malformed();
  }
  const more = given(totalPages) ? page < totalPages : hasNextPage;
  if (given(hasNextPage) && hasNextPage !== more) {
    throw malformed();
  }
  return more;
}

/**
 * Newest `PROMPT_VERSION_WINDOW` versions (newest first) of the prompt named exactly `name`, or
 * `[]` when the complete listing has no such prompt. The list endpoint's `name` filter is not
 * relied on to be exact. Throws when the listing fails, is malformed (its pagination is checked
 * on every page, the one holding the prompt included), or is cut off at `PROMPT_LIST_MAX_PAGES`
 * pages without the name (so "not found" always means not registered).
 */
async function listPromptVersions(config, name, deadline) {
  for (let page = 1; page <= PROMPT_LIST_MAX_PAGES; page += 1) {
    const json = await getLangfuseJson(
      config,
      `/api/public/v2/prompts?name=${encodeURIComponent(name)}&page=${page}&limit=${PAGE_LIMIT}`,
      deadline,
    );
    if (!isPlainObject(json) || !Array.isArray(json.data)) {
      throw malformed();
    }
    const more = hasMorePages(json.meta, page);
    const item = json.data.find((candidate) => isPlainObject(candidate) && candidate.name === name);
    if (item) {
      if (!Array.isArray(item.versions) || !item.versions.every(isVersionNumber)) {
        throw malformed();
      }
      return [...new Set(item.versions)].sort((a, b) => b - a).slice(0, PROMPT_VERSION_WINDOW);
    }
    if (!more) {
      return [];
    }
  }
  throw new LookupError("Langfuse prompt listing has more pages than are read.");
}

/**
 * Comparison hash of one prompt version, or null when the version can never be the rule text: a
 * chat prompt, or a text prompt that is larger than `MAX_LOCAL_FILE_BYTES` or references other
 * prompts. Throws when Langfuse gives no usable answer for the version, which says nothing about
 * it: any failed request (a 404 for a listed version included), another name or version than
 * asked for, a type that is neither `text` nor `chat`, or a body that is not a string for
 * `text` or an array for `chat`.
 */
async function fetchPromptVersionHash(config, name, version, deadline) {
  const json = await getLangfuseJson(
    config,
    `/api/public/v2/prompts/${encodeURIComponent(name)}?version=${version}&resolve=false`,
    deadline,
  );
  if (!isPlainObject(json) || json.name !== name || json.version !== version) {
    throw malformed();
  }
  if (json.type === "chat") {
    if (!Array.isArray(json.prompt)) {
      throw malformed();
    }
    return null;
  }
  if (json.type !== "text" || typeof json.prompt !== "string") {
    throw malformed();
  }
  if (Buffer.byteLength(json.prompt, "utf8") > MAX_LOCAL_FILE_BYTES || json.prompt.includes(PROMPT_REFERENCE_TAG)) {
    return null;
  }
  return ruleTextHash(json.prompt);
}

/**
 * Walk versions newest first for the one whose value equals `target`. A value not yet in `known`
 * is fetched while `net.ok` and the deadline allow, and only a value Langfuse actually gave is
 * added to `known`. The walk ends at the first version whose value cannot be established (it
 * may not be fetched, or the fetch failed): an older match behind it could not be called the
 * newest one, so none is reported and `complete` is false. Only a shared network failure or
 * an expired deadline stops further fetching for other searches (`net.ok = false`).
 * @returns {Promise<{ version: number | null, complete: boolean, learned: boolean }>}
 */
async function findMatchingVersion({ versions, known, target, net, deadline, fetchValue }) {
  let learned = false;
  for (const version of versions) {
    if (!known.has(version)) {
      if (!net.ok || deadline.expired) {
        return { version: null, complete: false, learned };
      }
      try {
        known.set(version, await fetchValue(version));
        learned = true;
      } catch (err) {
        if (deadline.expired || err instanceof LookupNetworkError) {
          net.ok = false;
        }
        return { version: null, complete: false, learned };
      }
    }
    if (known.get(version) === target) {
      return { version, complete: true, learned };
    }
  }
  return { version: null, complete: true, learned };
}

/**
 * Find the Langfuse version of prompt `name` whose text equals the local rule text (`hash`, see
 * `ruleTextHash`), using and updating `cache`.
 *
 * - `matched`: the listing is current (fetched now, or within `LIST_TTL_MS`) and the returned
 *   version is the newest of the newest `PROMPT_VERSION_WINDOW` versions with that text.
 * - `matched_stale`: the listing could not be refreshed, and the returned version is the newest
 *   one with that text in the cached listing, every newer cached version having been compared
 *   before. A version registered since the listing was cached cannot be ruled out.
 * - `unregistered`: the listing is current, every version in the window was compared and none
 *   has that text (this includes a prompt that does not exist).
 * - `unavailable`: anything else. No listing, current or cached; or a version that had to be
 *   compared before a match or "none" could be reported gave no usable answer (the request
 *   failed, ran out of time or returned something unexpected, or the listing is a cached one and
 *   the version was never compared). An older cached match is not reported in its place, and
 *   such a version is asked for again next time.
 *
 * Never throws. With `network: false` only the cache is used. A name containing a configured key
 * is not looked up (`unavailable`).
 * @param {{
 *   config: { baseUrl: string, publicKey: string, secretKey: string },
 *   name: string,
 *   hash: string,
 *   cache: LookupCache,
 *   deadline: ReturnType<typeof createDeadline>,
 *   network: boolean,
 * }} params
 * @returns {Promise<{ status: "matched" | "matched_stale" | "unregistered" | "unavailable", version?: number }>}
 */
export async function resolvePromptVersion({ config, name, hash, cache, deadline, network }) {
  try {
    if (containsLangfuseSecret(name, config)) {
      return { status: "unavailable" }; // Never put a key into a request URL or the cache.
    }
    let entry = cache.prompts.get(name) ?? null;
    let fresh = entry !== null && isFresh(entry.listedAt);
    const net = { ok: network && !deadline.expired };
    if (!fresh && net.ok) {
      try {
        const versions = await listPromptVersions(config, name, deadline);
        const hashes = new Map();
        for (const version of versions) {
          if (entry?.hashes.has(version)) {
            hashes.set(version, entry.hashes.get(version)); // Versions no longer listed are dropped.
          }
        }
        entry = { listedAt: Date.now(), versions, hashes };
        cache.prompts.delete(name);
        cache.prompts.set(name, entry); // Re-inserted last: the oldest names are evicted first.
        cache.dirty = true;
        fresh = true;
      } catch {
        net.ok = false;
      }
    }
    if (entry === null) {
      return { status: "unavailable" };
    }
    if (!fresh) {
      net.ok = false; // A stale listing is only good for what is already cached.
    }
    const found = await findMatchingVersion({
      versions: entry.versions,
      known: entry.hashes,
      target: hash,
      net,
      deadline,
      fetchValue: (version) => fetchPromptVersionHash(config, name, version, deadline),
    });
    if (found.learned) {
      cache.dirty = true;
    }
    if (found.version !== null) {
      return { status: fresh ? "matched" : "matched_stale", version: found.version };
    }
    return { status: fresh && found.complete ? "unregistered" : "unavailable" };
  } catch {
    return { status: "unavailable" };
  }
}

/**
 * Latest version and its creation time of every wanted skill Langfuse lists. Reads at most
 * `SKILL_LIST_MAX_PAGES` pages and stops early once all wanted names were seen; the pagination
 * of every page read is checked first (see `hasMorePages`), so a malformed listing fails as a
 * whole.
 * @returns {Promise<Map<string, { latestVersion: number, latestCreatedAt: string }>>}
 */
async function listSkills(config, wanted, deadline) {
  const found = new Map();
  for (let page = 1; page <= SKILL_LIST_MAX_PAGES; page += 1) {
    const json = await getLangfuseJson(config, `/api/public/skills?page=${page}&limit=${PAGE_LIMIT}`, deadline);
    if (!isPlainObject(json) || !Array.isArray(json.data)) {
      throw malformed();
    }
    const more = hasMorePages(json.meta, page);
    for (const item of json.data) {
      if (
        isPlainObject(item) &&
        typeof item.name === "string" &&
        wanted.has(item.name) &&
        isVersionNumber(item.latestVersion) &&
        isCreatedAt(item.latestVersionCreatedAt)
      ) {
        found.set(item.name, { latestVersion: item.latestVersion, latestCreatedAt: item.latestVersionCreatedAt });
      }
    }
    if (!more || found.size === wanted.size) {
      break;
    }
  }
  return found;
}

/**
 * File-set key (see `skillFileSetKey`) of one skill version. Throws when Langfuse gives no usable
 * answer for the version, which says nothing about it: any failed request (a 404 included),
 * another name or version than asked for, or files that are not a valid skill file set.
 */
async function fetchSkillVersionKey(config, name, version, deadline) {
  const json = await getLangfuseJson(config, `/api/public/skills/${encodeURIComponent(name)}?version=${version}`, deadline);
  if (!isPlainObject(json) || json.name !== name || json.version !== version || !Array.isArray(json.files)) {
    throw malformed();
  }
  const key = skillFileSetKey(json.files.map((file) => (isPlainObject(file) ? [file.path, file.sha256Hash] : [])));
  if (key === null) {
    throw malformed();
  }
  return key;
}

/**
 * Find, for each local skill, the newest of its newest `SKILL_VERSION_WINDOW` Langfuse versions
 * whose whole file set equals the local one (`fileSetKey`), using and updating `cache`. Skills
 * Langfuse does not list, whose local file set is unknown, or that match no version are simply
 * absent from the result. A local file set is only computed for skills Langfuse lists.
 *
 * A changed `latestVersionCreatedAt` for an unchanged latest version drops that version's cached
 * value, and a lower latest version drops all of the skill's cached values, since version
 * numbers were then reused. When the listing cannot be refreshed, cached values are still used.
 * A version is reported only when every newer version in the window was compared: when one of
 * them gives no usable answer (the request failed, ran out of time or returned something
 * unexpected) the skill gets no version, rather than an older cached one, and that version is
 * asked for again next time.
 * Never throws. With `network: false` only the cache is used. Names containing a configured key
 * are not looked up.
 * @param {{
 *   config: { baseUrl: string, publicKey: string, secretKey: string },
 *   skills: Array<{ name: string, fileSetKey: () => Promise<string | null> }>,
 *   cache: LookupCache,
 *   deadline: ReturnType<typeof createDeadline>,
 *   network: boolean,
 * }} params names must match `LANGFUSE_SKILL_NAME_RE`
 * @returns {Promise<Map<string, number>>} skill name -> matched version
 */
export async function resolveSkillVersions({ config, skills: allSkills, cache, deadline, network }) {
  const matched = new Map();
  try {
    // Never put a key into a request URL or the cache.
    const skills = allSkills.filter((skill) => !containsLangfuseSecret(skill.name, config));
    if (skills.length === 0) {
      return matched;
    }
    let fresh = cache.skills.listedAt !== null && isFresh(cache.skills.listedAt);
    const net = { ok: network && !deadline.expired };
    if (!fresh && net.ok) {
      try {
        const listed = await listSkills(config, new Set(skills.map((skill) => skill.name)), deadline);
        const items = new Map();
        for (const [name, meta] of listed) {
          const previous = cache.skills.items.get(name);
          const versions = new Map();
          if (previous && previous.latestVersion <= meta.latestVersion) {
            for (const [version, key] of previous.versions) {
              const recreated =
                version === meta.latestVersion &&
                previous.latestVersion === meta.latestVersion &&
                previous.latestCreatedAt !== meta.latestCreatedAt;
              if (!recreated && version > meta.latestVersion - SKILL_VERSION_WINDOW) {
                versions.set(version, key);
              }
            }
          }
          items.set(name, { ...meta, versions });
        }
        cache.skills = { listedAt: Date.now(), items };
        cache.dirty = true;
        fresh = true;
      } catch {
        net.ok = false;
      }
    }
    if (!fresh) {
      net.ok = false; // A stale listing is only good for what is already cached.
    }

    const queue = skills.filter((skill) => cache.skills.items.has(skill.name));
    const worker = async () => {
      for (let skill = queue.shift(); skill; skill = queue.shift()) {
        const item = cache.skills.items.get(skill.name);
        let target = null;
        try {
          target = await skill.fileSetKey();
        } catch {
          target = null;
        }
        if (typeof target !== "string") {
          continue;
        }
        const versions = [];
        for (let version = item.latestVersion; version >= 1 && version > item.latestVersion - SKILL_VERSION_WINDOW; version -= 1) {
          versions.push(version);
        }
        const found = await findMatchingVersion({
          versions,
          known: item.versions,
          target,
          net,
          deadline,
          fetchValue: (version) => fetchSkillVersionKey(config, skill.name, version, deadline),
        });
        if (found.learned) {
          cache.dirty = true;
        }
        if (found.version !== null) {
          matched.set(skill.name, found.version);
        }
      }
    };
    await Promise.all(Array.from({ length: SKILL_LOOKUP_CONCURRENCY }, worker));
  } catch {
    // Whatever was matched so far is still returned.
  }
  return matched;
}
