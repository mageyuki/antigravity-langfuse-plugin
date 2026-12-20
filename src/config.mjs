import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_BASE_URL = "https://cloud.langfuse.com";
export const DEFAULT_TIMEOUT_MS = 3000;
/**
 * Upper bound for `timeoutMs`; larger values are clamped. `hooks.json` gives the hook 10 s, so
 * this leaves 2 s for startup, transcript parsing and printing `{}` before the host kills it.
 */
export const MAX_TIMEOUT_MS = 8000;
export const DEFAULT_NAMES = Object.freeze({
  traceName: "antigravity.turn",
  turnSpanName: "antigravity.turn",
  generationName: "antigravity.generation",
  agentName: "antigravity",
});

/** UTF-8 byte cap for `release`, `releasePrompt.name` and `AGY_LANGFUSE_RELEASE`. */
export const MAX_RELEASE_NAME_BYTES = 200;
/** Maximum number of `skillDirs` entries (config file or `AGY_LANGFUSE_SKILL_DIRS`). */
export const MAX_SKILL_DIRS = 32;

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);
const RELEASE_NAME_RULE =
  'a string of 1 to 200 UTF-8 bytes without control characters or "|", not starting or ending with "/" and without "//"';
/**
 * Langfuse environment names that Langfuse stores exactly as given. Langfuse may silently rewrite
 * any other name (for example lowercase or shorten it) or store it as `default`, which would move
 * traces out of the environment they were meant for, so only these names are accepted.
 */
const ENVIRONMENT_NAME_RE = /^(?!langfuse)[a-z0-9_-]{1,40}$/;
const ENVIRONMENT_RULE = '1 to 40 lowercase letters, digits, "-" or "_", not starting with "langfuse"';
/** Configurable names: `[config file / LangfuseConfig key, env var]`. */
const NAME_FIELDS = [
  ["traceName", "AGY_LANGFUSE_TRACE_NAME"],
  ["turnSpanName", "AGY_LANGFUSE_TURN_SPAN_NAME"],
  ["generationName", "AGY_LANGFUSE_GENERATION_NAME"],
  ["agentName", "AGY_LANGFUSE_AGENT_NAME"],
];

/**
 * @typedef {{
 *   baseUrl: string,
 *   publicKey: string,
 *   secretKey: string,
 *   traceName: string,
 *   turnSpanName: string,
 *   generationName: string,
 *   agentName: string,
 *   captureIo: boolean,
 *   timeoutMs: number,
 *   release?: string,
 *   releasePrompt?: { name: string, file: string },
 *   skillDirs?: string[],
 *   environment?: string,
 * }} LangfuseConfig
 *
 * `release`, `releasePrompt`, `skillDirs` and `environment` are present only when configured.
 * At most one of `release` (a fixed value) and `releasePrompt` (a Langfuse prompt name plus the
 * absolute path of the local rule file it is matched against) is set. `skillDirs` holds absolute
 * directory patterns in which a path segment that is exactly `*` matches any one directory.
 * `environment` is the Langfuse environment of every exported span (see
 * `isValidEnvironmentName`).
 */

function trimmedOrNull(value) {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Home directory used for `~` expansion and XDG fallbacks: `env.HOME`, else `os.homedir()`.
 * @param {NodeJS.ProcessEnv} env
 * @returns {string}
 */
export function getHomeDir(env = process.env) {
  return trimmedOrNull(env.HOME) || os.homedir();
}

/**
 * Expand a leading `~` (`~` or `~/...`) to the home directory. Other paths are returned as-is.
 * @param {string} filePath
 * @param {NodeJS.ProcessEnv} env
 * @returns {string}
 */
export function expandHome(filePath, env = process.env) {
  if (filePath === "~") {
    return getHomeDir(env);
  }
  if (filePath.startsWith("~/")) {
    return path.join(getHomeDir(env), filePath.slice(2));
  }
  return filePath;
}

/**
 * State directory shared by the export cursors and the lookup cache:
 * `${XDG_STATE_HOME:-~/.local/state}/antigravity-langfuse-plugin`.
 * @param {NodeJS.ProcessEnv} env
 * @returns {string}
 */
export function getStateDir(env = process.env) {
  const stateHome = trimmedOrNull(env.XDG_STATE_HOME) || path.join(getHomeDir(env), ".local", "state");
  return path.join(stateHome, "antigravity-langfuse-plugin");
}

/**
 * Whether a value is usable as a release value or Langfuse prompt name: an already trimmed,
 * well-formed string of 1 to `MAX_RELEASE_NAME_BYTES` UTF-8 bytes without control characters or
 * `|`, not starting or ending with `/` and without `//`.
 * @param {unknown} value
 * @returns {boolean}
 */
export function isValidReleaseName(value) {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value === value.trim() &&
    value.isWellFormed() &&
    Buffer.byteLength(value, "utf8") <= MAX_RELEASE_NAME_BYTES &&
    !/[\p{Cc}|]/u.test(value) &&
    !value.startsWith("/") &&
    !value.endsWith("/") &&
    !value.includes("//")
  );
}

