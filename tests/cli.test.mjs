import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { isolatedEnv, makeTempDir, reply, runHookCli, startServer, writeJson, writeJsonl } from "./helpers.mjs";

const PUBLIC_KEY = "pk-lf-cli";
const SECRET_KEY = "sk-lf-cli-secret";
const BASIC_TOKEN = Buffer.from(`${PUBLIC_KEY}:${SECRET_KEY}`, "utf8").toString("base64");

test("the Stop hook CLI always prints {} and exits 0, logging only redacted errors", async (t) => {
  const tmp = makeTempDir(t);
  const server = await startServer(t);
  const env = isolatedEnv(tmp);
  writeJson(path.join(env.XDG_CONFIG_HOME, "antigravity-langfuse", "config.json"), {
    baseUrl: server.baseUrl,
    credentialFile: "~/lf-credentials.json",
  });
  writeJson(path.join(env.HOME, "lf-credentials.json"), { publicKey: PUBLIC_KEY, secretKey: SECRET_KEY });
  const transcriptPath = path.join(tmp, "transcript.jsonl");
  writeJsonl(transcriptPath, [
    { step_index: 0, type: "USER_INPUT", source: "USER_EXPLICIT", created_at: "2026-12-18T13:00:00Z", content: "CLI test" },
    { step_index: 1, type: "PLANNER_RESPONSE", created_at: "2026-12-18T13:00:01Z", model: "gemini-4-neon-medium", content: "CLI reply" },
  ]);
  const cursorDir = path.join(env.XDG_STATE_HOME, "antigravity-langfuse-plugin", "langfuse-cursors");
  const stopPayload = (conversationId) => JSON.stringify({ conversationId, transcriptPath, hookEventName: "Stop" });

  // Accepted export: silent, cursor written.
  const ok = await runHookCli(stopPayload("cli-conv-1"), env);
  assert.equal(ok.stderr, "");
  assert.equal(ok.code, 0);
  assert.equal(ok.stdout, "{}\n");
  assert.equal(server.requests.length, 1);
  assert.equal(JSON.parse(fs.readFileSync(path.join(cursorDir, "cli-conv-1.json"), "utf8")).lastStepIndex, 1);

  // Rejected inside HTTP 200: still fail-open, prefixed redacted stderr, no cursor.
  server.setHandler(reply(200, JSON.stringify({ partialSuccess: { rejectedSpans: 2, errorMessage: `bad ${SECRET_KEY}` } })));
  const rejected = await runHookCli(stopPayload("cli-conv-2"), env);
  assert.match(rejected.stderr, /^\[antigravity-langfuse-stop\] .*HTTP 200/m);
  for (const secret of [PUBLIC_KEY, SECRET_KEY, BASIC_TOKEN]) {
    assert.equal(rejected.stderr.includes(secret), false, "stderr must not contain credentials");
  }
  assert.equal(rejected.code, 0);
  assert.equal(rejected.stdout, "{}\n");
  assert.equal(fs.existsSync(path.join(cursorDir, "cli-conv-2.json")), false);

  // Garbage stdin: logged without echoing the input, still fail-open.
  const garbage = await runHookCli(`not-json ${SECRET_KEY}`, env);
  assert.match(garbage.stderr, /^\[antigravity-langfuse-stop\] invalid stdin JSON/m);
  assert.equal(garbage.stderr.includes(SECRET_KEY), false);
  assert.equal(garbage.code, 0);
  assert.equal(garbage.stdout, "{}\n");
});

