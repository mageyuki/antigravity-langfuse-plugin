import { DEFAULT_NAMES } from "./config.mjs";
import { buildOtlpSpan, deterministicOtlpSpanId, deterministicOtlpTraceId, prefixMetadata } from "./otlp.mjs";

const MODEL_VARIANT_RE = /^(.+)-(none|low|medium|high|xhigh|max)$/i;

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

function tokenCount(value) {
  const count = Number(value ?? 0);
  return Number.isFinite(count) && count > 0 ? count : 0;
}

/**
 * Build deterministic OTLP spans for grouped turns: one trace per user turn containing a
 * physical root span (`turnSpanName`, observation type `agent`) and one child generation span
 * (`generationName`) per `PLANNER_RESPONSE`. Turns without responses are not emitted.
 *
 * `afterStepIndex` (the export cursor, default -1) limits output to what is new: a turn is
 * emitted only if it has a response with a step index above it, and then only those responses
 * get generation spans. The root span is always rebuilt from the whole turn, so a turn that
 * grows after an earlier export (another `Stop` without a new user input) re-sends its root span
 * under the same IDs with a refreshed end time and output, plus only the new generations.
 *
 * IDs are derived only from the conversation ID and transcript step indexes, so re-exporting a
 * turn always yields the same trace and span IDs:
 *   traceId = sha256(`turn-trace:${conversationId}:${startStepIndex}`)[0..16 bytes]
 *   root spanId = sha256(`turn-span:${conversationId}:${startStepIndex}`)[0..8 bytes]
 *   generation spanId = sha256(`turn-gen:${conversationId}:${startStepIndex}:${responseStepIndex}`)[0..8 bytes]
 *
 * With `captureIo: false`, prompt/response text and tool-call names are omitted; model, usage,
 * timing and the remaining metadata are still sent.
 * @param {TranscriptTurn[]} turns
 * @param {{ conversationId: string, workspacePaths?: string[], modelName?: string, lastUserInput?: string }} context
 * @param {{
 *   traceName?: string,
 *   turnSpanName?: string,
 *   generationName?: string,
 *   agentName?: string,
 *   captureIo?: boolean,
 *   afterStepIndex?: number,
 * }} [options]
 * @returns {{ spans: Array<Record<string, unknown>>, emittedTurns: number, maxStepIndex: number | null }}
 */
