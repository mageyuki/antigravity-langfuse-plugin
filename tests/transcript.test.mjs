import test from "node:test";
import assert from "node:assert/strict";
import {
  buildConversationUnits,
  buildTurnsSpans,
  decodeToolArgs,
  extractSkillName,
  groupSubagentSegments,
  groupTranscriptTurns,
  matchToolResults,
  parseAgyModel,
  parseGenericContent,
  parseSystemMessage,
  parseTranscriptJsonl,
  skillTags,
  truncateUtf8,
} from "../src/transcript.mjs";
import { attrValues, invokeResultBody, plannerResponse, systemMessage, toolCall, toolResult, userInput } from "./helpers.mjs";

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

test("tool results pair with tool calls only through an unbroken run of following steps", () => {
  const calls = (n) => Array.from({ length: n }, (_, i) => toolCall(`tool_${i}`));
  const entries = [
    userInput(0, 0, "q"),
    plannerResponse(1, 1, { tool_calls: calls(3) }),
    toolResult(2, 2, "r0"),
    toolResult(3, 2, "r1"),
    toolResult(4, 2, "r2"),
    // The second call is still running: only the first has a result.
    plannerResponse(10, 10, { tool_calls: calls(2) }),
    toolResult(11, 11, "running-0"),
    // A dropped malformed line left a gap at step 21: nothing may be paired across it.
    plannerResponse(20, 20, { tool_calls: calls(2) }),
    toolResult(22, 22, "after-gap-a"),
    toolResult(23, 22, "after-gap-b"),
    // Stray results: after a response without tool calls, and after another entry type.
    plannerResponse(30, 30, { content: "no tools" }),
    toolResult(31, 31, "stray"),
    plannerResponse(40, 40, { tool_calls: calls(1) }),
    systemMessage(41, 41, "someone", "hi"),
    toolResult(42, 42, "after-system-message"),
  ];
  const expected = [
    [1, 0, "tool_0", 2],
    [1, 1, "tool_1", 3],
    [1, 2, "tool_2", 4],
    [10, 0, "tool_0", 11],
  ];
  assert.deepEqual(
    matchToolResults(entries).map((m) => [m.plannerStepIndex, m.toolCallIndex, m.toolCall.name, m.stepIndex]),
    expected,
  );
  // Only matched pairs become tool spans.
  const { units } = buildConversationUnits(groupTranscriptTurns(entries), { conversationId: "c" });
  const tools = units.filter((unit) => attrValues(unit.span)["langfuse.observation.type"] === "tool");
  assert.deepEqual(
    tools.map((unit) => [unit.stepIndex, unit.span.name, attrValues(unit.span)["langfuse.observation.output"]]),
    [
      [2, "tool_0", "r0"],
      [3, "tool_1", "r1"],
      [4, "tool_2", "r2"],
      [11, "tool_0", "running-0"],
    ],
  );
});

test("decodeToolArgs JSON-decodes string values and keeps anything else as it is", () => {
  assert.deepEqual(
    decodeToolArgs({
      Path: '"/a b.txt"',
      StartLine: "12",
      Flags: '["-v"]',
      Raw: "/not/json",
      Cut: '"truncated mid-str',
      Already: 5,
      Nested: { x: 1 },
    }),
    { Path: "/a b.txt", StartLine: 12, Flags: ["-v"], Raw: "/not/json", Cut: '"truncated mid-str', Already: 5, Nested: { x: 1 } },
  );
  for (const notAnObject of [null, undefined, "x", 42, ["a"]]) {
    assert.deepEqual(decodeToolArgs(notAnObject), {});
  }
  const decoded = decodeToolArgs(JSON.parse('{"__proto__": "\\"x\\""}'));
  assert.equal(Object.getPrototypeOf(decoded), Object.prototype);
  assert.equal(Object.getOwnPropertyDescriptor(decoded, "__proto__").value, "x");
});

