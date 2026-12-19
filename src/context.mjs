import fs from "node:fs";
import path from "node:path";
import { MAX_TIMEOUT_MS } from "./config.mjs";
import {
  LANGFUSE_SKILL_NAME_RE,
  MAX_LOCAL_FILE_BYTES,
  MAX_SKILL_PATH_LENGTH,
  containsLangfuseSecret,
  createDeadline,
  getLookupCachePath,
  readBoundedFile,
  readLookupCache,
  resolvePromptVersion,
  resolveSkillVersions,
  ruleTextHash,
  skillFileHash,
  skillFileSetKey,
  writeLookupCacheAtomic,
} from "./lookup.mjs";
import { redactLangfuseSecrets } from "./otlp.mjs";
import { SKILL_NAME_RE } from "./transcript.mjs";

/** Longest time (ms) one Stop spends resolving the release and the available skills. */
export const MAX_LOOKUP_BUDGET_MS = 1500;
/** Time limit (ms) for the local file work when no time is left for Langfuse lookups. */
export const LOCAL_ONLY_BUDGET_MS = 250;
/** Maximum number of skills reported as available. */
export const MAX_AVAILABLE_SKILLS = 100;
/** Maximum number of directories `skillDirs` expands to, wildcards included. */
export const MAX_EXPANDED_SKILL_DIRS = 64;
/** Maximum number of entries read from any one directory. */
export const MAX_DIR_ENTRIES = 512;
/** UTF-8 byte cap of the serialized available-skills list; a longer list is not sent at all. */
export const MAX_SKILLS_AVAILABLE_BYTES = 65536;

/**
 * A local skill is compared only while its text files stay within the limits a skill version is
 * registered under: at most this many files and this many UTF-8 bytes of text in total.
 */
const MAX_SKILL_FILES = 200;
const MAX_SKILL_TEXT_BYTES = 1_000_000;
const MAX_SKILL_DEPTH = 8;
const MAX_SKILL_WALK_ENTRIES = 2000;
/** File extensions Langfuse accepts as skill text files. */
const SKILL_TEXT_EXTENSIONS = new Set(
  (
    "md markdown mdx txt rst adoc json jsonc jsonl ndjson yaml yml toml xml csv tsv ini cfg conf properties " +
    "log html htm css scss sass less js jsx mjs cjs ts tsx py pyi sh bash zsh fish ps1 rb go rs java c h cc " +
    "cpp hpp cs swift kt kts lua r pl php sql graphql gql tex"
  ).split(" "),
);

/**
 * @typedef {{
 *   release?: string,
 *   releaseStatus?: "matched" | "matched_stale" | "unregistered" | "unavailable" | "unreadable",
 *   skillsAvailableJson?: string,
 *   skillNames?: string[],
 * }} ExportContext
 */

/** A local skill whose file set cannot be compared with a Langfuse version. */
class Unverifiable extends Error {}

/**
 * Up to `limit` entries of a directory, sorted by name, and whether more were left unread.
 * @returns {Promise<{ entries: fs.Dirent[], truncated: boolean }>}
 */