export function buildTurnsSpans(turns, { conversationId, workspacePaths, modelName, lastUserInput } = {}, options = {}) {
  const {
    traceName = DEFAULT_NAMES.traceName,
    turnSpanName = DEFAULT_NAMES.turnSpanName,
    generationName = DEFAULT_NAMES.generationName,
    agentName = DEFAULT_NAMES.agentName,
    captureIo = true,
  } = options;
  const afterStepIndex = Number.isInteger(options.afterStepIndex) ? options.afterStepIndex : -1;
  const spans = [];
  let emittedTurns = 0;
  let maxStepIndex = null;
  const workspacePathsJson = JSON.stringify(Array.isArray(workspacePaths) ? workspacePaths : []);
  const responseStep = (resp, rIdx) => (Number.isInteger(resp.step_index) ? resp.step_index : rIdx);

  for (const turn of Array.isArray(turns) ? turns : []) {
    if (!turn || !Array.isArray(turn.responses) || turn.responses.length === 0) {
      continue;
    }
    if (!turn.responses.some((resp, rIdx) => responseStep(resp, rIdx) > afterStepIndex)) {
      // Fully exported already, or only non-response entries were appended since.
      continue;
    }

    emittedTurns += 1;
    if (maxStepIndex === null || turn.endStepIndex > maxStepIndex) {
      maxStepIndex = turn.endStepIndex;
    }

    const turnSeed = `${conversationId}:${turn.startStepIndex}`;
    const traceId = deterministicOtlpTraceId(`turn-trace:${turnSeed}`);
    const turnSpanId = deterministicOtlpSpanId(`turn-span:${turnSeed}`);

    const startTime =
      (typeof turn.userEntry?.created_at === "string" && turn.userEntry.created_at) ||
      (typeof turn.responses[0]?.created_at === "string" && turn.responses[0].created_at) ||
      new Date().toISOString();

    let endTime = startTime;
    for (let i = turn.entries.length - 1; i >= 0; i -= 1) {
      const ts = turn.entries[i]?.created_at;
      if (typeof ts === "string" && ts.length > 0) {
        endTime = ts;
        break;
      }
    }

    const userText = turn.userText || (typeof lastUserInput === "string" ? lastUserInput : "");

    let finalReply = "";
    for (let i = turn.responses.length - 1; i >= 0; i -= 1) {
      const text = turn.responses[i]?.content;
      if (typeof text === "string" && text.length > 0) {
        finalReply = text;
        break;
      }
    }

    const lastRespModel = turn.responses[turn.responses.length - 1]?.model;
    const effectiveModelName =
      (typeof modelName === "string" && modelName.length > 0 ? modelName : null) ||
      (typeof lastRespModel === "string" && lastRespModel.length > 0 ? lastRespModel : null);

    spans.push(
      buildOtlpSpan({
        traceId,
        spanId: turnSpanId,
        name: turnSpanName,
        startTime,
        endTime,
        attributes: {
          "langfuse.trace.name": traceName,
          "langfuse.session.id": conversationId,
          "session.id": conversationId,
          "langfuse.observation.type": "agent",
          ...(captureIo
            ? {
                "langfuse.trace.input": userText,
                "langfuse.trace.output": finalReply,
                "langfuse.observation.input": userText,
                "langfuse.observation.output": finalReply,
              }
            : {}),
          ...prefixMetadata("langfuse.observation.metadata.", {
            source: "antigravity",
            agent: agentName,
            modelName: effectiveModelName,
            workspacePaths: workspacePathsJson,
          }),
          ...prefixMetadata("langfuse.trace.metadata.", {
            source: "antigravity",
            modelName: effectiveModelName,
            workspacePaths: workspacePathsJson,
          }),
        },
      }),
    );

    for (let rIdx = 0; rIdx < turn.responses.length; rIdx += 1) {
      const resp = turn.responses[rIdx];
      const respStep = responseStep(resp, rIdx);
      if (respStep <= afterStepIndex) {
        continue; // Exported by an earlier Stop.
      }
      // rIdx and neighbouring entries come from the whole turn, so a generation looks the same
      // whether it is exported together with its turn or as a later follow-up.
      const entryIndex = turn.entries.indexOf(resp);
      const nextEntry = entryIndex >= 0 ? turn.entries[entryIndex + 1] : null;
      const genStartTime = (typeof resp.created_at === "string" && resp.created_at) || startTime;
      const genEndTime = (typeof nextEntry?.created_at === "string" && nextEntry.created_at) || genStartTime;

      const parsed = parseAgyModel(
        typeof resp.model === "string" && resp.model.length > 0 ? resp.model : effectiveModelName || "",
      );

      let io = {};
      let toolCallsMetadata = {};
      if (captureIo) {
        const toolCalls = Array.isArray(resp.tool_calls)
          ? resp.tool_calls.map((tc) => (tc && typeof tc.name === "string" ? tc.name : null)).filter(Boolean)
          : [];
        const genInput = rIdx === 0 ? userText : { turnUserInput: userText, stepIndex: respStep };
        const genOutput =
          typeof resp.content === "string" && resp.content.length > 0
            ? resp.content
            : toolCalls.length > 0
              ? { toolCalls }
              : "";
        io = {
          "langfuse.observation.input": typeof genInput === "string" ? genInput : JSON.stringify(genInput),
          "langfuse.observation.output": typeof genOutput === "string" ? genOutput : JSON.stringify(genOutput),
        };
        toolCallsMetadata = { toolCalls: JSON.stringify(toolCalls) };
      }

      spans.push(
        buildOtlpSpan({
          traceId,
          spanId: deterministicOtlpSpanId(`turn-gen:${turnSeed}:${respStep}`),
          parentSpanId: turnSpanId,
          name: generationName,
          startTime: genStartTime,
          endTime: genEndTime,
          attributes: {
            "langfuse.session.id": conversationId,
            "session.id": conversationId,
            "langfuse.observation.type": "generation",
            "langfuse.observation.model.name": parsed.model,
            "langfuse.observation.usage_details": JSON.stringify({
              input: tokenCount(resp.input_tokens),
              output: tokenCount(resp.output_tokens),
              cache_read: tokenCount(resp.cache_read_tokens),
            }),
            ...io,
            ...prefixMetadata("langfuse.observation.metadata.", {
              agent: agentName,
              variant: parsed.variant,
              source: "antigravity",
              ...toolCallsMetadata,
            }),
          },
        }),
      );
    }
  }

  return { spans, emittedTurns, maxStepIndex };
}