test("parseGenericContent uses the Created/Completed At header only when both timestamps parse", () => {
  const fallback = "2026-12-18T12:00:00Z";
  const header = "Created At: 2026-12-19T01:57:05+09:00\nCompleted At: 2026-12-19T01:57:08+09:00";
  assert.deepEqual(parseGenericContent(`${header}\nMessage sent.\nSecond line`, fallback), {
    startTime: "2026-12-19T01:57:05+09:00",
    endTime: "2026-12-19T01:57:08+09:00",
    body: "Message sent.\nSecond line",
  });
  assert.equal(Date.parse(parseGenericContent(header, fallback).startTime), Date.parse("2026-12-18T16:57:05Z"));
  assert.equal(parseGenericContent(header, fallback).body, "");
  for (const content of [
    "Created At: 2026-12-19T01:57:05+09:00\nTool is running as a background task",
    "Created At: soon\nCompleted At: 2026-12-19T01:57:08+09:00\nbody",
    "Created At: 2026-12-19T01:57:05+09:00\nCompleted At: later\nbody",
    `note\n${header}\nbody`,
    "plain output",
  ]) {
    assert.deepEqual(parseGenericContent(content, fallback), { startTime: fallback, endTime: fallback, body: content }, content);
  }
  assert.deepEqual(parseGenericContent(undefined, fallback), { startTime: fallback, endTime: fallback, body: "" });
});

test("tool status maps to level, status message and OTLP status, with error text only under captureIo", () => {
  const entries = [
    userInput(0, 0, "q"),
    plannerResponse(1, 1, { tool_calls: Array.from({ length: 7 }, () => toolCall("run_command")) }),
    toolResult(2, 2, "Encountered error in step execution: file does not exist", { status: "ERROR", error: "file does not exist" }),
    toolResult(3, 3, "Step was canceled", { status: "CANCELED" }),
    toolResult(4, 4, "Command exited with code 2.", { exit_code: 2 }),
    toolResult(5, 5, "Command exited with code 0.", { exit_code: 0 }),
    toolResult(6, 6, "é".repeat(3000), { status: "ERROR" }),
    toolResult(7, 7, "", { status: "ERROR" }),
    toolResult(8, 8, "Tool is running", { status: "RUNNING" }),
  ];
  const rows = (captureIo) =>
    buildConversationUnits(groupTranscriptTurns(entries), { conversationId: "c" }, { captureIo })
      .units.map((unit) => unit.span)
      .filter((span) => attrValues(span)["langfuse.observation.type"] === "tool")
      .map((span) => {
        const attrs = attrValues(span);
        return {
          status: attrs["langfuse.observation.metadata.status"],
          level: attrs["langfuse.observation.level"],
          message: attrs["langfuse.observation.status_message"],
          otlp: span.status,
        };
      });

  const captured = rows(true);
  // A long body without an error field becomes a message capped at 2 KiB on a character boundary.
  const long = captured[4].message;
  assert.ok(Buffer.byteLength(long, "utf8") <= 2048);
  assert.match(long, /^é+\n\[truncated by antigravity-langfuse-plugin: 6000 bytes total\]$/);
  assert.deepEqual(captured, [
    { status: "ERROR", level: "ERROR", message: "file does not exist", otlp: { code: 2, message: "file does not exist" } },
    { status: "CANCELED", level: "WARNING", message: "Step was canceled", otlp: {} },
    { status: "DONE", level: "WARNING", message: "Exit code 2", otlp: {} },
    { status: "DONE", level: undefined, message: undefined, otlp: {} },
    { status: "ERROR", level: "ERROR", message: long, otlp: { code: 2, message: long } },
    { status: "ERROR", level: "ERROR", message: "Tool step failed", otlp: { code: 2, message: "Tool step failed" } },
    { status: "UNKNOWN", level: undefined, message: undefined, otlp: {} },
  ]);

  const quiet = { level: undefined, message: undefined, otlp: {} };
  const error = { status: "ERROR", level: "ERROR", message: undefined, otlp: { code: 2 } };
  assert.deepEqual(rows(false), [
    error,
    { status: "CANCELED", level: "WARNING", message: "Step was canceled", otlp: {} },
    { status: "DONE", ...quiet },
    { status: "DONE", ...quiet },
    error,
    error,
    { status: "UNKNOWN", ...quiet },
  ]);
});

