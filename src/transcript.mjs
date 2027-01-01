import { DEFAULT_NAMES } from "./config.mjs";
import {
  MAX_OTLP_MS,
  OTLP_STATUS_CODE_ERROR,
  buildOtlpSpan,
  createSecretRedactor,
  deterministicOtlpSpanId,
  deterministicOtlpTraceId,
  prefixMetadata,
} from "./otlp.mjs";

const MODEL_VARIANT_RE = /^(.+)-(none|low|medium|high|xhigh|max)$/i;

/** Conversation IDs (root and subagent) must match this before they are used in paths, IDs or cursors. */
export const CONVERSATION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
/** UTF-8 byte cap for every captured text field (prompts, replies, thinking, tool input/output). */
export const MAX_FIELD_BYTES = 65536;
/** UTF-8 byte cap for tool error messages (sent twice: attribute and OTLP status) and subagent role/type. */
export const MAX_STATUS_MESSAGE_BYTES = 2048;
/** UTF-8 byte cap for a tool span's name, which comes from the transcript. */
export const MAX_NAME_BYTES = 256;
/** UTF-8 byte cap for a generation's `toolCalls` metadata (JSON array of tool names). */
export const MAX_TOOL_CALLS_BYTES = 4096;
/** UTF-8 byte cap for `truncatedFields` metadata (JSON array). */
export const MAX_TRUNCATED_FIELDS_BYTES = 2048;
/** Maximum number of `skill:<name>` tags per turn or subagent segment. */
export const MAX_SKILL_TAGS = 20;
/** Span name of one subagent conversation segment. */
export const SUBAGENT_SPAN_NAME = "antigravity.subagent";
/** Tool span name used instead of the tool's own name when `captureIo` is off. */
export const ANONYMOUS_TOOL_SPAN_NAME = "antigravity.tool";

const TOOL_STATUSES = new Set(["DONE", "ERROR", "CANCELED"]);
const GENERIC_HEADER_RE = /^Created At: ([^\n]+)\nCompleted At: ([^\n]+)(?:\n|$)/;
const SYSTEM_MESSAGE_RE =
  /\[Message\] timestamp=\S+ sender=([A-Za-z0-9_-]{1,128}) priority=\S+ content=([\s\S]*?)(?:\n<\/SYSTEM_MESSAGE>\s*)?$/;
const SKILL_PATH_RE = /(?:^|\/)skills\/([^/]+)\/SKILL\.md$/;
/** Skill names (the directory holding a `SKILL.md`) that are reported as tags or as available. */
export const SKILL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** Attribute listing the skills available to a generation, as JSON `[{ "name", "version"? }]`. */
export const SKILLS_AVAILABLE_ATTRIBUTE = "langfuse.observation.skills_available";
const INVOKE_RESULT_MARKER = "Created the following subagent:";

/**
 * @typedef {{
 *   startStepIndex: number,
 *   endStepIndex: number,
 *   userEntry: Record<string, unknown>,
 *   userText: string,
 *   entries: Array<Record<string, unknown>>,
 *   responses: Array<Record<string, unknown>>,
 * }} TranscriptTurn
 */

/**
 * @typedef {{
 *   segmentIndex: number,
 *   startStepIndex: number,
 *   endStepIndex: number,
 *   messageBody: string,
 *   entries: Array<Record<string, unknown>>,
 *   responses: Array<Record<string, unknown>>,
 * }} SubagentSegment
 */

/**
 * @typedef {{ traceId: string | null, anchorStep: number, containerSpanId: string, anchor: "invoke" | "message" | "fallback" }} SegmentAnchor
 */

/**
 * One exportable child span (a generation or a tool) together with the header span (turn root or
 * subagent segment) that must be sent with it.
 * @typedef {{
 *   conversationId: string,
 *   turnKey: string,
 *   headerSpan: Record<string, unknown>,
 *   span: Record<string, unknown>,
 *   stepIndex: number,
 *   invokedSubagentId: string | null,
 *   segmentIndex: number | null,
 *   segmentStartStepIndex: number | null,
 * }} ConversationUnit
 */

/**
 * Lookup tables over a whole conversation, built before any cursor filtering.
 * @typedef {{
 *   invokes: Map<string, { anchorStep: number, role: string | null, typeName: string | null, traceId: string | null, containerSpanId: string }>,
 *   deliveries: Map<string, Array<{ anchorStep: number, traceId: string | null, containerSpanId: string, timestampMs: number | null }>>,
 *   maxTimestampMs: number | null,
 * }} ConversationIndex
 */

/**
 * Split a trailing Antigravity reasoning/effort variant suffix from a model name.
 * E.g. "gemini-4-neon-high" -> { model: "gemini-4-neon", variant: "high" }.
 * @param {unknown} modelName
 * @returns {{ model: string, variant: string }}
 */
export function parseAgyModel(modelName) {
  if (typeof modelName !== "string" || modelName.trim().length === 0) {
    return { model: "unknown", variant: "default" };
  }
  const trimmed = modelName.trim();
  const match = trimmed.match(MODEL_VARIANT_RE);
  if (match) {
    return { model: match[1], variant: match[2].toLowerCase() };
  }
  return { model: trimmed, variant: "default" };
}

/**
 * Parse a JSONL transcript into object entries, skipping blank and malformed lines.
 * @param {string} text
 * @returns {Array<Record<string, unknown>>}
 */
export function parseTranscriptJsonl(text) {
  if (typeof text !== "string" || text.length === 0) {
    return [];
  }
  const entries = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        entries.push(parsed);
      }
    } catch {
      // Skip malformed JSONL lines (e.g. a partially written last line).
    }
  }
  return entries;
}

/**
 * Group transcript entries into user-initiated turns. A turn starts at each `USER_INPUT` whose
 * `source` is `USER_EXPLICIT` or missing; `SYSTEM_MESSAGE` and other entries never start a turn.
 * Entries before the first turn are ignored; `PLANNER_RESPONSE` entries become the turn's responses.
 * @param {Array<Record<string, unknown>>} entries
 * @returns {TranscriptTurn[]}
 */
