import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { readCursor, syncTranscriptToLangfuse, writeCursorAtomic } from "../src/sync.mjs";
import {
  OTLP_PATH,
  REPO_ROOT,
  at,
  attrValues,
  invokeResultBody,
  isoToNano,
  isolatedEnv,
  makeTempDir,
  otlpSpans,
  plannerResponse,
  reply,
  startServer,
  stringAttrs,
  systemMessage,
  toolCall,
  toolResult,
  userInput,
  writeBrainTranscript,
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
  {
    step_index: 2,
    source: "MODEL",
    type: "GENERIC",
    status: "DONE",
    created_at: "2026-12-18T12:00:02Z",
    content: "Created At: 2026-12-18T21:00:02+09:00\nCompleted At: 2026-12-18T21:00:02.500+09:00\ntool output",
  },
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

test("T3 Worker attribution survives a truncated opening across Stops without exporting the full prompt", async (t) => {
  const { server, env, transcriptPath, payload } = await setup(t, { env: { AGY_LANGFUSE_AGENT_NAME: "antigravity-controller" } });
  const full = [
    "<USER_REQUEST>", "/plan <t3_code_instructions>" + "x".repeat(5400) + "</t3_code_instructions>", "", "<user_request>",
    '[T3 Code: the agent in T3 thread "parent-1" sent this message, not the user.]', "",
    "Act as the review sub-agent for this task.", "full-only-marker", "y".repeat(1500), "</user_request>", "</USER_REQUEST>",
  ].join("\n");
  const compact = full.slice(0, 1500) + "\n<truncated 4200 bytes>\n" + full.slice(5700);
  const first = [{ ...userInput(0, 0, compact), truncated_fields: ["content"] }, plannerResponse(1, 1)];
  writeJsonl(transcriptPath, first);
  writeJsonl(path.join(path.dirname(transcriptPath), "transcript_full.jsonl"), [userInput(0, 0, full), plannerResponse(1, 1)]);
  const initial = await syncTranscriptToLangfuse({ ...payload, lastUserInput: full }, { env });
  assert.equal(initial.lastStepIndex, 1);

  writeJsonl(transcriptPath, [...first, userInput(2, 2, "continue"), plannerResponse(3, 3)]);
  const later = await syncTranscriptToLangfuse({ ...payload, lastUserInput: "continue" }, { env });
  assert.deepEqual(later, { synced: true, turnsCount: 1, spansCount: 2, lastStepIndex: 3 });
  assert.equal(server.requests.length, 2);
  for (const req of server.requests) {
    assert.doesNotMatch(req.raw, /full-only-marker/);
    for (const span of otlpSpans(req.body)) {
      const attrs = stringAttrs(span);
      assert.equal(attrs["langfuse.observation.metadata.agent"], "antigravity-worker");
      assert.equal(attrs["langfuse.observation.metadata.t3.delegated"], "true");
      assert.equal(attrs["langfuse.observation.metadata.t3.role"], "review");
      assert.equal(attrs["langfuse.observation.metadata.t3.parent_thread"], "parent-1");
    }
  }
});

test("T3 opening recovery requires truncated content and a complete record in a regular sibling file", async (t) => {
  const { server, env, transcriptPath, payload } = await setup(t, { env: { AGY_LANGFUSE_AGENT_NAME: "antigravity-controller" } });
  const sibling = path.join(path.dirname(transcriptPath), "transcript_full.jsonl");
  const brief = "Act as the review sub-agent for this task.";
  const marked = userInput(0, 0, "start\n<truncated 4200 bytes>\nend");
  async function check(conversationId, opening, expectedAgent) {
    writeJsonl(transcriptPath, [opening, plannerResponse(1, 1)]);
    const result = await syncTranscriptToLangfuse({ ...payload, conversationId, lastUserInput: opening.content }, { env });
    assert.equal(result.synced, true, conversationId);
    const attrs = stringAttrs(otlpSpans(server.requests.at(-1).body)[0]);
    assert.equal(attrs["langfuse.observation.metadata.agent"], expectedAgent, conversationId);
  }

  writeJsonl(sibling + ".other", [userInput(0, 0, brief)]);
  fs.symlinkSync(sibling + ".other", sibling);
  await check("symlink", marked, "antigravity-controller");
  fs.unlinkSync(sibling);
  writeJsonl(sibling, [userInput(0, 0, brief + "a".repeat(512 * 1024))]);
  await check("oversized", marked, "antigravity-controller");
  writeJsonl(sibling, [userInput(0, 0, brief)]);
  await check("intact", userInput(0, 0, "Explain this."), "antigravity-controller");
  await check("marker", marked, "antigravity-worker");
  await check("flag", { ...userInput(0, 0, "start ... end"), truncated_fields: ["content"] }, "antigravity-worker");
});

test("T3 opening recovery follows a symlinked parent and rejects a symlinked sibling file", async (t) => {
  const { server, env, transcriptPath, payload } = await setup(t, { env: { AGY_LANGFUSE_AGENT_NAME: "antigravity-controller" } });
  const logsDir = path.dirname(transcriptPath);
  const linkedDir = path.join(makeTempDir(t), "linked-logs");
  fs.symlinkSync(logsDir, linkedDir, "dir");

  const opening = userInput(0, 0, "start\n<truncated 4200 bytes>\nend");
  writeJsonl(transcriptPath, [opening, plannerResponse(1, 1)]);
  const sibling = path.join(logsDir, "transcript_full.jsonl");
  writeJsonl(sibling, [userInput(0, 0, "Act as the review sub-agent for this task.")]);

  async function check(conversationId, expectedAgent) {
    const result = await syncTranscriptToLangfuse({
      ...payload,
      conversationId,
      transcriptPath: path.join(linkedDir, "transcript.jsonl"),
      lastUserInput: opening.content,
    }, { env });
    assert.equal(result.synced, true);
    const attrs = stringAttrs(otlpSpans(server.requests.at(-1).body)[0]);
    assert.equal(attrs["langfuse.observation.metadata.agent"], expectedAgent);
  }

  await check("linked-parent", "antigravity-worker");
  const target = sibling + ".other";
  fs.renameSync(sibling, target);
  fs.symlinkSync(target, sibling);
  await check("linked-sibling", "antigravity-controller");
});

test("each user turn becomes one OTLP v4 trace with deterministic IDs, and the cursor makes re-runs idempotent", async (t) => {
  const { server, env, transcriptPath, cursorDir, cursorFile, payload } = await setup(t);

  const first = await syncTranscriptToLangfuse(payload, { env });
  assert.deepEqual(first, { synced: true, turnsCount: 1, spansCount: 4, lastStepIndex: 3 });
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

  const [turn, gen1, tool, gen2] = otlpSpans(req.body);
  const seed = `${CONVERSATION_ID}:0`;
  assert.equal(turn.traceId, sha256Hex(`turn-trace:${seed}`, 32));
  assert.equal(turn.spanId, sha256Hex(`turn-span:${seed}`, 16));
  assert.equal(gen1.spanId, sha256Hex(`turn-gen:${seed}:1`, 16));
  assert.equal(tool.spanId, sha256Hex(`tool:${CONVERSATION_ID}:2`, 16));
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

  // The tool result is a sibling of the generations, timed by its Created/Completed At header.
  assert.equal(tool.traceId, turn.traceId);
  assert.equal(tool.parentSpanId, turn.spanId);
  assert.equal(tool.name, "read_file");
  assert.equal(tool.kind, 1);
  assert.deepEqual(tool.status, {});
  assert.equal(tool.startTimeUnixNano, isoToNano("2026-12-18T12:00:02Z"));
  assert.equal(tool.endTimeUnixNano, isoToNano("2026-12-18T12:00:02.500Z"));
  assert.deepEqual(attrValues(tool), {
    "langfuse.session.id": CONVERSATION_ID,
    "session.id": CONVERSATION_ID,
    "langfuse.observation.type": "tool",
    "langfuse.observation.input": JSON.stringify({ path: "a.txt" }),
    "langfuse.observation.output": "tool output",
    "langfuse.observation.metadata.source": "antigravity",
    "langfuse.observation.metadata.agent": "antigravity",
    "langfuse.observation.metadata.stepIndex": 2,
    "langfuse.observation.metadata.plannerStepIndex": 1,
    "langfuse.observation.metadata.toolCallIndex": 0,
    "langfuse.observation.metadata.status": "DONE",
  });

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
  assert.deepEqual(first, { synced: true, turnsCount: 1, spansCount: 3, lastStepIndex: 2 });
  const [firstRoot, firstGen, firstTool] = otlpSpans(server.requests[0].body);
  assert.equal(firstGen.spanId, sha256Hex(`turn-gen:${seed}:1`, 16));
  assert.equal(firstTool.spanId, sha256Hex(`tool:${CONVERSATION_ID}:2`, 16));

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
  const [turn, gen1, tool, gen2] = otlpSpans(server.requests[0].body);
  const turnAttrs = stringAttrs(turn);
  assert.equal(turn.name, "my-team.turn");
  assert.equal(turnAttrs["langfuse.trace.name"], "custom.trace");
  assert.equal(turnAttrs["langfuse.observation.metadata.agent"], "my-agent");
  for (const gen of [gen1, gen2]) {
    assert.equal(gen.name, "custom.generation");
    assert.equal(stringAttrs(gen)["langfuse.observation.metadata.agent"], "my-agent");
  }
  // Tool spans are named after the tool, but carry the configured agent name too.
  assert.equal(tool.name, "read_file");
  assert.equal(attrValues(tool)["langfuse.observation.metadata.agent"], "my-agent");
});

test("captureIo:false sends no prompt, response or tool-call content but keeps model, usage, timing and metadata", async (t) => {
  const { server, env, payload } = await setup(t, { configFile: { captureIo: false } });

  const result = await syncTranscriptToLangfuse(payload, { env });
  assert.equal(result.synced, true, result.error);
  const [req] = server.requests;
  for (const content of ["Check status", "Everything is green.", "read_file", "a.txt", "tool output"]) {
    assert.equal(req.raw.includes(content), false, `request body contains "${content}"`);
  }

  const [turn, gen1, tool, gen2] = otlpSpans(req.body);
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
  // The tool span keeps its count, duration and status but neither name, arguments nor output.
  assert.equal(tool.name, "antigravity.tool");
  assert.equal(tool.parentSpanId, turn.spanId);
  assert.equal(tool.endTimeUnixNano, isoToNano("2026-12-18T12:00:02.500Z"));
  assert.deepEqual(attrValues(tool), {
    "langfuse.session.id": CONVERSATION_ID,
    "session.id": CONVERSATION_ID,
    "langfuse.observation.type": "tool",
    "langfuse.observation.metadata.source": "antigravity",
    "langfuse.observation.metadata.agent": "antigravity",
    "langfuse.observation.metadata.stepIndex": 2,
    "langfuse.observation.metadata.plannerStepIndex": 1,
    "langfuse.observation.metadata.toolCallIndex": 0,
    "langfuse.observation.metadata.status": "DONE",
  });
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

// Tool spans, subagents, export budget and the extended cursor.

const ROOT = "root-conv-1";
const CHILD = "child-conv-1";
const traceIdOf = (seed) => sha256Hex(seed, 32);
const spanIdOf = (seed) => sha256Hex(seed, 16);

/** A root conversation laid out like Antigravity's brain directory. */
async function brainSetup(t, { configFile } = {}) {
  const tmp = makeTempDir(t);
  const server = await startServer(t);
  const env = isolatedEnv(tmp, {
    LANGFUSE_BASE_URL: server.baseUrl,
    LANGFUSE_PUBLIC_KEY: PUBLIC_KEY,
    LANGFUSE_SECRET_KEY: SECRET_KEY,
  });
  if (configFile) {
    writeJson(path.join(env.XDG_CONFIG_HOME, "antigravity-langfuse", "config.json"), configFile);
  }
  const brainDir = path.join(tmp, "brain");
  const transcriptPath = writeBrainTranscript(brainDir, ROOT, []);
  const cursorFile = path.join(env.XDG_STATE_HOME, "antigravity-langfuse-plugin", "langfuse-cursors", `${ROOT}.json`);
  return {
    tmp,
    server,
    brainDir,
    cursorFile,
    writeRoot: (entries) => writeBrainTranscript(brainDir, ROOT, entries),
    writeChild: (id, entries) => writeBrainTranscript(brainDir, id, entries),
    sync: (extra = {}) => syncTranscriptToLangfuse({ conversationId: ROOT, transcriptPath, hookEventName: "Stop", ...extra }, { env }),
    cursor: () => JSON.parse(fs.readFileSync(cursorFile, "utf8")),
    spans: (i = server.requests.length - 1) => otlpSpans(server.requests[i].body),
  };
}

function rootInvokeTurn(childId = CHILD) {
  return [
    userInput(0, 0, "Delegate the build"),
    plannerResponse(1, 1, {
      tool_calls: [toolCall("invoke_subagent", { Prompt: "Run the build", Role: "Builder", TypeName: "self" })],
    }),
    toolResult(2, 2, invokeResultBody(childId)),
    plannerResponse(3, 4, { content: "Started a builder." }),
  ];
}

test("tool results that arrive after their response was exported still become tool spans, each sent once", async (t) => {
  const s = await brainSetup(t);
  const seed = `${ROOT}:0`;
  const user = userInput(0, 0, "Read two files");
  const response = plannerResponse(1, 1, {
    tool_calls: [toolCall("read_file", { Path: "/w/a.txt" }), toolCall("read_file", { Path: "/w/b.txt" })],
  });
  const resultA = toolResult(2, 2, "contents of a");
  const resultB = toolResult(3, 4, "contents of b");

  // Stop 1: both calls are still running.
  s.writeRoot([user, response]);
  assert.deepEqual(await s.sync(), { synced: true, turnsCount: 1, spansCount: 2, lastStepIndex: 1 });
  assert.deepEqual(
    s.spans().map((span) => span.spanId),
    [spanIdOf(`turn-span:${seed}`), spanIdOf(`turn-gen:${seed}:1`)],
  );

  // Stop 2: the first result is appended after its response was exported.
  s.writeRoot([user, response, resultA]);
  assert.deepEqual(await s.sync(), { synced: true, turnsCount: 1, spansCount: 2, lastStepIndex: 2 });
  const [root2, toolA] = s.spans();
  assert.equal(root2.spanId, spanIdOf(`turn-span:${seed}`));
  assert.equal(toolA.spanId, spanIdOf(`tool:${ROOT}:2`));
  assert.equal(toolA.parentSpanId, root2.spanId);
  assert.equal(attrValues(toolA)["langfuse.observation.output"], "contents of a");
  assert.equal(attrValues(toolA)["langfuse.observation.metadata.toolCallIndex"], 0);

  // Stop 3: the second result.
  s.writeRoot([user, response, resultA, resultB]);
  assert.deepEqual(await s.sync(), { synced: true, turnsCount: 1, spansCount: 2, lastStepIndex: 3 });
  const [root3, toolB] = s.spans();
  assert.equal(toolB.spanId, spanIdOf(`tool:${ROOT}:3`));
  assert.equal(attrValues(toolB)["langfuse.observation.metadata.toolCallIndex"], 1);
  assert.equal(root3.endTimeUnixNano, isoToNano(at(5)), "the turn ends at the latest Completed At");

  assert.equal((await s.sync()).skipped, "no_new_turns");
  assert.equal(s.server.requests.length, 3);
});

test("captureIo:true exports tool input/output, errors, thinking and skill tags, leaving generation output unchanged", async (t) => {
  const s = await brainSetup(t);
  const thinking = "Load the skill before answering.";
  const toolNames = ["read_file", "read_file", "read_file", "run_command", "read_file", "run_command"];
  s.writeRoot([
    userInput(0, 0, "Use the skills"),
    plannerResponse(1, 1, {
      thinking,
      truncated_fields: ["tool_calls"],
      tool_calls: [
        toolCall("read_file", { Path: "C:\\agents\\skills\\zeta-skill\\SKILL.md" }),
        toolCall("read_file", { Path: "/home/u/.config/skills/alpha.skill/SKILL.md", StartLine: 1 }),
        toolCall("read_file", { Path: "/home/u/.config/skills/alpha.skill/SKILL.md" }),
        toolCall("run_command", { CommandLine: "npm test" }),
        toolCall("read_file", { Path: "/missing.txt" }),
        toolCall("run_command", { CommandLine: "sleep 100" }),
      ],
    }),
    toolResult(2, 2, "zeta body"),
    toolResult(3, 3, "alpha body"),
    toolResult(4, 4, "alpha body again"),
    toolResult(5, 5, "Command exited with code 1.", { exit_code: 1, truncated_fields: ["content"] }),
    toolResult(6, 6, "Encountered error in step execution: file does not exist", { status: "ERROR", error: "file does not exist" }),
    toolResult(7, 7, "Step was canceled", { status: "CANCELED" }),
    plannerResponse(8, 9, { content: "Done." }),
  ]);

  assert.deepEqual(await s.sync(), { synced: true, turnsCount: 1, spansCount: 9, lastStepIndex: 8 });
  const [turn, gen1, ...rest] = s.spans();
  const tools = rest.slice(0, 6);
  const gen2 = rest[6];

  // Skill reads become sorted, deduplicated trace tags (OTLP arrayValue) on the turn.
  assert.deepEqual(attrValues(turn)["langfuse.trace.tags"], ["skill:alpha.skill", "skill:zeta-skill"]);

  const gen1Attrs = attrValues(gen1);
  assert.equal(gen1Attrs["langfuse.observation.output"], JSON.stringify({ toolCalls: toolNames }));
  assert.equal(gen1Attrs["langfuse.observation.metadata.toolCalls"], JSON.stringify(toolNames));
  assert.equal(gen1Attrs["langfuse.observation.metadata.thinking"], thinking);
  assert.equal(gen1Attrs["langfuse.observation.metadata.truncatedFields"], JSON.stringify(["tool_calls"]));
  assert.equal(attrValues(gen2)["langfuse.observation.output"], "Done.");
  assert.equal(Object.hasOwn(attrValues(gen2), "langfuse.observation.metadata.thinking"), false);

  assert.deepEqual(
    tools.map((tool) => tool.name),
    toolNames,
  );
  tools.forEach((tool, i) => {
    assert.equal(tool.parentSpanId, turn.spanId);
    assert.equal(tool.spanId, spanIdOf(`tool:${ROOT}:${i + 2}`));
  });
  const [zeta, alpha, , command, missing, canceled] = tools.map(attrValues);
  assert.equal(zeta["langfuse.observation.input"], JSON.stringify({ Path: "C:\\agents\\skills\\zeta-skill\\SKILL.md" }));
  assert.equal(zeta["langfuse.observation.output"], "zeta body");
  assert.equal(
    alpha["langfuse.observation.input"],
    JSON.stringify({ Path: "/home/u/.config/skills/alpha.skill/SKILL.md", StartLine: 1 }),
  );
  assert.equal(Object.hasOwn(zeta, "langfuse.observation.level"), false);
  assert.deepEqual(tools[0].status, {});

  assert.equal(command["langfuse.observation.level"], "WARNING");
  assert.equal(command["langfuse.observation.status_message"], "Exit code 1");
  assert.equal(command["langfuse.observation.metadata.exitCode"], 1);
  assert.equal(command["langfuse.observation.metadata.truncatedFields"], JSON.stringify(["content"]));
  assert.deepEqual(tools[3].status, {});

  assert.equal(missing["langfuse.observation.level"], "ERROR");
  assert.equal(missing["langfuse.observation.status_message"], "file does not exist");
  assert.equal(missing["langfuse.observation.metadata.status"], "ERROR");
  assert.deepEqual(tools[4].status, { code: 2, message: "file does not exist" });

  assert.equal(canceled["langfuse.observation.level"], "WARNING");
  assert.equal(canceled["langfuse.observation.status_message"], "Step was canceled");
  assert.equal(canceled["langfuse.observation.metadata.status"], "CANCELED");
  assert.deepEqual(tools[5].status, {});
});

test("subagents are adopted when their invoke is exported and followed on later Stops under the parent's traces", async (t) => {
  const s = await brainSetup(t);
  const rootTrace0 = traceIdOf(`turn-trace:${ROOT}:0`);
  s.writeRoot(rootInvokeTurn());

  // Stop 1: the child transcript does not exist yet, but the child is adopted.
  assert.deepEqual(await s.sync(), { synced: true, turnsCount: 1, spansCount: 4, lastStepIndex: 3 });
  assert.deepEqual(s.cursor().subagents, { [CHILD]: { parent: ROOT, depth: 1, lastStepIndex: -1 } });
  const invokeTool = s.spans()[2];
  assert.equal(invokeTool.spanId, spanIdOf(`tool:${ROOT}:2`));
  assert.equal(attrValues(invokeTool)["langfuse.observation.metadata.invokedConversationId"], CHILD);

  // Stop 2: the child transcript appears; the root has nothing new.
  const childSegment0 = [
    systemMessage(0, 3, ROOT, "Run the build"),
    plannerResponse(1, 3, { model: "claude-opus-5-5-xhigh", tool_calls: [toolCall("run_command", { CommandLine: "make" })] }),
    toolResult(2, 5, "Command exited with code 0.", { exit_code: 0 }),
  ];
  s.writeChild(CHILD, childSegment0);
  assert.deepEqual(await s.sync(), { synced: true, turnsCount: 0, spansCount: 3, lastStepIndex: 3 });
  const [segment, childGen, childTool] = s.spans();
  assert.equal(segment.traceId, rootTrace0);
  assert.equal(segment.spanId, spanIdOf(`subagent-span:${CHILD}:0`));
  assert.equal(segment.parentSpanId, invokeTool.spanId);
  assert.equal(segment.name, "antigravity.subagent");
  assert.equal(segment.startTimeUnixNano, isoToNano(at(3)));
  assert.equal(segment.endTimeUnixNano, isoToNano(at(6)));
  // Root trace fields (name, input, output) are never overwritten by a subagent span.
  assert.deepEqual(attrValues(segment), {
    "langfuse.session.id": ROOT,
    "session.id": ROOT,
    "langfuse.observation.type": "agent",
    "langfuse.observation.input": "Run the build",
    "langfuse.observation.output": "",
    "langfuse.observation.metadata.source": "antigravity",
    "langfuse.observation.metadata.agent": "antigravity",
    "langfuse.observation.metadata.modelName": "claude-opus-5-5-xhigh",
    "langfuse.observation.metadata.subagentConversationId": CHILD,
    "langfuse.observation.metadata.parentConversationId": ROOT,
    "langfuse.observation.metadata.role": "Builder",
    "langfuse.observation.metadata.typeName": "self",
    "langfuse.observation.metadata.anchor": "invoke",
    "langfuse.observation.metadata.depth": 1,
    "langfuse.observation.metadata.segmentIndex": 0,
  });
  for (const span of [childGen, childTool]) {
    assert.equal(span.traceId, rootTrace0);
    assert.equal(span.parentSpanId, segment.spanId);
    assert.equal(attrValues(span)["langfuse.session.id"], ROOT);
    assert.equal(attrValues(span)["langfuse.observation.metadata.depth"], 1);
    assert.equal(attrValues(span)["langfuse.observation.metadata.subagentConversationId"], CHILD);
  }
  assert.equal(childGen.spanId, spanIdOf(`subagent-gen:${CHILD}:1`));
  assert.equal(attrValues(childGen)["langfuse.observation.model.name"], "claude-opus-5-5");
  assert.equal(childTool.spanId, spanIdOf(`tool:${CHILD}:2`));
  assert.equal(childTool.name, "run_command");
  assert.equal(s.cursor().lastStepIndex, 3, "the root cursor stays where it was");
  assert.equal(s.cursor().subagents[CHILD].lastStepIndex, 2);

  // Stop 3: the child keeps working; only its new response is sent, with a refreshed segment span.
  const childReply = plannerResponse(3, 7, { content: "Build passed." });
  s.writeChild(CHILD, [...childSegment0, childReply]);
  assert.deepEqual(await s.sync(), { synced: true, turnsCount: 0, spansCount: 2, lastStepIndex: 3 });
  const [refreshed, reply3] = s.spans();
  assert.equal(refreshed.spanId, segment.spanId);
  assert.equal(attrValues(refreshed)["langfuse.observation.output"], "Build passed.");
  assert.equal(reply3.spanId, spanIdOf(`subagent-gen:${CHILD}:3`));

  // Stop 4: nothing changed anywhere, so nothing is sent.
  const requestsBefore = s.server.requests.length;
  assert.equal((await s.sync()).skipped, "no_new_turns");
  assert.equal(s.server.requests.length, requestsBefore);

  // Stop 5: a new root turn sends the child a message; the child's next segment hangs under it.
  s.writeRoot([
    ...rootInvokeTurn(),
    userInput(4, 20, "Ask the builder for a release build"),
    plannerResponse(5, 21, { tool_calls: [toolCall("send_message", { Recipient: CHILD, Message: "Now build release" })] }),
    toolResult(6, 22, `Message sent to "${CHILD}".`),
    plannerResponse(7, 24, { content: "Asked the builder." }),
  ]);
  s.writeChild(CHILD, [
    ...childSegment0,
    childReply,
    systemMessage(4, 23, ROOT, "Now build release"),
    plannerResponse(5, 25, { content: "Release built." }),
  ]);
  assert.deepEqual(await s.sync(), { synced: true, turnsCount: 1, spansCount: 6, lastStepIndex: 7 });
  const spans = s.spans();
  const rootTrace4 = traceIdOf(`turn-trace:${ROOT}:4`);
  const segment1 = spans.find((span) => span.spanId === spanIdOf(`subagent-span:${CHILD}:4`));
  const reply5 = spans.find((span) => span.spanId === spanIdOf(`subagent-gen:${CHILD}:5`));
  assert.equal(segment1.traceId, rootTrace4);
  assert.equal(segment1.parentSpanId, spanIdOf(`tool:${ROOT}:6`));
  assert.equal(attrValues(segment1)["langfuse.observation.input"], "Now build release");
  assert.equal(attrValues(segment1)["langfuse.observation.metadata.anchor"], "message");
  assert.equal(attrValues(segment1)["langfuse.observation.metadata.segmentIndex"], 1);
  assert.equal(reply5.traceId, rootTrace4);
  assert.equal(reply5.parentSpanId, segment1.spanId);
  assert.deepEqual(s.cursor().subagents[CHILD], {
    parent: ROOT,
    depth: 1,
    lastStepIndex: 5,
    anchors: { 4: { traceId: rootTrace4, anchorStep: 6, containerSpanId: spanIdOf(`turn-span:${ROOT}:4`), anchor: "message" } },
  });
});

test("a follow-up segment waits until the parent's send_message is in the parent transcript", async (t) => {
  const s = await brainSetup(t);
  s.writeRoot(rootInvokeTurn());
  const child = [
    systemMessage(0, 3, ROOT, "Run the build"),
    plannerResponse(1, 3, { content: "First reply." }),
    // Delivered by a send_message that the parent transcript (latest entry at 12:00:04) lacks.
    systemMessage(2, 10, ROOT, "Follow-up"),
    plannerResponse(3, 10, { content: "Second reply." }),
  ];
  s.writeChild(CHILD, child);

  // Stop 1: the child is adopted and read in the same Stop, but only segment 0 is exported.
  assert.deepEqual(await s.sync(), { synced: true, turnsCount: 1, spansCount: 6, lastStepIndex: 3 });
  const ids = s.spans().map((span) => span.spanId);
  assert.ok(ids.includes(spanIdOf(`subagent-gen:${CHILD}:1`)));
  assert.equal(ids.includes(spanIdOf(`subagent-span:${CHILD}:2`)), false);
  assert.equal(ids.includes(spanIdOf(`subagent-gen:${CHILD}:3`)), false);
  assert.deepEqual(s.cursor().subagents[CHILD], { parent: ROOT, depth: 1, lastStepIndex: 1 });

  // Stop 2: the parent's send_message shows up, so the segment is exported under it.
  s.writeRoot([
    ...rootInvokeTurn(),
    userInput(4, 8, "Follow up with the builder"),
    plannerResponse(5, 9, { tool_calls: [toolCall("send_message", { Recipient: CHILD, Message: "Follow-up" })] }),
    toolResult(6, 9, `Message sent to "${CHILD}".`),
    plannerResponse(7, 11, { content: "Sent." }),
  ]);
  assert.deepEqual(await s.sync(), { synced: true, turnsCount: 1, spansCount: 6, lastStepIndex: 7 });
  const segment1 = s.spans().find((span) => span.spanId === spanIdOf(`subagent-span:${CHILD}:2`));
  assert.equal(segment1.traceId, traceIdOf(`turn-trace:${ROOT}:4`));
  assert.equal(segment1.parentSpanId, spanIdOf(`tool:${ROOT}:6`));
  assert.equal(s.cursor().subagents[CHILD].lastStepIndex, 3);
});

test("without a send_message, a segment falls back to the invoke once the parent moved on; later send_messages anchor later segments in order", async (t) => {
  const s = await brainSetup(t);
  const rootTrace0 = traceIdOf(`turn-trace:${ROOT}:0`);
  const invokeSpanId = spanIdOf(`tool:${ROOT}:2`);
  const rootTurns = [...rootInvokeTurn(), userInput(4, 30, "Unrelated question"), plannerResponse(5, 31, { content: "Answer." })];
  s.writeRoot(rootTurns);
  const child = [
    systemMessage(0, 3, ROOT, "Run the build"),
    plannerResponse(1, 3, { content: "First reply." }),
    systemMessage(2, 10, ROOT, "Follow-up"),
    plannerResponse(3, 10, { content: "Second reply." }),
  ];
  s.writeChild(CHILD, child);

  assert.equal((await s.sync()).synced, true);
  const segment1 = s.spans().find((span) => span.spanId === spanIdOf(`subagent-span:${CHILD}:2`));
  assert.equal(segment1.traceId, rootTrace0);
  assert.equal(segment1.parentSpanId, invokeSpanId);
  assert.equal(attrValues(segment1)["langfuse.observation.metadata.anchor"], "fallback");
  const recorded = { traceId: rootTrace0, anchorStep: 2, containerSpanId: spanIdOf(`turn-span:${ROOT}:0`), anchor: "fallback" };
  assert.deepEqual(s.cursor().subagents[CHILD].anchors, { 2: recorded });

  // A later send_message would now resolve differently, but the exported segment stays where it is.
  s.writeRoot([
    ...rootTurns,
    userInput(6, 40, "Message the builder"),
    plannerResponse(7, 41, { tool_calls: [toolCall("send_message", { Recipient: CHILD, Message: "Ping" })] }),
    toolResult(8, 42, `Message sent to "${CHILD}".`),
  ]);
  s.writeChild(CHILD, [...child, plannerResponse(4, 44, { content: "Third reply." })]);
  assert.equal((await s.sync()).synced, true);
  const spans = s.spans();
  const segmentAgain = spans.find((span) => span.spanId === spanIdOf(`subagent-span:${CHILD}:2`));
  const reply4 = spans.find((span) => span.spanId === spanIdOf(`subagent-gen:${CHILD}:4`));
  assert.equal(segmentAgain.traceId, rootTrace0);
  assert.equal(segmentAgain.parentSpanId, invokeSpanId);
  assert.equal(reply4.traceId, rootTrace0);
  assert.equal(reply4.parentSpanId, segmentAgain.spanId);
  assert.deepEqual(s.cursor().subagents[CHILD].anchors, { 2: recorded });

  // The send_message that no segment used yet anchors the next segment, in its own turn's trace.
  const childStop3 = [...child, plannerResponse(4, 44, { content: "Third reply." }), systemMessage(5, 45, ROOT, "Ping")];
  s.writeChild(CHILD, [...childStop3, plannerResponse(6, 46, { content: "Pong." })]);
  assert.equal((await s.sync()).synced, true);
  const segment2 = s.spans().find((span) => span.spanId === spanIdOf(`subagent-span:${CHILD}:5`));
  assert.ok(segment2, "segment 2 is exported, not deferred");
  assert.equal(segment2.traceId, traceIdOf(`turn-trace:${ROOT}:6`));
  assert.equal(segment2.parentSpanId, spanIdOf(`tool:${ROOT}:8`));
  assert.equal(attrValues(segment2)["langfuse.observation.metadata.anchor"], "message");
  const viaPing = { traceId: traceIdOf(`turn-trace:${ROOT}:6`), anchorStep: 8, containerSpanId: spanIdOf(`turn-span:${ROOT}:6`), anchor: "message" };
  assert.deepEqual(s.cursor().subagents[CHILD].anchors, { 2: recorded, 5: viaPing });

  // A send_message already recorded for segment 2 is not reused: segment 3 takes the next one.
  s.writeRoot([
    ...rootTurns,
    userInput(6, 40, "Message the builder"),
    plannerResponse(7, 41, { tool_calls: [toolCall("send_message", { Recipient: CHILD, Message: "Ping" })] }),
    toolResult(8, 42, `Message sent to "${CHILD}".`),
    userInput(9, 50, "Message the builder again"),
    plannerResponse(10, 51, { tool_calls: [toolCall("send_message", { Recipient: CHILD, Message: "Again" })] }),
    toolResult(11, 52, `Message sent to "${CHILD}".`),
  ]);
  s.writeChild(CHILD, [
    ...childStop3,
    plannerResponse(6, 46, { content: "Pong." }),
    systemMessage(7, 53, ROOT, "Again"),
    plannerResponse(8, 54, { content: "Done again." }),
  ]);
  assert.equal((await s.sync()).synced, true);
  const segment3 = s.spans().find((span) => span.spanId === spanIdOf(`subagent-span:${CHILD}:7`));
  assert.equal(segment3.traceId, traceIdOf(`turn-trace:${ROOT}:9`));
  assert.equal(segment3.parentSpanId, spanIdOf(`tool:${ROOT}:11`));
  assert.equal(s.cursor().subagents[CHILD].anchors[5].anchorStep, 8);
});

test("an exported segment never moves, even when the parent transcript later resolves it differently", async (t) => {
  const s = await brainSetup(t);
  const rootTrace0 = traceIdOf(`turn-trace:${ROOT}:0`);
  const rootTurns = [
    ...rootInvokeTurn(),
    userInput(4, 30, "Ask the builder and run the tests"),
    plannerResponse(5, 31, {
      tool_calls: [toolCall("run_command", { CommandLine: "make test" }), toolCall("send_message", { Recipient: CHILD, Message: "Follow-up" })],
    }),
    // The long command's result is written first; the message result is not in the transcript yet.
    toolResult(6, 31, "tests passed", { durationSec: 29 }),
  ];
  const child = [
    systemMessage(0, 3, ROOT, "Run the build"),
    plannerResponse(1, 3, { content: "First reply." }),
    systemMessage(2, 33, ROOT, "Follow-up"),
    plannerResponse(3, 34, { content: "Second reply." }),
  ];
  s.writeRoot(rootTurns);
  s.writeChild(CHILD, child);

  // Stop 1: no send_message yet and the parent is already past the segment: it falls back.
  assert.equal((await s.sync()).synced, true);
  const recorded = { traceId: rootTrace0, anchorStep: 2, containerSpanId: spanIdOf(`turn-span:${ROOT}:0`), anchor: "fallback" };
  assert.deepEqual(s.cursor().subagents[CHILD].anchors, { 2: recorded });

  // Stop 2: the send_message result (started 12:00:33, the second the segment started) now
  // resolves the segment to another trace, but the segment and its new work stay where they were.
  const rootStop2 = [...rootTurns, toolResult(7, 33, `Message sent to "${CHILD}".`, { durationSec: 0 })];
  const childStop2 = [...child, plannerResponse(4, 35, { content: "Third reply." })];
  s.writeRoot(rootStop2);
  s.writeChild(CHILD, childStop2);
  assert.equal((await s.sync()).synced, true);
  const spans = s.spans();
  const segment1 = spans.find((span) => span.spanId === spanIdOf(`subagent-span:${CHILD}:2`));
  const reply4 = spans.find((span) => span.spanId === spanIdOf(`subagent-gen:${CHILD}:4`));
  assert.equal(segment1.traceId, rootTrace0);
  assert.equal(segment1.parentSpanId, spanIdOf(`tool:${ROOT}:2`));
  assert.equal(reply4.traceId, rootTrace0);
  assert.deepEqual(s.cursor().subagents[CHILD].anchors, { 2: recorded });

  // Stop 3: a new segment arrives with its own send_message. The late message above (sent no
  // later than segment 1 started) belongs to segment 1 and is never handed to segment 2.
  s.writeRoot([
    ...rootStop2,
    userInput(8, 50, "Give the builder the next task"),
    plannerResponse(9, 51, { tool_calls: [toolCall("send_message", { Recipient: CHILD, Message: "Next" })] }),
    toolResult(10, 52, `Message sent to "${CHILD}".`),
  ]);
  s.writeChild(CHILD, [...childStop2, systemMessage(5, 53, ROOT, "Next"), plannerResponse(6, 54, { content: "On it." })]);
  assert.equal((await s.sync()).synced, true);
  const segment2 = s.spans().find((span) => span.spanId === spanIdOf(`subagent-span:${CHILD}:5`));
  assert.equal(segment2.traceId, traceIdOf(`turn-trace:${ROOT}:8`));
  assert.equal(segment2.parentSpanId, spanIdOf(`tool:${ROOT}:10`));
  assert.deepEqual(s.cursor().subagents[CHILD].anchors, {
    2: recorded,
    5: { traceId: traceIdOf(`turn-trace:${ROOT}:8`), anchorStep: 10, containerSpanId: spanIdOf(`turn-span:${ROOT}:8`), anchor: "message" },
  });
});

test("a send_message sent after a segment started is left for a later segment", async (t) => {
  const s = await brainSetup(t);
  // The child got a second instruction at 12:00:10 without any send_message in the parent (it
  // falls back), and a third one at 12:00:43 that the parent's send_message at 12:00:42 delivered.
  s.writeRoot([
    ...rootInvokeTurn(),
    userInput(4, 30, "Unrelated question"),
    plannerResponse(5, 31, { content: "Answer." }),
    userInput(6, 40, "Message the builder"),
    plannerResponse(7, 41, { tool_calls: [toolCall("send_message", { Recipient: CHILD, Message: "Ping" })] }),
    toolResult(8, 42, `Message sent to "${CHILD}".`),
  ]);
  s.writeChild(CHILD, [
    systemMessage(0, 3, ROOT, "Run the build"),
    plannerResponse(1, 3, { content: "First reply." }),
    systemMessage(2, 10, ROOT, "Follow-up"),
    plannerResponse(3, 10, { content: "Second reply." }),
    systemMessage(4, 43, ROOT, "Ping"),
    plannerResponse(5, 44, { content: "Pong." }),
  ]);

  assert.equal((await s.sync()).synced, true);
  const spans = s.spans();
  const segment1 = spans.find((span) => span.spanId === spanIdOf(`subagent-span:${CHILD}:2`));
  const segment2 = spans.find((span) => span.spanId === spanIdOf(`subagent-span:${CHILD}:4`));
  assert.equal(segment1.parentSpanId, spanIdOf(`tool:${ROOT}:2`));
  assert.equal(attrValues(segment1)["langfuse.observation.metadata.anchor"], "fallback");
  assert.equal(segment2.traceId, traceIdOf(`turn-trace:${ROOT}:6`));
  assert.equal(segment2.parentSpanId, spanIdOf(`tool:${ROOT}:8`));
  assert.equal(attrValues(segment2)["langfuse.observation.metadata.anchor"], "message");
});

test("subagent anchors recorded in the cursor are used only when the parent transcript confirms them, and repaired otherwise", async (t) => {
  // Parent: invoke at step 2 (turn 0), send_message at step 6 (turn 4, sent 12:00:09) and at
  // step 10 (turn 8, sent 12:00:21). Child: segment 1 starts at step 2 (12:00:10), segment 2 at
  // step 4 (12:00:22); step 6 is new work in segment 2.
  const viaMessage = (turn, step) => ({
    traceId: traceIdOf(`turn-trace:${ROOT}:${turn}`),
    anchorStep: step,
    containerSpanId: spanIdOf(`turn-span:${ROOT}:${turn}`),
    anchor: "message",
  });
  const first = viaMessage(4, 6);
  const second = viaMessage(8, 10);
  const viaInvoke = {
    traceId: traceIdOf(`turn-trace:${ROOT}:0`),
    anchorStep: 2,
    containerSpanId: spanIdOf(`turn-span:${ROOT}:0`),
    anchor: "fallback",
  };
  const repaired = { 2: first, 4: second };
  const rows = [
    { label: "message anchor in another trace", recorded: { 2: { ...first, traceId: "e".repeat(32) }, 4: second }, expected: repaired },
    { label: "message anchor at a step that sent no message", recorded: { 2: { ...first, anchorStep: 2 }, 4: second }, expected: repaired },
    { label: "fallback anchor under another span", recorded: { 2: { ...viaInvoke, containerSpanId: "f".repeat(16) }, 4: second }, expected: repaired },
    // Without timestamps on the parent's results, only the one-use rule tells the segments apart.
    { label: "send_message already used by an earlier segment", untimed: true, recorded: { 2: first, 4: first }, expected: repaired },
    { label: "send_message sent after the segment started", recorded: { 2: second }, expected: repaired },
    // Segment 1 is not re-exported here, so it gets no anchor of its own in this Stop.
    { label: "send_message sent before the previous segment started", recorded: { 4: first }, expected: { 4: second } },
    // A plausible invoke anchor on a segment that was never exported is ignored and replaced.
    { label: "anchor recorded for a segment not exported yet", childLast: 3, recorded: { 2: first, 4: viaInvoke }, expected: repaired },
  ];
  for (const { label, childLast = 5, untimed = false, recorded, expected } of rows) {
    const s = await brainSetup(t);
    const messageResult = (step, sec) =>
      untimed
        ? { step_index: step, source: "MODEL", type: "GENERIC", status: "DONE", content: `Message sent to "${CHILD}".` }
        : toolResult(step, sec, `Message sent to "${CHILD}".`);
    s.writeRoot([
      ...rootInvokeTurn(),
      userInput(4, 8, "Follow up with the builder"),
      plannerResponse(5, 9, { tool_calls: [toolCall("send_message", { Recipient: CHILD, Message: "Follow-up" })] }),
      messageResult(6, 9),
      plannerResponse(7, 11, { content: "Sent." }),
      userInput(8, 20, "Follow up again"),
      plannerResponse(9, 21, { tool_calls: [toolCall("send_message", { Recipient: CHILD, Message: "Again" })] }),
      messageResult(10, 21),
      plannerResponse(11, 23, { content: "Sent again." }),
    ]);
    s.writeChild(CHILD, [
      systemMessage(0, 3, ROOT, "Run the build"),
      plannerResponse(1, 3, { content: "First reply." }),
      systemMessage(2, 10, ROOT, "Follow-up"),
      plannerResponse(3, 11, { content: "Second reply." }),
      systemMessage(4, 22, ROOT, "Again"),
      plannerResponse(5, 23, { content: "Third reply." }),
      plannerResponse(6, 24, { content: "Fourth reply." }),
    ]);
    writeJson(s.cursorFile, {
      lastStepIndex: 11,
      subagents: { [CHILD]: { parent: ROOT, depth: 1, lastStepIndex: childLast, anchors: recorded } },
    });

    const result = await s.sync();
    assert.equal(result.synced, true, `${label}: ${result.error}`);
    const spans = s.spans();
    const segment2 = spans.find((span) => span.spanId === spanIdOf(`subagent-span:${CHILD}:4`));
    assert.equal(segment2.traceId, second.traceId, label);
    assert.equal(segment2.parentSpanId, spanIdOf(`tool:${ROOT}:10`), label);
    assert.equal(attrValues(segment2)["langfuse.observation.metadata.anchor"], "message", label);
    assert.equal(spans.find((span) => span.spanId === spanIdOf(`subagent-gen:${CHILD}:6`)).traceId, second.traceId, label);
    assert.deepEqual(s.cursor().subagents[CHILD].anchors, expected, label);
  }
});

test("subagent transcripts are read only from <brainDir>/<id>/.system_generated/logs/transcript.jsonl, never via logAbsoluteUri or symlinks", async (t) => {
  const s = await brainSetup(t);
  const outside = path.join(s.tmp, "outside");
  const childBody = (marker) => [systemMessage(0, 3, ROOT, "Work"), plannerResponse(1, 3, { content: marker })];

  // A decoy advertised through logAbsoluteUri, with no transcript inside the brain directory.
  const decoyPath = path.join(outside, "decoy", "transcript.jsonl");
  writeJsonl(decoyPath, childBody("DECOY-MARKER"));
  // A conversation directory that is a symlink out of the brain directory.
  writeBrainTranscript(outside, "linked-dir", childBody("LINKED-DIR-MARKER"));
  fs.symlinkSync(path.join(outside, "linked-dir"), path.join(s.brainDir, "child-linkdir"));
  // A transcript file that is a symlink out of the brain directory.
  const linkedFile = path.join(outside, "linked-file.jsonl");
  writeJsonl(linkedFile, childBody("LINKED-FILE-MARKER"));
  const linkFilePath = path.join(s.brainDir, "child-linkfile", ".system_generated", "logs", "transcript.jsonl");
  fs.mkdirSync(path.dirname(linkFilePath), { recursive: true });
  fs.symlinkSync(linkedFile, linkFilePath);
  // A regular child.
  s.writeChild("child-ok", childBody("REAL-CHILD-MARKER"));

  const children = ["child-decoy", "child-linkdir", "child-linkfile", "child-ok"];
  s.writeRoot([
    userInput(0, 0, "Fan out"),
    plannerResponse(1, 1, { tool_calls: children.map((id) => toolCall("invoke_subagent", { Prompt: id })) }),
    ...children.map((id, i) =>
      toolResult(2 + i, 2, invokeResultBody(id, id === "child-decoy" ? `file://${decoyPath}` : undefined)),
    ),
    plannerResponse(6, 4, { content: "Started." }),
  ]);

  const result = await s.sync();
  assert.equal(result.synced, true, result.error);
  const raw = s.server.requests.map((req) => req.raw).join("\n");
  assert.ok(raw.includes("REAL-CHILD-MARKER"));
  for (const marker of ["DECOY-MARKER", "LINKED-DIR-MARKER", "LINKED-FILE-MARKER"]) {
    assert.equal(raw.includes(marker), false, `${marker} was read`);
  }
  assert.deepEqual(Object.keys(s.cursor().subagents), children);
});

test("a subagent transcript replaced by a symlink after its path was checked is not followed", async (t) => {
  const s = await brainSetup(t);
  const outside = path.join(s.tmp, "outside.jsonl");
  writeJsonl(outside, [systemMessage(0, 3, ROOT, "Run the build"), plannerResponse(1, 3, { content: "SWAPPED-MARKER" })]);
  const childTranscript = path.join(CHILD, ".system_generated", "logs", "transcript.jsonl");
  const linkPath = path.join(s.brainDir, childTranscript);
  fs.mkdirSync(path.dirname(linkPath), { recursive: true });
  fs.symlinkSync(outside, linkPath);
  // Fault injection at the OS boundary: the path check runs while the file was still regular,
  // and the symlink appears before the file is opened.
  const realpathSync = fs.realpathSync;
  fs.realpathSync = (target, ...rest) => (String(target).endsWith(childTranscript) ? target : realpathSync(target, ...rest));
  t.after(() => {
    fs.realpathSync = realpathSync;
  });
  s.writeRoot(rootInvokeTurn());

  const result = await s.sync();
  assert.equal(result.synced, true, result.error);
  assert.equal(s.server.requests.some((req) => req.raw.includes("SWAPPED-MARKER")), false);
  assert.equal(s.cursor().subagents[CHILD].lastStepIndex, -1);
});

test("a subagent transcript is read only if, once opened, its path still resolves to the very file opened", async (t) => {
  const childTranscript = path.join(CHILD, ".system_generated", "logs", "transcript.jsonl");
  const rows = {
    // A directory replaced by a symlink right after the path check, and left that way.
    "directory swapped for a symlink": false,
    // The same, swapped back right after the file was opened, so the path looks right again.
    "directory swapped back after opening": true,
  };
  for (const [label, swapBack] of Object.entries(rows)) {
    const s = await brainSetup(t);
    const outsideSystemDir = path.join(s.tmp, "outside", ".system_generated");
    writeJsonl(path.join(outsideSystemDir, "logs", "transcript.jsonl"), [
      systemMessage(0, 3, ROOT, "Run the build"),
      plannerResponse(1, 3, { content: "OUTSIDE-MARKER" }),
    ]);
    const systemDir = path.join(s.brainDir, CHILD, ".system_generated");
    fs.mkdirSync(path.dirname(systemDir), { recursive: true });
    fs.symlinkSync(outsideSystemDir, systemDir);
    s.writeRoot(rootInvokeTurn());

    // Fault injection at the OS boundary: the first path check still saw the real layout.
    const { realpathSync, openSync } = fs;
    let checked = false;
    fs.realpathSync = (target, ...rest) => {
      if (!checked && String(target).endsWith(childTranscript)) {
        checked = true;
        return target;
      }
      return realpathSync(target, ...rest);
    };
    fs.openSync = (target, ...rest) => {
      const fd = openSync(target, ...rest);
      if (swapBack && String(target).endsWith(childTranscript)) {
        fs.unlinkSync(systemDir);
        writeBrainTranscript(s.brainDir, CHILD, [systemMessage(0, 3, ROOT, "Run the build")]);
      }
      return fd;
    };
    let result;
    try {
      result = await s.sync();
    } finally {
      fs.realpathSync = realpathSync;
      fs.openSync = openSync;
    }
    assert.equal(result.synced, true, `${label}: ${result.error}`);
    assert.equal(s.server.requests.some((req) => req.raw.includes("OUTSIDE-MARKER")), false, label);
    assert.equal(s.cursor().subagents[CHILD].lastStepIndex, -1, label);
  }
});

test("a tampered cursor cannot make the hook read a conversation its parent never invoked", async (t) => {
  const s = await brainSetup(t);
  s.writeChild("evil-child", [systemMessage(0, 3, ROOT, "Work"), plannerResponse(1, 3, { content: "EVIL-MARKER" })]);
  writeJson(s.cursorFile, { lastStepIndex: -1, subagents: { "evil-child": { parent: ROOT, depth: 1, lastStepIndex: -1 } } });
  s.writeRoot([userInput(0, 0, "Hello"), plannerResponse(1, 1, { content: "Hi" })]);

  assert.deepEqual(await s.sync(), { synced: true, turnsCount: 1, spansCount: 2, lastStepIndex: 1 });
  assert.equal(s.server.requests[0].raw.includes("EVIL-MARKER"), false);
  assert.equal((await s.sync()).skipped, "no_new_turns");
  assert.equal(s.server.requests.length, 1);
});

test("a root transcript outside the brain-directory layout still exports, without following subagents", async (t) => {
  const s = await brainSetup(t);
  // Four directories up from this path is s.tmp, where a look-alike child transcript waits.
  const plainPath = path.join(s.tmp, "a", "b", "c", "transcript.jsonl");
  writeJsonl(plainPath, rootInvokeTurn());
  writeBrainTranscript(s.tmp, CHILD, [systemMessage(0, 3, ROOT, "Work"), plannerResponse(1, 3, { content: "LOOKALIKE-MARKER" })]);

  assert.deepEqual(await s.sync({ transcriptPath: plainPath }), { synced: true, turnsCount: 1, spansCount: 4, lastStepIndex: 3 });
  assert.equal(s.cursor().subagents[CHILD].lastStepIndex, -1);
  const second = await s.sync({ transcriptPath: plainPath });
  assert.equal(second.skipped, "no_new_turns");
  assert.equal(second.error, undefined);
  assert.equal(s.server.requests.some((req) => req.raw.includes("LOOKALIKE-MARKER")), false);
});

test("subagent nesting stops at depth 3 and never adopts the root conversation itself", async (t) => {
  const s = await brainSetup(t);
  const chain = ["nest-1", "nest-2", "nest-3", "nest-4"];
  s.writeRoot([
    userInput(0, 0, "Nest"),
    plannerResponse(1, 1, {
      tool_calls: [toolCall("invoke_subagent", { Prompt: "go" }), toolCall("invoke_subagent", { Prompt: "me" })],
    }),
    toolResult(2, 2, invokeResultBody(chain[0])),
    toolResult(3, 2, invokeResultBody(ROOT)),
  ]);
  chain.forEach((id, i) => {
    const entries = [systemMessage(0, 3, i === 0 ? ROOT : chain[i - 1], "go")];
    if (i + 1 < chain.length) {
      entries.push(
        plannerResponse(1, 3, { content: `${id}-MARKER`, tool_calls: [toolCall("invoke_subagent", { Prompt: "deeper" })] }),
        toolResult(2, 3, invokeResultBody(chain[i + 1])),
      );
    } else {
      entries.push(plannerResponse(1, 3, { content: `${id}-MARKER` }));
    }
    s.writeChild(id, entries);
  });

  const result = await s.sync();
  assert.equal(result.synced, true, result.error);
  const subagents = s.cursor().subagents;
  assert.deepEqual(
    Object.entries(subagents).map(([id, entry]) => [id, entry.parent, entry.depth]),
    [
      ["nest-1", ROOT, 1],
      ["nest-2", "nest-1", 2],
      ["nest-3", "nest-2", 3],
    ],
  );
  const [req] = s.server.requests;
  assert.ok(req.raw.includes("nest-3-MARKER"));
  assert.equal(req.raw.includes("nest-4-MARKER"), false);
  // The root transcript is never re-read as its own subagent.
  assert.deepEqual(
    otlpSpans(req.body)
      .filter((span) => span.name === "antigravity.subagent")
      .map((span) => attrValues(span)["langfuse.observation.metadata.subagentConversationId"]),
    ["nest-1", "nest-2", "nest-3"],
  );
  const nest3Gen = otlpSpans(req.body).find((span) => span.spanId === spanIdOf("subagent-gen:nest-3:1"));
  assert.equal(attrValues(nest3Gen)["langfuse.observation.metadata.depth"], 3);
  assert.equal(nest3Gen.traceId, traceIdOf(`turn-trace:${ROOT}:0`));
});

test("at most 64 subagents are tracked per root conversation", async (t) => {
  const s = await brainSetup(t);
  const ids = Array.from({ length: 65 }, (_, i) => `kid-${String(i).padStart(2, "0")}`);
  s.writeRoot([
    userInput(0, 0, "Fan out"),
    plannerResponse(1, 1, { tool_calls: ids.map(() => toolCall("invoke_subagent", { Prompt: "x" })) }),
    ...ids.map((id, i) => toolResult(2 + i, 2, invokeResultBody(id))),
  ]);
  s.writeChild("kid-00", [systemMessage(0, 3, ROOT, "x"), plannerResponse(1, 3, { content: "FIRST-KID-MARKER" })]);
  s.writeChild("kid-64", [systemMessage(0, 3, ROOT, "x"), plannerResponse(1, 3, { content: "EXTRA-KID-MARKER" })]);
  assert.equal((await s.sync()).synced, true);
  assert.deepEqual(Object.keys(s.cursor().subagents), ids.slice(0, 64));
  const raw = s.server.requests.map((req) => req.raw).join("\n");
  assert.ok(raw.includes("FIRST-KID-MARKER"));
  assert.equal(raw.includes("EXTRA-KID-MARKER"), false, "the 65th subagent must not be read");
});

test("configured Langfuse keys are redacted from every exported attribute and status message", async (t) => {
  const { server, env, transcriptPath, payload } = await setup(t);
  const secretBase64 = Buffer.from(SECRET_KEY, "utf8").toString("base64");
  writeJsonl(transcriptPath, [
    userInput(0, 0, `My key is ${SECRET_KEY}`),
    plannerResponse(1, 1, {
      thinking: `I can see ${PUBLIC_KEY}`,
      tool_calls: [toolCall("read_file", { Path: `/keys/${SECRET_KEY}.json` }), toolCall("run_command", { CommandLine: "login" })],
    }),
    toolResult(
      2,
      2,
      JSON.stringify({ publicKey: PUBLIC_KEY, secretKey: SECRET_KEY, header: `Basic ${BASIC_TOKEN}`, encoded: secretBase64 }),
    ),
    toolResult(3, 3, "failed", { status: "ERROR", error: `auth failed for ${SECRET_KEY}` }),
    // Values that are exported as they are, without being captured and truncated.
    plannerResponse(4, 4, { content: `Your secret is ${SECRET_KEY}`, model: `${PUBLIC_KEY}-high` }),
  ]);

  const result = await syncTranscriptToLangfuse({ ...payload, workspacePaths: [`/home/u/${SECRET_KEY}`] }, { env });
  assert.equal(result.synced, true, result.error);
  const [req] = server.requests;
  for (const secret of [PUBLIC_KEY, SECRET_KEY, BASIC_TOKEN, secretBase64]) {
    assert.equal(req.raw.includes(secret), false, `POST body contains ${secret}`);
  }
  const spans = otlpSpans(req.body);
  assert.equal(attrValues(spans[0])["langfuse.trace.input"], "My key is [REDACTED]");
  const failed = spans.find((span) => span.spanId === sha256Hex(`tool:${CONVERSATION_ID}:3`, 16));
  assert.deepEqual(failed.status, { code: 2, message: "auth failed for [REDACTED]" });
  assert.equal(attrValues(failed)["langfuse.observation.status_message"], "auth failed for [REDACTED]");
});

test("keys are redacted before truncation, so a key cut by a 64 KiB or 2 KiB limit leaves no fragment", async (t) => {
  const publicKey = "pk-lf-7c1d9e0a5b3f4c2e8d6a";
  const secretKey = "sk-lf-0f1e2d3c4b5a69788796a5b4c3d2e1f0";
  const { server, env, transcriptPath, payload } = await setup(t, {
    env: { LANGFUSE_PUBLIC_KEY: publicKey, LANGFUSE_SECRET_KEY: secretKey },
  });
  const secretBase64 = Buffer.from(secretKey, "utf8").toString("base64");
  const basicToken = Buffer.from(`${publicKey}:${secretKey}`, "utf8").toString("base64");
  const kept = 12;
  // Text whose plain truncation to `limit` bytes would keep exactly the first `kept` characters of
  // `token` (the documented suffix is `\n[truncated by antigravity-langfuse-plugin: <n> bytes total]`).
  const straddling = (limit, token) => {
    const tail = "y".repeat(100);
    let before = 0;
    for (let i = 0; i < 3; i += 1) {
      const total = before + token.length + tail.length;
      before = limit - `\n[truncated by antigravity-langfuse-plugin: ${total} bytes total]`.length - kept;
    }
    return `${"x".repeat(before)}${token}${tail}`;
  };
  writeJsonl(transcriptPath, [
    userInput(0, 0, "Show me the credentials"),
    plannerResponse(1, 1, {
      thinking: straddling(65536, secretBase64),
      tool_calls: [toolCall("read_file", { Path: "/w/.env" }), toolCall("run_command", { CommandLine: "login" })],
    }),
    toolResult(2, 2, straddling(65536, secretKey)),
    toolResult(3, 3, "failed", { status: "ERROR", error: straddling(2048, secretKey) }),
    plannerResponse(4, 4, { content: straddling(65536, basicToken) }),
  ]);

  const result = await syncTranscriptToLangfuse(payload, { env });
  assert.equal(result.synced, true, result.error);
  const [req] = server.requests;
  for (const token of [secretKey, secretBase64, basicToken]) {
    assert.equal(req.raw.includes(token.slice(0, kept)), false, `POST body contains a fragment of ${token}`);
  }
  const spans = otlpSpans(req.body);
  const output = attrValues(spans.find((span) => span.spanId === sha256Hex(`tool:${CONVERSATION_ID}:2`, 16)));
  assert.match(output["langfuse.observation.output"], /\[REDACTED\]y*\n\[truncated by antigravity-langfuse-plugin: \d+ bytes total\]$/);
  const failed = spans.find((span) => span.spanId === sha256Hex(`tool:${CONVERSATION_ID}:3`, 16));
  assert.ok(Buffer.byteLength(failed.status.message, "utf8") <= 2048);
  assert.match(failed.status.message, /\[REDACTED\]/);
});

test("one Stop sends at most 1 MiB; a larger backlog drains over later Stops with every span sent once", async (t) => {
  const { server, env, transcriptPath, cursorFile, payload } = await setup(t);
  const childSteps = new Map(); // generation/tool span ID -> step index
  const headerIds = new Set();
  const entries = [];
  for (let turn = 0; turn < 8; turn += 1) {
    const base = turn * 4;
    const seed = `${CONVERSATION_ID}:${base}`;
    entries.push(
      userInput(base, base, `question ${turn}`),
      plannerResponse(base + 1, base + 1, { tool_calls: [toolCall("read_file", { Path: `/w/${turn}.txt` })] }),
      toolResult(base + 2, base + 1, `output ${turn} ${"o".repeat(70_000)}`),
      plannerResponse(base + 3, base + 2, { content: `answer ${turn} ${"a".repeat(70_000)}`, thinking: "t".repeat(30_000) }),
    );
    headerIds.add(sha256Hex(`turn-span:${seed}`, 16));
    childSteps.set(sha256Hex(`turn-gen:${seed}:${base + 1}`, 16), base + 1);
    childSteps.set(sha256Hex(`tool:${CONVERSATION_ID}:${base + 2}`, 16), base + 2);
    childSteps.set(sha256Hex(`turn-gen:${seed}:${base + 3}`, 16), base + 3);
  }
  writeJsonl(transcriptPath, entries);

  const sent = new Set();
  const headerPosts = new Map();
  for (let stop = 0; ; stop += 1) {
    assert.ok(stop < 10, "the backlog must drain");
    const result = await syncTranscriptToLangfuse(payload, { env });
    if (result.skipped === "no_new_turns") {
      break;
    }
    assert.equal(result.synced, true, result.error);
    const req = server.requests.at(-1);
    assert.ok(Buffer.byteLength(req.raw, "utf8") <= 1048576, `Stop ${stop} sent ${Buffer.byteLength(req.raw)} bytes`);
    let lastStep = -1;
    for (const span of otlpSpans(req.body)) {
      if (headerIds.has(span.spanId)) {
        headerPosts.set(span.spanId, (headerPosts.get(span.spanId) ?? 0) + 1);
        continue;
      }
      assert.ok(childSteps.has(span.spanId), "unexpected span");
      assert.equal(sent.has(span.spanId), false, "a span was sent twice");
      sent.add(span.spanId);
      lastStep = Math.max(lastStep, childSteps.get(span.spanId));
    }
    // The cursor stops exactly at the last step sent, never past an unsent tool result.
    assert.equal(result.lastStepIndex, lastStep);
    assert.equal(JSON.parse(fs.readFileSync(cursorFile, "utf8")).lastStepIndex, lastStep);
  }
  assert.equal(sent.size, childSteps.size);
  assert.ok(server.requests.length >= 3, `expected the backlog to need several Stops, got ${server.requests.length}`);
  assert.ok(
    [...headerPosts.values()].some((count) => count > 1),
    "a turn split across Stops re-sends its root span",
  );
});

test("a single span that JSON escaping blows past 1 MiB is shrunk to fit, and the cursor still advances", async (t) => {
  const { server, env, transcriptPath, cursorFile, payload } = await setup(t);
  // 64 KiB of control characters: each one is escaped to 6 bytes (\u0001) in JSON. The prompt is
  // sent three times (trace input, turn input, first generation input), about 1.1 MiB in total.
  const prompt = "\u0001".repeat(65536);
  assert.ok(3 * Buffer.byteLength(JSON.stringify(prompt), "utf8") > 1048576, "fixture must exceed the limit");
  writeJsonl(transcriptPath, [userInput(0, 0, prompt), plannerResponse(1, 1, { content: "ok" })]);

  assert.deepEqual(await syncTranscriptToLangfuse(payload, { env }), {
    synced: true,
    turnsCount: 1,
    spansCount: 2,
    lastStepIndex: 1,
  });
  const [req] = server.requests;
  assert.ok(Buffer.byteLength(req.raw, "utf8") <= 1048576, `sent ${Buffer.byteLength(req.raw, "utf8")} bytes`);
  const [turn, generation] = otlpSpans(req.body);
  const input = attrValues(turn)["langfuse.trace.input"];
  assert.ok(input.startsWith("\u0001"));
  assert.match(input, /\n\[truncated by antigravity-langfuse-plugin: \d+ bytes total\]$/);
  assert.equal(attrValues(generation)["langfuse.observation.output"], "ok");
  assert.equal(JSON.parse(fs.readFileSync(cursorFile, "utf8")).lastStepIndex, 1);
});

test("keys are redacted before an oversized span is shrunk, so the final 256-byte cut leaves no fragment", async (t) => {
  const publicKey = "pk-lf-7c1d9e0a5b3f4c2e8d6a";
  const secretKey = "sk-lf-0f1e2d3c4b5a69788796a5b4c3d2e1f0";
  const kept = 12;
  // `workspacePaths` is sent twice on the turn span. At 600 KB the span stays above 1 MiB after
  // every captured text is cut, so the last shrinking step cuts it to 256 bytes (marker line
  // included). Cut before redaction, that would keep the first `kept` characters of the key.
  const tail = "z".repeat(600_000);
  let before = 0;
  for (let i = 0; i < 3; i += 1) {
    const total = `["/${"w".repeat(before)}${secretKey}${tail}"]`.length;
    before = 256 - `\n[truncated by antigravity-langfuse-plugin: ${total} bytes total]`.length - kept - '["/'.length;
  }
  const workspacePaths = [`/${"w".repeat(before)}${secretKey}${tail}`];

  for (const captureIo of [true, false]) {
    const { server, env, payload } = await setup(t, {
      configFile: { captureIo },
      env: { LANGFUSE_PUBLIC_KEY: publicKey, LANGFUSE_SECRET_KEY: secretKey },
    });
    const result = await syncTranscriptToLangfuse({ ...payload, workspacePaths }, { env });
    assert.equal(result.synced, true, `captureIo ${captureIo}: ${result.error}`);
    const [req] = server.requests;
    assert.ok(Buffer.byteLength(req.raw, "utf8") <= 1048576, `captureIo ${captureIo}: sent ${Buffer.byteLength(req.raw)} bytes`);
    assert.equal(req.raw.includes(secretKey.slice(0, kept)), false, `captureIo ${captureIo}: a key fragment was sent`);
    const paths = attrValues(otlpSpans(req.body)[0])["langfuse.observation.metadata.workspacePaths"];
    assert.ok(Buffer.byteLength(paths, "utf8") <= 256);
    assert.match(paths, /\[REDACTED\]z*\n\[truncated by antigravity-langfuse-plugin: \d+ bytes total\]$/);
  }
});

test("cursor writes merge monotonically with what another Stop already wrote", (t) => {
  const tmp = makeTempDir(t);
  const cursorPath = path.join(tmp, "cursors", `${ROOT}.json`);
  const fallback = { traceId: "a".repeat(32), anchorStep: 2, containerSpanId: "b".repeat(16), anchor: "fallback" };
  const message = { traceId: "c".repeat(32), anchorStep: 9, containerSpanId: "d".repeat(16), anchor: "message" };

  // A concurrent Stop already recorded newer progress.
  writeCursorAtomic(
    cursorPath,
    { lastStepIndex: 10, subagents: { "kid-a": { parent: ROOT, depth: 1, lastStepIndex: 9, anchors: { 3: fallback } } } },
    ROOT,
  );
  // This Stop started from an older cursor.
  writeCursorAtomic(
    cursorPath,
    {
      lastStepIndex: 7,
      subagents: {
        "kid-a": { parent: ROOT, depth: 1, lastStepIndex: 8, anchors: { 3: message, 8: message } },
        "kid-b": { parent: "kid-a", depth: 2, lastStepIndex: 2 },
      },
    },
    ROOT,
  );
  const { updatedAt, ...written } = JSON.parse(fs.readFileSync(cursorPath, "utf8"));
  assert.ok(!Number.isNaN(Date.parse(updatedAt)));
  assert.deepEqual(written, {
    lastStepIndex: 10,
    subagents: {
      "kid-a": { parent: ROOT, depth: 1, lastStepIndex: 9, anchors: { 3: fallback, 8: message } },
      "kid-b": { parent: "kid-a", depth: 2, lastStepIndex: 2 },
    },
  });
  assert.equal(fs.statSync(cursorPath).mode & 0o777, 0o600);

  // A recorded anchor is replaced only when it is exactly the one this Stop found invalid; one
  // that another Stop recorded meanwhile is kept.
  const repaired = { ...message, anchorStep: 11 };
  const anchorsAfter = (replaceAnchors) => {
    writeCursorAtomic(
      cursorPath,
      { lastStepIndex: 10, subagents: { "kid-a": { parent: ROOT, depth: 1, lastStepIndex: 9, anchors: { 3: repaired } } }, replaceAnchors },
      ROOT,
    );
    return JSON.parse(fs.readFileSync(cursorPath, "utf8")).subagents["kid-a"].anchors;
  };
  assert.deepEqual(anchorsAfter({ "kid-a": { 3: message } }), { 3: fallback, 8: message });
  assert.deepEqual(anchorsAfter({ "kid-a": { 3: fallback } }), { 3: repaired, 8: message });
  assert.equal(JSON.stringify(JSON.parse(fs.readFileSync(cursorPath, "utf8"))).includes("replaceAnchors"), false);

  // The original number form still works and keeps the tracked subagents.
  writeCursorAtomic(cursorPath, 12);
  const cursor = readCursor(cursorPath);
  assert.equal(cursor.lastStepIndex, 12);
  assert.deepEqual(Object.keys(cursor.subagents), ["kid-a", "kid-b"]);
});

test("a cursor write never runs while another Stop holds the cursor lock; a stale lock is recovered", (t) => {
  const tmp = makeTempDir(t);
  const cursorPath = path.join(tmp, "cursors", `${ROOT}.json`);
  const lockPath = `${cursorPath}.lock`;
  const anchor = { traceId: "a".repeat(32), anchorStep: 2, containerSpanId: "b".repeat(16), anchor: "message" };
  const newer = { lastStepIndex: 10, subagents: { "kid-a": { parent: ROOT, depth: 1, lastStepIndex: 5, anchors: { 3: anchor } } } };
  const older = { lastStepIndex: 7, subagents: { "kid-a": { parent: ROOT, depth: 1, lastStepIndex: 4 } } };

  writeCursorAtomic(cursorPath, newer, ROOT);
  assert.equal(fs.existsSync(lockPath), false, "the lock is released after a write");
  const committed = fs.readFileSync(cursorPath, "utf8");

  // Another Stop is between reading and writing the cursor: this write must not slip in between.
  fs.writeFileSync(lockPath, "");
  assert.throws(() => writeCursorAtomic(cursorPath, older, ROOT), /locked by another Stop/);
  assert.equal(fs.readFileSync(cursorPath, "utf8"), committed, "nothing was written around the lock");
  assert.ok(fs.existsSync(lockPath), "the other Stop's lock is left alone");

  // A lock left behind by a crashed Stop (older than 30 s) is removed, and the write merges.
  const longAgo = new Date(Date.now() - 60_000);
  fs.utimesSync(lockPath, longAgo, longAgo);
  writeCursorAtomic(cursorPath, older, ROOT);
  assert.equal(fs.existsSync(lockPath), false);
  const cursor = readCursor(cursorPath, ROOT);
  assert.equal(cursor.lastStepIndex, 10);
  assert.deepEqual({ ...cursor.subagents["kid-a"], anchors: { ...cursor.subagents["kid-a"].anchors } }, newer.subagents["kid-a"]);

  // A lock taken over by another Stop meanwhile (it judged ours stale) is not removed on release.
  const renameSync = fs.renameSync;
  fs.renameSync = (from, to) => {
    fs.writeFileSync(lockPath, "another-stop");
    return renameSync(from, to);
  };
  try {
    writeCursorAtomic(cursorPath, 11, ROOT);
  } finally {
    fs.renameSync = renameSync;
  }
  assert.equal(readCursor(cursorPath, ROOT).lastStepIndex, 11);
  assert.equal(fs.readFileSync(lockPath, "utf8"), "another-stop", "another Stop's lock is never released by this one");
  fs.unlinkSync(lockPath);

  // A write that fails still releases the lock.
  fs.rmSync(cursorPath);
  fs.mkdirSync(path.join(cursorPath, "occupied"), { recursive: true });
  assert.throws(() => writeCursorAtomic(cursorPath, 11, ROOT));
  assert.equal(fs.existsSync(lockPath), false, "a failed write releases the lock");
});

test("a dangling symlink in place of the cursor lock never hangs a cursor write, and an old one is recovered", (t) => {
  const tmp = makeTempDir(t);
  const cursorPath = path.join(tmp, "cursors", `${ROOT}.json`);
  const lockPath = `${cursorPath}.lock`;
  fs.mkdirSync(path.dirname(cursorPath), { recursive: true });
  fs.symlinkSync(path.join(tmp, "missing-target"), lockPath);
  // Runs in a child process with a timeout, so a regression fails here instead of hanging the suite.
  const script = `
    import fs from "node:fs";
    import { writeCursorAtomic } from ${JSON.stringify(pathToFileURL(path.join(REPO_ROOT, "src", "sync.mjs")).href)};
    const cursorPath = ${JSON.stringify(cursorPath)};
    const lockPath = cursorPath + ".lock";
    const attempt = (step) => {
      try {
        writeCursorAtomic(cursorPath, step, ${JSON.stringify(ROOT)});
        return "written";
      } catch (err) {
        return err.message;
      }
    };
    const fresh = attempt(1);
    const longAgo = new Date(Date.now() - 60_000);
    fs.lutimesSync(lockPath, longAgo, longAgo);
    const stale = attempt(2);
    let lockLeft = true;
    try { fs.lstatSync(lockPath); } catch { lockLeft = false; }
    console.log(JSON.stringify({ fresh, stale, lockLeft }));
  `;
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", timeout: 10_000 });
  assert.equal(run.signal, null, `the cursor write hung (stderr: ${run.stderr})`);
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout), {
    fresh: "Cursor is locked by another Stop; the cursor was not updated.",
    stale: "written",
    lockLeft: false,
  });
  assert.equal(readCursor(cursorPath, ROOT).lastStepIndex, 2);
});

test("cursor subagent entries are validated one by one and cannot pollute prototypes", (t) => {
  const tmp = makeTempDir(t);
  const cursorPath = path.join(tmp, `${ROOT}.json`);
  const anchor = { traceId: "a".repeat(32), anchorStep: 6, containerSpanId: "b".repeat(16), anchor: "message" };
  const valid = (parent, depth) => ({ parent, depth, lastStepIndex: 0 });
  // Raw JSON text: an object literal with a "__proto__" key would set the prototype instead.
  const subagentsJson = [
    `"__proto__": ${JSON.stringify({ ...valid(ROOT, 1), polluted: true })}`,
    `"constructor": ${JSON.stringify(valid(ROOT, 1))}`,
    `"prototype": ${JSON.stringify(valid(ROOT, 1))}`,
    `"ok-1": ${JSON.stringify({
      parent: ROOT,
      depth: 1,
      lastStepIndex: 7,
      anchors: {
        4: anchor,
        x: anchor,
        5: { ...anchor, anchor: "teleport" },
        6: { ...anchor, traceId: "0".repeat(32) },
        7: { ...anchor, containerSpanId: "short" },
        // A segment after the subagent's last exported step was never placed with this anchor.
        8: anchor,
      },
    })}`,
    `"ok-2": ${JSON.stringify(valid("ok-1", 2))}`,
    `"too-deep": ${JSON.stringify({ ...valid("ok-2", 4) })}`,
    `"wrong-depth": ${JSON.stringify(valid("ok-1", 1))}`,
    `"skips-level": ${JSON.stringify(valid("ok-1", 3))}`,
    `"self-loop": ${JSON.stringify(valid("self-loop", 1))}`,
    `"cycle-a": ${JSON.stringify(valid("cycle-b", 2))}`,
    `"cycle-b": ${JSON.stringify(valid("cycle-a", 2))}`,
    `"orphan": ${JSON.stringify(valid("gone", 2))}`,
    `"../escape": ${JSON.stringify(valid(ROOT, 1))}`,
    `"bad-step": ${JSON.stringify({ parent: ROOT, depth: 1, lastStepIndex: -2 })}`,
    `"${ROOT}": ${JSON.stringify(valid(ROOT, 1))}`,
  ].join(",");
  fs.writeFileSync(cursorPath, `{"lastStepIndex": 4, "subagents": {${subagentsJson}}}`);

  const cursor = readCursor(cursorPath, ROOT);
  assert.equal(cursor.lastStepIndex, 4);
  assert.deepEqual(Object.keys(cursor.subagents), ["ok-1", "ok-2"]);
  assert.deepEqual(Object.keys(cursor.subagents["ok-1"].anchors), ["4"]);
  assert.deepEqual(cursor.subagents["ok-1"].anchors["4"], anchor);
  assert.equal({}.polluted, undefined);
  assert.equal(Object.getPrototypeOf(cursor.subagents), null);

  // Corrupt subagents never cost the root position; a corrupt root position starts over.
  for (const subagents of ["[1, 2]", '"x"', "null", "42"]) {
    fs.writeFileSync(cursorPath, `{"lastStepIndex": 2, "subagents": ${subagents}}`);
    const corrupt = readCursor(cursorPath, ROOT);
    assert.equal(corrupt.lastStepIndex, 2);
    assert.deepEqual(Object.keys(corrupt.subagents), []);
  }
  fs.writeFileSync(cursorPath, '{"lastStepIndex": "7"}');
  assert.equal(readCursor(cursorPath, ROOT).lastStepIndex, -1);

  // At most 64 entries survive, in file order.
  const many = Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`kid-${String(i).padStart(2, "0")}`, valid(ROOT, 1)]));
  fs.writeFileSync(cursorPath, JSON.stringify({ lastStepIndex: 0, subagents: many }));
  assert.deepEqual(Object.keys(readCursor(cursorPath, ROOT).subagents), Object.keys(many).slice(0, 64));
});