test("subagent transcripts split into one segment per instruction from the parent", () => {
  const parent = "parent-1";
  const segments = groupSubagentSegments(
    [
      systemMessage(0, 0, parent, "First task\nwith two lines"),
      plannerResponse(1, 1, { content: "a" }),
      systemMessage(2, 2, "sibling-9", "FYI"),
      plannerResponse(3, 3, { content: "b" }),
      systemMessage(4, 4, parent, "Second task"),
      plannerResponse(5, 5, { content: "c" }),
    ],
    parent,
  );
  const view = (segment) => ({
    index: segment.segmentIndex,
    start: segment.startStepIndex,
    end: segment.endStepIndex,
    body: segment.messageBody,
    responses: segment.responses.length,
  });
  assert.deepEqual(segments.map(view), [
    { index: 0, start: 0, end: 3, body: "First task\nwith two lines", responses: 2 },
    { index: 1, start: 4, end: 5, body: "Second task", responses: 1 },
  ]);

  // An unrecognised first message still opens segment 0, with its raw content as the instruction.
  const odd = groupSubagentSegments(
    [{ step_index: 0, type: "SYSTEM_MESSAGE", content: "free-form start" }, plannerResponse(1, 1, { content: "x" })],
    parent,
  );
  assert.deepEqual(odd.map(view), [{ index: 0, start: 0, end: 1, body: "free-form start", responses: 1 }]);

  assert.deepEqual(parseSystemMessage(systemMessage(0, 0, parent, "x").content), { sender: parent, body: "x" });
  assert.deepEqual(parseSystemMessage("plain"), { sender: null, body: "plain" });
});

test("skill tags come only from successful SKILL.md reads with plain names", () => {
  const read = (Path, status = "DONE", tool = "read_file") => extractSkillName(tool, status, decodeToolArgs(toolCall(tool, { Path }).args));
  assert.equal(read("/home/u/.config/opencode/skills/test-audit/SKILL.md"), "test-audit");
  assert.equal(read("skills/a.b_c-1/SKILL.md"), "a.b_c-1");
  assert.equal(read("C:\\Users\\u\\skills\\win-skill\\SKILL.md"), "win-skill");
  assert.equal(read("/x/skills/test-audit/SKILL.md", "ERROR"), null);
  assert.equal(read("/x/skills/test-audit/SKILL.md", "DONE", "write_file"), null);
  for (const path of [
    "/x/skills/../etc/SKILL.md",
    "/x/skills/a/../b/SKILL.md",
    "C:\\x\\skills\\..\\b\\SKILL.md",
    "/x/skills/.hidden/SKILL.md",
    "/x/skills/-dash/SKILL.md",
    `/x/skills/${"a".repeat(65)}/SKILL.md`,
    "/x/skills/name/README.md",
    "/x/skills/name/sub/SKILL.md",
    "/x/myskills/name/SKILL.md",
  ]) {
    assert.equal(read(path), null, path);
  }
  assert.equal(extractSkillName("read_file", "DONE", { Path: 42 }), null);

  const names = Array.from({ length: 25 }, (_, i) => `skill-${String(24 - i).padStart(2, "0")}`);
  assert.deepEqual(
    skillTags([...names, "skill-03", null, "../bad"]),
    Array.from({ length: 20 }, (_, i) => `skill:skill-${String(i).padStart(2, "0")}`),
  );
});

