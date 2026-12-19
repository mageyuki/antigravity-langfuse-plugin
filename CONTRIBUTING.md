# Contributing to antigravity-langfuse-plugin

Thank you for helping improve this plugin. Bug reports, ideas and pull requests are all
welcome. The project is maintained by one person on a best-effort basis, so replies may
take a while.

Everyone taking part is expected to follow the [Code of Conduct](./CODE_OF_CONDUCT.md).

## Security vulnerabilities

Do **not** open a public issue for a security vulnerability. Report it privately as
described in [SECURITY.md](./SECURITY.md).

## Keep secrets and private conversations out

Issues and pull requests are public. Never include:

- real Langfuse keys (`pk-lf-...`, `sk-lf-...`), credential files or `Authorization`
  headers;
- real Antigravity transcripts, prompts, tool output or workspace paths that you do not
  want to make public.

Replace keys with placeholders such as `pk-lf-REDACTED`, and cut transcripts down to a
small, made-up example that still shows the problem. The same applies to tests: test files
and fixtures use only made-up keys (for example `pk-lf-test`) and synthetic transcripts.

## Reporting bugs

1. Check the README's [Troubleshooting](./README.md#troubleshooting) section and the
   [existing issues](https://github.com/mageyuki/antigravity-langfuse-plugin/issues).
2. Open a
   [bug report](https://github.com/mageyuki/antigravity-langfuse-plugin/issues/new?template=bug_report.yml)
   and fill in the form: what happened, how to reproduce it, what you expected, your
   Node.js version and OS, your Langfuse deployment (Cloud or self-hosted, and its
   version), and the hook's stderr lines (they start with `[antigravity-langfuse-stop]`),
   sanitized as described above.

Running the hook by hand, as shown in Troubleshooting, is the quickest way to see its
messages. Use a small, synthetic transcript when reproducing a bug.

## Proposing enhancements

Open a
[feature request](https://github.com/mageyuki/antigravity-langfuse-plugin/issues/new?template=feature_request.yml)
that describes the problem or use case. For larger changes, please agree on the approach
in the issue before you start on a pull request. Proposals fit best when they keep the
design principles below.

## Design principles

- **Zero dependencies.** Only Node.js built-in modules, both in the plugin and in the
  tests. There is nothing to `npm install`.
- **Fail-open.** For any failure the hook handles, it prints `{}` and exits with
  status 0. Antigravity enforces the 10-second timeout set in `hooks.json`.
  The hook reports errors on stderr with the `[antigravity-langfuse-stop]` prefix.
  Error messages must not include Langfuse response bodies, config file contents
  or the `Stop` payload.
- **Privacy.** Conversation content is exported only while `captureIo` is on, and the
  configured Langfuse keys are redacted from everything that is exported or logged. See
  [Security and privacy](./README.md#security-and-privacy).
- **At-least-once delivery with deterministic IDs.** Re-sending the same work must reuse
  the same trace and span IDs. See [Delivery guarantees](./README.md#delivery-guarantees).

## Development setup

You need Node.js 22 or newer and Git. The plugin has no dependencies, so there is no
`npm install` step.

```bash
git clone https://github.com/mageyuki/antigravity-langfuse-plugin.git
cd antigravity-langfuse-plugin
npm test
```

`npm test` runs `node --test tests/*.test.mjs`. The tests use only `node:test` and local
mock HTTP servers on `127.0.0.1`; they never contact Langfuse or read your real
configuration. CI runs the same command on Node.js 22 for every pull request.

To try a change in Antigravity itself, register your clone as described in
[Installation](./README.md#installation).

Where things live:

| Path | Contents |
| --- | --- |
| `hooks/langfuse-stop.mjs` | `Stop` hook entry point (fail-open wrapper) |
| `src/config.mjs` | Settings from environment variables, config file and credential file; URL policy |
| `src/transcript.mjs` | Transcript parsing, grouping into turns and subagent work, span building |
| `src/otlp.mjs` | OTLP payload, deterministic IDs, key redaction, HTTP export |
| `src/sync.mjs` | Export flow, cursors and subagent following |
| `tests/` | `node:test` suites and shared helpers |

## Submitting pull requests

1. Fork the repository and create a branch from `main`.
2. Keep each pull request focused on one change.
3. Add or update tests in `tests/` for every behavior change or bug fix.
4. Update `README.md` when behavior, configuration, exported data or limits change.
5. Run `npm test` and make sure it passes.
6. Open the pull request and fill in the template.

By contributing, you agree that your contributions are licensed under the
[MIT License](./LICENSE).
