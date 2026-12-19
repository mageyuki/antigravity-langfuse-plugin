import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { syncTranscriptToLangfuse } from "../src/sync.mjs";
import {
  OTLP_PATH,
  isoToNano,
  isolatedEnv,
  makeTempDir,
  otlpSpans,
  reply,
  startServer,
  stringAttrs,
  writeJson,
  writeJsonl,
} from "./helpers.mjs";

const PUBLIC_KEY = "pk-lf-sync";
const SECRET_KEY = "sk-lf-sync-secret";
const BASIC_TOKEN = Buffer.from(`${PUBLIC_KEY}:${SECRET_KEY}`, "utf8").toString("base64");
const CONVERSATION_ID = "conv_abc-123";
const WORKSPACES = ["/workspace/demo"];

const TURN_1 = [
  { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: "2026-12-18T12:00:00Z", content: "Check status" },
  {
    step_index: 1,
    source: "MODEL",
    type: "PLANNER_RESPONSE",
    created_at: "2026-12-18T12:00:01Z",
    model: "gemini-4-neon-high",
    input_tokens: 1200,
    cache_read_tokens: 400,
    output_tokens: 80,
    tool_calls: [{ name: "read_file", args: { path: "a.txt" } }],
  },
  { step_index: 2, source: "MODEL", type: "GENERIC", created_at: "2026-12-18T12:00:02Z", content: "tool output" },
  {
    step_index: 3,
    source: "MODEL",
    type: "PLANNER_RESPONSE",
    created_at: "2026-12-18T12:00:03Z",
    model: "gemini-4-neon-high",
    input_tokens: 1500,
    cache_read_tokens: 1100,
    output_tokens: 95,
    content: "Everything is green.",
  },
];

const TURN_2 = [
  { step_index: 4, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: "2026-12-18T12:05:00Z", content: "Second question" },
  {
    step_index: 5,
    source: "MODEL",
    type: "PLANNER_RESPONSE",
    created_at: "2026-12-18T12:05:02Z",
    model: "claude-opus-5-5-xhigh",
    input_tokens: 500,
    output_tokens: 42,
    content: "Second answer.",
  },
];

/** Independent derivation of the documented deterministic ID scheme (sha256 prefix). */
function sha256Hex(seed, hexLength) {
  return crypto.createHash("sha256").update(seed, "utf8").digest("hex").slice(0, hexLength);
}

async function setup(t, { configFile, env: extraEnv = {} } = {}) {
  const tmp = makeTempDir(t);
  const server = await startServer(t);
  const env = isolatedEnv(tmp, {
    LANGFUSE_BASE_URL: server.baseUrl,
    LANGFUSE_PUBLIC_KEY: PUBLIC_KEY,
    LANGFUSE_SECRET_KEY: SECRET_KEY,
    ...extraEnv,
  });
  if (configFile) {
    writeJson(path.join(env.XDG_CONFIG_HOME, "antigravity-langfuse", "config.json"), configFile);
  }
  const transcriptPath = path.join(tmp, "transcript.jsonl");
  writeJsonl(transcriptPath, TURN_1);
  const stateDir = path.join(env.XDG_STATE_HOME, "antigravity-langfuse-plugin");
  const cursorDir = path.join(stateDir, "langfuse-cursors");
  const payload = {
    conversationId: CONVERSATION_ID,
    transcriptPath,
    workspacePaths: WORKSPACES,
    modelName: "gemini-4-neon-high",
    lastUserInput: "Check status",
    hookEventName: "Stop",
  };
  return { server, env, transcriptPath, stateDir, cursorDir, cursorFile: path.join(cursorDir, `${CONVERSATION_ID}.json`), payload };
}

