import crypto from "node:crypto";
import { DEFAULT_TIMEOUT_MS } from "./config.mjs";

/** Langfuse OpenTelemetry (OTLP/HTTP JSON) traces endpoint, relative to the Langfuse base URL. */
export const OTLP_TRACES_PATH = "/api/public/otel/v1/traces";
/** Ingestion version header value for Langfuse v4 `events_only` mode. */
export const LANGFUSE_INGESTION_VERSION = "4";
export const OTLP_SERVICE_NAME = "antigravity-langfuse-plugin";
export const OTLP_SCOPE_NAME = "antigravity-langfuse-plugin";
export const OTLP_SCOPE_VERSION = "0.1.0";
/** OTLP `SPAN_KIND_INTERNAL`. */
export const OTLP_SPAN_KIND_INTERNAL = 1;
/** OTLP `STATUS_CODE_ERROR`. */
export const OTLP_STATUS_CODE_ERROR = 2;

/** Largest epoch milliseconds whose nanoseconds still fit OTLP `fixed64` (uint64): 18446744073709. */
export const MAX_OTLP_MS = Number((2n ** 64n - 1n) / 1_000_000n);

function deterministicHex(seed, byteLength) {
  const hex = crypto.createHash("sha256").update(String(seed), "utf8").digest().subarray(0, byteLength).toString("hex");
  // All-zero trace/span IDs are invalid in OTLP; practically unreachable, but guard anyway.
  return /^0+$/.test(hex) ? `${hex.slice(0, -1)}1` : hex;
}

/**
 * Deterministic OTLP trace ID (32 lowercase hex chars, never all-zero) from a string seed.
 * @param {string} seed
 * @returns {string}
 */
export function deterministicOtlpTraceId(seed) {
  return deterministicHex(seed, 16);
}

/**
 * Deterministic OTLP span ID (16 lowercase hex chars, never all-zero) from a string seed.
 * @param {string} seed
 * @returns {string}
 */
export function deterministicOtlpSpanId(seed) {
  return deterministicHex(seed, 8);
}

/**
 * Convert an ISO-8601 timestamp (or epoch milliseconds / Date) to an OTLP decimal nanosecond
 * string. Invalid or missing values, and values outside OTLP `fixed64` nanoseconds (before the
 * epoch or after ~2554-07-21), fall back to `fallbackMs`; an out-of-range fallback uses now.
 * @param {unknown} value
 * @param {number} [fallbackMs]
 * @returns {string}
 */
export function isoToUnixNano(value, fallbackMs = Date.now()) {
  const inRange = (candidate) => Number.isFinite(candidate) && candidate >= 0 && candidate <= MAX_OTLP_MS;
  let ms = Number.NaN;
  if (typeof value === "string" && value.trim().length > 0) {
    ms = Date.parse(value);
  } else if (typeof value === "number") {
    ms = value;
  } else if (value instanceof Date) {
    ms = value.getTime();
  }
  if (!inRange(ms)) {
    ms = inRange(fallbackMs) ? fallbackMs : Date.now();
  }
  return (BigInt(Math.trunc(ms)) * 1_000_000n).toString();
}

/**
 * Encode one OTLP `KeyValue` attribute; null/undefined values yield null.
 * Strings -> stringValue, booleans -> boolValue, safe integers -> intValue (decimal string),
 * other finite numbers -> doubleValue, non-empty arrays of strings -> arrayValue of stringValues
 * (e.g. `langfuse.trace.tags`), other objects/arrays -> JSON stringValue.
 * @param {string} key
 * @param {unknown} value
 * @returns {{ key: string, value: Record<string, unknown> } | null}
 */