test("truncateUtf8 cuts on character boundaries and never exceeds the byte limit, suffix included", () => {
  assert.equal(truncateUtf8("short", 100), "short");
  assert.equal(truncateUtf8("a".repeat(100), 100), "a".repeat(100));
  const asciiSuffix = "\n[truncated by antigravity-langfuse-plugin: 200 bytes total]";
  assert.equal(truncateUtf8("a".repeat(200), 100), `${"a".repeat(100 - asciiSuffix.length)}${asciiSuffix}`);

  for (const unit of ["é", "日", "😀", "a😀"]) {
    const text = unit.repeat(60);
    const suffix = `\n[truncated by antigravity-langfuse-plugin: ${Buffer.byteLength(text)} bytes total]`;
    for (let max = suffix.length; max < suffix.length + 12; max += 1) {
      const out = truncateUtf8(text, max);
      assert.ok(Buffer.byteLength(out, "utf8") <= max, `${unit} @ ${max}`);
      assert.ok(out.endsWith(suffix));
      const kept = out.slice(0, out.length - suffix.length);
      assert.ok(text.startsWith(kept));
      // A split surrogate pair would not survive a UTF-8 round trip (it becomes U+FFFD).
      assert.equal(Buffer.from(kept, "utf8").toString("utf8"), kept, `${unit} @ ${max}`);
      // As much as fits is kept: the next whole character would overflow.
      const next = String.fromCodePoint(text.slice(kept.length).codePointAt(0));
      assert.ok(Buffer.byteLength(kept + next + suffix, "utf8") > max, `${unit} @ ${max}`);
    }
  }
  assert.ok(Buffer.byteLength(truncateUtf8("x".repeat(100), 10)) <= 10);
  assert.equal(truncateUtf8("a".repeat(65536), 65536).length, 65536);
});

test("captured text fields are capped at 64 KiB on every span type", () => {
  const big = "b".repeat(65536 + 10);
  const { spans } = buildTurnsSpans(
    groupTranscriptTurns([
      userInput(0, 0, big),
      plannerResponse(1, 1, { thinking: big, tool_calls: [toolCall("read_file", { Path: big })] }),
      toolResult(2, 2, big),
      plannerResponse(3, 3, { content: big }),
    ]),
    { conversationId: "c" },
  );
  const truncated = [];
  for (const span of spans) {
    for (const [key, value] of Object.entries(attrValues(span))) {
      if (typeof value === "string") {
        assert.ok(Buffer.byteLength(value) <= 65536, `${span.name} ${key}`);
        if (value.includes("[truncated by antigravity-langfuse-plugin:")) {
          truncated.push(`${span.name} ${key.replace("langfuse.observation.", "")}`);
        }
      }
    }
  }
  assert.deepEqual(truncated, [
    "antigravity.turn langfuse.trace.input",
    "antigravity.turn langfuse.trace.output",
    "antigravity.turn input",
    "antigravity.turn output",
    "antigravity.generation input",
    "antigravity.generation metadata.thinking",
    "read_file input",
    "read_file output",
    "antigravity.generation input",
    "antigravity.generation output",
  ]);
});

test("tool span names, toolCalls and truncatedFields have their own byte caps", () => {
  const fields = Array.from({ length: 400 }, (_, i) => `field-${i}`);
  const { units } = buildConversationUnits(
    groupTranscriptTurns([
      userInput(0, 0, "q"),
      plannerResponse(1, 1, { tool_calls: [toolCall("n".repeat(5000))], truncated_fields: fields }),
      toolResult(2, 2, "r", { truncated_fields: fields }),
    ]),
    { conversationId: "c" },
  );
  const [generation, tool] = units.map((unit) => unit.span);
  const marker = /\[truncated by antigravity-langfuse-plugin: \d+ bytes total\]$/;
  const genAttrs = attrValues(generation);
  const toolAttrs = attrValues(tool);
  for (const [value, max] of [
    [tool.name, 256],
    [genAttrs["langfuse.observation.metadata.toolCalls"], 4096],
    [genAttrs["langfuse.observation.metadata.truncatedFields"], 2048],
    [toolAttrs["langfuse.observation.metadata.truncatedFields"], 2048],
  ]) {
    assert.ok(Buffer.byteLength(value, "utf8") <= max, `${value.slice(0, 20)}... exceeds ${max}`);
    assert.match(value, marker);
  }
  assert.ok(tool.name.startsWith("nnnn"));
});

