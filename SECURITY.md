# Security Policy

## Supported versions

Security fixes are made on `main` and included in the next release.

| Version | Supported |
| --- | --- |
| `main` | Yes |
| `0.1.x` | Yes |

## Reporting a vulnerability

**Please do not report security vulnerabilities through public GitHub issues, pull
requests or discussions.**

Report them privately through GitHub's private vulnerability reporting instead:
[report a vulnerability](https://github.com/mageyuki/antigravity-langfuse-plugin/security/advisories/new)
(also available from the repository's **Security** tab). The report stays private
to you, the repository maintainers and any authorized collaborators.

Please include:

- the affected version (release tag or commit);
- what an attacker can achieve, and with which settings (for example `captureIo`,
  `baseUrl`, `allowInsecureHttp`);
- steps to reproduce, ideally with a small, made-up transcript and `Stop` payload.

Do not put real Langfuse keys or real conversation transcripts in the report. Use
placeholder keys such as `pk-lf-test` / `sk-lf-test` and made-up transcript content.

This project is maintained by one person on a best-effort basis, so there are no
guaranteed response or fix times. Confirming the issue, preparing the fix and coordinating
disclosure all happen in the private advisory.

## Security model

The plugin is an Antigravity `Stop` hook. It reads conversation transcripts on your machine
and sends them to the Langfuse URL you configure. The README's
[Security and privacy](./README.md#security-and-privacy) section describes the model in
full. In short:

- **Langfuse key redaction.** Your configured public and secret keys are sent only in the
  HTTP `Authorization` header to the configured URL. They are replaced with `[REDACTED]` in
  every exported span attribute, span name and status message, and in everything the hook
  logs.
- **`captureIo: false`.** Turns off the export of all conversation content: prompts,
  replies, thinking, tool names, arguments and results, error text, skill names and subagent
  instructions. See [What `captureIo` controls](./README.md#what-captureio-controls).
- **Plain HTTP only to loopback by default.** `https://` is always allowed. Plain `http://`
  is allowed only to `127.0.0.1`, `::1` or `localhost` unless you set `allowInsecureHttp`.
  URLs containing a username or password are refused, and redirects are never followed. See
  [URL policy](./README.md#url-policy).
- **Subagent transcript path validation.** Subagent transcripts are read only from the same
  brain directory as the conversation, only for subagents that the conversation's own
  transcript shows it started, at most 3 levels deep and 64 per conversation. Their real
  paths are checked and they are opened with `O_NOFOLLOW`, as regular files only. See
  [Subagents](./README.md#subagents).
- **Fail-open.** For any failure the hook handles, it prints `{}` and exits with
  status 0. Antigravity enforces the 10-second timeout set in `hooks.json`.
  Error messages never include Langfuse response bodies, config file contents
  or the `Stop` payload.

## Scope

Examples of what counts as a vulnerability in this plugin:

- your configured Langfuse keys appearing in exported span attributes/payloads,
  stderr, or anywhere other than the `Authorization` header sent to the configured URL;
- conversation content being exported while `captureIo` is `false`;
- keys or spans being sent over plain HTTP to a non-loopback host without
  `allowInsecureHttp`, to a URL other than the configured one, or after a redirect;
- the hook reading files outside its documented inputs (the configured config/credential
  files, cursor/lock files, and documented transcripts), or writing outside its cursor
  directory, for example through a crafted `Stop` payload, transcript or cursor file;
- crafted transcript or `Stop` payload content that makes the hook crash, exit with a
  non-zero status or print anything other than `{}`, breaking its fail-open behavior.

Not considered vulnerabilities, because they are documented behavior or outside this
project:

- **Other secrets in your conversation while `captureIo` is `true` (the default).**
  Prompts, replies, thinking, tool arguments and results (for example the contents of
  files a tool read, or command output) are exported as they are; only your configured
  Langfuse keys are redacted. Set `captureIo: false` to keep that content on your machine.
- **Data that is still sent with `captureIo: false`:** timings, model names, token usage,
  session IDs, workspace paths, step numbers and anonymous tool and subagent activity.
- **Plain HTTP to a non-loopback host after you set `allowInsecureHttp`.**
- **Local users who can already modify your files.** This covers someone who can already
  change your configuration, environment or Antigravity installation, or who can rename
  directories inside the brain directory while the hook runs. The subagent checks are path
  checks, not an atomic guarantee against such concurrent renames.
- **Vulnerabilities in Antigravity, Langfuse (Cloud or self-hosted) or Node.js itself.**
  Please report those to their maintainers.