export function otlpAttribute(key, value) {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value === "string") {
    return { key, value: { stringValue: value } };
  }
  if (Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === "string")) {
    return { key, value: { arrayValue: { values: value.map((item) => ({ stringValue: item })) } } };
  }
  if (typeof value === "boolean") {
    return { key, value: { boolValue: value } };
  }
  if (typeof value === "number") {
    if (Number.isSafeInteger(value)) {
      return { key, value: { intValue: String(value) } };
    }
    if (Number.isFinite(value)) {
      return { key, value: { doubleValue: value } };
    }
    return { key, value: { stringValue: String(value) } };
  }
  if (typeof value === "bigint") {
    return { key, value: { intValue: value.toString() } };
  }
  return { key, value: { stringValue: JSON.stringify(value) } };
}

/**
 * Encode an ordered record of attributes, skipping null/undefined values.
 * @param {Record<string, unknown>} record
 * @returns {Array<{ key: string, value: Record<string, unknown> }>}
 */
export function buildOtlpAttributes(record) {
  return Object.entries(record || {})
    .map(([key, value]) => otlpAttribute(key, value))
    .filter(Boolean);
}

/**
 * Prefix metadata keys (e.g. `langfuse.observation.metadata.`) for OTLP attribute records.
 * @param {string} prefix
 * @param {Record<string, unknown>} metadata
 * @returns {Record<string, unknown>}
 */
export function prefixMetadata(prefix, metadata) {
  return Object.fromEntries(Object.entries(metadata || {}).map(([key, value]) => [`${prefix}${key}`, value]));
}

/**
 * Build one OTLP span. Root spans (no `parentSpanId`) omit the field entirely.
 * `endTimeUnixNano` is clamped so it never precedes `startTimeUnixNano`.
 * `status` keeps only an integer `code` and a string `message` (e.g. `{ code: 2, message }`);
 * it defaults to the unset status `{}`.
 * @param {{
 *   traceId: string,
 *   spanId: string,
 *   parentSpanId?: string | null,
 *   name: string,
 *   startTime?: unknown,
 *   endTime?: unknown,
 *   attributes?: Record<string, unknown>,
 *   status?: { code?: number, message?: string },
 * }} params
 * @returns {Record<string, unknown>}
 */
export function buildOtlpSpan({ traceId, spanId, parentSpanId, name, startTime, endTime, attributes = {}, status = {} }) {
  const startNano = isoToUnixNano(startTime);
  let endNano = isoToUnixNano(endTime, Number(BigInt(startNano) / 1_000_000n));
  if (BigInt(endNano) < BigInt(startNano)) {
    endNano = startNano;
  }
  const otlpStatus = {};
  if (status && typeof status === "object") {
    if (Number.isInteger(status.code)) {
      otlpStatus.code = status.code;
    }
    if (typeof status.message === "string") {
      otlpStatus.message = status.message;
    }
  }
  return {
    traceId,
    spanId,
    ...(typeof parentSpanId === "string" && parentSpanId.length > 0 ? { parentSpanId } : {}),
    name,
    kind: OTLP_SPAN_KIND_INTERNAL,
    startTimeUnixNano: startNano,
    endTimeUnixNano: endNano,
    attributes: buildOtlpAttributes(attributes),
    status: otlpStatus,
  };
}

/**
 * Wrap spans in a standard OTLP/HTTP JSON `ExportTraceServiceRequest` envelope.
 * @param {Array<Record<string, unknown>>} spans
 * @returns {{ resourceSpans: Array<Record<string, unknown>> }}
 */
export function buildOtlpTracesPayload(spans) {
  return {
    resourceSpans: [
      {
        resource: {
          attributes: buildOtlpAttributes({ "service.name": OTLP_SERVICE_NAME }),
        },
        scopeSpans: [
          {
            scope: { name: OTLP_SCOPE_NAME, version: OTLP_SCOPE_VERSION, attributes: [] },
            spans: Array.isArray(spans) ? spans : [],
          },
        ],
      },
    ],
  };
}

/**
 * Redact the Langfuse public key, the secret key, their JSON-escaped and base64 forms and the
 * Basic-auth token. Each of these is recognized written as it is or percent-encoded, wholly or
 * in part and with hex digits in either letter case (`%2F` and `%2f` alike).
 * @param {unknown} text
 * @param {{ publicKey?: string, secretKey?: string } | null | undefined} config
 * @returns {string}
 */