test("each user turn becomes one OTLP v4 trace with deterministic IDs, and the cursor makes re-runs idempotent", async (t) => {
  const { server, env, transcriptPath, cursorDir, cursorFile, payload } = await setup(t);

  const first = await syncTranscriptToLangfuse(payload, { env });
  assert.deepEqual(first, { synced: true, turnsCount: 1, spansCount: 3, lastStepIndex: 3 });
  assert.equal(server.requests.length, 1);
  const [req] = server.requests;
  assert.equal(req.url, OTLP_PATH);
  assert.equal(req.headers.authorization, `Basic ${BASIC_TOKEN}`);
  assert.equal(req.headers["x-langfuse-ingestion-version"], "4");

  const [resourceSpan] = req.body.resourceSpans;
  assert.deepEqual(resourceSpan.resource.attributes, [
    { key: "service.name", value: { stringValue: "antigravity-langfuse-plugin" } },
  ]);
  assert.equal(resourceSpan.scopeSpans[0].scope.name, "antigravity-langfuse-plugin");

  const [turn, gen1, gen2] = otlpSpans(req.body);
  const seed = `${CONVERSATION_ID}:0`;
  assert.equal(turn.traceId, sha256Hex(`turn-trace:${seed}`, 32));
  assert.equal(turn.spanId, sha256Hex(`turn-span:${seed}`, 16));
  assert.equal(gen1.spanId, sha256Hex(`turn-gen:${seed}:1`, 16));
  assert.equal(gen2.spanId, sha256Hex(`turn-gen:${seed}:3`, 16));

  assert.equal(Object.hasOwn(turn, "parentSpanId"), false, "root span must omit parentSpanId");
  assert.equal(turn.name, "antigravity.turn");
  assert.equal(turn.kind, 1);
  assert.deepEqual(turn.status, {});
  assert.equal(turn.startTimeUnixNano, isoToNano("2026-12-18T12:00:00Z"));
  assert.equal(turn.endTimeUnixNano, isoToNano("2026-12-18T12:00:03Z"));
  const workspacesJson = JSON.stringify(WORKSPACES);
  assert.deepEqual(stringAttrs(turn), {
    "langfuse.trace.name": "antigravity.turn",
    "langfuse.session.id": CONVERSATION_ID,
    "session.id": CONVERSATION_ID,
    "langfuse.observation.type": "agent",
    "langfuse.trace.input": "Check status",
    "langfuse.trace.output": "Everything is green.",
    "langfuse.observation.input": "Check status",
    "langfuse.observation.output": "Everything is green.",
    "langfuse.observation.metadata.source": "antigravity",
    "langfuse.observation.metadata.agent": "antigravity",
    "langfuse.observation.metadata.modelName": "gemini-4-neon-high",
    "langfuse.observation.metadata.workspacePaths": workspacesJson,
    "langfuse.trace.metadata.source": "antigravity",
    "langfuse.trace.metadata.modelName": "gemini-4-neon-high",
    "langfuse.trace.metadata.workspacePaths": workspacesJson,
  });

  for (const gen of [gen1, gen2]) {
    assert.equal(gen.traceId, turn.traceId);
    assert.equal(gen.parentSpanId, turn.spanId);
    assert.equal(gen.name, "antigravity.generation");
    assert.equal(gen.kind, 1);
  }
  assert.equal(gen1.startTimeUnixNano, isoToNano("2026-12-18T12:00:01Z"));
  assert.equal(gen1.endTimeUnixNano, isoToNano("2026-12-18T12:00:02Z"));
  assert.deepEqual(stringAttrs(gen1), {
    "langfuse.session.id": CONVERSATION_ID,
    "session.id": CONVERSATION_ID,
    "langfuse.observation.type": "generation",
    "langfuse.observation.model.name": "gemini-4-neon",
    "langfuse.observation.usage_details": JSON.stringify({ input: 1200, output: 80, cache_read: 400 }),
    "langfuse.observation.input": "Check status",
    "langfuse.observation.output": JSON.stringify({ toolCalls: ["read_file"] }),
    "langfuse.observation.metadata.agent": "antigravity",
    "langfuse.observation.metadata.variant": "high",
    "langfuse.observation.metadata.source": "antigravity",
    "langfuse.observation.metadata.toolCalls": JSON.stringify(["read_file"]),
  });
  const gen2Attrs = stringAttrs(gen2);
  assert.equal(gen2Attrs["langfuse.observation.output"], "Everything is green.");
  assert.deepEqual(JSON.parse(gen2Attrs["langfuse.observation.input"]), { turnUserInput: "Check status", stepIndex: 3 });

  // Cursor: private directory/file under XDG_STATE_HOME, written only after acceptance.
  assert.equal(fs.statSync(cursorDir).mode & 0o777, 0o700);
  assert.equal(fs.statSync(cursorFile).mode & 0o777, 0o600);
  assert.equal(JSON.parse(fs.readFileSync(cursorFile, "utf8")).lastStepIndex, 3);
  assert.deepEqual(fs.readdirSync(cursorDir), [`${CONVERSATION_ID}.json`], "no temp files left behind");

  // Same transcript again: nothing new, no request.
  const second = await syncTranscriptToLangfuse(payload, { env });
  assert.equal(second.synced, false);
  assert.equal(second.skipped, "no_new_turns");
  assert.equal(server.requests.length, 1);

  // Appended turn: only the new turn is sent, as its own trace.
  writeJsonl(transcriptPath, [...TURN_1, ...TURN_2]);
  const third = await syncTranscriptToLangfuse({ ...payload, lastUserInput: "Second question" }, { env });
  assert.deepEqual(third, { synced: true, turnsCount: 1, spansCount: 2, lastStepIndex: 5 });
  const [turn2, turn2Gen] = otlpSpans(server.requests[1].body);
  assert.equal(turn2.traceId, sha256Hex(`turn-trace:${CONVERSATION_ID}:4`, 32));
  assert.equal(turn2Gen.parentSpanId, turn2.spanId);
  const turn2GenAttrs = stringAttrs(turn2Gen);
  assert.equal(turn2GenAttrs["langfuse.observation.model.name"], "claude-opus-5-5");
  assert.equal(turn2GenAttrs["langfuse.observation.metadata.variant"], "xhigh");
  assert.deepEqual(JSON.parse(turn2GenAttrs["langfuse.observation.usage_details"]), { input: 500, output: 42, cache_read: 0 });
});