async function listDirectory(dir, deadline, limit = MAX_DIR_ENTRIES) {
  const closeQuietly = (handle) => handle.close().catch(() => {});
  const handle = await deadline.race(fs.promises.opendir(dir), closeQuietly);
  const entries = [];
  let truncated = false;
  try {
    for (;;) {
      const entry = await deadline.race(handle.read());
      if (entry === null) {
        break;
      }
      if (entries.length >= limit) {
        truncated = true;
        break;
      }
      entries.push(entry);
    }
  } finally {
    closeQuietly(handle);
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { entries, truncated };
}

async function isDirectory(dirPath, deadline) {
  try {
    return (await deadline.race(fs.promises.stat(dirPath))).isDirectory();
  } catch {
    deadline.check();
    return false;
  }
}

/**
 * Directories named by `skillDirs` patterns, in pattern order and at most
 * `MAX_EXPANDED_SKILL_DIRS`. A path segment that is exactly `*` stands for every directory at
 * that level (symlinks to directories included, names starting with `.` excluded), taken in
 * name order. Missing or unreadable directories expand to nothing. Throws only when the
 * deadline passes.
 */
async function expandSkillDirs(patterns, deadline) {
  const dirs = [];
  for (const pattern of patterns) {
    if (typeof pattern !== "string" || !path.isAbsolute(pattern)) {
      continue;
    }
    const { root } = path.parse(pattern);
    let bases = [root];
    for (const segment of pattern.slice(root.length).split(path.sep)) {
      if (segment === "") {
        continue;
      }
      if (segment !== "*") {
        bases = bases.map((base) => path.join(base, segment));
        continue;
      }
      const expanded = [];
      for (const base of bases) {
        let entries;
        try {
          ({ entries } = await listDirectory(base, deadline));
        } catch {
          deadline.check();
          continue;
        }
        for (const entry of entries) {
          if (expanded.length >= MAX_EXPANDED_SKILL_DIRS) {
            break;
          }
          const full = path.join(base, entry.name);
          if (!entry.name.startsWith(".") && (entry.isDirectory() || (entry.isSymbolicLink() && (await isDirectory(full, deadline))))) {
            expanded.push(full);
          }
        }
      }
      bases = expanded;
    }
    for (const dir of bases) {
      if (dirs.length >= MAX_EXPANDED_SKILL_DIRS) {
        return dirs;
      }
      if (!dirs.includes(dir)) {
        dirs.push(dir);
      }
    }
  }
  return dirs;
}

/**
 * Skills found directly inside the configured directories: every `<dir>/<name>/SKILL.md` that is
 * a regular file (symlinks followed) whose `<name>` is a plain skill name. Directories are taken
 * in `skillDirs` order and names in name order; the first directory providing a name wins, and
 * discovery stops at `MAX_AVAILABLE_SKILLS`. Names containing a configured Langfuse key are left
 * out. Nothing is read recursively. Throws only when the deadline passes, so a list is either
 * complete or absent.
 * @returns {Promise<Array<{ name: string, dir: string }>>}
 */
async function discoverSkills(patterns, deadline, config) {
  const skills = [];
  const seen = new Set();
  for (const dir of await expandSkillDirs(patterns, deadline)) {
    let entries;
    try {
      ({ entries } = await listDirectory(dir, deadline));
    } catch {
      deadline.check();
      continue;
    }
    for (const { name } of entries) {
      if (!SKILL_NAME_RE.test(name) || seen.has(name) || containsLangfuseSecret(name, config)) {
        continue;
      }
      const skillDir = path.join(dir, name);
      let isSkill = false;
      try {
        isSkill = (await deadline.race(fs.promises.stat(path.join(skillDir, "SKILL.md")))).isFile();
      } catch {
        deadline.check();
      }
      if (!isSkill) {
        continue;
      }
      seen.add(name);
      skills.push({ name, dir: skillDir });
      if (skills.length >= MAX_AVAILABLE_SKILLS) {
        return skills;
      }
    }
  }
  return skills;
}

/** A relative path Langfuse would accept as a skill text file. */
function isSendableSkillPath(relPath) {
  const fileName = relPath.slice(relPath.lastIndexOf("/") + 1);
  const extension = fileName.includes(".") ? fileName.slice(fileName.lastIndexOf(".") + 1).toLowerCase() : "";
  return (
    Array.from(relPath).length <= MAX_SKILL_PATH_LENGTH &&
    !relPath.includes("\\") &&
    !/[\u0000-\u001f\u007f]/.test(relPath) &&
    SKILL_TEXT_EXTENSIONS.has(extension)
  );
}

/**
 * File-set key (see `skillFileSetKey`) of a local skill directory, built the way a skill version
 * is registered in Langfuse: every regular file below the directory that has an accepted text
 * extension and is valid UTF-8 without NUL, as `(relative path, skillFileHash)`. The directory
 * itself may be a symlink; inside it symlinks are never followed, to files or to directories,
 * and `.git` is not entered. Other files are not part of a version and are ignored. Null when
 * the set cannot be established within the limits (more than 200 such files or 1,000,000 UTF-8
 * bytes of their text, leading byte-order marks not counted, an unreadable or oversized text
 * file, or a tree too large to walk), so a skill is never attributed to a version on a partial
 * comparison.
 * @param {string} skillDir
 * @param {ReturnType<typeof createDeadline>} deadline
 * @returns {Promise<string | null>}
 */
async function localSkillFileSetKey(skillDir, deadline) {
  const pairs = [];
  let totalBytes = 0;
  let visited = 0;
  const walk = async (dir, prefix, depth) => {
    const { entries, truncated } = await listDirectory(dir, deadline);
    if (truncated) {
      throw new Unverifiable();
    }
    for (const entry of entries) {
      visited += 1;
      if (visited > MAX_SKILL_WALK_ENTRIES) {
        throw new Unverifiable();
      }
      const relPath = `${prefix}${entry.name}`;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === ".git") {
          continue;
        }
        if (depth >= MAX_SKILL_DEPTH) {
          throw new Unverifiable();
        }
        await walk(full, `${relPath}/`, depth + 1);
        continue;
      }
      // Only regular files are part of a version: a symlink is not, whatever it points to.
      if (!entry.isFile() || !isSendableSkillPath(relPath)) {
        continue;
      }
      const { bytes } = await readBoundedFile(full, { maxBytes: MAX_LOCAL_FILE_BYTES, deadline, noFollow: true });
      let text;
      try {
        text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
      } catch {
        continue; // Not UTF-8: Langfuse would not take it as a skill file.
      }
      text = text.replace(/^\uFEFF+/, ""); // A version is registered without leading byte-order marks.
      if (text.includes("\0")) {
        continue;
      }
      totalBytes += Buffer.byteLength(text, "utf8");
      if (pairs.length >= MAX_SKILL_FILES || totalBytes > MAX_SKILL_TEXT_BYTES) {
        throw new Unverifiable();
      }
      pairs.push([relPath, skillFileHash(text)]);
    }
  };
  try {
    await walk(skillDir, "", 0);
  } catch {
    return null;
  }
  return skillFileSetKey(pairs);
}