test("invoke_subagent results yield a child ID only from the top-level conversationId of the canonical block", () => {
  const marker = "Created the following subagent:";
  const bodies = [
    invokeResultBody("kid-ok"),
    // An ID-like string before the canonical block is ignored; the block's own ID is used.
    `Note: {"conversationId": "decoy-before"}\n${invokeResultBody("kid-after-decoy")}`,
    // No canonical block at all.
    '{"conversationId": "no-marker"}',
    // Only a nested ID.
    `${marker}\n{"subagent": {"conversationId": "nested-only"}}`,
    // Two blocks are ambiguous.
    `${invokeResultBody("twice-a")}\n${invokeResultBody("twice-b")}`,
    // Malformed JSON.
    `${marker}\n{"conversationId": "broken-1", "logAbsoluteUri": `,
    // Not a valid conversation ID.
    `${marker}\n{"conversationId": "../escape"}`,
    // Duplicate top-level keys (JSON.parse would silently keep the last one), also when escaped.
    `${marker}\n{"conversationId": "dup-a", "conversationId": "dup-b"}`,
    `${marker}\n{"conversationId": "dup-c", "conversation\\u0049d": "dup-d"}`,
    // The same key nested deeper does not count as a duplicate.
    `${marker}\n{"conversationId": "kid-nested-ok", "parent": {"conversationId": "inner"}, "ids": ["conversationId"]}`,
  ];
  const { index, units } = buildConversationUnits(
    groupTranscriptTurns([
      userInput(0, 0, "Fan out"),
      plannerResponse(1, 1, { tool_calls: bodies.map(() => toolCall("invoke_subagent", { Prompt: "x" })) }),
      ...bodies.map((body, i) => toolResult(2 + i, 2, body)),
    ]),
    { conversationId: "c" },
  );
  assert.deepEqual([...index.invokes.keys()], ["kid-ok", "kid-after-decoy", "kid-nested-ok"]);
  assert.deepEqual(
    units.filter((unit) => unit.invokedSubagentId).map((unit) => unit.invokedSubagentId),
    ["kid-ok", "kid-after-decoy", "kid-nested-ok"],
  );
});

const controller = { agentName: "antigravity-controller" };
const banner = '[T3 Code: the agent in T3 thread "parent-1" sent this message, not the user.]';
const brief = "Act as the review sub-agent for this task.";

function t3Metadata(span) {
  const prefix = "langfuse.observation.metadata.t3.";
  return Object.fromEntries(
    Object.entries(attrValues(span)).filter(([key]) => key.startsWith(prefix)).map(([key, value]) => [key.slice(prefix.length), value]),
  );
}

test("T3 Worker attribution persists across turns, tools and later Stop exports", () => {
  const prompt = [
    "<t3_code_instructions>Instructions</t3_code_instructions>", "", "<user_request>",
    banner, "", brief, "Review this change.", "</user_request>",
  ].join("\n");
  const turns = groupTranscriptTurns([
    userInput(0, 0, prompt),
    plannerResponse(1, 1),
    userInput(2, 2, "Check again."),
    plannerResponse(3, 3, { tool_calls: [toolCall("read_file")] }),
    toolResult(4, 4, "file contents"),
  ]);
  const context = { conversationId: "worker", lastUserInput: "Check again." };
  const { spans } = buildTurnsSpans(turns, context, controller);
  assert.equal(spans.length, 5);
  for (const span of spans) {
    const attrs = attrValues(span);
    assert.equal(attrs["langfuse.observation.metadata.agent"], "antigravity-worker");
    assert.deepEqual(t3Metadata(span), attrs["langfuse.observation.type"] === "tool"
      ? {} : { delegated: "true", role: "review", parent_thread: "parent-1" });
  }
  assert.deepEqual(buildTurnsSpans(turns, context, { ...controller, afterStepIndex: 1 }).spans, spans.slice(2));
});