test("responses appended to an already-exported turn are sent under the same trace without re-sending older ones", async (t) => {
  const { server, env, transcriptPath, cursorFile, payload } = await setup(t);
  const seed = `${CONVERSATION_ID}:0`;

  // Stop #1 fires mid-turn: the user input, a tool-calling response and its tool output.
  writeJsonl(transcriptPath, TURN_1.slice(0, 3));
  const first = await syncTranscriptToLangfuse(payload, { env });
  assert.deepEqual(first, { synced: true, turnsCount: 1, spansCount: 2, lastStepIndex: 2 });
  const [firstRoot, firstGen] = otlpSpans(server.requests[0].body);
  assert.equal(firstGen.spanId, sha256Hex(`turn-gen:${seed}:1`, 16));

  // Stop #2 in the same turn (no new USER_INPUT): the final response was appended.
  writeJsonl(transcriptPath, TURN_1);
  const second = await syncTranscriptToLangfuse(payload, { env });
  assert.deepEqual(second, { synced: true, turnsCount: 1, spansCount: 2, lastStepIndex: 3 });
  assert.equal(JSON.parse(fs.readFileSync(cursorFile, "utf8")).lastStepIndex, 3);

  const [root, gen] = otlpSpans(server.requests[1].body);
  assert.equal(root.traceId, firstRoot.traceId);
  assert.equal(root.spanId, firstRoot.spanId);
  assert.equal(Object.hasOwn(root, "parentSpanId"), false);
  assert.equal(root.startTimeUnixNano, isoToNano("2026-12-18T12:00:00Z"));
  assert.equal(root.endTimeUnixNano, isoToNano("2026-12-18T12:00:03Z"), "root end time is refreshed");
  assert.equal(stringAttrs(root)["langfuse.observation.output"], "Everything is green.", "root output is refreshed");

  assert.equal(gen.traceId, firstRoot.traceId);
  assert.equal(gen.parentSpanId, firstRoot.spanId);
  assert.equal(gen.spanId, sha256Hex(`turn-gen:${seed}:3`, 16), "only the new response is sent");
  const genAttrs = stringAttrs(gen);
  assert.equal(genAttrs["langfuse.observation.output"], "Everything is green.");
  // Same input shape as when the whole turn is exported at once (second response of the turn).
  assert.deepEqual(JSON.parse(genAttrs["langfuse.observation.input"]), { turnUserInput: "Check status", stepIndex: 3 });

  // Stop #3: only a non-response entry was appended, so there is nothing new to send.
  writeJsonl(transcriptPath, [
    ...TURN_1,
    { step_index: 4, type: "GENERIC", created_at: "2026-12-18T12:00:04Z", content: "background note" },
  ]);
  const third = await syncTranscriptToLangfuse(payload, { env });
  assert.equal(third.synced, false);
  assert.equal(third.skipped, "no_new_turns");
  assert.equal(server.requests.length, 2);
  assert.equal(JSON.parse(fs.readFileSync(cursorFile, "utf8")).lastStepIndex, 3);
});