/**
 * Whether a value is usable as a Langfuse environment name: an already trimmed string of 1 to 40
 * lowercase letters, digits, `-` or `_`, not starting with `langfuse`. That is exactly the set of
 * names Langfuse stores unchanged; nothing is lowercased or otherwise rewritten.
 * @param {unknown} value
 * @returns {boolean}
 */
export function isValidEnvironmentName(value) {
  return typeof value === "string" && ENVIRONMENT_NAME_RE.test(value);
}

/**
 * Path of the optional config file: `AGY_LANGFUSE_CONFIG`, else
 * `${XDG_CONFIG_HOME:-~/.config}/antigravity-langfuse/config.json`.
 * @param {NodeJS.ProcessEnv} env
 * @returns {{ path: string, explicit: boolean }}
 */
export function getConfigPath(env = process.env) {
  const explicit = trimmedOrNull(env.AGY_LANGFUSE_CONFIG);
  if (explicit) {
    return { path: path.resolve(expandHome(explicit, env)), explicit: true };
  }
  const configHome = trimmedOrNull(env.XDG_CONFIG_HOME) || path.join(getHomeDir(env), ".config");
  return { path: path.join(configHome, "antigravity-langfuse", "config.json"), explicit: false };
}

/**
 * Whether a URL hostname is a loopback host (`127.0.0.1`, `::1`/`[::1]`, `localhost`).
 * @param {unknown} hostname
 * @returns {boolean}
 */
export function isLoopbackHost(hostname) {
  if (typeof hostname !== "string" || hostname.length === 0) {
    return false;
  }
  return LOOPBACK_HOSTS.has(hostname.toLowerCase().replace(/^\[(.*)\]$/, "$1"));
}

/**
 * Validate and normalize a Langfuse base URL (origin plus path without trailing slashes).
 * `https:` is always allowed; plain `http:` only for loopback hosts unless `allowInsecureHttp`.
 * Messages never echo embedded credentials.
 * @param {unknown} rawUrl
 * @param {{ allowInsecureHttp?: boolean }} [options]
 * @returns {string}
 */
export function validateLangfuseBaseUrl(rawUrl, { allowInsecureHttp = false } = {}) {
  if (typeof rawUrl !== "string" || rawUrl.trim().length === 0) {
    throw new Error("Invalid Langfuse baseUrl: must be a non-empty URL string.");
  }
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error("Invalid Langfuse baseUrl: not a valid URL.");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Invalid Langfuse baseUrl: protocol must be http: or https:.");
  }
  if (parsed.username || parsed.password) {
    throw new Error("Invalid Langfuse baseUrl: URL must not embed credentials.");
  }
  if (parsed.protocol === "http:" && !allowInsecureHttp && !isLoopbackHost(parsed.hostname)) {
    throw new Error(
      `Refusing plain http:// Langfuse baseUrl for non-loopback host ${parsed.hostname}. ` +
        "Use https://, a loopback host (127.0.0.1, ::1, localhost), or set allowInsecureHttp / AGY_LANGFUSE_ALLOW_INSECURE_HTTP=1.",
    );
  }
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
}

/**
 * Parse a boolean env var: unset/empty -> null, `1`/`true` -> true, `0`/`false` -> false
 * (case-insensitive). Anything else throws so a typo never silently re-enables export or IO capture.
 * @param {NodeJS.ProcessEnv} env
 * @param {string} name
 * @returns {boolean | null}
 */
function envBoolean(env, name) {
  const raw = trimmedOrNull(env[name]);
  if (raw === null) {
    return null;
  }
  const lower = raw.toLowerCase();
  if (lower === "1" || lower === "true") {
    return true;
  }
  if (lower === "0" || lower === "false") {
    return false;
  }
  throw new Error(`Invalid ${name}: expected 1, 0, true, or false.`);
}

function clampTimeout(ms) {
  return Math.min(ms, MAX_TIMEOUT_MS);
}

function envTimeout(env) {
  const raw = trimmedOrNull(env.AGY_LANGFUSE_TIMEOUT_MS);
  if (raw === null) {
    return null;
  }
  const value = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error("Invalid AGY_LANGFUSE_TIMEOUT_MS: expected a positive integer number of milliseconds.");
  }
  return clampTimeout(value);
}

