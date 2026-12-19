import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const HOOK_SCRIPT = path.join(REPO_ROOT, "hooks", "langfuse-stop.mjs");
export const OTLP_PATH = "/api/public/otel/v1/traces";

/** Create a temp directory removed after the test. */
export function makeTempDir(t, prefix = "agy-lf-test-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * Build an env object rooted in `tmpDir`. It never inherits the developer's real
 * HOME, XDG_* or LANGFUSE_* variables, so tests cannot read live config or credentials.
 */
export function isolatedEnv(tmpDir, extra = {}) {
  return {
    HOME: path.join(tmpDir, "home"),
    XDG_CONFIG_HOME: path.join(tmpDir, "xdg-config"),
    XDG_STATE_HOME: path.join(tmpDir, "xdg-state"),
    ...extra,
  };
}

export function writeJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(value), "utf8");
}

export function writeJsonl(filePath, entries) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`, "utf8");
}

/** Handler replying with a fixed status and a string or byte body. */
export function reply(status, body = "{}", headers = { "Content-Type": "application/json" }) {
  return (req, res) => {
    res.writeHead(status, headers);
    res.end(body);
  };
}

/**
 * Loopback HTTP server on port 0 recording every request. The handler runs after the
 * request body has been read and can be swapped with `setHandler`.
 */
export async function startServer(t, handler = reply(200, "{}")) {
  const requests = [];
  let current = handler;
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      let body = null;
      try {
        body = raw ? JSON.parse(raw) : null;
      } catch {
        body = raw;
      }
      requests.push({ method: req.method, url: req.url, headers: req.headers, raw, body });
      current(req, res);
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    requests,
    setHandler(next) {
      current = next;
    },
  };
}

/** Run the Stop hook CLI as Antigravity does: JSON on stdin, `{}` expected on stdout. */
export function runHookCli(stdinText, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [HOOK_SCRIPT], {
      env: { PATH: process.env.PATH ?? "", ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const stdout = [];
    const stderr = [];
    child.stdout.on("data", (chunk) => stdout.push(chunk));
    child.stderr.on("data", (chunk) => stderr.push(chunk));
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({
        code,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
      });
    });
    child.stdin.end(stdinText);
  });
}

/** Return the spans of the single resource/scope in an OTLP/HTTP JSON request body. */
export function otlpSpans(body) {
  if (body.resourceSpans.length !== 1 || body.resourceSpans[0].scopeSpans.length !== 1) {
    throw new Error("expected exactly one resourceSpans entry with one scopeSpans entry");
  }
  return body.resourceSpans[0].scopeSpans[0].spans;
}

/** Map OTLP attributes to `{ key: stringValue }`, failing on non-string or duplicate attributes. */
export function stringAttrs(span) {
  const out = {};
  for (const attr of span.attributes) {
    const kinds = Object.keys(attr.value);
    if (kinds.length !== 1 || kinds[0] !== "stringValue") {
      throw new Error(`${attr.key} must be a single stringValue`);
    }
    if (Object.hasOwn(out, attr.key)) {
      throw new Error(`duplicate attribute ${attr.key}`);
    }
    out[attr.key] = attr.value.stringValue;
  }
  return out;
}

export function isoToNano(iso) {
  return `${Date.parse(iso)}000000`;
}
