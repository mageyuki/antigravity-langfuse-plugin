# antigravity-langfuse-plugin

[![CI](https://github.com/mageyuki/antigravity-langfuse-plugin/actions/workflows/ci.yml/badge.svg)](https://github.com/mageyuki/antigravity-langfuse-plugin/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

An [Antigravity](https://antigravity.google/) plugin that sends your conversations to
[Langfuse](https://langfuse.com/): every user turn, every model generation, token usage
and tool calls. It runs as a `Stop` lifecycle hook and exports OpenTelemetry spans to
Langfuse v4 (`POST /api/public/otel/v1/traces`).

- **Zero dependencies.** Plain Node.js (>= 22) built-ins only. Nothing to `npm install`.
- **Works with Langfuse Cloud and self-hosted Langfuse v4**, including the default
  `events_only` ingestion mode.
- **Never blocks Antigravity.** The hook always exits successfully, even when Langfuse is
  down or misconfigured.
- **At-least-once delivery with deterministic IDs.** A per-conversation cursor records what
  Langfuse has accepted. Anything not yet both accepted and recorded is sent again on the
  next `Stop`, always with the same trace/span IDs, so Langfuse can deduplicate re-sent spans
  instead of creating new ones.
- **Privacy mode.** `captureIo: false` sends timing, model and token usage without any
  prompt, response or tool-call content.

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
| `captureIo` | `AGY_LANGFUSE_CAPTURE_IO` | `true` | `false` / `0` omits prompts, responses and tool-call names. |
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

Langfuse still receives timing, model names, token usage, session IDs and workspace paths,
but no prompt text, response text or tool-call names.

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
  `output_tokens`, `cache_read_tokens`, `content`, `tool_calls[].name` and `created_at`
  are used.
- A turn without any `PLANNER_RESPONSE` is not exported. If it is the newest turn, it is
  picked up by a later `Stop` once it has a response.
- Malformed transcript lines are skipped.

### Spans

Each user turn becomes **one trace** containing one root span and one child span per model
response.

| Span | Parent | Name | `langfuse.observation.type` |
| --- | --- | --- | --- |
| Turn | none (root) | `turnSpanName` (default `antigravity.turn`) | `agent` |
| Generation | the turn span | `generationName` (default `antigravity.generation`) | `generation` |

Turn span attributes:

| Attribute | Value |
| --- | --- |
| `langfuse.trace.name` | `traceName` |
| `langfuse.session.id`, `session.id` | Antigravity `conversationId` (one Langfuse session per conversation) |
| `langfuse.trace.input`, `langfuse.observation.input` | user prompt (only when `captureIo` is on) |
| `langfuse.trace.output`, `langfuse.observation.output` | last non-empty model reply of the turn (only when `captureIo` is on) |
| `langfuse.observation.metadata.source` | `antigravity` |
| `langfuse.observation.metadata.agent` | `agentName` |
| `langfuse.observation.metadata.modelName` | model reported by Antigravity |
| `langfuse.observation.metadata.workspacePaths` | JSON array of workspace paths |
| `langfuse.trace.metadata.source` / `.modelName` / `.workspacePaths` | same values on the trace |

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

Span start/end times come from the transcript's `created_at` values. Invalid or
out-of-range timestamps fall back to the current time, and an end time never precedes its
start time.

### Deterministic IDs

Trace and span IDs are derived from the conversation ID and transcript step indexes
(SHA-256 of `turn-trace:<conversationId>:<turnStartStep>`, `turn-span:...` and
`turn-gen:...:<responseStep>`). Re-sending a turn therefore reuses the same trace and span
IDs instead of creating new random ones, which lets Langfuse deduplicate re-sent spans.

## Delivery guarantees

- **Cursor.** After Langfuse accepts an export, the plugin stores the last exported step in
  `${XDG_STATE_HOME:-~/.local/state}/antigravity-langfuse-plugin/langfuse-cursors/<conversationId>.json`
  (directory mode `0700`, file mode `0600`, written atomically). The next `Stop` sends only
  model responses after that step. Conversation IDs must match `^[A-Za-z0-9_-]{1,128}$`,
  so they can never point outside that directory.
- **Turns that keep growing.** `Stop` can fire more than once within a single user turn
  (for example when background work appends more responses without a new user input).
  The next `Stop` then re-sends that turn's root span under the same IDs, with its end time
  and output updated, together with generation spans for the new responses only.
  Generations exported earlier are not sent again.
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

To re-export a whole conversation, delete its cursor file.

## Security and privacy

- **Your Langfuse keys.** The plugin sends the configured public and secret key only in the
  HTTP `Authorization: Basic` header to the configured URL, never in the URL, query
  parameters, span attributes or metadata. Keys (raw, URL-encoded, base64 and the
  Basic-auth token) are replaced with `[REDACTED]` in anything the hook logs.
- **Your conversation content.** With `captureIo: true` (the default), prompt and reply text
  and tool-call names from the transcript are exported as they are. The plugin does not
  scrub that content, so anything you or the model typed into the conversation, including
  secrets pasted into a prompt, reaches Langfuse. Set `captureIo: false` to keep prompt,
  response and tool-call content on your machine.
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
