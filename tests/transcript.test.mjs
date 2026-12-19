import test from "node:test";
import assert from "node:assert/strict";
import { buildTurnsSpans, groupTranscriptTurns, parseAgyModel, parseTranscriptJsonl } from "../src/transcript.mjs";

test("parseAgyModel splits a trailing effort variant and defaults otherwise", () => {
  assert.deepEqual(parseAgyModel("gemini-4-neon-high"), { model: "gemini-4-neon", variant: "high" });
  assert.deepEqual(parseAgyModel("claude-opus-5-5-XHIGH"), { model: "claude-opus-5-5", variant: "xhigh" });
  for (const variant of ["none", "low", "medium", "max"]) {
    assert.deepEqual(parseAgyModel(`model-a-${variant}`), { model: "model-a", variant });
  }
  assert.deepEqual(parseAgyModel("gpt-5.4"), { model: "gpt-5.4", variant: "default" });
  assert.deepEqual(parseAgyModel(""), { model: "unknown", variant: "default" });
  assert.deepEqual(parseAgyModel(undefined), { model: "unknown", variant: "default" });
});

test("transcript turns start at explicit USER_INPUT; malformed lines, system messages and orphans are skipped", () => {
  const text = [
    JSON.stringify({ step_index: 0, type: "SYSTEM_MESSAGE", source: "SYSTEM", content: "startup" }),
    JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", content: "orphan" }),
    "{not-json",
    JSON.stringify({ step_index: 2, type: "USER_INPUT", source: "USER_EXPLICIT", content: "First" }),
    JSON.stringify({ step_index: 3, type: "PLANNER_RESPONSE", tool_calls: [{ name: "read_file" }] }),
    JSON.stringify({ step_index: 4, type: "USER_INPUT", source: "SYSTEM_GENERATED", content: "not a turn start" }),
    JSON.stringify({ step_index: 5, type: "PLANNER_RESPONSE", content: "First reply" }),
    JSON.stringify({ step_index: 6, type: "USER_INPUT", text: "Second, no source" }),
    JSON.stringify({ step_index: 7, type: "PLANNER_RESPONSE", content: "Second reply" }),
    "",
  ].join("\r\n");

  const turns = groupTranscriptTurns(parseTranscriptJsonl(text));
  assert.deepEqual(
    turns.map((turn) => ({
      start: turn.startStepIndex,
      end: turn.endStepIndex,
      userText: turn.userText,
      responses: turn.responses.length,
    })),
    [
      { start: 2, end: 5, userText: "First", responses: 2 },
      { start: 6, end: 7, userText: "Second, no source", responses: 1 },
    ],
  );
});

test("span timestamps stay within uint64 and never end before they start", () => {
  const UINT64_MAX = 2n ** 64n - 1n;
  const before = BigInt(Date.now()) * 1_000_000n;
  const { spans } = buildTurnsSpans(
    groupTranscriptTurns([
      { step_index: 0, type: "USER_INPUT", created_at: "not-a-date", content: "Q" },
      { step_index: 1, type: "PLANNER_RESPONSE", created_at: "2026-12-18T12:00:05Z", content: "A1" },
      { step_index: 2, type: "PLANNER_RESPONSE", created_at: "2026-12-18T12:00:01Z", content: "A2" },
      { step_index: 3, type: "USER_INPUT", created_at: "3000-01-01T00:00:00Z", content: "Q2" },
      { step_index: 4, type: "PLANNER_RESPONSE", created_at: "3000-01-01T00:00:01Z", content: "A3" },
    ]),
    { conversationId: "conv-bad-ts" },
  );

  assert.equal(spans.length, 5);
  for (const span of spans) {
    assert.match(span.startTimeUnixNano, /^\d+$/);
    assert.match(span.endTimeUnixNano, /^\d+$/);
    assert.ok(BigInt(span.endTimeUnixNano) <= UINT64_MAX, `${span.endTimeUnixNano} exceeds uint64`);
    assert.ok(BigInt(span.endTimeUnixNano) >= BigInt(span.startTimeUnixNano), "end precedes start");
  }
  // Invalid or out-of-range turn starts fall back to "now".
  for (const root of spans.filter((span) => !Object.hasOwn(span, "parentSpanId"))) {
    assert.ok(BigInt(root.startTimeUnixNano) >= before);
  }
});
