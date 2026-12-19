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

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);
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
 * }} LangfuseConfig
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
 * Validate every known config file field up front (unknown keys are ignored).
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
  return {
    baseUrl: stringField(file, "baseUrl", label, filePath),
    publicKey: stringField(file, "publicKey", label, filePath),
    secretKey: stringField(file, "secretKey", label, filePath),
    credentialFile: stringField(file, "credentialFile", label, filePath),
    allowInsecureHttp: booleanField(file, "allowInsecureHttp", label, filePath),
    captureIo: booleanField(file, "captureIo", label, filePath),
    timeoutMs,
    names,
  };
}

/**
 * Resolve the exporter configuration from env vars, the optional config file and an optional
 * credential file. Precedence for every field: env var > config file > credential file > default.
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
    },
  };
}