test("captureIo:false exports tool and subagent activity without names, arguments, outputs, errors, skills or subagent IDs", async (t) => {
  const s = await brainSetup(t, { configFile: { captureIo: false } });
  const secretChild = "childmarker-7f3a";
  s.writeRoot([
    userInput(0, 0, "PROMPT-MARKER"),
    plannerResponse(1, 1, {
      thinking: "THINKING-MARKER",
      truncated_fields: ["tool_calls"],
      tool_calls: [
        toolCall("read_file", { Path: "/home/u/skills/skillmarker/SKILL.md" }),
        toolCall("run_command", { CommandLine: "ARGS-MARKER" }),
        toolCall("view_file", { Path: "/nope" }),
        toolCall("invoke_subagent", { Prompt: "INSTRUCTION-MARKER", Role: "ROLE-MARKER", TypeName: "TYPE-MARKER" }),
      ],
    }),
    toolResult(2, 2, "SKILL-BODY-MARKER"),
    toolResult(3, 3, "OUTPUT-MARKER", { exit_code: 7, truncated_fields: ["content"] }),
    toolResult(4, 4, "Encountered error in step execution: ERRBODY-MARKER", { status: "ERROR", error: "ERROR-MARKER" }),
    toolResult(5, 5, invokeResultBody(secretChild)),
    plannerResponse(6, 7, { content: "REPLY-MARKER" }),
  ]);
  s.writeChild(secretChild, [
    systemMessage(0, 6, ROOT, "INSTRUCTION-MARKER"),
    plannerResponse(1, 6, {
      model: "claude-opus-5-5-xhigh",
      content: "CHILD-REPLY-MARKER",
      thinking: "CHILD-THINKING-MARKER",
      tool_calls: [toolCall("grep_search", { Query: "CHILD-ARGS-MARKER" })],
    }),
    toolResult(2, 7, "CHILD-OUTPUT-MARKER", { status: "ERROR", error: "CHILD-ERROR-MARKER" }),
  ]);

  assert.deepEqual(await s.sync(), { synced: true, turnsCount: 1, spansCount: 10, lastStepIndex: 6 });
  const [req] = s.server.requests;
  const forbidden = [
    ...["PROMPT", "THINKING", "ARGS", "SKILL-BODY", "OUTPUT", "ERRBODY", "ERROR", "INSTRUCTION", "ROLE", "TYPE", "REPLY"].map(
      (name) => `${name}-MARKER`,
    ),
    ...["CHILD-REPLY", "CHILD-THINKING", "CHILD-ARGS", "CHILD-OUTPUT", "CHILD-ERROR"].map((name) => `${name}-MARKER`),
    "skillmarker",
    secretChild,
    ...["read_file", "run_command", "view_file", "invoke_subagent", "grep_search"],
    ...["Exit code", "langfuse.trace.tags", "exitCode", "truncatedFields", "invokedConversationId"],
    ...["subagentConversationId", "parentConversationId", "langfuse.observation.input", "langfuse.observation.output"],
  ];
  for (const marker of forbidden) {
    assert.equal(req.raw.includes(marker), false, `request body contains "${marker}"`);
  }

  const byId = new Map(otlpSpans(req.body).map((span) => [span.spanId, span]));
  const turn = byId.get(spanIdOf(`turn-span:${ROOT}:0`));
  const tools = [2, 3, 4, 5].map((step) => byId.get(spanIdOf(`tool:${ROOT}:${step}`)));
  for (const tool of tools) {
    assert.equal(tool.name, "antigravity.tool");
    assert.equal(tool.parentSpanId, turn.spanId);
  }
  const toolBase = (stepIndex, toolCallIndex, status) => ({
    "langfuse.session.id": ROOT,
    "session.id": ROOT,
    "langfuse.observation.type": "tool",
    "langfuse.observation.metadata.source": "antigravity",
    "langfuse.observation.metadata.agent": "antigravity",
    "langfuse.observation.metadata.stepIndex": stepIndex,
    "langfuse.observation.metadata.plannerStepIndex": 1,
    "langfuse.observation.metadata.toolCallIndex": toolCallIndex,
    "langfuse.observation.metadata.status": status,
  });
  // A non-zero exit code is content: no level, no message.
  assert.deepEqual(attrValues(tools[1]), toolBase(3, 1, "DONE"));
  assert.deepEqual(tools[1].status, {});
  // An error keeps its level and OTLP error status, without the error text.
  assert.deepEqual(attrValues(tools[2]), { ...toolBase(4, 2, "ERROR"), "langfuse.observation.level": "ERROR" });
  assert.deepEqual(tools[2].status, { code: 2 });

  // The subagent hangs under the turn span (not the invoke tool span) and shows only presence/model/usage.
  const segment = byId.get(spanIdOf(`subagent-span:${secretChild}:0`));
  assert.equal(segment.parentSpanId, turn.spanId);
  assert.equal(segment.traceId, turn.traceId);
  assert.deepEqual(attrValues(segment), {
    "langfuse.session.id": ROOT,
    "session.id": ROOT,
    "langfuse.observation.type": "agent",
    "langfuse.observation.metadata.source": "antigravity",
    "langfuse.observation.metadata.agent": "antigravity",
    "langfuse.observation.metadata.modelName": "claude-opus-5-5-xhigh",
    "langfuse.observation.metadata.depth": 1,
    "langfuse.observation.metadata.segmentIndex": 0,
  });
  assert.deepEqual(attrValues(byId.get(spanIdOf(`subagent-gen:${secretChild}:1`))), {
    "langfuse.session.id": ROOT,
    "session.id": ROOT,
    "langfuse.observation.type": "generation",
    "langfuse.observation.model.name": "claude-opus-5-5",
    "langfuse.observation.usage_details": JSON.stringify({ input: 100, output: 10, cache_read: 0 }),
    "langfuse.observation.metadata.agent": "antigravity",
    "langfuse.observation.metadata.variant": "xhigh",
    "langfuse.observation.metadata.source": "antigravity",
    "langfuse.observation.metadata.depth": 1,
  });
  const childTool = byId.get(spanIdOf(`tool:${secretChild}:2`));
  assert.deepEqual(attrValues(childTool), {
    ...toolBase(2, 0, "ERROR"),
    "langfuse.observation.metadata.plannerStepIndex": 1,
    "langfuse.observation.metadata.depth": 1,
    "langfuse.observation.level": "ERROR",
  });
  assert.deepEqual(childTool.status, { code: 2 });
});
