#!/usr/bin/env node
// Antigravity `Stop` hook: exports new transcript turns to Langfuse.
// Fail-open by design: always prints `{}` on stdout and exits 0, so a Langfuse outage,
// misconfiguration or bug can never block an Antigravity turn. Errors go to stderr, redacted.

const LOG_PREFIX = "[antigravity-langfuse-stop]";

function logError(message) {
  process.stderr.write(`${LOG_PREFIX} ${message}\n`);
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function main() {
  try {
    const raw = await readStdin();
    if (raw.trim().length > 0) {
      let payload = null;
      try {
        payload = JSON.parse(raw);
      } catch {
        // Never echo stdin: it carries the user's prompt text.
        logError("invalid stdin JSON; nothing exported.");
      }
      if (payload) {
        // Imported lazily so even a module load failure still ends fail-open below.
        const { syncTranscriptToLangfuse } = await import("../src/sync.mjs");
        const result = await syncTranscriptToLangfuse(payload);
        if (result.error) {
          logError(result.error);
        }
      }
    }
  } catch (err) {
    logError(`unexpected error: ${err instanceof Error ? err.message : String(err)}`);
  }

  process.stdout.write("{}\n", () => process.exit(0));
}

main();