/**
 * JSON for `langfuse.observation.skills_available`: `[{ "name", "version"? }]` sorted by name,
 * with `version` left out when unknown. Null when there is nothing to report or the JSON would
 * exceed `MAX_SKILLS_AVAILABLE_BYTES` (Langfuse drops an oversized list; it is never cut).
 * @param {string[]} names
 * @param {Map<string, number>} versions
 * @returns {string | null}
 */
function serializeSkillsAvailable(names, versions) {
  if (names.length === 0) {
    return null;
  }
  const items = [...names].sort().map((name) => (versions.has(name) ? { name, version: versions.get(name) } : { name }));
  const json = JSON.stringify(items);
  return Buffer.byteLength(json, "utf8") <= MAX_SKILLS_AVAILABLE_BYTES ? json : null;
}

/** Fill in `release` / `releaseStatus` from the local rule file and its Langfuse prompt. */
async function resolvePromptRelease(context, { config, cache, deadline, network }) {
  const { name, file } = config.releasePrompt;
  let hash;
  try {
    const { bytes } = await readBoundedFile(file, { maxBytes: MAX_LOCAL_FILE_BYTES, deadline });
    hash = ruleTextHash(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes));
  } catch {
    context.releaseStatus = "unreadable";
    return;
  }
  // Until Langfuse confirms a version, the rule text is identified by its hash.
  context.release = `${redactLangfuseSecrets(name, config)}#${hash.slice(0, 12)}`;
  context.releaseStatus = "unavailable";
  if (containsLangfuseSecret(name, config)) {
    return; // Never put a key into a request URL or the cache.
  }
  const found = await resolvePromptVersion({ config, name, hash, cache, deadline, network });
  context.releaseStatus = found.status;
  if (typeof found.version === "number") {
    context.release = `${name}@${found.version}`;
  }
}