export function redactLangfuseSecrets(text, config) {
  const result = typeof text === "string" ? text : String(text ?? "");
  if (!result) {
    return result;
  }
  return redactWithTokens(result, secretTokens(config));
}

/**
 * Same redaction as `redactLangfuseSecrets`, with the key forms computed once. Use it on full
 * strings BEFORE truncating them, so a key that straddles the cut is still recognized.
 * Non-strings are returned unchanged.
 * @param {{ publicKey?: string, secretKey?: string } | null | undefined} config
 * @returns {(text: unknown) => unknown}
 */
export function createSecretRedactor(config) {
  const tokens = secretTokens(config);
  return (text) => (tokens.length > 0 && typeof text === "string" && text.length > 0 ? redactWithTokens(text, tokens) : text);
}

const MAX_KEPT_PATTERNS = 64;
/** @type {Map<string, RegExp>} */
const percentTolerantPatterns = new Map();

/** Hex digits of one byte as a pattern accepting either letter case (`0x2f` -> `2[fF]`). */
function hexByteSource(byte) {
  return [...byte.toString(16).padStart(2, "0")]
    .map((digit) => (/[a-f]/.test(digit) ? `[${digit}${digit.toUpperCase()}]` : digit))
    .join("");
}

/**
 * Pattern matching a token with each of its characters written either as it is or
 * percent-encoded (its UTF-8 bytes as `%XX`, hex digits in either letter case). It therefore
 * matches the token itself and every wholly or partly percent-encoded form of it.
 * Patterns are built on first use and kept, since the same few tokens are matched many times.
 * @param {string} token
 * @returns {RegExp}
 */
function percentTolerantPattern(token) {
  let pattern = percentTolerantPatterns.get(token);
  if (!pattern) {
    let source = "";
    for (const char of token) {
      const literal = char.replace(/[.*+?^${}()|[\]\\/-]/g, "\\$&");
      // A lone surrogate has no UTF-8 bytes of its own, so it can only appear as it is.
      source += char.isWellFormed()
        ? `(?:${literal}|${[...Buffer.from(char, "utf8")].map((byte) => `%${hexByteSource(byte)}`).join("")})`
        : literal;
    }
    pattern = new RegExp(source, "g");
    if (percentTolerantPatterns.size >= MAX_KEPT_PATTERNS) {
      percentTolerantPatterns.clear();
    }
    percentTolerantPatterns.set(token, pattern);
  }
  return pattern;
}

/**
 * Every form of the configured keys that must never leave the process, longest first, so a key
 * inside a longer form never leaves fragments of that form behind.
 * @param {{ publicKey?: string, secretKey?: string } | null | undefined} config
 * @returns {string[]}
 */
function secretTokens(config) {
  if (!config || typeof config !== "object") {
    return [];
  }
  const tokens = new Set();
  const publicKey = typeof config.publicKey === "string" && config.publicKey.length > 0 ? config.publicKey : null;
  const secretKey = typeof config.secretKey === "string" && config.secretKey.length > 0 ? config.secretKey : null;

  for (const item of [publicKey, secretKey]) {
    if (!item) {
      continue;
    }
    tokens.add(item);
    // The form a key takes inside JSON-encoded captured text (e.g. tool arguments).
    tokens.add(JSON.stringify(item).slice(1, -1));
    tokens.add(Buffer.from(item, "utf8").toString("base64"));
  }
  if (publicKey && secretKey) {
    tokens.add(Buffer.from(`${publicKey}:${secretKey}`, "utf8").toString("base64"));
  }
  return [...tokens].filter(Boolean).sort((a, b) => b.length - a.length);
}

function redactWithTokens(text, tokens) {
  let result = text;
  for (const token of tokens) {
    // Without a "%" nothing can be percent-encoded, and plain replacement is much cheaper.
    result = result.includes("%") ? result.replace(percentTolerantPattern(token), "[REDACTED]") : result.split(token).join("[REDACTED]");
  }
  return result;
}