test("T3 plan-mode briefs recognize the opening wrapper or sender but ignore examples in prose", () => {
  const request = banner + "\n\n" + brief;
  const wrapped = "/plan <t3_code_instructions>Setup</t3_code_instructions>\n\n<user_request>\n" + request;
  for (const prompt of ["<USER_REQUEST>\n" + wrapped, "<user_request>\n/plan " + request, "Explain " + wrapped]) {
    const { spans } = buildTurnsSpans(
      groupTranscriptTurns([userInput(0, 0, prompt), plannerResponse(1, 1)]),
      { conversationId: "c" }, controller,
    );
    const example = prompt.startsWith("Explain");
    assert.equal(attrValues(spans[0])["langfuse.observation.metadata.agent"], example ? controller.agentName : "antigravity-worker");
    assert.deepEqual(t3Metadata(spans[1]), example ? {} : { delegated: "true", role: "review", parent_thread: "parent-1" });
  }
});

test("T3 role or sender alone identifies Workers and only a controller suffix is replaced", () => {
  const wrapped = "<t3_code_instructions>Setup</t3_code_instructions>\n\n<user_request>\n" + brief;
  for (const [prompt, agentName, expectedAgent, metadata] of [
    [brief, "custom", "custom", { role: "review" }],
    [wrapped, "x-CONTROLLER", "x-worker", { role: "review" }],
    ["<USER_REQUEST>\n" + wrapped, "x-controller", "x-worker", { role: "review" }],
    ["<USER_REQUEST>Act as the test sub-agent for this task.", "x-controller-v2", "x-controller-v2", { role: "test" }],
    [banner + "\nDo this.", "x-controller", "x-worker", { parent_thread: "parent-1" }],
  ]) {
    const { spans } = buildTurnsSpans(
      groupTranscriptTurns([userInput(0, 0, prompt), plannerResponse(1, 1)]),
      { conversationId: "c" }, { agentName },
    );
    assert.equal(attrValues(spans[0])["langfuse.observation.metadata.agent"], expectedAgent);
    assert.deepEqual(t3Metadata(spans[1]), { delegated: "true", ...metadata });
  }
});

test("T3 attribution recovers a truncated opening from the first Stop or a later sender banner", () => {
  const opening = { ...userInput(0, 0, "start ... end"), truncated_fields: ["content"] };
  const entries = [opening, plannerResponse(1, 1)];
  const first = buildTurnsSpans(groupTranscriptTurns(entries), { conversationId: "c", lastUserInput: brief }, controller);
  assert.deepEqual(t3Metadata(first.spans[0]), { delegated: "true", role: "review" });
  const later = buildTurnsSpans(
    groupTranscriptTurns([...entries, userInput(2, 2, banner + "\nContinue"), plannerResponse(3, 3)]),
    { conversationId: "c", lastUserInput: brief }, { ...controller, afterStepIndex: 1 },
  );
  assert.deepEqual(t3Metadata(later.spans[0]), { delegated: "true", parent_thread: "parent-1" });
});

test("T3 examples in Controller prose, Markdown and later requests do not reclassify the conversation", () => {
  const prompt = ['Explain "' + brief + '"', "> " + brief, "```", brief, "```"].join("\n");
  const { spans } = buildTurnsSpans(
    groupTranscriptTurns([userInput(0, 0, prompt), plannerResponse(1, 1), userInput(2, 2, brief), plannerResponse(3, 3)]),
    { conversationId: "c", lastUserInput: brief }, controller,
  );
  assert.equal(spans.length, 4);
  for (const span of spans) {
    assert.equal(attrValues(span)["langfuse.observation.metadata.agent"], controller.agentName);
    assert.deepEqual(t3Metadata(span), {});
  }
});

