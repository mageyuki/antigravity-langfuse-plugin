import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const HOOK_SCRIPT = path.join(REPO_ROOT, "hooks", "langfuse-stop.mjs");
export const OTLP_PATH = "/api/public/otel/v1/traces";

/** Create a temp directory removed after the test. */
export function makeTempDir(t, prefix = "agy-lf-test-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * Build an env object rooted in `tmpDir`. It never inherits the developer's real
 * HOME, XDG_* or LANGFUSE_* variables, so tests cannot read live config or credentials.
 */
export function isolatedEnv(tmpDir, extra = {}) {
  return {
    HOME: path.join(tmpDir, "home"),
    XDG_CONFIG_HOME: path.join(tmpDir, "xdg-config"),
    XDG_STATE_HOME: path.join(tmpDir, "xdg-state"),
    ...extra,
  };
}

export function writeJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(value), "utf8");
}

export function writeJsonl(filePath, entries) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`, "utf8");
}

/** Handler replying with a fixed status and a string or byte body. */
export function reply(status, body = "{}", headers = { "Content-Type": "application/json" }) {
  return (req, res) => {
    res.writeHead(status, headers);
    res.end(body);
  };
}

/**
 * Loopback HTTP server on port 0 recording every request. The handler runs after the
 * request body has been read and can be swapped with `setHandler`.
 */
export async function startServer(t, handler = reply(200, "{}")) {
  const requests = [];
  let current = handler;
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      let body = null;
      try {
        body = raw ? JSON.parse(raw) : null;
      } catch {
        body = raw;
      }
      requests.push({ method: req.method, url: req.url, headers: req.headers, raw, body });
      current(req, res);
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    requests,
    setHandler(next) {
      current = next;
    },
  };
}

/** Run the Stop hook CLI as Antigravity does: JSON on stdin, `{}` expected on stdout. */
export function runHookCli(stdinText, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [HOOK_SCRIPT], {
      env: { PATH: process.env.PATH ?? "", ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const stdout = [];
    const stderr = [];
    child.stdout.on("data", (chunk) => stdout.push(chunk));
    child.stderr.on("data", (chunk) => stderr.push(chunk));
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({
        code,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
      });
    });
    child.stdin.end(stdinText);
  });
}

/** Return the spans of the single resource/scope in an OTLP/HTTP JSON request body. */
export function otlpSpans(body) {
  if (body.resourceSpans.length !== 1 || body.resourceSpans[0].scopeSpans.length !== 1) {
    throw new Error("expected exactly one resourceSpans entry with one scopeSpans entry");
  }
  return body.resourceSpans[0].scopeSpans[0].spans;
}

/** Map OTLP attributes to `{ key: stringValue }`, failing on non-string or duplicate attributes. */
export function stringAttrs(span) {
  const out = {};
  for (const attr of span.attributes) {
    const kinds = Object.keys(attr.value);
    if (kinds.length !== 1 || kinds[0] !== "stringValue") {
      throw new Error(`${attr.key} must be a single stringValue`);
    }
    if (Object.hasOwn(out, attr.key)) {
      throw new Error(`duplicate attribute ${attr.key}`);
    }
    out[attr.key] = attr.value.stringValue;
  }
  return out;
}

/**
 * Map OTLP attributes to plain values: stringValue -> string, intValue -> number, boolValue ->
 * boolean, doubleValue -> number, arrayValue -> string[]. Fails on unknown kinds or duplicate keys.
 */
export function attrValues(span) {
  const out = {};
  for (const attr of span.attributes) {
    const kinds = Object.keys(attr.value);
    if (kinds.length !== 1) {
      throw new Error(`${attr.key} must have exactly one value kind`);
    }
    if (Object.hasOwn(out, attr.key)) {
      throw new Error(`duplicate attribute ${attr.key}`);
    }
    const [kind] = kinds;
    const value = attr.value[kind];
    if (kind === "stringValue" || kind === "boolValue" || kind === "doubleValue") {
      out[attr.key] = value;
    } else if (kind === "intValue") {
      out[attr.key] = Number(value);
    } else if (kind === "arrayValue") {
      out[attr.key] = value.values.map((item) => {
        if (Object.keys(item).length !== 1 || typeof item.stringValue !== "string") {
          throw new Error(`${attr.key} must be an array of stringValues`);
        }
        return item.stringValue;
      });
    } else {
      throw new Error(`${attr.key} has unsupported kind ${kind}`);
    }
  }
  return out;
}

export function isoToNano(iso) {
  return `${Date.parse(iso)}000000`;
}

/** Write `<brainDir>/<conversationId>/.system_generated/logs/transcript.jsonl` and return its path. */
export function writeBrainTranscript(brainDir, conversationId, entries) {
  const transcriptPath = path.join(brainDir, conversationId, ".system_generated", "logs", "transcript.jsonl");
  writeJsonl(transcriptPath, entries);
  return transcriptPath;
}

// Antigravity transcript entry builders, shaped like real `transcript.jsonl` lines.
const BASE_MS = Date.parse("2026-12-18T12:00:00Z");

/** ISO timestamp `sec` seconds after 2026-12-18T12:00:00Z. */
export function at(sec) {
  return new Date(BASE_MS + sec * 1000).toISOString();
}

export function userInput(step, sec, content) {
  return { step_index: step, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: at(sec), content };
}

export function plannerResponse(step, sec, fields = {}) {
  return {
    step_index: step,
    source: "MODEL",
    type: "PLANNER_RESPONSE",
    status: "DONE",
    created_at: at(sec),
    model: "gemini-4-neon-high",
    input_tokens: 100,
    output_tokens: 10,
    ...fields,
  };
}

/** Tool call with JSON-encoded argument values, as Antigravity records them. */
export function toolCall(name, args = {}) {
  return { name, args: Object.fromEntries(Object.entries(args).map(([key, value]) => [key, JSON.stringify(value)])) };
}

/** `GENERIC` tool result with the `Created At:` / `Completed At:` header. */
export function toolResult(step, sec, body, { status = "DONE", durationSec = 1, ...extra } = {}) {
  return {
    step_index: step,
    source: "MODEL",
    type: "GENERIC",
    status,
    created_at: at(sec),
    content: `Created At: ${at(sec)}\nCompleted At: ${at(sec + durationSec)}\n${body}`,
    ...extra,
  };
}

/** Body of a `DONE` `invoke_subagent` result (spacing as in real transcripts). */
export function invokeResultBody(childId, logAbsoluteUri = `file:///unused/${childId}/transcript.jsonl`) {
  return [
    "Created the following subagent:",
    "{",
    `  "conversationId":  "${childId}",`,
    `  "logAbsoluteUri":  "${logAbsoluteUri}",`,
    '  "workspaceUris":  []',
    "}",
    "The subagent will send you a message when it has completed its task or requires guidance.",
  ].join("\n");
}

/** Inter-agent `SYSTEM_MESSAGE` as delivered by `invoke_subagent` / `send_message`. */
export function systemMessage(step, sec, sender, body) {
  return {
    step_index: step,
    source: "SYSTEM",
    type: "SYSTEM_MESSAGE",
    status: "DONE",
    created_at: at(sec),
    content:
      "The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.\n\n" +
      `<SYSTEM_MESSAGE>\n[Message] timestamp=${at(sec)} sender=${sender} priority=MESSAGE_PRIORITY_HIGH content=${body}\n</SYSTEM_MESSAGE>`,
  };
}