/**
 * Read a JSON object file. Messages carry the path and a fixed reason, never file contents.
 * @param {string} filePath
 * @param {string} label
 * @param {{ optional: boolean }} options optional files that do not exist yield null
 * @returns {Record<string, unknown> | null}
 */
function readJsonObjectFile(filePath, label, { optional }) {
  let raw;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch (err) {
    if (optional && (err?.code === "ENOENT" || err?.code === "ENOTDIR")) {
      return null;
    }
    throw new Error(`Cannot read Langfuse ${label} at ${filePath} (${err?.code || "unknown error"}).`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw.replace(/^\uFEFF/, ""));
  } catch {
    throw new Error(`Invalid JSON in Langfuse ${label} at ${filePath}.`);
  }
  if (!isPlainObject(parsed)) {
    throw new Error(`Invalid Langfuse ${label} at ${filePath}: expected a JSON object.`);
  }
  return parsed;
}

function fieldError(label, filePath, key, expected) {
  return new Error(`Invalid Langfuse ${label} at ${filePath}: "${key}" must be ${expected}.`);
}

/** Optional string field: absent/null/blank -> null; other non-strings throw. */
function stringField(obj, key, label, filePath) {
  const value = obj[key];
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== "string") {
    throw fieldError(label, filePath, key, "a string");
  }
  return trimmedOrNull(value);
}

/** Optional boolean field: absent/null -> null; non-booleans throw. */
function booleanField(obj, key, label, filePath) {
  const value = obj[key];
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== "boolean") {
    throw fieldError(label, filePath, key, "true or false");
  }
  return value;
}

/**
 * Optional release-name field (see `isValidReleaseName`): absent/null -> null; anything else
 * must be a valid name once trimmed, so a blank string throws like any other invalid value
 * instead of counting as "not set". Messages name the key only, never the value.
 */
function releaseNameField(obj, key, label, filePath, displayKey = key) {
  const value = obj[key];
  if (value === undefined || value === null) {
    return null;
  }
  const trimmed = typeof value === "string" ? value.trim() : null;
  if (!isValidReleaseName(trimmed)) {
    throw fieldError(label, filePath, displayKey, RELEASE_NAME_RULE);
  }
  return trimmed;
}

/**
 * Optional `releasePrompt`: an object with exactly a valid `name` and a `file` that is a
 * non-blank, well-formed string (no lone surrogates) without NUL characters.
 */
function releasePromptField(file, label, filePath) {
  const value = file.releasePrompt;
  if (value === undefined || value === null) {
    return null;
  }
  if (!isPlainObject(value) || Object.keys(value).some((key) => key !== "name" && key !== "file")) {
    throw fieldError(label, filePath, "releasePrompt", 'an object with only "name" and "file"');
  }
  const name = releaseNameField(value, "name", label, filePath, "releasePrompt.name");
  if (name === null) {
    throw fieldError(label, filePath, "releasePrompt.name", RELEASE_NAME_RULE);
  }
  const promptFile = typeof value.file === "string" ? trimmedOrNull(value.file) : null;
  if (promptFile === null || promptFile.includes("\0") || !promptFile.isWellFormed()) {
    throw fieldError(label, filePath, "releasePrompt.file", "a non-empty file path");
  }
  return { name, file: promptFile };
}

function isDirectoryPattern(value) {
  return typeof value === "string" && value.trim().length > 0 && !value.includes("\0");
}

/** Optional `skillDirs`: 1 to `MAX_SKILL_DIRS` non-blank directory patterns (trimmed). */
function skillDirsField(file, label, filePath) {
  const value = file.skillDirs;
  if (value === undefined || value === null) {
    return null;
  }
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_SKILL_DIRS || !value.every(isDirectoryPattern)) {
    throw fieldError(label, filePath, "skillDirs", `an array of 1 to ${MAX_SKILL_DIRS} non-empty directory paths`);
  }
  return value.map((dir) => dir.trim());
}

/**
 * `AGY_LANGFUSE_SKILL_DIRS`: directory patterns separated by `path.delimiter`. Unset or blank ->
 * null. Empty segments (a leading, trailing or doubled delimiter) are ignored, so they can never
 * stand for the working directory; a value that then names no directory, or more than
 * `MAX_SKILL_DIRS`, throws. A leading `~` is expanded and relative paths resolve from the
 * working directory.
 */