// The test-level timeout turns a hook that never aborts into a failure instead of a hung suite.
test("the Stop hook CLI aborts a stalled export at timeoutMs and still prints {} and exits 0", { timeout: 5000 }, async (t) => {
  const tmp = makeTempDir(t);
  // Reads the request, then never answers: only the client-side timeout can end the export.
  const server = await startServer(t, () => {});
  const env = isolatedEnv(tmp, {
    LANGFUSE_BASE_URL: server.baseUrl,
    LANGFUSE_PUBLIC_KEY: PUBLIC_KEY,
    LANGFUSE_SECRET_KEY: SECRET_KEY,
    AGY_LANGFUSE_TIMEOUT_MS: "100",
  });
  const transcriptPath = path.join(tmp, "transcript.jsonl");
  writeJsonl(transcriptPath, [
    { step_index: 0, type: "USER_INPUT", created_at: "2026-12-18T13:00:00Z", content: "Hi" },
    { step_index: 1, type: "PLANNER_RESPONSE", created_at: "2026-12-18T13:00:01Z", content: "Hello" },
  ]);

  const result = await runHookCli(JSON.stringify({ conversationId: "cli-stalled", transcriptPath }), env);
  assert.match(result.stderr, /^\[antigravity-langfuse-stop\] Langfuse OTLP export timed out after 100ms\.$/m);
  for (const secret of [PUBLIC_KEY, SECRET_KEY, BASIC_TOKEN]) {
    assert.equal(result.stderr.includes(secret), false, "stderr must not contain credentials");
  }
  assert.equal(result.code, 0);
  assert.equal(result.stdout, "{}\n");
  assert.equal(server.requests.length, 1);
  assert.equal(
    fs.existsSync(path.join(env.XDG_STATE_HOME, "antigravity-langfuse-plugin", "langfuse-cursors", "cli-stalled.json")),
    false,
    "cursor must not advance after a timeout",
  );
});

// The test-level timeout turns a hook that waits for the lookup forever into a failure.
test("the Stop hook CLI gives up on a stalled release lookup within its time limit and still exports silently", { timeout: 5000 }, async (t) => {
  const tmp = makeTempDir(t);
  // Lookups (GET) are read and never answered; the export (POST) is accepted.
  const server = await startServer(t, (req, res) => {
    if (req.method === "POST") {
      reply(200, "{}")(req, res);
    }
  });
  const ruleFile = path.join(tmp, "AGENTS.md");
  fs.writeFileSync(ruleFile, "# Rules\n");
  const env = isolatedEnv(tmp, {
    LANGFUSE_BASE_URL: server.baseUrl,
    LANGFUSE_PUBLIC_KEY: PUBLIC_KEY,
    LANGFUSE_SECRET_KEY: SECRET_KEY,
    // Lookups get min(1500, 8000 - timeoutMs) = 300 ms.
    AGY_LANGFUSE_TIMEOUT_MS: "7700",
  });
  writeJson(path.join(env.XDG_CONFIG_HOME, "antigravity-langfuse", "config.json"), {
    releasePrompt: { name: "team/AGENTS", file: ruleFile },
  });
  const transcriptPath = path.join(tmp, "transcript.jsonl");
  writeJsonl(transcriptPath, [
    { step_index: 0, type: "USER_INPUT", created_at: "2026-12-18T13:00:00Z", content: "Hi" },
    { step_index: 1, type: "PLANNER_RESPONSE", created_at: "2026-12-18T13:00:01Z", content: "Hello" },
  ]);

  const result = await runHookCli(JSON.stringify({ conversationId: "cli-lookup", transcriptPath }), env);
  assert.equal(result.stderr, "", "a lookup problem is not an error of the hook");
  assert.equal(result.code, 0);
  assert.equal(result.stdout, "{}\n");
  assert.deepEqual(
    server.requests.map((request) => request.method),
    ["GET", "POST"],
  );
  const [turn] = server.requests[1].body.resourceSpans[0].scopeSpans[0].spans;
  const attributes = Object.fromEntries(turn.attributes.map(({ key, value }) => [key, value.stringValue]));
  assert.match(attributes["langfuse.release"], /^team\/AGENTS#[0-9a-f]{12}$/);
  assert.equal(attributes["langfuse.observation.metadata.releaseStatus"], "unavailable");
});

test("the Stop hook CLI stays silent when Langfuse is not configured", async (t) => {
  const tmp = makeTempDir(t);
  const transcriptPath = path.join(tmp, "transcript.jsonl");
  writeJsonl(transcriptPath, [
    { step_index: 0, type: "USER_INPUT", content: "Hi" },
    { step_index: 1, type: "PLANNER_RESPONSE", content: "Hello" },
  ]);

  const result = await runHookCli(JSON.stringify({ conversationId: "../not-even-valid", transcriptPath }), isolatedEnv(tmp));
  assert.equal(result.stderr, "");
  assert.equal(result.code, 0);
  assert.equal(result.stdout, "{}\n");
});