export function groupTranscriptTurns(entries) {
  if (!Array.isArray(entries) || entries.length === 0) {
    return [];
  }

  const turns = [];
  let currentTurn = null;

  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (!entry || typeof entry !== "object") {
      continue;
    }

    const stepIndex = Number.isInteger(entry.step_index) ? entry.step_index : i;
    const isExplicitUserInput =
      entry.type === "USER_INPUT" &&
      (entry.source === undefined || entry.source === null || entry.source === "" || entry.source === "USER_EXPLICIT");

    if (isExplicitUserInput) {
      const userText = typeof entry.content === "string" ? entry.content : typeof entry.text === "string" ? entry.text : "";
      currentTurn = {
        startStepIndex: stepIndex,
        endStepIndex: stepIndex,
        userEntry: entry,
        userText,
        entries: [entry],
        responses: [],
      };
      turns.push(currentTurn);
      continue;
    }

    if (!currentTurn) {
      continue;
    }

    currentTurn.entries.push(entry);
    if (stepIndex > currentTurn.endStepIndex) {
      currentTurn.endStepIndex = stepIndex;
    }
    if (entry.type === "PLANNER_RESPONSE") {
      currentTurn.responses.push(entry);
    }
  }

  return turns;
}

/**
 * Truncate a string to at most `maxBytes` UTF-8 bytes, cutting only on code-point boundaries (a
 * surrogate pair or multi-byte character is never split, so no U+FFFD is introduced) and appending
 * `\n[truncated by antigravity-langfuse-plugin: <totalBytes> bytes total]`. The result, suffix
 * included, never exceeds `maxBytes`. Strings that already fit are returned unchanged; non-strings
 * become "".
 * @param {unknown} value
 * @param {number} maxBytes
 * @returns {string}
 */
export function truncateUtf8(value, maxBytes) {
  const text = typeof value === "string" ? value : "";
  const totalBytes = Buffer.byteLength(text, "utf8");
  if (totalBytes <= maxBytes) {
    return text;
  }
  const suffix = `\n[truncated by antigravity-langfuse-plugin: ${totalBytes} bytes total]`;
  if (suffix.length >= maxBytes) {
    // The suffix is ASCII, so slicing it by length stays within the byte budget.
    return suffix.slice(0, Math.max(0, maxBytes));
  }
  const budget = maxBytes - suffix.length;
  let used = 0;
  let end = 0;
  for (const char of text) {
    const codePoint = char.codePointAt(0);
    // Lone surrogates are encoded by Buffer as U+FFFD (3 bytes), matching Buffer.byteLength.
    const size = codePoint < 0x80 ? 1 : codePoint < 0x800 ? 2 : codePoint < 0x10000 ? 3 : 4;
    if (used + size > budget) {
      break;
    }
    used += size;
    end += char.length;
  }
  return `${text.slice(0, end)}${suffix}`;
}

/**
 * Decode Antigravity tool-call arguments. Most argument values are JSON-encoded strings
 * (`"\"a.txt\""`); each string value is JSON-parsed when possible and kept raw otherwise (for
 * example when the transcript truncated it). Non-object arguments yield `{}`.
 * @param {unknown} args
 * @returns {Record<string, unknown>}
 */
export function decodeToolArgs(args) {
  const decoded = {};
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    return decoded;
  }
  for (const key of Object.keys(args)) {
    let value = args[key];
    if (typeof value === "string") {
      try {
        value = JSON.parse(value);
      } catch {
        // Not JSON (or truncated JSON): keep the raw string.
      }
    }
    // defineProperty: a "__proto__" argument name stays an ordinary own property.
    Object.defineProperty(decoded, key, { value, enumerable: true, writable: true, configurable: true });
  }
  return decoded;
}

/**
 * Split a `GENERIC` (tool result) content into its `Created At:` / `Completed At:` header and
 * body. The header is used and stripped only when both timestamps parse; otherwise both times
 * fall back to `fallbackCreatedAt` and the body is the whole content.
 * @param {unknown} content
 * @param {unknown} fallbackCreatedAt
 * @returns {{ startTime: unknown, endTime: unknown, body: string }}
 */
export function parseGenericContent(content, fallbackCreatedAt) {
  const text = typeof content === "string" ? content : "";
  const match = GENERIC_HEADER_RE.exec(text);
  if (match && Number.isFinite(Date.parse(match[1])) && Number.isFinite(Date.parse(match[2]))) {
    return { startTime: match[1], endTime: match[2], body: text.slice(match[0].length) };
  }
  return { startTime: fallbackCreatedAt, endTime: fallbackCreatedAt, body: text };
}

/**
 * Pair each `PLANNER_RESPONSE.tool_calls[k]` with its result: the `GENERIC` entries that
 * immediately follow the response, in order, with strictly consecutive step indexes starting at
 * the response's step + 1. Matching stops at the first entry that breaks this (another type, or
 * a step gap left by a dropped malformed line), so a result can never be paired with the wrong
 * call. Calls still running (no result yet) and stray `GENERIC` entries produce no match, so every
 * returned pair is contiguous and unambiguous.
 * @param {Array<Record<string, unknown>>} entries whole conversation, before cursor filtering
 * @returns {Array<{
 *   planner: Record<string, unknown>,
 *   plannerStepIndex: number,
 *   toolCall: unknown,
 *   toolCallIndex: number,
 *   generic: Record<string, unknown>,
 *   stepIndex: number,
 * }>}
 */
export function matchToolResults(entries) {
  const matches = [];
  if (!Array.isArray(entries)) {
    return matches;
  }
  for (let i = 0; i < entries.length; i += 1) {
    const planner = entries[i];
    if (
      !planner ||
      planner.type !== "PLANNER_RESPONSE" ||
      !Array.isArray(planner.tool_calls) ||
      !Number.isInteger(planner.step_index)
    ) {
      continue;
    }
    let previousStep = planner.step_index;
    for (let k = 0; k < planner.tool_calls.length; k += 1) {
      const generic = entries[i + 1 + k];
      if (!generic || generic.type !== "GENERIC" || generic.step_index !== previousStep + 1) {
        break;
      }
      matches.push({
        planner,
        plannerStepIndex: planner.step_index,
        toolCall: planner.tool_calls[k],
        toolCallIndex: k,
        generic,
        stepIndex: generic.step_index,
      });
      previousStep = generic.step_index;
    }
  }
  return matches;
}