function envSkillDirs(env) {
  const raw = trimmedOrNull(env.AGY_LANGFUSE_SKILL_DIRS);
  if (raw === null) {
    return null;
  }
  const dirs = raw
    .split(path.delimiter)
    .map((dir) => dir.trim())
    .filter((dir) => dir.length > 0);
  if (dirs.length < 1 || dirs.length > MAX_SKILL_DIRS || !dirs.every(isDirectoryPattern)) {
    throw new Error(
      `Invalid AGY_LANGFUSE_SKILL_DIRS: expected 1 to ${MAX_SKILL_DIRS} directory paths separated by "${path.delimiter}".`,
    );
  }
  return dirs.map((dir) => path.resolve(expandHome(dir, env)));
}

/**
 * The Langfuse environment, or null when not set. A non-blank `AGY_LANGFUSE_ENVIRONMENT` wins once
 * trimmed, and the config file's `environment` is then neither read nor validated; an invalid
 * variable is an error and never falls back to the file. Otherwise the file's `environment`:
 * absent or `null` -> null; anything else must be a valid name once trimmed, so a blank string
 * or a non-string throws instead of counting as "not set". Messages name the variable or key,
 * never the value.
 *
 * `LANGFUSE_ENVIRONMENT` and `LANGFUSE_TRACING_ENVIRONMENT` are deliberately never read (other
 * Langfuse tools set them for their own traces), and neither is an `environment` key in the
 * credential file.
 * @param {NodeJS.ProcessEnv} env
 * @param {Record<string, unknown>} rawFile the parsed config file, `{}` when there is none
 * @param {string} filePath
 * @returns {string | null}
 */
function resolveEnvironment(env, rawFile, filePath) {
  const envValue = trimmedOrNull(env.AGY_LANGFUSE_ENVIRONMENT);
  if (envValue !== null) {
    if (!isValidEnvironmentName(envValue)) {
      throw new Error(`Invalid AGY_LANGFUSE_ENVIRONMENT: expected ${ENVIRONMENT_RULE}.`);
    }
    return envValue;
  }
  const value = rawFile.environment;
  if (value === undefined || value === null) {
    return null;
  }
  const trimmed = typeof value === "string" ? value.trim() : null;
  if (!isValidEnvironmentName(trimmed)) {
    throw fieldError("config file", filePath, "environment", ENVIRONMENT_RULE);
  }
  return trimmed;
}

/**
 * Validate every known config file field up front (unknown top-level keys are ignored).
 * `environment` is validated later, by `resolveEnvironment`, because a valid
 * `AGY_LANGFUSE_ENVIRONMENT` makes it irrelevant.
 * @param {Record<string, unknown>} file
 * @param {string} filePath
 */
function normalizeConfigFile(file, filePath) {
  const label = "config file";
  let timeoutMs = null;
  if (file.timeoutMs !== undefined && file.timeoutMs !== null) {
    if (!Number.isSafeInteger(file.timeoutMs) || file.timeoutMs < 1) {
      throw fieldError(label, filePath, "timeoutMs", "a positive integer");
    }
    timeoutMs = clampTimeout(file.timeoutMs);
  }
  const names = {};
  for (const [key] of NAME_FIELDS) {
    names[key] = stringField(file, key, label, filePath);
  }
  const release = releaseNameField(file, "release", label, filePath);
  const releasePrompt = releasePromptField(file, label, filePath);
  if (release !== null && releasePrompt !== null) {
    throw new Error(`Invalid Langfuse ${label} at ${filePath}: set either "release" or "releasePrompt", not both.`);
  }
  return {
    baseUrl: stringField(file, "baseUrl", label, filePath),
    publicKey: stringField(file, "publicKey", label, filePath),
    secretKey: stringField(file, "secretKey", label, filePath),
    credentialFile: stringField(file, "credentialFile", label, filePath),
    allowInsecureHttp: booleanField(file, "allowInsecureHttp", label, filePath),
    captureIo: booleanField(file, "captureIo", label, filePath),
    timeoutMs,
    names,
    release,
    releasePrompt,
    skillDirs: skillDirsField(file, label, filePath),
  };
}

/**
 * Resolve the exporter configuration from env vars, the optional config file and an optional
 * credential file. Precedence for every field: env var > config file > credential file > default.
 * The credential file supplies only `baseUrl`, `publicKey` and `secretKey`.
 *
 * Returns `{ skipped: "disabled" }` when export is turned off, `{ skipped: "no_credentials" }`
 * when no public/secret key pair is configured (the quiet "not set up" state), or `{ config }`.
 * Throws for explicitly configured sources that are unreadable or malformed and for invalid
 * values; messages name the source but never include file contents or keys.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{ config: LangfuseConfig } | { skipped: "disabled" | "no_credentials" }}
 */