test("T3 fallback does not override an intact Controller prompt about truncated output", () => {
  const entries = [userInput(0, 0, "Explain the truncated output."), plannerResponse(1, 1)];
  const first = buildTurnsSpans(groupTranscriptTurns(entries), { conversationId: "c", lastUserInput: brief }, controller);
  const later = buildTurnsSpans(
    groupTranscriptTurns([...entries, userInput(2, 2, banner + "\nUpdate"), plannerResponse(3, 3)]),
    { conversationId: "c" }, controller,
  );
  assert.deepEqual([t3Metadata(first.spans[0]), t3Metadata(later.spans[2])], [{}, {}]);
});

test("T3 direct and wrapped tools correlate full and preview results even with captureIo off", () => {
  const result = {
    taskId: "task-7", childThreadId: "child-9", providerInstanceId: "codex", model: "gpt-6.3-astra", status: "running",
  };
  const preview = "Result truncated.\nHere is a preview of the output:\n" +
    JSON.stringify({ ...result, status: "completed", output: "private-text" }).slice(0, -2);
  const expected = { task_id: "task-7", child_thread_id: "child-9", target_provider: "codex", target_model: "gpt-6.3-astra" };
  for (const wrapper of ["direct", "flat", "object", "string"]) {
    const call = (name, args) => {
      if (wrapper === "direct") return toolCall("mcp_t3-code_" + name, args);
      if (wrapper === "flat") return toolCall("mcp_t3-code_tool_call", { name, ...args });
      return toolCall("mcp_t3-code_tool_call", {
        name, arguments: wrapper === "string" ? JSON.stringify(args) : args, toolSummary: "private-text",
      });
    };
    const target = { providerInstanceId: "requested", model: "requested-model" };
    const turns = groupTranscriptTurns([
      userInput(0, 0, "Delegate"),
      plannerResponse(1, 1, {
        tool_calls: [call("delegate_task", { role: "implementation", task: "private-text", target }), call("task_status", { taskId: "task-7" })],
      }),
      toolResult(2, 2, JSON.stringify(result)),
      toolResult(3, 3, preview),
    ]);
    for (const captureIo of [true, false]) {
      const { spans } = buildTurnsSpans(turns, { conversationId: "c" }, { ...controller, captureIo });
      assert.deepEqual(spans.map(t3Metadata), [
        {}, {}, { ...expected, task_status: "running", role: "implementation" }, { ...expected, task_status: "completed" },
      ]);
      if (!captureIo) assert.doesNotMatch(JSON.stringify(spans), /private-text|mcp_t3-code/);
    }
  }
});

test("T3 middle-truncated results retain only complete fields before the cut, with or without a preview header", () => {
  const prefix = '{"taskId":"task-7","childThreadId":"child-9","status":"running","providerInstanceId":"codex","model":"gpt-6.3-astra","summary":"AAA';
  const suffix = 'ZZZ","status":"untrusted"}';
  const { spans } = buildTurnsSpans(groupTranscriptTurns([
    userInput(0, 0, "Delegate"),
    plannerResponse(1, 1, {
      tool_calls: [toolCall("mcp_t3-code_task_status"), toolCall("mcp_t3-code_delegate_task", { role: "research" })],
    }),
    toolResult(2, 2, prefix + "\n<truncated 6341 of 16139 bytes from the middle of the output>\n" + suffix),
    toolResult(3, 3, "Here is a preview with the middle of the output truncated:\n" + prefix + "\r\n<truncated 2500 bytes>\r\n" + suffix),
  ]), { conversationId: "c" }, { captureIo: false });
  const expected = {
    task_id: "task-7", child_thread_id: "child-9", task_status: "running", target_provider: "codex", target_model: "gpt-6.3-astra",
  };
  assert.deepEqual(spans.slice(2).map(t3Metadata), [expected, { ...expected, role: "research" }]);
});