test("configured span, trace and agent names replace the generic defaults", async (t) => {
  const { server, env, payload } = await setup(t, {
    configFile: {
      turnSpanName: "my-team.turn",
      traceName: "custom.trace",
      generationName: "custom.generation",
      agentName: "my-agent",
    },
  });

  const result = await syncTranscriptToLangfuse(payload, { env });
  assert.equal(result.synced, true, result.error);
  const [turn, ...gens] = otlpSpans(server.requests[0].body);
  const turnAttrs = stringAttrs(turn);
  assert.equal(turn.name, "my-team.turn");
  assert.equal(turnAttrs["langfuse.trace.name"], "custom.trace");
  assert.equal(turnAttrs["langfuse.observation.metadata.agent"], "my-agent");
  assert.equal(gens.length, 2);
  for (const gen of gens) {
    assert.equal(gen.name, "custom.generation");
    assert.equal(stringAttrs(gen)["langfuse.observation.metadata.agent"], "my-agent");
  }
});

test("captureIo:false sends no prompt, response or tool-call content but keeps model, usage, timing and metadata", async (t) => {
  const { server, env, payload } = await setup(t, { configFile: { captureIo: false } });

  const result = await syncTranscriptToLangfuse(payload, { env });
  assert.equal(result.synced, true, result.error);
  const [req] = server.requests;
  for (const content of ["Check status", "Everything is green.", "read_file", "a.txt"]) {
    assert.equal(req.raw.includes(content), false, `request body contains "${content}"`);
  }

  const [turn, gen1, gen2] = otlpSpans(req.body);
  assert.equal(turn.startTimeUnixNano, isoToNano("2026-12-18T12:00:00Z"));
  assert.equal(turn.endTimeUnixNano, isoToNano("2026-12-18T12:00:03Z"));
  assert.deepEqual(stringAttrs(turn), {
    "langfuse.trace.name": "antigravity.turn",
    "langfuse.session.id": CONVERSATION_ID,
    "session.id": CONVERSATION_ID,
    "langfuse.observation.type": "agent",
    "langfuse.observation.metadata.source": "antigravity",
    "langfuse.observation.metadata.agent": "antigravity",
    "langfuse.observation.metadata.modelName": "gemini-4-neon-high",
    "langfuse.observation.metadata.workspacePaths": JSON.stringify(WORKSPACES),
    "langfuse.trace.metadata.source": "antigravity",
    "langfuse.trace.metadata.modelName": "gemini-4-neon-high",
    "langfuse.trace.metadata.workspacePaths": JSON.stringify(WORKSPACES),
  });
  assert.deepEqual(stringAttrs(gen1), {
    "langfuse.session.id": CONVERSATION_ID,
    "session.id": CONVERSATION_ID,
    "langfuse.observation.type": "generation",
    "langfuse.observation.model.name": "gemini-4-neon",
    "langfuse.observation.usage_details": JSON.stringify({ input: 1200, output: 80, cache_read: 400 }),
    "langfuse.observation.metadata.agent": "antigravity",
    "langfuse.observation.metadata.variant": "high",
    "langfuse.observation.metadata.source": "antigravity",
  });
  assert.equal(gen2.startTimeUnixNano, isoToNano("2026-12-18T12:00:03Z"));
});