export function resolveLangfuseConfig(env = process.env) {
  const envEnabled = envBoolean(env, "AGY_LANGFUSE_ENABLED");
  if (envEnabled === false) {
    return { skipped: "disabled" };
  }

  const configLocation = getConfigPath(env);
  const rawFile = readJsonObjectFile(configLocation.path, "config file", { optional: !configLocation.explicit }) ?? {};
  const fileEnabled = booleanField(rawFile, "enabled", "config file", configLocation.path);
  if ((envEnabled ?? fileEnabled ?? true) === false) {
    return { skipped: "disabled" };
  }
  const file = normalizeConfigFile(rawFile, configLocation.path);

  const envCredentialFile = trimmedOrNull(env.LANGFUSE_CREDENTIAL_FILE);
  let credentialPath = null;
  if (envCredentialFile) {
    credentialPath = path.resolve(expandHome(envCredentialFile, env));
  } else if (file.credentialFile) {
    // Relative paths in the config file are relative to the config file itself.
    credentialPath = path.resolve(path.dirname(configLocation.path), expandHome(file.credentialFile, env));
  }
  let credentials = { baseUrl: null, publicKey: null, secretKey: null };
  if (credentialPath) {
    const rawCredentials = readJsonObjectFile(credentialPath, "credential file", { optional: false });
    credentials = {
      baseUrl: stringField(rawCredentials, "baseUrl", "credential file", credentialPath),
      publicKey: stringField(rawCredentials, "publicKey", "credential file", credentialPath),
      secretKey: stringField(rawCredentials, "secretKey", "credential file", credentialPath),
    };
  }

  const publicKey = trimmedOrNull(env.LANGFUSE_PUBLIC_KEY) ?? file.publicKey ?? credentials.publicKey;
  const secretKey = trimmedOrNull(env.LANGFUSE_SECRET_KEY) ?? file.secretKey ?? credentials.secretKey;
  if (!publicKey || !secretKey) {
    return { skipped: "no_credentials" };
  }

  const allowInsecureHttp = envBoolean(env, "AGY_LANGFUSE_ALLOW_INSECURE_HTTP") ?? file.allowInsecureHttp ?? false;
  const baseUrl = validateLangfuseBaseUrl(
    trimmedOrNull(env.LANGFUSE_BASE_URL) ??
      trimmedOrNull(env.LANGFUSE_HOST) ??
      file.baseUrl ??
      credentials.baseUrl ??
      DEFAULT_BASE_URL,
    { allowInsecureHttp },
  );

  const names = {};
  for (const [key, envName] of NAME_FIELDS) {
    names[key] = trimmedOrNull(env[envName]) ?? file.names[key] ?? DEFAULT_NAMES[key];
  }

  // Release, skill and environment settings are added only when configured, so an installation
  // without them resolves to exactly the same configuration as before these settings existed.
  // Their environment variables and the config file's `environment` are only checked now, so a
  // disabled exporter or missing credentials still skip quietly.
  // `LANGFUSE_RELEASE` is deliberately never read: other Langfuse tools set it for themselves.
  const configDir = path.dirname(configLocation.path);
  const context = {};
  const envRelease = trimmedOrNull(env.AGY_LANGFUSE_RELEASE);
  if (envRelease !== null) {
    if (!isValidReleaseName(envRelease)) {
      throw new Error(`Invalid AGY_LANGFUSE_RELEASE: expected ${RELEASE_NAME_RULE}.`);
    }
    context.release = envRelease; // Replaces both `release` and `releasePrompt` of the config file.
  } else if (file.release !== null) {
    context.release = file.release;
  } else if (file.releasePrompt !== null) {
    context.releasePrompt = {
      name: file.releasePrompt.name,
      file: path.resolve(configDir, expandHome(file.releasePrompt.file, env)),
    };
  }
  const skillDirs =
    envSkillDirs(env) ?? (file.skillDirs ? file.skillDirs.map((dir) => path.resolve(configDir, expandHome(dir, env))) : null);
  if (skillDirs !== null) {
    context.skillDirs = skillDirs;
  }
  const environment = resolveEnvironment(env, rawFile, configLocation.path);
  if (environment !== null) {
    context.environment = environment;
  }

  return {
    config: {
      baseUrl,
      publicKey,
      secretKey,
      traceName: names.traceName,
      turnSpanName: names.turnSpanName,
      generationName: names.generationName,
      agentName: names.agentName,
      captureIo: envBoolean(env, "AGY_LANGFUSE_CAPTURE_IO") ?? file.captureIo ?? true,
      timeoutMs: envTimeout(env) ?? file.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      ...context,
    },
  };
}
