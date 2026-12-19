import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getHomeDir, resolveLangfuseConfig } from "./config.mjs";
import { buildOtlpTracesPayload, postOtlpTraces, redactLangfuseSecrets } from "./otlp.mjs";
import { buildTurnsSpans, groupTranscriptTurns, parseTranscriptJsonl } from "./transcript.mjs";

export const CONVERSATION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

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
 * Validate a conversationId strictly so it can never escape the cursor directory.
 * @param {unknown} conversationId
 * @returns {boolean}
 */
export function isValidConversationId(conversationId) {
  return typeof conversationId === "string" && CONVERSATION_ID_RE.test(conversationId);
}

/**
 * Directory for per-conversation export cursors:
 * `${XDG_STATE_HOME:-~/.local/state}/antigravity-langfuse-plugin/langfuse-cursors`.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function getCursorDir(env = process.env) {
  const stateHome =
    typeof env.XDG_STATE_HOME === "string" && env.XDG_STATE_HOME.trim().length > 0
      ? env.XDG_STATE_HOME.trim()
      : path.join(getHomeDir(env), ".local", "state");
  return path.join(stateHome, "antigravity-langfuse-plugin", "langfuse-cursors");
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
 * Read a cursor `{ lastStepIndex }`; missing or unreadable cursors start at -1.
 * @param {string} cursorPath
 * @returns {{ lastStepIndex: number }}
 */
export function readCursor(cursorPath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(cursorPath, "utf8"));
    if (parsed && typeof parsed === "object" && Number.isInteger(parsed.lastStepIndex) && parsed.lastStepIndex >= -1) {
      return { lastStepIndex: parsed.lastStepIndex };
    }
  } catch {
    // Missing or unreadable cursor: start fresh. Deterministic IDs make a re-export idempotent.
  }
  return { lastStepIndex: -1 };
}

/**
 * Atomically write a cursor file (directory mode 0700, file mode 0600) via temp file + rename.
 * @param {string} cursorPath
 * @param {number} lastStepIndex
 */
export function writeCursorAtomic(cursorPath, lastStepIndex) {
  const cursorDir = path.dirname(cursorPath);
  fs.mkdirSync(cursorDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(cursorDir, 0o700);

  const tmpPath = path.join(
    cursorDir,
    `.${path.basename(cursorPath, ".json")}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`,
  );
  const body = `${JSON.stringify({ lastStepIndex, updatedAt: new Date().toISOString() }, null, 2)}\n`;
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

/**
 * Export the transcript turns that are new since the conversation's cursor to Langfuse.
 * The cursor advances only after Langfuse cleanly accepts the spans, so failed exports are
 * retried on the next Stop. Never throws; errors are returned credential-redacted.
 * @param {{
 *   conversationId?: string,
 *   transcriptPath?: string,
 *   workspacePaths?: string[],
 *   modelName?: string,
 *   lastUserInput?: string,
 *   hookEventName?: string,
 * }} payload Antigravity Stop hook payload
 * @param {{ env?: NodeJS.ProcessEnv }} [options]
 * @returns {Promise<SyncResult>}
 */
export async function syncTranscriptToLangfuse(payload, { env = process.env } = {}) {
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
    const cursor = readCursor(cursorPath);

    let transcriptText;
    try {
      transcriptText = fs.readFileSync(transcriptPath, "utf8");
    } catch (err) {
      return result({
        lastStepIndex: cursor.lastStepIndex,
        skipped: "unreadable_transcript",
        error: redactLangfuseSecrets(`Cannot read transcript (${err?.code || "unknown error"}).`, config),
      });
    }

    // Group the whole transcript before applying the cursor: a Stop can fire several times
    // within one user turn, and responses appended after an earlier export still belong to
    // the turn that started before the cursor.
    const entries = parseTranscriptJsonl(transcriptText).filter((entry) => Number.isInteger(entry.step_index));
    const { spans, emittedTurns, maxStepIndex } = buildTurnsSpans(
      groupTranscriptTurns(entries),
      { conversationId, workspacePaths, modelName, lastUserInput },
      { ...config, afterStepIndex: cursor.lastStepIndex },
    );
    if (emittedTurns === 0 || spans.length === 0 || maxStepIndex === null) {
      return result({ lastStepIndex: cursor.lastStepIndex, skipped: "no_new_turns" });
    }

    // Throws on transport errors, non-2xx and unclean 2xx acknowledgements: the cursor
    // advances ONLY after Langfuse cleanly accepts the spans.
    await postOtlpTraces(config, buildOtlpTracesPayload(spans));
    writeCursorAtomic(cursorPath, maxStepIndex);

    return { synced: true, turnsCount: emittedTurns, spansCount: spans.length, lastStepIndex: maxStepIndex };
  } catch (err) {
    return result({ error: redactLangfuseSecrets(err instanceof Error ? err.message : String(err), config) });
  }
}