function redactOtlpNode(node, tokens, parentKey) {
  if (Array.isArray(node)) {
    return node.map((item) => redactOtlpNode(item, tokens, null));
  }
  if (!node || typeof node !== "object") {
    return node;
  }
  const out = {};
  for (const [key, value] of Object.entries(node)) {
    const redactable = key === "stringValue" || key === "name" || (parentKey === "status" && key === "message");
    out[key] = redactable && typeof value === "string" ? redactWithTokens(value, tokens) : redactOtlpNode(value, tokens, key);
  }
  return out;
}

/**
 * Return a redacted copy of an OTLP/HTTP JSON payload (or of any part of one, such as a single
 * span): every attribute `stringValue` (including those inside `arrayValue.values`), every span
 * or scope `name` (a tool span is named after the transcript's tool) and every `status.message`
 * has every form of the configured keys that `redactLangfuseSecrets` knows replaced with
 * `[REDACTED]`. IDs, timestamps and attribute keys are left unchanged.
 * The input is never mutated.
 * @template T
 * @param {T} payload
 * @param {{ publicKey?: string, secretKey?: string } | null | undefined} config
 * @returns {T}
 */
export function redactOtlpPayloadSecrets(payload, config) {
  return redactOtlpNode(payload, secretTokens(config), null);
}

/**
 * Parse an OTLP int64 counter (JSON number or decimal string) as a non-negative integer.
 * @param {unknown} value
 * @returns {bigint | null} null when the value is not a valid non-negative integer
 */
function parseNonNegativeInteger(value) {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value >= 0 ? BigInt(value) : null;
  }
  if (typeof value === "string" && /^\d+$/.test(value)) {
    return BigInt(value);
  }
  return null;
}

/**
 * Validate a 2xx OTLP acknowledgement body and throw unless it is a clean acceptance.
 * Accepted: a zero-byte body, or a JSON object whose `error` is absent/null/false, whose
 * `errors` is absent or `[]` (`null` is rejected), and whose `partialSuccess` is absent/null or
 * an object with `rejectedSpans` absent/null/0 and `errorMessage` absent/null/blank.
 * Thrown messages carry only the HTTP status and fixed reasons, never response body text.
 * @param {string} text decoded body; "" only for a zero-byte body
 * @param {number} status
 * @returns {Record<string, unknown>}
 */