/**
 * Name of a skill loaded by reading its `SKILL.md`: only a `DONE` `read_file` whose `Path`
 * (backslashes normalized, no `..` segment) ends in `skills/<name>/SKILL.md` with a plain name.
 * @param {unknown} toolName
 * @param {unknown} status sanitized tool status
 * @param {Record<string, unknown>} decodedArgs
 * @returns {string | null}
 */
export function extractSkillName(toolName, status, decodedArgs) {
  if (toolName !== "read_file" || status !== "DONE" || !decodedArgs || typeof decodedArgs !== "object") {
    return null;
  }
  const rawPath = Object.hasOwn(decodedArgs, "Path") ? decodedArgs.Path : undefined;
  if (typeof rawPath !== "string") {
    return null;
  }
  const normalized = rawPath.replace(/\\/g, "/");
  if (normalized.split("/").includes("..")) {
    return null;
  }
  const match = SKILL_PATH_RE.exec(normalized);
  return match && SKILL_NAME_RE.test(match[1]) ? match[1] : null;
}

/**
 * Whether a file path lies inside the directory of an available skill, by the rule Langfuse
 * applies to generic file reads: no `..` segment, exactly one path segment that is an available
 * skill name, that segment directly below a `skills` segment, and a non-empty path after it (a
 * path that only ends in separators after the name is the directory itself, not a file in it).
 * Backslashes count as separators.
 * @param {unknown} rawPath
 * @param {Set<string>} skillNames
 * @returns {boolean}
 */
export function isAvailableSkillPath(rawPath, skillNames) {
  if (typeof rawPath !== "string" || !(skillNames instanceof Set) || skillNames.size === 0) {
    return false;
  }
  const segments = rawPath.replace(/\\/g, "/").split("/");
  if (segments.includes("..")) {
    return false;
  }
  const matches = segments.filter((segment) => skillNames.has(segment));
  if (matches.length !== 1) {
    return false;
  }
  const at = segments.indexOf(matches[0]);
  return segments[at - 1] === "skills" && segments.slice(at + 1).some((segment) => segment !== "");
}

/**
 * Format skill names as Langfuse trace tags: deduplicated, sorted, at most `MAX_SKILL_TAGS`,
 * each `skill:<name>`. Invalid names and nulls are ignored.
 * @param {Iterable<unknown>} names
 * @returns {string[]}
 */
export function skillTags(names) {
  const unique = new Set();
  for (const name of names) {
    if (typeof name === "string" && SKILL_NAME_RE.test(name)) {
      unique.add(name);
    }
  }
  return [...unique]
    .sort()
    .slice(0, MAX_SKILL_TAGS)
    .map((name) => `skill:${name}`);
}

/**
 * Parse an inter-agent `SYSTEM_MESSAGE` (`[Message] timestamp=... sender=<id> priority=...
 * content=<body>`), dropping the closing `</SYSTEM_MESSAGE>` tag.
 * @param {unknown} content
 * @returns {{ sender: string | null, body: string }} sender null when the format is not recognized
 */
export function parseSystemMessage(content) {
  if (typeof content !== "string") {
    return { sender: null, body: "" };
  }
  const match = SYSTEM_MESSAGE_RE.exec(content);
  return match ? { sender: match[1], body: match[2] } : { sender: null, body: content };
}

/**
 * Group a subagent transcript into segments, one per instruction from its parent. Segment 0
 * starts at the first entry (normally the `invoke_subagent` prompt); every later `SYSTEM_MESSAGE`
 * whose sender is `parentId` (a `send_message` from the parent) starts a new segment. Messages
 * from anyone else stay inside the current segment.
 * @param {Array<Record<string, unknown>>} entries
 * @param {string} parentId
 * @returns {SubagentSegment[]}
 */
export function groupSubagentSegments(entries, parentId) {
  const segments = [];
  if (!Array.isArray(entries)) {
    return segments;
  }
  let current = null;
  for (const entry of entries) {
    if (!entry || typeof entry !== "object" || !Number.isInteger(entry.step_index)) {
      continue;
    }
    const message = entry.type === "SYSTEM_MESSAGE" ? parseSystemMessage(entry.content) : null;
    if (current === null || (message && message.sender === parentId)) {
      current = {
        segmentIndex: segments.length,
        startStepIndex: entry.step_index,
        endStepIndex: entry.step_index,
        messageBody: message ? message.body : "",
        entries: [],
        responses: [],
      };
      segments.push(current);
    }
    current.entries.push(entry);
    if (entry.step_index > current.endStepIndex) {
      current.endStepIndex = entry.step_index;
    }
    if (entry.type === "PLANNER_RESPONSE") {
      current.responses.push(entry);
    }
  }
  return segments;
}

function tokenCount(value) {
  const count = Number(value ?? 0);
  return Number.isFinite(count) && count > 0 ? count : 0;
}

/** Epoch milliseconds of a timestamp string within OTLP range, else NaN. */
function timestampMs(value) {
  if (typeof value !== "string" || value.length === 0) {
    return Number.NaN;
  }
  const ms = Date.parse(value);
  return Number.isFinite(ms) && ms >= 0 && ms <= MAX_OTLP_MS ? ms : Number.NaN;
}

function maxMs(current, candidate) {
  if (!Number.isFinite(candidate)) {
    return current;
  }
  return Number.isFinite(current) && current >= candidate ? current : candidate;
}

function nonEmptyString(value) {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function sanitizeToolStatus(status) {
  return TOOL_STATUSES.has(status) ? status : "UNKNOWN";
}

function lastNonEmpty(responses, field) {
  for (let i = responses.length - 1; i >= 0; i -= 1) {
    const value = responses[i]?.[field];
    if (typeof value === "string" && value.length > 0) {
      return value;
    }
  }
  return null;
}

/** For truncated previews only, allow closing the object after its last complete top-level string value. */
function jsonObjectTextAt(text, start, allowPreview = false) {
  let depth = 0;
  let inString = false;
  let escaped = false;
  let readingValue = false;
  let previewEnd = 0;
  for (let i = start; i < text.length; i += 1) {
    const char = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (char === "\\") {
        escaped = true;
      } else if (char === '"') {
        inString = false;
        if (allowPreview && depth === 1 && readingValue) {
          previewEnd = i + 1;
        }
      }
    } else if (char === '"') {
      inString = true;
    } else if (allowPreview && depth === 1 && (char === ":" || char === ",")) {
      readingValue = char === ":";
    } else if (char === "{" || char === "[") {
      depth += 1;
    } else if (char === "}" || char === "]") {
      depth -= 1;
      if (depth === 0) {
        return text.slice(start, i + 1);
      }
    }
  }
  return previewEnd ? text.slice(start, previewEnd) + "}" : null;
}