/** Fill in `skillsAvailableJson` / `skillNames` from the configured skill directories. */
async function resolveAvailableSkills(context, { config, cache, deadline, network }) {
  const skills = await discoverSkills(config.skillDirs, deadline, config);
  const names = skills.map((skill) => skill.name);
  const publish = (versions) => {
    const json = serializeSkillsAvailable(names, versions);
    if (json !== null) {
      context.skillsAvailableJson = json;
      context.skillNames = names;
    }
  };
  publish(new Map()); // Names alone first, in case versions cannot be worked out in time.
  const versions = await resolveSkillVersions({
    config,
    skills: skills
      .filter((skill) => LANGFUSE_SKILL_NAME_RE.test(skill.name))
      .map((skill) => ({ name: skill.name, fileSetKey: () => localSkillFileSetKey(skill.dir, deadline) })),
    cache,
    deadline,
    network,
  });
  publish(versions);
}

/**
 * Work out what describes the environment of this export: the release (`config.release` as it
 * is, or the Langfuse version of `config.releasePrompt` matching the local rule file) and, with
 * `captureIo`, the skills available in `config.skillDirs` with their Langfuse versions.
 *
 * Without any of these settings this returns `{}` at once, without reading a file, starting a
 * timer or making a request. A fixed `release` also needs no I/O.
 *
 * Everything else runs under one deadline of `lookupBudgetMs`, by default
 * `min(MAX_LOOKUP_BUDGET_MS, MAX_TIMEOUT_MS - config.timeoutMs)`, which covers the local file
 * reads and the Langfuse GETs together, so lookups plus the export never exceed
 * `MAX_TIMEOUT_MS`. With a budget of 0 or less no request is made: the lookup cache and local
 * files alone are used, under a deadline of `LOCAL_ONLY_BUDGET_MS` (spent on top of the export's
 * timeout). Once the deadline has passed nothing more is done, so the lookup cache is written
 * only when the work finished in time.
 *
 * Fail-open: this never throws. Whatever cannot be established in time is left out, and
 * `releaseStatus` says how far the release got:
 * `matched` / `matched_stale` (`<name>@<version>`), `unregistered` / `unavailable`
 * (`<name>#<first 12 hex of the rule text hash>`) or `unreadable` (no release). A fixed
 * `release` has no status. The configured keys never appear in the result, in a request URL or
 * in the cache.
 * @param {import("./config.mjs").LangfuseConfig} config
 * @param {{ env?: NodeJS.ProcessEnv, lookupBudgetMs?: number }} [options]
 * @returns {Promise<ExportContext>}
 */
export async function resolveExportContext(config, { env = process.env, lookupBudgetMs } = {}) {
  /** @type {ExportContext} */
  const context = {};
  try {
    if (!config || typeof config !== "object") {
      return context;
    }
    if (typeof config.release === "string" && config.release.length > 0) {
      context.release = redactLangfuseSecrets(config.release, config);
    }
    const wantsPrompt = context.release === undefined && Boolean(config.releasePrompt);
    const wantsSkills = config.captureIo === true && Array.isArray(config.skillDirs) && config.skillDirs.length > 0;
    if (!wantsPrompt && !wantsSkills) {
      return context;
    }

    const budgetMs = Number.isFinite(lookupBudgetMs)
      ? lookupBudgetMs
      : Math.min(MAX_LOOKUP_BUDGET_MS, MAX_TIMEOUT_MS - (Number.isSafeInteger(config.timeoutMs) ? config.timeoutMs : 0));
    const network = budgetMs > 0;
    const deadline = createDeadline(network ? budgetMs : LOCAL_ONLY_BUDGET_MS);
    try {
      const cachePath = getLookupCachePath(config, env);
      const cache = await readLookupCache(cachePath, deadline);
      const shared = { config, cache, deadline, network };
      // Each part fails on its own, keeping whatever it had already worked out.
      await Promise.all([
        wantsPrompt ? resolvePromptRelease(context, shared).catch(() => {}) : null,
        wantsSkills ? resolveAvailableSkills(context, shared).catch(() => {}) : null,
      ]);
      // Once the time limit has passed nothing more is done before the export, not even the
      // cache write: the next Stop then makes the same lookups again.
      if (cache.dirty && !deadline.expired) {
        try {
          writeLookupCacheAtomic(cachePath, cache, config);
        } catch {
          // An unwritable cache only costs the next Stop the same lookups again.
        }
      }
    } finally {
      deadline.dispose();
    }
  } catch {
    // Fail-open: context resolution never stops an export.
  }
  return context;
}