function assertOtlpAcknowledgement(text, status) {
  if (text.length === 0) {
    return { status };
  }

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`Langfuse OTLP export returned a non-JSON HTTP ${status} response.`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Langfuse OTLP export returned a non-object HTTP ${status} response.`);
  }

  const reasons = [];
  if (parsed.error !== undefined && parsed.error !== null && parsed.error !== false) {
    reasons.push("error field");
  }
  if (parsed.errors !== undefined) {
    if (!Array.isArray(parsed.errors)) {
      reasons.push("invalid errors field");
    } else if (parsed.errors.length > 0) {
      reasons.push(`${parsed.errors.length} error(s)`);
    }
  }
  const partial = parsed.partialSuccess;
  if (partial !== undefined && partial !== null) {
    if (typeof partial !== "object" || Array.isArray(partial)) {
      reasons.push("invalid partialSuccess");
    } else {
      if (partial.rejectedSpans !== undefined && partial.rejectedSpans !== null) {
        const rejectedSpans = parseNonNegativeInteger(partial.rejectedSpans);
        if (rejectedSpans === null) {
          reasons.push("invalid partialSuccess.rejectedSpans");
        } else if (rejectedSpans > 0n) {
          reasons.push(`${rejectedSpans} rejected span(s)`);
        }
      }
      const errorMessage = partial.errorMessage;
      if (
        errorMessage !== undefined &&
        errorMessage !== null &&
        (typeof errorMessage !== "string" || errorMessage.trim().length > 0)
      ) {
        reasons.push("partialSuccess errorMessage");
      }
    }
  }
  if (reasons.length > 0) {
    throw new Error(`Langfuse OTLP export rejected (HTTP ${status}; ${reasons.join(", ")}).`);
  }
  return parsed;
}

/**
 * POST an OTLP/HTTP JSON traces payload to `${baseUrl}/api/public/otel/v1/traces` with Basic
 * auth and `x-langfuse-ingestion-version: 4`. Redirects are never followed, so credentials and
 * spans only ever go to the configured base URL. The configured keys are redacted from every
 * span attribute string and status message before sending (see `redactOtlpPayloadSecrets`), so
 * they cannot leak through captured content such as a tool that read a credential file.
 * Throws on network errors, timeouts, non-2xx statuses (including 3xx), unreadable or
 * non-UTF-8 2xx bodies and 2xx acknowledgements that are not clean (see
 * `assertOtlpAcknowledgement`). Messages never
 * include response body text; transport error text is credential-redacted.
 * @param {{ baseUrl: string, publicKey: string, secretKey: string, timeoutMs?: number }} config
 * @param {{ resourceSpans: Array<Record<string, unknown>> }} payload
 * @returns {Promise<Record<string, unknown>>}
 */
export async function postOtlpTraces(config, payload) {
  if (!config || typeof config !== "object") {
    throw new Error("Missing Langfuse configuration.");
  }
  if (typeof config.baseUrl !== "string" || config.baseUrl.trim().length === 0) {
    throw new Error("Missing Langfuse baseUrl.");
  }
  if (!payload || typeof payload !== "object" || !Array.isArray(payload.resourceSpans)) {
    throw new Error("Langfuse OTLP payload must be an object with a resourceSpans array.");
  }

  const timeoutMs = Number.isSafeInteger(config.timeoutMs) && config.timeoutMs > 0 ? config.timeoutMs : DEFAULT_TIMEOUT_MS;
  const url = `${config.baseUrl.trim().replace(/\/+$/, "")}${OTLP_TRACES_PATH}`;
  const auth = Buffer.from(`${config.publicKey}:${config.secretKey}`, "utf8").toString("base64");

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();

  try {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Basic ${auth}`,
        "Content-Type": "application/json",
        "x-langfuse-ingestion-version": LANGFUSE_INGESTION_VERSION,
      },
      body: JSON.stringify(redactOtlpPayloadSecrets(payload, config)),
      // Never follow redirects: a 3xx fails below instead of replaying auth/spans elsewhere.
      redirect: "manual",
      signal: controller.signal,
    });

    if (!res.ok) {
      try {
        await res.body?.cancel();
      } catch {
        // The status alone decides the failure.
      }
      throw new Error(`Langfuse OTLP export failed with HTTP ${res.status}.`);
    }

    let bytes;
    try {
      bytes = await res.arrayBuffer();
    } catch (readErr) {
      if (readErr?.name === "AbortError") {
        throw readErr;
      }
      // A 2xx whose body cannot be read cannot be confirmed as accepted.
      throw new Error(`Langfuse OTLP export failed: the HTTP ${res.status} response body could not be read.`);
    }

    let text = "";
    if (bytes.byteLength > 0) {
      try {
        // Decode raw bytes strictly and keep any BOM: res.text() strips a leading UTF-8 BOM (a
        // BOM-only body would look empty) and replaces invalid bytes with U+FFFD (a corrupted
        // body could still parse as a clean JSON object).
        text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
      } catch {
        throw new Error(`Langfuse OTLP export returned an invalid UTF-8 HTTP ${res.status} response.`);
      }
    }

    return assertOtlpAcknowledgement(text, res.status);
  } catch (err) {
    if (err?.name === "AbortError") {
      throw new Error(`Langfuse OTLP export timed out after ${timeoutMs}ms.`);
    }
    let message = err instanceof Error ? err.message : String(err);
    const causeCode = err?.cause?.code;
    if (typeof causeCode === "string" && causeCode.length > 0 && !message.includes(causeCode)) {
      message = `${message} (${causeCode})`;
    }
    throw new Error(redactLangfuseSecrets(message, config));
  } finally {
    clearTimeout(timer);
  }
}