/**
 * How often `name` occurs as a top-level key of a JSON object text (escaped spellings included).
 * `JSON.parse` silently keeps only the last of duplicate keys, so they are counted beforehand.
 */
function countTopLevelKeys(objectText, name) {
  let depth = 0;
  let count = 0;
  for (let i = 0; i < objectText.length; i += 1) {
    const char = objectText[i];
    if (char === '"') {
      let end = i + 1;
      while (end < objectText.length && objectText[end] !== '"') {
        end += objectText[end] === "\\" ? 2 : 1;
      }
      if (depth === 1) {
        let next = end + 1;
        while (next < objectText.length && " \t\n\r".includes(objectText[next])) {
          next += 1;
        }
        if (objectText[next] === ":") {
          try {
            count += JSON.parse(objectText.slice(i, end + 1)) === name ? 1 : 0;
          } catch {
            // Not a valid key; JSON.parse of the whole object rejects it anyway.
          }
        }
      }
      i = end;
    } else if (char === "{" || char === "[") {
      depth += 1;
    } else if (char === "}" || char === "]") {
      depth -= 1;
    }
  }
  return count;
}

/**
 * Child conversation ID from a `DONE` `invoke_subagent` result body: the top-level
 * `conversationId` of the JSON object right after the line `Created the following subagent:`.
 * Bodies without exactly one such line at a line start, without a well-formed object there, or
 * without exactly one valid top-level `conversationId` key yield null; IDs anywhere else in the
 * body (nested, or in surrounding text) are ignored. `logAbsoluteUri` in the same object is deliberately
 * ignored: subagent transcripts are only ever located by ID.
 * @param {string} body
 * @returns {string | null}
 */
function extractInvokedConversationId(body) {
  const markerAt = body.indexOf(INVOKE_RESULT_MARKER);
  if (
    markerAt < 0 ||
    (markerAt > 0 && body[markerAt - 1] !== "\n") ||
    body.indexOf(INVOKE_RESULT_MARKER, markerAt + INVOKE_RESULT_MARKER.length) >= 0
  ) {
    return null;
  }
  const after = body.slice(markerAt + INVOKE_RESULT_MARKER.length);
  const objectStart = after.length - after.trimStart().length;
  if (after[objectStart] !== "{") {
    return null;
  }
  const objectText = jsonObjectTextAt(after, objectStart);
  let parsed;
  try {
    parsed = objectText === null ? null : JSON.parse(objectText);
  } catch {
    return null;
  }
  if (
    !parsed ||
    typeof parsed !== "object" ||
    Array.isArray(parsed) ||
    !Object.hasOwn(parsed, "conversationId") ||
    countTopLevelKeys(objectText, "conversationId") !== 1
  ) {
    return null;
  }
  const id = parsed.conversationId;
  return typeof id === "string" && CONVERSATION_ID_RE.test(id) ? id : null;
}

const T3_SENDER_RE = new RegExp('^\\[T3 Code: the agent in T3 thread "([^"\\r\\n]+)" sent this message, not the user\\.\\]');
const T3_ROLE_RE = /^Act as the ([A-Za-z0-9_-]+) sub-agent for this task\./;

/** Only inspect the start of the brief, so examples in prose or Markdown do not change attribution. */
function t3Brief(text) {
  // Antigravity may wrap the entire T3 prompt in its own USER_REQUEST element.
  let brief = typeof text === "string" ? text.trimStart().replace(/^<(?:user_request|USER_REQUEST)>\s*/, "") : "";
  brief = brief.replace(/^\/plan\s+/, "");
  const outerSender = T3_SENDER_RE.exec(brief);
  if (outerSender) {
    brief = brief.slice(outerSender[0].length).trimStart();
  }
  brief = brief.replace(/^(?:<t3_code_instructions>[\s\S]*?<\/t3_code_instructions>\s*)?<(?:user_request|USER_REQUEST)>\s*/, "");
  const sender = T3_SENDER_RE.exec(brief);
  if (sender) {
    brief = brief.slice(sender[0].length).trimStart();
  }
  return { role: T3_ROLE_RE.exec(brief)?.[1], parent_thread: (outerSender ?? sender)?.[1] };
}