test("the cursor advances only after Langfuse cleanly accepts the spans", async (t) => {
  const { server, env, cursorFile, payload } = await setup(t);

  const failures = [
    ["HTTP 500 echoing the key", reply(500, `internal error for ${SECRET_KEY}`)],
    ["HTTP 200 with errors", reply(200, JSON.stringify({ errors: [{ message: `rejected ${SECRET_KEY}` }] }))],
    ["HTTP 200 with partialSuccess", reply(200, JSON.stringify({ partialSuccess: { rejectedSpans: 3 } }))],
    ["HTTP 200 with whitespace", reply(200, " ")],
    ["HTTP 200 with invalid UTF-8", reply(200, Buffer.from([0x7b, 0x22, 0x61, 0x22, 0x3a, 0x22, 0xff, 0x22, 0x7d]))],
    ["HTTP 307 redirect", reply(307, "", { Location: "http://127.0.0.1:9/api/public/otel/v1/traces" })],
    [
      "HTTP 200 body cut off",
      (req, res) => {
        res.writeHead(200, { "Content-Type": "application/json", "Content-Length": "64" });
        res.write('{"partial', () => res.socket.destroy());
      },
    ],
  ];
  for (const [label, handler] of failures) {
    server.setHandler(handler);
    const result = await syncTranscriptToLangfuse(payload, { env });
    assert.equal(result.synced, false, label);
    assert.ok(result.error, `${label}: expected an error`);
    for (const secret of [SECRET_KEY, PUBLIC_KEY, BASIC_TOKEN]) {
      assert.equal(result.error.includes(secret), false, `${label}: secret leaked`);
    }
    assert.equal(fs.existsSync(cursorFile), false, `${label}: cursor must not advance`);
  }

  server.setHandler(reply(200, ""));
  const ok = await syncTranscriptToLangfuse(payload, { env });
  assert.equal(ok.synced, true, ok.error);
  assert.equal(server.requests.length, failures.length + 1, "the same turn is retried until accepted");
  assert.equal(JSON.parse(fs.readFileSync(cursorFile, "utf8")).lastStepIndex, 3);
});

test("disabled or unconfigured exports make no request and write no cursor", async (t) => {
  const { server, env, stateDir, payload } = await setup(t);

  const disabled = await syncTranscriptToLangfuse(payload, { env: { ...env, AGY_LANGFUSE_ENABLED: "0" } });
  assert.equal(disabled.synced, false);
  assert.equal(disabled.skipped, "disabled");
  assert.equal(disabled.error, undefined);

  const { LANGFUSE_SECRET_KEY, ...withoutSecret } = env;
  assert.equal(LANGFUSE_SECRET_KEY, SECRET_KEY);
  const unconfigured = await syncTranscriptToLangfuse(payload, { env: withoutSecret });
  assert.equal(unconfigured.synced, false);
  assert.equal(unconfigured.skipped, "no_credentials");
  assert.equal(unconfigured.error, undefined);

  assert.equal(server.requests.length, 0);
  assert.equal(fs.existsSync(stateDir), false);
});

test("conversation IDs that could escape the cursor directory are rejected before any I/O", async (t) => {
  const { server, env, stateDir, payload } = await setup(t);

  for (const badId of ["../escape", "a/b", "..", ".", "", "a\\b", "conv with spaces", "a".repeat(129), 42, null]) {
    const result = await syncTranscriptToLangfuse({ ...payload, conversationId: badId }, { env });
    assert.equal(result.synced, false);
    assert.equal(result.skipped, "invalid_conversation_id", `id ${JSON.stringify(badId)}`);
  }
  assert.equal(server.requests.length, 0);
  assert.equal(fs.existsSync(stateDir), false);
});