test("T3 tool metadata ignores unrelated calls, malformed results, nested data and incomplete strings", () => {
  const body = '{"taskId":"unrelated"}';
  const { spans } = buildTurnsSpans(groupTranscriptTurns([
    userInput(0, 0, "q"),
    plannerResponse(1, 1, {
      tool_calls: [
        toolCall("other"),
        toolCall("mcp_t3-code_tool_call", { name: "other" }),
        toolCall("mcp_t3-code_delegate_task", { role: "design" }),
        toolCall("mcp_t3-code_task_status"),
        toolCall("mcp_t3-code_task_status"),
      ],
    }),
    toolResult(2, 2, body),
    toolResult(3, 3, body),
    toolResult(4, 4, "{broken"),
    toolResult(5, 5, '{"taskId":42,"model":{"model":"nested"},"output":{"status":"private"}}'),
    toolResult(6, 6, 'Here is a preview:\n{"taskId":"one","output":{"model":"private"},"childThreadId":"two","status":"cut'),
  ]), { conversationId: "c" }, { captureIo: false });
  assert.deepEqual(spans.slice(2).map(t3Metadata), [{}, {}, { role: "design" }, {}, { task_id: "one", child_thread_id: "two" }]);
});

test("T3 structural fields are redacted and byte bounded without capturing conversation content", () => {
  const marker = "synthetic-marker";
  const long = marker + "日".repeat(300);
  const { spans } = buildTurnsSpans(groupTranscriptTurns([
    userInput(0, 0, banner.replace("parent-1", long) + "\n" + brief.replace("review", marker)),
    plannerResponse(1, 1, { tool_calls: [toolCall("mcp_t3-code_delegate_task", { role: marker })] }),
    toolResult(2, 2, JSON.stringify({ taskId: marker, childThreadId: marker, providerInstanceId: marker, model: long, status: marker })),
  ]), { conversationId: "c" }, { ...controller, captureIo: false, secretKey: marker });
  const [turn, generation, tool] = spans.map(t3Metadata);
  assert.deepEqual(turn, generation);
  assert.equal(turn.role, "[REDACTED]");
  for (const field of ["role", "task_id", "child_thread_id", "target_provider", "task_status"]) {
    assert.equal(tool[field], "[REDACTED]");
  }
  for (const value of [turn.parent_thread, tool.target_model]) {
    assert.match(value, /^\[REDACTED\]日+\n\[truncated by /);
    assert.ok(Buffer.byteLength(value) <= 256);
  }
  assert.doesNotMatch(JSON.stringify(spans), /synthetic-marker|Act as the/);
});

test("buildTurnsSpans keeps its original result shape on top of the unit builder", () => {
  const turns = groupTranscriptTurns([
    userInput(0, 0, "q"),
    plannerResponse(1, 1, { tool_calls: [toolCall("read_file")] }),
    toolResult(2, 2, "r"),
    plannerResponse(3, 3, { content: "a" }),
    userInput(4, 4, "q2"),
    plannerResponse(5, 5, { content: "b" }),
  ]);
  const all = buildTurnsSpans(turns, { conversationId: "c" });
  assert.equal(all.emittedTurns, 2);
  assert.equal(all.maxStepIndex, 5);
  assert.deepEqual(
    all.spans.map((span) => attrValues(span)["langfuse.observation.type"]),
    ["agent", "generation", "tool", "generation", "agent", "generation"],
  );
  const later = buildTurnsSpans(turns, { conversationId: "c" }, { afterStepIndex: 2 });
  assert.deepEqual([later.emittedTurns, later.maxStepIndex, later.spans.length], [2, 5, 4]);
  assert.deepEqual(buildTurnsSpans(turns, { conversationId: "c" }, { afterStepIndex: 5 }), {
    spans: [],
    emittedTurns: 0,
    maxStepIndex: null,
  });
});