function t3WorkerMetadata(turns, { openingUserInput, lastUserInput }) {
  const opening = turns[0];
  if (!opening) return {};
  const worker = t3Brief(opening.userText);
  const truncated =
    !opening.userText ||
    opening.userEntry?.truncated_fields?.length ||
    /(?:\.\.\.|…|[\[<(])[^\r\n]{0,80}\b(?:truncated|omitted)\b/i.test(opening.userText);
  // The Stop payload describes the latest turn. Never use a later request as the opening brief.
  for (const input of [openingUserInput, truncated && turns.length === 1 ? lastUserInput : undefined]) {
    if (!input || input === opening.userText) continue;
    const fallback = t3Brief(input);
    worker.role ??= fallback.role;
    worker.parent_thread ??= fallback.parent_thread;
  }
  if (truncated || worker.role) {
    for (let i = 1; !worker.parent_thread && i < turns.length; i += 1) {
      worker.parent_thread = t3Brief(turns[i].userText).parent_thread;
    }
  }
  return worker.role || worker.parent_thread ? { delegated: "true", ...worker } : {};
}

function tryParseJsonObject(text) {
  try {
    const value = JSON.parse(text);
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

function parseT3Result(body) {
  const text = body.trimStart();
  const preview = !text.startsWith("{") && /Here is a preview[^\r\n{]*(?:\r?\n\s*)?(?=\{)/.exec(text);
  if (!preview && !text.startsWith("{")) return null;
  const json = preview ? text.slice(preview.index + preview[0].length) : text;
  const result = tryParseJsonObject(json);
  if (result) return result;

  // A middle-truncated string can still have a closing quote and brace in the surviving tail.
  const cut = json.search(/\r?\n<truncated \d+/i);
  if (cut < 0 && !preview) return null;
  const prefix = cut < 0 ? json : json.slice(0, cut);
  return tryParseJsonObject(jsonObjectTextAt(prefix, 0, true));
}

/** Read only the orchestration result itself, never identifiers in nested task output. */
function extractT3DelegationResult(toolName, argsFn, body) {
  const fields = {};
  const wrapper = toolName === "mcp_t3-code_tool_call" ? argsFn() : null;
  if (toolName === "mcp_t3-code_delegate_task" || wrapper?.name === "delegate_task") {
    const inner = wrapper?.arguments;
    const args = typeof inner === "string" ? tryParseJsonObject(inner) : inner && typeof inner === "object" ? inner : argsFn();
    fields.role = args?.role;
  } else if (toolName !== "mcp_t3-code_task_status" && wrapper?.name !== "task_status") {
    return fields;
  }

  const result = parseT3Result(body);
  if (result) {
    fields.task_id = result.taskId;
    fields.child_thread_id = result.childThreadId;
    fields.target_provider = result.providerInstanceId;
    fields.target_model = result.model;
    fields.task_status = result.status;
  }
  return fields;
}

function captureT3Metadata(fields, capture) {
  const metadata = {};
  for (const [key, value] of Object.entries(fields)) {
    if (nonEmptyString(value)) metadata["t3." + key] = capture(value, 256);
  }
  return metadata;
}

/**
 * Build the exportable units of one conversation: the root conversation (`groups` are user turns)
 * or a subagent conversation (`groups` are segments, with `context.parentConversationId` set).
 *
 * Each unit is ONE child span, a generation (`PLANNER_RESPONSE`) or a tool (matched `GENERIC`),
 * whose step index is above `options.afterStepIndex`, in ascending step order, together with its
 * header span: the turn root span (`turnSpanName`, type `agent`) or the subagent segment span
 * (`antigravity.subagent`, type `agent`), always rebuilt from the whole turn/segment. A tool
 * result that arrives after its `PLANNER_RESPONSE` was exported still becomes a unit.
 *
 * The returned `index` covers the whole conversation regardless of the cursor: which subagents
 * were invoked (`DONE` `invoke_subagent`) and which messages were delivered to them (`DONE`
 * `send_message`), and the latest timestamp seen.
 *
 * Every captured text value has the configured Langfuse keys (`options.publicKey` /
 * `options.secretKey`, in all forms `redactLangfuseSecrets` knows) replaced with `[REDACTED]`
 * on the full text BEFORE it is truncated, so a key straddling a truncation boundary can never
 * leave a partial key behind. Caps (UTF-8 bytes): 64 KiB for prompts, replies, thinking and tool
 * input/output, 2 KiB for error messages, subagent role/type and `truncatedFields`, 4 KiB for
 * `toolCalls`, 256 for tool span names and T3 correlation fields.
 *
 * Deterministic IDs (sha256 prefixes of these seeds):
 *   root trace / turn span:  `turn-trace:<root>:<turnStart>` / `turn-span:<root>:<turnStart>`
 *   root generation:         `turn-gen:<root>:<turnStart>:<responseStep>`
 *   tool (root or subagent): `tool:<owner>:<resultStep>`
 *   subagent segment span:   `subagent-span:<child>:<segmentStart>` (trace = anchor's trace)
 *   subagent generation:     `subagent-gen:<child>:<responseStep>`
 *
 * `langfuse.session.id` is always the root conversation ID. With `captureIo: false` no prompt,
 * reply, thinking, tool name/arguments/output/exit code/error text, skill name or subagent
 * instruction/role/ID is included. T3 delegation metadata is sent in both modes.
 *
 * Subagent segments need an anchor (`options.anchors[segmentIndex]`, with a trace ID); segments
 * without one produce no units. The segment span's parent is the anchor's tool span
 * (`tool:<parent>:<anchorStep>`) with `captureIo`, else the anchor's container span.
 *
 * `options.exportContext` (see `resolveExportContext`) describes the environment of the export.
 * Its `release` is set as `langfuse.release` on every span, whatever `captureIo` is. Its
 * `releaseStatus` goes into the metadata of header spans only: observation and trace metadata of
 * a turn span, observation metadata of a subagent span. With `captureIo`, its
 * `skillsAvailableJson` is set as `langfuse.observation.skills_available` on every generation
 * and on each `DONE` `read_file` tool span whose `Path` lies inside an available skill's
 * directory (see `isAvailableSkillPath`, names from `skillNames`); tool arguments are exported
 * unchanged either way.
 *
 * `options.environment` is set as `langfuse.environment` on every span, whatever `captureIo` is.
 * @param {Array<TranscriptTurn | SubagentSegment>} groups
 * @param {{
 *   conversationId: string,
 *   workspacePaths?: string[],
 *   modelName?: string,
 *   lastUserInput?: string,
 *   openingUserInput?: string,
 *   rootConversationId?: string,
 *   parentConversationId?: string,
 *   depth?: number,
 *   role?: string | null,
 *   typeName?: string | null,
 * }} context
 * @param {{
 *   traceName?: string,
 *   turnSpanName?: string,
 *   generationName?: string,
 *   agentName?: string,
 *   captureIo?: boolean,
 *   afterStepIndex?: number,
 *   anchors?: Array<SegmentAnchor | null | undefined>,
 *   publicKey?: string,
 *   secretKey?: string,
 *   environment?: string,
 *   exportContext?: { release?: string, releaseStatus?: string, skillsAvailableJson?: string, skillNames?: string[] },
 * }} [options]
 * @returns {{ units: ConversationUnit[], index: ConversationIndex }}
 */
export function buildConversationUnits(groups, context = {}, options = {}) {
  const {
    traceName = DEFAULT_NAMES.traceName,
    turnSpanName = DEFAULT_NAMES.turnSpanName,
    generationName = DEFAULT_NAMES.generationName,
    agentName = DEFAULT_NAMES.agentName,
    captureIo = true,
  } = options;
  const redact = createSecretRedactor(options);
  /** Redact the whole text first, then truncate, so no fragment of a key survives the cut. */
  const capture = (value, maxBytes) => truncateUtf8(redact(typeof value === "string" ? value : ""), maxBytes);
  const afterStepIndex = Number.isInteger(options.afterStepIndex) ? options.afterStepIndex : -1;
  const { conversationId, workspacePaths, modelName, lastUserInput } = context;
  const parentConversationId = nonEmptyString(context.parentConversationId);
  const isSubagent = parentConversationId !== null;
  const rootConversationId = isSubagent ? nonEmptyString(context.rootConversationId) || conversationId : conversationId;
  const depth = isSubagent && Number.isInteger(context.depth) ? context.depth : 0;
  const anchors = isSubagent && Array.isArray(options.anchors) ? options.anchors : [];
  const groupList = (Array.isArray(groups) ? groups : []).filter((group) => group && Array.isArray(group.entries));
  const worker = isSubagent ? {} : t3WorkerMetadata(groupList, context);
  const effectiveAgentName =
    worker.delegated && typeof agentName === "string" ? agentName.replace(/-controller$/i, "-worker") : agentName;
  const workerMetadata = captureT3Metadata(worker, capture);
  const workspacePathsJson = JSON.stringify(Array.isArray(workspacePaths) ? workspacePaths : []);
  const sessionAttributes = { "langfuse.session.id": rootConversationId, "session.id": rootConversationId };
  const exportContext = options.exportContext && typeof options.exportContext === "object" ? options.exportContext : {};
  const release = nonEmptyString(redact(exportContext.release));
  const releaseAttributes = release ? { "langfuse.release": release } : {};
  const environment = nonEmptyString(options.environment);
  const environmentAttributes = environment ? { "langfuse.environment": environment } : {};
  const releaseStatus = nonEmptyString(exportContext.releaseStatus);
  const skillsAvailableJson = captureIo ? nonEmptyString(exportContext.skillsAvailableJson) : null;
  const skillsAttributes = skillsAvailableJson ? { [SKILLS_AVAILABLE_ATTRIBUTE]: skillsAvailableJson } : {};
  const availableSkillNames = new Set(
    skillsAvailableJson && Array.isArray(exportContext.skillNames)
      ? exportContext.skillNames.filter((name) => typeof name === "string")
      : [],
  );

  const parsedGenerics = new Map();
  const parsedGeneric = (entry) => {
    let parsed = parsedGenerics.get(entry);
    if (!parsed) {
      parsed = parseGenericContent(entry.content, entry.created_at);
      parsedGenerics.set(entry, parsed);
    }
    return parsed;
  };

  const toolsByPlanner = new Map();
  for (const match of matchToolResults(groupList.flatMap((group) => group.entries))) {
    const toolName = nonEmptyString(match.toolCall?.name);
    const status = sanitizeToolStatus(match.generic.status);
    const parsed = parsedGeneric(match.generic);
    let decodedArgs = null;
    const tool = {
      ...match,
      toolName,
      status,
      parsed,
      exitCode: Number.isInteger(match.generic.exit_code) ? match.generic.exit_code : null,
      args: () => (decodedArgs ??= decodeToolArgs(match.toolCall?.args)),
      invokedConversationId: toolName === "invoke_subagent" && status === "DONE" ? extractInvokedConversationId(parsed.body) : null,
    };
    tool.skillName = toolName === "read_file" ? extractSkillName(toolName, status, tool.args()) : null;
    tool.readsAvailableSkill =
      toolName === "read_file" &&
      status === "DONE" &&
      availableSkillNames.size > 0 &&
      Object.hasOwn(tool.args(), "Path") &&
      isAvailableSkillPath(tool.args().Path, availableSkillNames);
    const list = toolsByPlanner.get(match.planner);
    if (list) {
      list.push(tool);
    } else {
      toolsByPlanner.set(match.planner, [tool]);
    }
  }

  /** @type {ConversationIndex} */
  const index = {
    invokes: new Map(),
    deliveries: new Map(),
    maxTimestampMs: null,
  };
  const units = [];

  for (let g = 0; g < groupList.length; g += 1) {
    const group = groupList[g];
    const responses = Array.isArray(group.responses) ? group.responses : [];
    const segmentIndex = isSubagent ? (Number.isInteger(group.segmentIndex) ? group.segmentIndex : g) : null;
    const anchor = isSubagent ? anchors[segmentIndex] : null;

    let container;
    if (isSubagent) {
      container = {
        traceId: anchor && typeof anchor.traceId === "string" ? anchor.traceId : null,
        containerSpanId: deterministicOtlpSpanId(`subagent-span:${conversationId}:${group.startStepIndex}`),
        turnKey: `subagent:${conversationId}:${group.startStepIndex}`,
      };
    } else {
      const seed = `${conversationId}:${group.startStepIndex}`;
      container = {
        traceId: deterministicOtlpTraceId(`turn-trace:${seed}`),
        containerSpanId: deterministicOtlpSpanId(`turn-span:${seed}`),
        turnKey: `turn:${seed}`,
      };
    }

    const entryPositions = new Map();
    let groupEndMs = Number.NaN;
    group.entries.forEach((entry, position) => {
      entryPositions.set(entry, position);
      groupEndMs = maxMs(groupEndMs, timestampMs(entry?.created_at));
      if (entry?.type === "GENERIC") {
        groupEndMs = maxMs(groupEndMs, timestampMs(parsedGeneric(entry).endTime));
      }
    });
    index.maxTimestampMs = maxMs(index.maxTimestampMs ?? Number.NaN, groupEndMs);
    if (!Number.isFinite(index.maxTimestampMs)) {
      index.maxTimestampMs = null;
    }

    const tools = group.entries.flatMap((entry) => (entry?.type === "PLANNER_RESPONSE" ? toolsByPlanner.get(entry) ?? [] : []));
    for (const tool of tools) {
      if (tool.status !== "DONE") {
        continue;
      }
      const location = { anchorStep: tool.stepIndex, traceId: container.traceId, containerSpanId: container.containerSpanId };
      if (tool.invokedConversationId && !index.invokes.has(tool.invokedConversationId)) {
        const args = tool.args();
        index.invokes.set(tool.invokedConversationId, {
          ...location,
          role: nonEmptyString(args.Role),
          typeName: nonEmptyString(args.TypeName),
        });
      }
      if (tool.toolName === "send_message") {
        const recipient = tool.args().Recipient;
        if (typeof recipient === "string" && CONVERSATION_ID_RE.test(recipient)) {
          const startMs = timestampMs(tool.parsed.startTime);
          const list = index.deliveries.get(recipient) ?? [];
          list.push({ ...location, timestampMs: Number.isFinite(startMs) ? startMs : null });
          index.deliveries.set(recipient, list);
        }
      }
    }

    if (container.traceId === null) {
      continue; // Unanchored (deferred) subagent segment: indexed, but nothing to export yet.
    }

    const groupStartTime =
      nonEmptyString(isSubagent ? group.entries[0]?.created_at : group.userEntry?.created_at) ||
      nonEmptyString(responses[0]?.created_at) ||
      new Date().toISOString();
    const groupEndTime = Number.isFinite(groupEndMs) ? groupEndMs : groupStartTime;
    // Redacted once in full here; it is reused (and truncated) by the header and generations.
    const inputText = redact(
      isSubagent
        ? typeof group.messageBody === "string"
          ? group.messageBody
          : ""
        : group.userText || (typeof lastUserInput === "string" ? lastUserInput : ""),
    );
    const lastResponseModel = nonEmptyString(responses[responses.length - 1]?.model);
    const effectiveModelName = isSubagent ? lastResponseModel : nonEmptyString(modelName) || lastResponseModel;
    const tags = captureIo ? skillTags(tools.map((tool) => tool.skillName)) : [];

    let headerSpan = null;
    const header = () => {
      if (headerSpan) {
        return headerSpan;
      }
      const finalReply = capture(lastNonEmpty(responses, "content") ?? "", MAX_FIELD_BYTES);
      const input = capture(inputText, MAX_FIELD_BYTES);
      const tagAttributes = tags.length > 0 ? { "langfuse.trace.tags": tags } : {};
      if (isSubagent) {
        headerSpan = buildOtlpSpan({
          traceId: container.traceId,
          spanId: container.containerSpanId,
          parentSpanId: captureIo
            ? deterministicOtlpSpanId(`tool:${parentConversationId}:${anchor.anchorStep}`)
            : anchor.containerSpanId,
          name: SUBAGENT_SPAN_NAME,
          startTime: groupStartTime,
          endTime: groupEndTime,
          attributes: {
            ...sessionAttributes,
            ...releaseAttributes,
            ...environmentAttributes,
            "langfuse.observation.type": "agent",
            ...(captureIo
              ? { "langfuse.observation.input": input, "langfuse.observation.output": finalReply, ...tagAttributes }
              : {}),
            ...prefixMetadata("langfuse.observation.metadata.", {
              source: "antigravity",
              agent: effectiveAgentName,
              modelName: effectiveModelName,
              ...(captureIo
                ? {
                    subagentConversationId: conversationId,
                    parentConversationId,
                    role: nonEmptyString(context.role) && capture(context.role, MAX_STATUS_MESSAGE_BYTES),
                    typeName: nonEmptyString(context.typeName) && capture(context.typeName, MAX_STATUS_MESSAGE_BYTES),
                    anchor: anchor.anchor,
                  }
                : {}),
              depth,
              segmentIndex,
              releaseStatus,
            }),
          },
        });
      } else {
        headerSpan = buildOtlpSpan({
          traceId: container.traceId,
          spanId: container.containerSpanId,
          name: turnSpanName,
          startTime: groupStartTime,
          endTime: groupEndTime,
          attributes: {
            "langfuse.trace.name": traceName,
            ...sessionAttributes,
            ...releaseAttributes,
            ...environmentAttributes,
            "langfuse.observation.type": "agent",
            ...(captureIo
              ? {
                  "langfuse.trace.input": input,
                  "langfuse.trace.output": finalReply,
                  "langfuse.observation.input": input,
                  "langfuse.observation.output": finalReply,
                  ...tagAttributes,
                }
              : {}),
            ...prefixMetadata("langfuse.observation.metadata.", {
              source: "antigravity",
              agent: effectiveAgentName,
              ...workerMetadata,
              modelName: effectiveModelName,
              workspacePaths: workspacePathsJson,
              releaseStatus,
            }),
            ...prefixMetadata("langfuse.trace.metadata.", {
              source: "antigravity",
              modelName: effectiveModelName,
              workspacePaths: workspacePathsJson,
              releaseStatus,
            }),
          },
        });
      }
      return headerSpan;
    };

    const pushUnit = (stepIndex, span, invokedSubagentId = null) => {
      units.push({
        conversationId,
        turnKey: container.turnKey,
        headerSpan: header(),
        span,
        stepIndex,
        invokedSubagentId,
        segmentIndex,
        segmentStartStepIndex: isSubagent ? group.startStepIndex : null,
      });
    };
    const subagentMetadata = (withId) => (isSubagent ? { ...(withId ? { subagentConversationId: conversationId } : {}), depth } : {});

    for (let rIdx = 0; rIdx < responses.length; rIdx += 1) {
      const resp = responses[rIdx];
      const respStep = Number.isInteger(resp.step_index) ? resp.step_index : rIdx;
      if (respStep <= afterStepIndex) {
        continue; // Exported by an earlier Stop.
      }
      // rIdx and neighbouring entries come from the whole turn/segment, so a generation looks the
      // same whether it is exported together with its turn or as a later follow-up.
      const position = entryPositions.get(resp);
      const nextEntry = position === undefined ? null : group.entries[position + 1];
      const genStartTime = nonEmptyString(resp.created_at) || groupStartTime;
      const genEndTime = nonEmptyString(nextEntry?.created_at) || genStartTime;
      const parsedModel = parseAgyModel(nonEmptyString(resp.model) || effectiveModelName || "");

      let io = {};
      let captured = {};
      if (captureIo) {
        const toolCalls = Array.isArray(resp.tool_calls)
          ? resp.tool_calls.map((tc) => (tc && typeof tc.name === "string" ? tc.name : null)).filter(Boolean)
          : [];
        const genInput = rIdx === 0 ? inputText : { turnUserInput: inputText, stepIndex: respStep };
        const genOutput =
          typeof resp.content === "string" && resp.content.length > 0 ? resp.content : toolCalls.length > 0 ? { toolCalls } : "";
        io = {
          "langfuse.observation.input": capture(typeof genInput === "string" ? genInput : JSON.stringify(genInput), MAX_FIELD_BYTES),
          "langfuse.observation.output": capture(typeof genOutput === "string" ? genOutput : JSON.stringify(genOutput), MAX_FIELD_BYTES),
        };
        captured = {
          toolCalls: capture(JSON.stringify(toolCalls), MAX_TOOL_CALLS_BYTES),
          thinking: nonEmptyString(resp.thinking) ? capture(resp.thinking, MAX_FIELD_BYTES) : null,
          truncatedFields:
            Array.isArray(resp.truncated_fields) && resp.truncated_fields.length > 0
              ? capture(JSON.stringify(resp.truncated_fields), MAX_TRUNCATED_FIELDS_BYTES)
              : null,
        };
      }

      pushUnit(
        respStep,
        buildOtlpSpan({
          traceId: container.traceId,
          spanId: isSubagent
            ? deterministicOtlpSpanId(`subagent-gen:${conversationId}:${respStep}`)
            : deterministicOtlpSpanId(`turn-gen:${conversationId}:${group.startStepIndex}:${respStep}`),
          parentSpanId: container.containerSpanId,
          name: generationName,
          startTime: genStartTime,
          endTime: genEndTime,
          attributes: {
            ...sessionAttributes,
            ...releaseAttributes,
            ...environmentAttributes,
            "langfuse.observation.type": "generation",
            ...skillsAttributes,
            "langfuse.observation.model.name": parsedModel.model,
            "langfuse.observation.usage_details": JSON.stringify({
              input: tokenCount(resp.input_tokens),
              output: tokenCount(resp.output_tokens),
              cache_read: tokenCount(resp.cache_read_tokens),
            }),
            ...io,
            ...prefixMetadata("langfuse.observation.metadata.", {
              agent: effectiveAgentName,
              ...workerMetadata,
              variant: parsedModel.variant,
              source: "antigravity",
              ...captured,
              ...subagentMetadata(captureIo),
            }),
          },
        }),
      );
    }

    for (const tool of tools) {
      if (tool.stepIndex <= afterStepIndex) {
        continue;
      }
      const { generic, parsed, status, exitCode } = tool;
      let level = null;
      let statusMessage = null;
      let otlpStatus = {};
      if (status === "ERROR") {
        level = "ERROR";
        otlpStatus = { code: OTLP_STATUS_CODE_ERROR };
        if (captureIo) {
          statusMessage = capture(nonEmptyString(generic.error) || parsed.body || "Tool step failed", MAX_STATUS_MESSAGE_BYTES);
          otlpStatus = { code: OTLP_STATUS_CODE_ERROR, message: statusMessage };
        }
      } else if (status === "CANCELED") {
        level = "WARNING";
        statusMessage = "Step was canceled";
      } else if (status === "DONE" && captureIo && exitCode !== null && exitCode !== 0) {
        level = "WARNING";
        statusMessage = `Exit code ${exitCode}`;
      }

      pushUnit(
        tool.stepIndex,
        buildOtlpSpan({
          traceId: container.traceId,
          spanId: deterministicOtlpSpanId(`tool:${conversationId}:${tool.stepIndex}`),
          parentSpanId: container.containerSpanId,
          name: captureIo ? capture(tool.toolName || "unknown_tool", MAX_NAME_BYTES) : ANONYMOUS_TOOL_SPAN_NAME,
          startTime: parsed.startTime,
          endTime: parsed.endTime,
          status: otlpStatus,
          attributes: {
            ...sessionAttributes,
            ...releaseAttributes,
            ...environmentAttributes,
            "langfuse.observation.type": "tool",
            ...(tool.readsAvailableSkill ? skillsAttributes : {}),
            ...(captureIo
              ? {
                  "langfuse.observation.input": capture(JSON.stringify(tool.args()), MAX_FIELD_BYTES),
                  "langfuse.observation.output": capture(parsed.body, MAX_FIELD_BYTES),
                }
              : {}),
            "langfuse.observation.level": level,
            "langfuse.observation.status_message": statusMessage,
            ...prefixMetadata("langfuse.observation.metadata.", {
              source: "antigravity",
              agent: effectiveAgentName,
              ...captureT3Metadata(extractT3DelegationResult(tool.toolName, tool.args, parsed.body), capture),
              stepIndex: tool.stepIndex,
              plannerStepIndex: tool.plannerStepIndex,
              toolCallIndex: tool.toolCallIndex,
              status,
              ...(captureIo
                ? {
                    exitCode,
                    truncatedFields:
                      Array.isArray(generic.truncated_fields) && generic.truncated_fields.length > 0
                        ? capture(JSON.stringify(generic.truncated_fields), MAX_TRUNCATED_FIELDS_BYTES)
                        : null,
                    invokedConversationId: tool.invokedConversationId,
                  }
                : {}),
              ...subagentMetadata(captureIo),
            }),
          },
        }),
        tool.invokedConversationId,
      );
    }
  }

  for (const list of index.deliveries.values()) {
    list.sort((a, b) => a.anchorStep - b.anchorStep);
  }
  units.sort((a, b) => a.stepIndex - b.stepIndex);
  return { units, index };
}

/**
 * Build the OTLP spans of a root conversation's turns: for every new unit (see
 * `buildConversationUnits`) its turn root span (once per turn, first) followed by the unit's span.
 * Kept for callers of the original API. `options.environment` is set as `langfuse.environment`
 * on every span, whatever `captureIo` is.
 * @param {TranscriptTurn[]} turns
 * @param {{ conversationId: string, workspacePaths?: string[], modelName?: string, lastUserInput?: string, openingUserInput?: string }} context
 * @param {{
 *   traceName?: string,
 *   turnSpanName?: string,
 *   generationName?: string,
 *   agentName?: string,
 *   captureIo?: boolean,
 *   afterStepIndex?: number,
 *   environment?: string,
 * }} [options]
 * @returns {{ spans: Array<Record<string, unknown>>, emittedTurns: number, maxStepIndex: number | null }}
 *   `maxStepIndex` is the highest exported step (null when nothing is new)
 */
export function buildTurnsSpans(turns, context = {}, options = {}) {
  const { units } = buildConversationUnits(turns, context, options);
  const spans = [];
  const emitted = new Set();
  let maxStepIndex = null;
  for (const unit of units) {
    if (!emitted.has(unit.turnKey)) {
      emitted.add(unit.turnKey);
      spans.push(unit.headerSpan);
    }
    spans.push(unit.span);
    maxStepIndex = unit.stepIndex;
  }
  return { spans, emittedTurns: emitted.size, maxStepIndex };
}
