# antigravity-langfuse-plugin

[![CI](https://github.com/mageyuki/antigravity-langfuse-plugin/actions/workflows/ci.yml/badge.svg)](https://github.com/mageyuki/antigravity-langfuse-plugin/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

An [Antigravity](https://antigravity.google/) plugin that sends your conversations to
[Langfuse](https://langfuse.com/): every user turn, every model generation with its token
usage and thinking, every tool call with its arguments, result, duration and errors, the
subagents a conversation starts, and the skills it loads. It runs as a `Stop` lifecycle hook
and exports OpenTelemetry spans to Langfuse v4 (`POST /api/public/otel/v1/traces`).

- **Zero dependencies.** Plain Node.js (>= 22) built-ins only. Nothing to `npm install`.
- **Works with Langfuse Cloud and self-hosted Langfuse v4**, including the default
  `events_only` ingestion mode.
- **Never blocks Antigravity.** The hook always exits successfully, even when Langfuse is
  down or misconfigured.
- **At-least-once delivery with deterministic IDs.** A per-conversation cursor records what
  Langfuse has accepted. Anything not yet both accepted and recorded is sent again on the
  next `Stop`, always with the same trace/span IDs, so Langfuse can deduplicate re-sent spans
  instead of creating new ones.
- **Privacy mode.** `captureIo: false` sends timing, model, token usage and anonymous tool
  and subagent activity without any prompt, response, thinking or tool content.
- **Your Langfuse keys never end up in spans.** They are redacted from every exported
  attribute, even if a tool read a file that contains them.

## Why a Stop hook?

Antigravity signs in with your Google account and talks to its model backend directly, so
the usual LLM-observability approach (routing model calls through a proxy or gateway that
logs them) does not apply. What Antigravity does provide is a lifecycle hook that runs when
a turn finishes and hands over the path of the conversation transcript. This plugin reads
the new part of that transcript after each turn and exports it.

The export uses Langfuse's OpenTelemetry endpoint with `x-langfuse-ingestion-version: 4`,
which Langfuse v4 accepts in its `events_only` mode.

## Requirements

- Antigravity with plugin and lifecycle-hook support.
- Node.js **22 or newer** on `PATH` as `node`.
- A Langfuse project (Cloud or self-hosted v4) and its public/secret API key pair.

## Installation

Clone the repository anywhere:

```bash
git clone https://github.com/mageyuki/antigravity-langfuse-plugin.git ~/src/antigravity-langfuse-plugin
```

Then register it with Antigravity in **one** of these two ways.

**Option A: symlink into the plugins directory**

```bash
mkdir -p ~/.gemini/config/plugins
ln -s ~/src/antigravity-langfuse-plugin ~/.gemini/config/plugins/antigravity-langfuse-plugin
```

**Option B: list it in `~/.gemini/config/plugins.json`**

```json
{
  "plugins": [
    "/absolute/path/to/antigravity-langfuse-plugin"
  ]
}
```

The plugin registers a single hook (see [`hooks.json`](./hooks.json)): on `Stop` it runs
`node ./hooks/langfuse-stop.mjs`.

Until you configure Langfuse credentials (next section), the hook exports nothing and writes
nothing to stderr; it only prints the `{}` that Antigravity expects on stdout.

## Configuration

Settings come from three places. For every setting, the first source that has a value wins:

1. **Environment variables**
2. **Config file**: `$AGY_LANGFUSE_CONFIG` if set, otherwise
   `${XDG_CONFIG_HOME:-~/.config}/antigravity-langfuse/config.json`
3. **Credential file** (only `baseUrl`, `publicKey`, `secretKey`): the file named by
   `LANGFUSE_CREDENTIAL_FILE` or the config file's `credentialFile`

A missing default config file is fine. A config file named by `AGY_LANGFUSE_CONFIG`, or a
credential file you configured, must exist and contain a JSON object; otherwise the hook
logs an error and exports nothing. Paths may start with `~/`. A relative `credentialFile`
in the config file is resolved from the config file's directory.

Every known key in a loaded config file or credential file is type-checked, even when an
environment variable overrides it. For example, `"captureIo": "no"` is an error even if
`AGY_LANGFUSE_CAPTURE_IO` is set. The exception is a disabled exporter: with
`AGY_LANGFUSE_ENABLED=0` the config file is not even read, and with `"enabled": false` in
the config file the export is skipped right away, without checking the remaining keys or
looking for credentials.

| Config file key | Environment variable | Default | Meaning |
| --- | --- | --- | --- |
| `enabled` | `AGY_LANGFUSE_ENABLED` | `true` | `false` / `0` turns the exporter off completely. |
| `baseUrl` | `LANGFUSE_BASE_URL` (fallback `LANGFUSE_HOST`) | `https://cloud.langfuse.com` | Langfuse URL. A path prefix (for example `https://example.com/langfuse`) is kept. |
| `publicKey` | `LANGFUSE_PUBLIC_KEY` | none | Langfuse public key (`pk-lf-...`). |
| `secretKey` | `LANGFUSE_SECRET_KEY` | none | Langfuse secret key (`sk-lf-...`). |
| `credentialFile` | `LANGFUSE_CREDENTIAL_FILE` | none | JSON file `{ "baseUrl"?, "publicKey", "secretKey" }` to reuse instead of copying keys. |
| `allowInsecureHttp` | `AGY_LANGFUSE_ALLOW_INSECURE_HTTP` | `false` | Allow plain `http://` to non-loopback hosts (see [URL policy](#url-policy)). |
| `captureIo` | `AGY_LANGFUSE_CAPTURE_IO` | `true` | `false` / `0` omits all conversation content (see [What `captureIo` controls](#what-captureio-controls)). |
| `traceName` | `AGY_LANGFUSE_TRACE_NAME` | `antigravity.turn` | Langfuse trace name. |
| `turnSpanName` | `AGY_LANGFUSE_TURN_SPAN_NAME` | `antigravity.turn` | Name of the root span (one per user turn). |
| `generationName` | `AGY_LANGFUSE_GENERATION_NAME` | `antigravity.generation` | Name of each model-generation span. |
| `agentName` | `AGY_LANGFUSE_AGENT_NAME` | `antigravity` | Value of `metadata.agent` on all observations. |
| `timeoutMs` | `AGY_LANGFUSE_TIMEOUT_MS` | `3000` | HTTP timeout in milliseconds (positive integer, at most `8000`; larger values are clamped). |

The `8000` ms ceiling applies to the HTTP request to Langfuse only. `hooks.json` gives the
whole hook 10 seconds, so the cap leaves a 2-second margin for startup, transcript parsing
and cursor reads and writes. That margin is enough in normal use, but it is not a guarantee:
a very large transcript or very slow disk could still push the hook past 10 seconds.

Boolean environment variables accept `1`, `0`, `true` or `false` (case-insensitive). Any
other value is reported as an error and nothing is exported, so a typo can never silently
re-enable export or content capture. Empty environment variables count as unset.

If either key is missing after merging all sources, the hook skips quietly: an unconfigured
installation never writes to stderr.

> The config file may contain your secret key. Keep it private, for example
> `chmod 600 ~/.config/antigravity-langfuse/config.json`.

### Example: Langfuse Cloud with environment variables

```bash
export LANGFUSE_PUBLIC_KEY="pk-lf-..."
export LANGFUSE_SECRET_KEY="sk-lf-..."
# EU region is the default; for the US region:
# export LANGFUSE_BASE_URL="https://us.cloud.langfuse.com"
```

Antigravity must be started from an environment where these variables are set.

### Example: self-hosted Langfuse with a config file

`~/.config/antigravity-langfuse/config.json`:

```json
{
  "baseUrl": "http://127.0.0.1:3000",
  "publicKey": "pk-lf-...",
  "secretKey": "sk-lf-..."
}
```

### Example: reusing an existing credential file

If another tool already keeps your Langfuse keys in a JSON file with `baseUrl`,
`publicKey` and `secretKey`, point at it instead of copying the keys:

```json
{
  "credentialFile": "~/.config/my-tools/langfuse-credentials.json"
}
```

Keys in the config file or environment still override the credential file field by field.

### Example: privacy mode

```json
{
  "credentialFile": "~/.config/my-tools/langfuse-credentials.json",
  "captureIo": false
}
```

Langfuse still receives timing, model names, token usage, session IDs, workspace paths and
anonymous tool and subagent activity, but no prompt, response, thinking or tool content.
See [What `captureIo` controls](#what-captureio-controls) for the exact list.

### Example: custom names

Match the names your existing Langfuse dashboards or scripts already query:

```json
{
  "turnSpanName": "my-team.turn",
  "traceName": "my-team.turn",
  "generationName": "my-team.generation",
  "agentName": "my-agent"
}
```

### Turning it off

Set `AGY_LANGFUSE_ENABLED=0` (checked before anything else is read) or `"enabled": false`
in the config file.

### URL policy

- The URL must be `http://` or `https://` and must not contain a username or password.
- `https://` is always allowed.
- `http://` is allowed for loopback hosts only (`127.0.0.1`, `::1` / `[::1]`, `localhost`),
  so keys never travel unencrypted across a network by accident. To send to another host
  over plain HTTP (for example a self-hosted instance on a trusted private network), set
  `allowInsecureHttp: true` or `AGY_LANGFUSE_ALLOW_INSECURE_HTTP=1`.

## What gets exported

### Input

Antigravity passes a JSON payload on stdin when a turn stops. The plugin uses
`conversationId`, `transcriptPath`, `workspacePaths`, `modelName` and `lastUserInput`.

It reads the JSONL transcript at `transcriptPath`, groups it into turns, and exports what is
newer than the conversation's cursor (see [Delivery guarantees](#delivery-guarantees)):

- A turn starts at each `USER_INPUT` entry whose `source` is `USER_EXPLICIT` or missing.
  System messages and other inputs never start a turn.
- Every `PLANNER_RESPONSE` in a turn becomes one generation. Its `model`, `input_tokens`,
  `output_tokens`, `cache_read_tokens`, `content`, `thinking`, `truncated_fields`,
  `tool_calls[].name` and `created_at` are used.
- Every tool call becomes one tool span once its result is in the transcript. Antigravity
  writes the results of a response's `tool_calls` as the `GENERIC` entries directly after
  it, one per call and in order; a result is paired with its call only when the step
  numbers run on without a gap, so a damaged transcript line can never attach a result to
  the wrong call. A call whose result entry is not in the transcript yet gets no span; it is
  exported by a later `Stop` once the entry appears. A result entry that Antigravity has
  already written with status `RUNNING` (a tool running as a background task) is final:
  Antigravity never updates it later, so it is exported right away with status `UNKNOWN`
  rather than holding back every later step of the conversation.
- A turn without any `PLANNER_RESPONSE` is not exported. If it is the newest turn, it is
  picked up by a later `Stop` once it has a response.
- Malformed transcript lines are skipped.

Subagents started with `invoke_subagent` are followed too; see [Subagents](#subagents).

### Spans

Each user turn becomes **one trace**: a root span with one child span per model response and
one per tool call, plus a span for each piece of work a subagent did for this turn.

| Span | Parent | Name | `langfuse.observation.type` |
| --- | --- | --- | --- |
| Turn | none (root) | `turnSpanName` (default `antigravity.turn`) | `agent` |
| Generation | the turn span | `generationName` (default `antigravity.generation`) | `generation` |
| Tool | the turn span (a sibling of the generations) | the tool name, e.g. `run_command` (`antigravity.tool` when `captureIo` is off) | `tool` |
| Subagent | the `invoke_subagent` / `send_message` tool span that gave it work (when `captureIo` is off: the turn or subagent span containing that call) | `antigravity.subagent` | `agent` |

Inside a subagent span, the subagent's own generations and tool calls follow the same
pattern, one level deeper.

Every span has `langfuse.session.id` and `session.id` set to the Antigravity
`conversationId` of the conversation the user is talking to, so a conversation and all of
its subagents form one Langfuse session.

Captured text has a size limit in UTF-8 bytes. Longer text is cut on a character boundary and
ends with a line `[truncated by antigravity-langfuse-plugin: <n> bytes total]`, where `<n>`
is the original size:

| Value | Limit |
| --- | --- |
| prompts, replies, thinking, tool arguments and results, subagent instructions and replies | 64 KiB (65,536 bytes) |
| `toolCalls` | 4 KiB (4,096 bytes) |
| tool error text, subagent `role` and `typeName`, `truncatedFields` | 2 KiB (2,048 bytes) |
| tool span names | 256 bytes |

Values that are JSON text (tool arguments, `toolCalls`, `truncatedFields`, and a
generation's `{"turnUserInput", "stepIndex"}` input or `{"toolCalls": [...]}` output) are no
longer valid JSON once they have been cut, because the marker line follows the cut text. Your
Langfuse keys are removed from the full text before it is cut (see
[Security and privacy](#security-and-privacy)).

Turn span attributes:

| Attribute | Value |
| --- | --- |
| `langfuse.trace.name` | `traceName` |
| `langfuse.session.id`, `session.id` | Antigravity `conversationId` (one Langfuse session per conversation) |
| `langfuse.trace.input`, `langfuse.observation.input` | user prompt (only when `captureIo` is on) |
| `langfuse.trace.output`, `langfuse.observation.output` | last non-empty model reply of the turn (only when `captureIo` is on) |
| `langfuse.trace.tags` | `skill:<name>` for each skill the turn loaded (see below; only when `captureIo` is on and at least one skill was loaded) |
| `langfuse.observation.metadata.source` | `antigravity` |
| `langfuse.observation.metadata.agent` | `agentName` |
| `langfuse.observation.metadata.modelName` | model reported by Antigravity |
| `langfuse.observation.metadata.workspacePaths` | JSON array of workspace paths |
| `langfuse.trace.metadata.source` / `.modelName` / `.workspacePaths` | same values on the trace |

A skill counts as loaded when a successful `read_file` read a path ending in
`skills/<name>/SKILL.md` (paths containing `..` and unusual names are ignored). Tags are
sorted and limited to 20 per turn.

Generation span attributes:

| Attribute | Value |
| --- | --- |
| `langfuse.session.id`, `session.id` | `conversationId` |
| `langfuse.observation.model.name` | model without its effort suffix (`gemini-4-neon-high` becomes `gemini-4-neon`) |
| `langfuse.observation.usage_details` | `{"input": n, "output": n, "cache_read": n}` |
| `langfuse.observation.input` | user prompt for the first generation, `{"turnUserInput", "stepIndex"}` for later ones (only when `captureIo` is on) |
| `langfuse.observation.output` | response text, or `{"toolCalls": [...]}` when the step only called tools (only when `captureIo` is on) |
| `langfuse.observation.metadata.agent` | `agentName` |
| `langfuse.observation.metadata.variant` | effort suffix (`none`, `low`, `medium`, `high`, `xhigh`, `max`) or `default` |
| `langfuse.observation.metadata.source` | `antigravity` |
| `langfuse.observation.metadata.toolCalls` | JSON array of tool names (only when `captureIo` is on) |
| `langfuse.observation.metadata.thinking` | the model's thinking text, when present (only when `captureIo` is on) |
| `langfuse.observation.metadata.truncatedFields` | JSON array of fields Antigravity itself truncated in the transcript, when any (only when `captureIo` is on) |
| `langfuse.observation.metadata.depth` | subagent nesting depth, 1 to 3 (subagent generations only) |
| `langfuse.observation.metadata.subagentConversationId` | the subagent's conversation ID (subagent generations only, only when `captureIo` is on) |

Tool span attributes:

| Attribute | Value |
| --- | --- |
| `langfuse.session.id`, `session.id` | `conversationId` |
| `langfuse.observation.input` | the call's arguments as JSON, with Antigravity's JSON-encoded argument values decoded (only when `captureIo` is on) |
| `langfuse.observation.output` | the tool result text (only when `captureIo` is on) |
| `langfuse.observation.level`, `langfuse.observation.status_message` | see the table below |
| `langfuse.observation.metadata.source` / `.agent` | `antigravity` / `agentName` |
| `langfuse.observation.metadata.stepIndex` | transcript step of the result |
| `langfuse.observation.metadata.plannerStepIndex` / `.toolCallIndex` | step of the response that made the call, and the call's position in it |
| `langfuse.observation.metadata.status` | `DONE`, `ERROR`, `CANCELED` or `UNKNOWN` |
| `langfuse.observation.metadata.exitCode` | command exit code, when reported (only when `captureIo` is on) |
| `langfuse.observation.metadata.truncatedFields` | JSON array of fields Antigravity truncated, when any (only when `captureIo` is on) |
| `langfuse.observation.metadata.invokedConversationId` | ID of the subagent an `invoke_subagent` call started (only when `captureIo` is on) |
| `langfuse.observation.metadata.depth`, `.subagentConversationId` | as for generations (subagent tool calls only) |

Tool status, level and error message:

| Tool result | Level | Status message | OTLP span status |
| --- | --- | --- | --- |
| `ERROR` | `ERROR` | the error text, at most 2 KiB (only when `captureIo` is on) | error (`code: 2`), with the same message when `captureIo` is on |
| `CANCELED` | `WARNING` | `Step was canceled` | unset |
| `DONE` with a non-zero exit code | `WARNING` (only when `captureIo` is on) | `Exit code <n>` (only when `captureIo` is on) | unset |
| anything else, e.g. `RUNNING` (status `UNKNOWN`) | not set | not set | unset |

Subagent span attributes:

| Attribute | Value |
| --- | --- |
| `langfuse.session.id`, `session.id` | `conversationId` of the root conversation |
| `langfuse.observation.input` | the instruction the subagent received (only when `captureIo` is on) |
| `langfuse.observation.output` | the subagent's last non-empty reply for that instruction (only when `captureIo` is on) |
| `langfuse.trace.tags` | `skill:<name>` for skills the subagent loaded (only when `captureIo` is on and at least one was loaded) |
| `langfuse.observation.metadata.source` / `.agent` / `.modelName` | `antigravity` / `agentName` / the subagent's model |
| `langfuse.observation.metadata.depth`, `.segmentIndex` | nesting depth (1 to 3) and which instruction this is (0 for the first) |
| `langfuse.observation.metadata.subagentConversationId`, `.parentConversationId` | the subagent's and its parent's conversation IDs (only when `captureIo` is on) |
| `langfuse.observation.metadata.role`, `.typeName` | the `Role` and `TypeName` the parent gave `invoke_subagent` (only when `captureIo` is on) |
| `langfuse.observation.metadata.anchor` | `invoke`, `message` or `fallback`: which parent tool span the work hangs under (only when `captureIo` is on) |

A subagent span never sets the trace's name, input or output; those always describe the
user's turn.

Span start/end times come from the transcript's `created_at` values and, for tool results,
from the `Created At:` / `Completed At:` lines at the top of the result. A turn or subagent
span ends at the latest of these. Invalid or out-of-range timestamps fall back to the
current time, and an end time never precedes its start time.

### What `captureIo` controls

With `captureIo: true` (the default) everything in the tables above is sent: prompts,
replies, thinking, tool names, arguments, results, exit codes and error text, skill names,
and subagent instructions, replies, roles and conversation IDs.

With `captureIo: false` Langfuse receives only timings, model names, token usage, session
IDs, workspace paths and step numbers, plus:

- one `antigravity.tool` span per tool call, with its duration and status (`DONE`, `ERROR`,
  `CANCELED`, `UNKNOWN`). Errors keep level `ERROR` and an OTLP error status, without the
  error text; canceled calls keep level `WARNING` and the fixed message `Step was canceled`.
- one `antigravity.subagent` span per subagent instruction, hanging under the turn (or
  parent subagent) span instead of the tool span, with the subagent's model, depth,
  generations, token usage and anonymous tool spans.

It omits prompts, replies, thinking, tool names, arguments, results, exit codes, error
text, skill names (no `langfuse.trace.tags`), and subagent instructions, replies, roles and
conversation IDs.

### Subagents

When a conversation starts a subagent with `invoke_subagent`, Antigravity runs it as a
separate conversation with its own transcript, and the subagent's own work does not fire
the `Stop` hook. The plugin therefore follows subagents from the conversation the user is
talking to:

- **Adoption.** Once the `invoke_subagent` tool span has been exported, the subagent is
  recorded in that conversation's cursor, even if its transcript does not exist yet.
- **Follow-up on later Stops.** On every later `Stop`, new activity in each recorded
  subagent's transcript is exported, even when the main conversation itself has nothing
  new. Subagents usually keep working after the turn that started them has ended, so their
  work shows up on the next `Stop`.
- **Where the work appears.** A subagent's first instruction appears under the
  `invoke_subagent` tool span, in the trace of the turn that started it. When the parent
  later sends it more work with `send_message`, that next piece of work appears under the
  `send_message` tool span, in the trace of the turn that sent it. If the subagent's
  transcript already shows a new instruction but the parent's `send_message` is not in the
  parent's transcript yet, that work waits for a later `Stop`; if the parent has already
  moved past it without one, it falls back to the `invoke_subagent` span. The parent's
  `send_message`s to a subagent are matched to its new instructions in order: each
  instruction takes the earliest `send_message` that no earlier instruction took and that
  was sent after the previous instruction arrived and no later than this one arrived (to the
  second, as the transcripts record time). A `send_message` that shows up late for an
  instruction that already fell back is therefore never handed to a later instruction.
- **Placement is permanent.** Once exported, a piece of work never moves to another trace:
  its placement is recorded in the cursor and reused on later `Stop`s. A recorded placement
  is used only for work that was already exported and only while the parent's transcript
  confirms it: the same `invoke_subagent` call, or a `send_message` call in the same trace
  that fits the instruction's time window and that no earlier instruction uses. Otherwise it
  is ignored, the placement is worked out from the parent's transcript again, and the cursor
  is corrected, so a modified cursor cannot move work into another trace.
- **Nesting.** Subagents of subagents are followed the same way, up to depth 3. At most 64
  subagents are followed per conversation.
- **Only from this release on.** Subagents started before you upgraded are not picked up
  retroactively, because their `invoke_subagent` calls were already exported. Delete the
  conversation's cursor file to re-export it with its subagents.

Subagent transcripts are only read when all of these hold (see
[Security and privacy](#security-and-privacy)):

- the conversation's `transcriptPath` really is
  `<brainDir>/<conversationId>/.system_generated/logs/transcript.jsonl` after resolving
  symlinks; otherwise subagents are not followed at all, and the conversation itself is
  still exported;
- the subagent's transcript resolves (with symlinks resolved) to exactly
  `<brainDir>/<subagentId>/.system_generated/logs/transcript.jsonl` and is a regular file.
  The plugin opens it with `O_NOFOLLOW` (a symlink as the file itself is refused), and
  before reading checks again that the path still resolves to itself and still names the
  file it opened (same device and inode). These checks make it hard to redirect the read,
  but they are path checks, not an atomic kernel-level guarantee: someone who can
  rename directories inside `<brainDir>` while the hook runs is not fully excluded;
- the parent's own transcript contains a successful `invoke_subagent` that returned that
  subagent ID. The ID is read only from the top-level `conversationId` of the JSON block
  after the line `Created the following subagent:` in the result; a result without exactly
  one such block, with that key more than once, or with the ID anywhere else, starts no
  subagent.

The transcript location that `invoke_subagent` reports (`logAbsoluteUri`) is never used.

### Deterministic IDs

Trace and span IDs are derived from conversation IDs and transcript step indexes:
SHA-256 of `turn-trace:<conversationId>:<turnStartStep>` (trace),
`turn-span:<conversationId>:<turnStartStep>` (turn span),
`turn-gen:<conversationId>:<turnStartStep>:<responseStep>` (generation),
`tool:<conversationId>:<resultStep>` (tool),
`subagent-span:<subagentId>:<instructionStep>` (subagent span) and
`subagent-gen:<subagentId>:<responseStep>` (subagent generation). Re-sending therefore reuses
the same trace and span IDs instead of creating new random ones, which lets Langfuse
deduplicate re-sent spans.

## Delivery guarantees

- **Cursor.** After Langfuse accepts an export, the plugin stores the last exported step in
  `${XDG_STATE_HOME:-~/.local/state}/antigravity-langfuse-plugin/langfuse-cursors/<conversationId>.json`
  (directory mode `0700`, file mode `0600`, written atomically). The next `Stop` sends only
  model responses and tool results after that step. Conversation IDs must match
  `^[A-Za-z0-9_-]{1,128}$`, so they can never point outside that directory.
- **Cursor format.** `{ "lastStepIndex", "subagents"?, "updatedAt" }`. `subagents` lists the
  subagents being followed, each with its `parent`, `depth`, own `lastStepIndex` and the
  recorded placement (`anchors`) of follow-up instructions; it is left out when there are
  none. Cursor files written by earlier versions (`{ "lastStepIndex", "updatedAt" }`) keep
  working unchanged. Invalid `subagents` entries are ignored one by one.
- **Turns that keep growing.** `Stop` can fire more than once within a single user turn
  (for example when background work appends more responses or tool results without a new
  user input). The next `Stop` then re-sends that turn's root span under the same IDs, with
  its end time and output updated, together with spans for the new responses and tool
  results only. This includes a tool result that arrives after the response that made the
  call was already exported. Spans exported earlier are not sent again.
- **At most 1 MiB per Stop.** One `Stop` never sends more than 1 MiB (1,048,576 bytes) of
  OTLP JSON. A larger backlog, such as the first export of a long conversation, is sent over
  the following `Stop`s: the conversation's own turns first, then its subagents, and the
  cursor advances exactly to the last span sent, so nothing is skipped. Spans are never
  split. JSON escaping can make text up to six times larger (a control character becomes
  `\u0001`), so a single span together with its turn span can still exceed 1 MiB despite
  the size limits above. Its prompt, reply, thinking, tool input and output and error text are
  then cut further, halving the limit until the payload fits, down to just the truncation
  marker (all other values are then cut to 256 bytes as well), so such a span is sent
  shortened instead of blocking the export. Keys are redacted before any of this cutting.
- **Concurrent Stops.** Cursor writes take a lock file next to the cursor
  (`<conversationId>.json.lock`, mode `0600`, holding a token unique to the `Stop` that took
  it). Holding it, the plugin re-reads the cursor and merges: step positions only move
  forward, and a valid recorded subagent placement is never replaced (only one the plugin
  found invalid, see [Subagents](#subagents)). A `Stop` waits at most 250 ms for the lock; if
  another `Stop` still holds it, the cursor is left as it is and the spans just sent are sent
  again, with the same IDs, by a later `Stop`. A lock entry (file or symlink) older than 30
  seconds was left behind by a `Stop` that crashed and is removed; a `Stop` removes the lock
  only while it still holds its own token. The lock covers the cursor update only, not the
  HTTP export: the export is sent before the lock is taken, so a slow Langfuse response never
  holds up other `Stop`s and each `Stop` stays within the hook's 10-second limit.
- **Advance only on success (at-least-once).** The cursor moves only after a clean
  acknowledgement and a successful cursor write. Any failure leaves it in place, so the same
  spans are sent again, with the same IDs, on the next `Stop`.
- **Strict acknowledgement.** An export counts as accepted only for a 2xx response whose
  body is either completely empty (zero bytes) or a JSON object with no `error`, no
  non-empty `errors` (`errors: null` is rejected too), and no `partialSuccess` reporting
  rejected spans or an error message. Whitespace-only bodies, byte-order-mark-only bodies,
  bodies that are not valid UTF-8, non-JSON bodies, bodies that cannot be read completely,
  non-2xx statuses and timeouts all count as failures.
- **No redirects.** Redirect responses are treated as failures and never followed, so keys
  and spans only go to the configured URL.
- **Fail-open.** The hook always prints `{}` and exits with status 0. Errors are written to
  stderr with the prefix `[antigravity-langfuse-stop]`.

To re-export a whole conversation, including subagents started before an upgrade, delete its
cursor file.

## Security and privacy

- **Your Langfuse keys.** The plugin sends the configured public and secret key only in the
  HTTP `Authorization: Basic` header to the configured URL, never in the URL or query
  parameters. Keys (raw, JSON-escaped, URL-encoded, base64 and the Basic-auth token) are
  replaced with `[REDACTED]` in anything the hook logs and in every exported span attribute,
  span name and status message, so they do not reach Langfuse even when a tool read a file
  containing them or they were pasted into a prompt. Text is redacted in full before it is
  cut, both to its size limit and when an oversized span is shrunk to fit 1 MiB, so a key
  that straddles a cut leaves no fragment behind.
- **Your conversation content.** With `captureIo: true` (the default), prompts, replies,
  thinking, tool arguments and results (for example the contents of files a tool read and
  command output), error text and subagent instructions are exported as they are, apart
  from your Langfuse keys. The plugin does not scrub anything else, so other secrets that
  appear in the conversation or in tool output reach Langfuse. Set `captureIo: false` to keep
  all of that on your machine (see [What `captureIo` controls](#what-captureio-controls)).
- **Which files are read.** The plugin reads the transcript Antigravity names in the `Stop`
  payload and, for subagents, only transcripts inside the same brain directory that the
  conversation verifiably started, at most 3 levels deep and at most 64 per conversation
  (see [Subagents](#subagents)). Their real paths are checked against `<brainDir>`, and
  they are opened with `O_NOFOLLOW`, only as regular files, and read only if the path still
  names the opened file. These are path checks, not an atomic guarantee against a local user
  who can rename directories inside `<brainDir>` at the same moment. A modified cursor file
  cannot make the plugin read any other conversation or move spans into another trace, and
  the `logAbsoluteUri` reported by `invoke_subagent` is never used.
- Error messages never include Langfuse response bodies, config file contents or your
  stdin payload.
- The plugin makes no network requests other than the export itself, and none at all when
  it is disabled or has no credentials.

## Troubleshooting

Run the hook by hand with a real transcript and read stderr:

```bash
echo '{"conversationId":"manual-test","transcriptPath":"/path/to/transcript.jsonl"}' \
  | node hooks/langfuse-stop.mjs
```

A successful export prints only `{}`. Common messages:

| Message | What to do |
| --- | --- |
| *(nothing, and nothing arrives in Langfuse)* | Credentials are not configured: the hook skips silently. Check that both keys are set in the environment Antigravity runs in, or in the config file. |
| `Refusing plain http:// Langfuse baseUrl ...` | Use `https://`, a loopback URL, or set `allowInsecureHttp`. |
| `Langfuse OTLP export failed with HTTP 401.` | Wrong key pair, or keys from a different Langfuse project or region. |
| `Langfuse OTLP export failed with HTTP 3xx.` | The URL redirects. Use the final URL (for example `https://` instead of `http://`). |
| `Langfuse OTLP export rejected (HTTP 200; ...)` | Langfuse reported errors in its response. The turns will be retried on the next `Stop`. |
| `Langfuse OTLP export timed out after 3000ms.` | Raise `timeoutMs` (up to `8000`, the ceiling that keeps the hook inside its 10-second limit). The turns are retried on the next `Stop`. |
| `Invalid JSON in Langfuse config file ...` | Fix the JSON syntax in the named file. |
| `Cannot read Langfuse credential file ...` | The configured credential file is missing or unreadable. |

Turns that already exported are not sent again, even after you fix a problem in your
settings. Delete the conversation's cursor file to resend them.

## Development

```bash
npm test
```

Tests use only `node:test` and local mock HTTP servers on `127.0.0.1`; they never contact
Langfuse or read your real configuration.

## License

[MIT](./LICENSE) © 2026 mageyuki
