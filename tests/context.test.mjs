import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createDeadline, emptyLookupCache, resolveSkillVersions, ruleTextHash, skillFileHash } from "../src/lookup.mjs";
import { syncTranscriptToLangfuse } from "../src/sync.mjs";
import {
  attrValues,
  invokeResultBody,
  isolatedEnv,
  makeTempDir,
  otlpSpans,
  plannerResponse,
  startServer,
  systemMessage,
  toolCall,
  toolResult,
  userInput,
  writeBrainTranscript,
  writeJson,
} from "./helpers.mjs";

const PUBLIC_KEY = "pk-lf-ctx";
const SECRET_KEY = "sk-lf-ctx-secret";
const base64 = (text) => Buffer.from(text, "utf8").toString("base64");
const BASIC_TOKEN = base64(`${PUBLIC_KEY}:${SECRET_KEY}`);
/** Every form of the configured keys that must never leave the process outside the Authorization header. */
const KEY_FORMS = [PUBLIC_KEY, SECRET_KEY, base64(PUBLIC_KEY), base64(SECRET_KEY), BASIC_TOKEN];

const PROMPT = "team/AGENTS";
const PROMPT_LIST_URL = "/api/public/v2/prompts?name=team%2FAGENTS&page=1&limit=100";
const promptVersionUrl = (version) => `/api/public/v2/prompts/team%2FAGENTS?version=${version}&resolve=false`;
const SKILLS_ATTRIBUTE = "langfuse.observation.skills_available";

// Shared test vectors: the same inputs and digests are checked in every repository that
// registers or matches rule and skill versions.
const V1_RULE = '\uFEFF---\r\ntrigger: always_on\r\ndescription: "x"\r\n---\r\n\r\n# Rules\r\n\r\n- keep  \r\n\r\n';
const V1_SHA256 = "f9ae9369e039299e45668b2f79a20952f0d5e7d2af6258173a88ab1fa0626830";
const S1_SKILL = "\uFEFF---\nname: demo-skill\ndescription: Demo.\n---\n\n# Demo\r\n";
const S1_SHA256_BASE64 = "daCx7V1X7EMnyaCSHWHhRjyugdDFz5sUX7FVDtHjBj8=";

const RULE_A = "# Rules\n\n- keep\n";
/** The same rule as registered from a Windows checkout: CRLF and trailing whitespace. */
const RULE_A_CRLF = "# Rules\r\n\r\n- keep  \r\n\r\n";
const RULE_B = "# Rules\n\n- changed\n";
const RULE_C = "# Rules\n\n- never registered\n";

const BASIC_TURN = [
  userInput(0, 0, "Hi"),
  plannerResponse(1, 1, { tool_calls: [toolCall("run_command", { CommandLine: "ls" })] }),
  toolResult(2, 2, "ok"),
  plannerResponse(3, 3, { content: "Done." }),
];
const BASIC_RESULT = { synced: true, turnsCount: 1, spansCount: 4, lastStepIndex: 3 };

function sha256Hex(text) {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

/** Independent derivation of the documented rule comparison: BOM off, CRLF -> LF, trailing whitespace off. */
function ruleSha(text) {
  return sha256Hex(text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").trimEnd());
}

const hashRelease = (text) => `${PROMPT}#${ruleSha(text).slice(0, 12)}`;

/** Langfuse's `sha256Hash` of a skill file, derived independently of the plugin. */
function fileSha(text) {
  return crypto.createHash("sha256").update(text.replace(/^\uFEFF/, ""), "utf8").digest("base64");
}

const skillFiles = (files) => Object.entries(files).map(([filePath, text]) => ({ path: filePath, sha256Hash: fileSha(text) }));

function writeFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
}

function makeFifo(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  execFileSync("mkfifo", [filePath]);
}

function sendJson(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(typeof body === "string" ? body : JSON.stringify(body));
}

/**
 * Loopback stand-in for the Langfuse endpoints the plugin uses, serving `state`:
 *   prompts: { <name>: [{ version, prompt, type? }] }
 *   skills:  { <name>: { createdAt, versions: { <n>: [{ path, sha256Hash }] } } }
 * The prompt list filters by substring, like a loose `name` filter. `intercept(url, res, req)`
 * may answer (or deliberately not answer) a GET itself by returning true.
 */
async function startLangfuse(t, initial = {}) {
  const state = { prompts: {}, skills: {}, promptPageSize: 100, skillsPageSize: 100, skillsMeta: "hasNextPage", intercept: null, ...initial };
  const server = await startServer(t, (req, res) => {
    const url = new URL(req.url, "http://langfuse.invalid");
    if (req.method === "POST") {
      return sendJson(res, 200, {});
    }
    if (state.intercept?.(url, res, req) === true) {
      return undefined;
    }
    const page = Number(url.searchParams.get("page") ?? "1");
    if (url.pathname === "/api/public/v2/prompts") {
      const filter = url.searchParams.get("name") ?? "";
      const names = Object.keys(state.prompts)
        .filter((name) => name.includes(filter))
        .sort();
      const size = state.promptPageSize;
      const data = names
        .slice((page - 1) * size, page * size)
        .map((name) => ({ name, versions: state.prompts[name].map((item) => item.version), labels: [], tags: [] }));
      return sendJson(res, 200, { data, meta: { page, limit: 100, totalPages: Math.ceil(names.length / size), totalItems: names.length } });
    }
    if (url.pathname.startsWith("/api/public/v2/prompts/")) {
      const name = decodeURIComponent(url.pathname.slice("/api/public/v2/prompts/".length));
      const found = (state.prompts[name] ?? []).find((item) => item.version === Number(url.searchParams.get("version")));
      return found ? sendJson(res, 200, { name, type: "text", labels: [], ...found }) : sendJson(res, 404, { message: "Prompt not found" });
    }
    if (url.pathname === "/api/public/skills") {
      const names = Object.keys(state.skills).sort();
      const size = state.skillsPageSize;
      const totalPages = Math.ceil(names.length / size);
      const data = names.slice((page - 1) * size, page * size).map((name) => ({
        name,
        description: "Fixture.",
        tags: [],
        latestVersion: Math.max(...Object.keys(state.skills[name].versions).map(Number)),
        latestVersionCreatedAt: state.skills[name].createdAt,
      }));
      const meta = { page, limit: 100, totalItems: names.length, totalPages, hasNextPage: page < totalPages };
      if (state.skillsMeta === "totalPages") {
        delete meta.hasNextPage;
      }
      return sendJson(res, 200, { data, meta });
    }
    if (url.pathname.startsWith("/api/public/skills/")) {
      const name = decodeURIComponent(url.pathname.slice("/api/public/skills/".length));
      const version = Number(url.searchParams.get("version"));
      const files = state.skills[name]?.versions[version];
      return files ? sendJson(res, 200, { name, version, files }) : sendJson(res, 404, { message: "Skill not found" });
    }
    return sendJson(res, 404, { message: "Not found" });
  });
  return {
    ...server,
    state,
    gets: () => server.requests.filter((request) => request.method === "GET"),
    posts: () => server.requests.filter((request) => request.method === "POST"),
  };
}

/**
 * An isolated plugin installation talking to a fake Langfuse. `stop()` runs one Stop of a fresh
 * conversation each time, so every Stop exports its whole transcript again and the lookups made
 * for it can be observed.
 */
async function setup(t, { configFile = {}, env: extraEnv = {}, langfuse, secretKey = SECRET_KEY, basePath = "" } = {}) {
  const tmp = makeTempDir(t);
  const server = await startLangfuse(t, langfuse);
  const baseUrl = `${server.baseUrl}${basePath}`;
  const env = isolatedEnv(tmp, {
    LANGFUSE_BASE_URL: baseUrl,
    LANGFUSE_PUBLIC_KEY: PUBLIC_KEY,
    LANGFUSE_SECRET_KEY: secretKey,
    ...extraEnv,
  });
  const configPath = path.join(env.XDG_CONFIG_HOME, "antigravity-langfuse", "config.json");
  const ruleFile = path.join(tmp, "rules", "AGENTS.md");
  const skillsDir = path.join(tmp, "skills");
  const brainDir = path.join(tmp, "brain");
  const lookupDir = path.join(env.XDG_STATE_HOME, "antigravity-langfuse-plugin", "langfuse-lookup");
  const cacheFile = path.join(lookupDir, `${sha256Hex(`${baseUrl}\n${PUBLIC_KEY}`).slice(0, 16)}.json`);
  const setConfig = (value) => writeJson(configPath, value);
  setConfig(typeof configFile === "function" ? configFile({ tmp, ruleFile, skillsDir }) : configFile);
  /** The cache directory as the plugin keeps it: private to the user, whatever the umask is. */
  const makeLookupDir = () => {
    fs.mkdirSync(lookupDir, { recursive: true });
    fs.chmodSync(lookupDir, 0o700);
  };
  let stops = 0;
  return {
    tmp,
    server,
    env,
    ruleFile,
    skillsDir,
    lookupDir,
    cacheFile,
    setConfig,
    makeLookupDir,
    writeRule: (text) => writeFile(ruleFile, text),
    readCache: () => JSON.parse(fs.readFileSync(cacheFile, "utf8")),
    /** Put a cache file in place as the plugin keeps it: a 0600 file in a 0700 directory. */
    plantCache(text) {
      makeLookupDir();
      fs.writeFileSync(cacheFile, text);
      fs.chmodSync(cacheFile, 0o600);
    },
    /** Make cached listings look `ms` old, as if that much time had passed since they were fetched. */
    ageCache(ms) {
      const cache = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
      for (const entry of cache.prompts) {
        entry.listedAt -= ms;
      }
      if (cache.skills) {
        cache.skills.listedAt -= ms;
      }
      fs.writeFileSync(cacheFile, JSON.stringify(cache));
    },
    async stop({ entries = BASIC_TURN, children = {}, payload = {}, options = {} } = {}) {
      stops += 1;
      const conversationId = `conv-${stops}`;
      const transcriptPath = writeBrainTranscript(brainDir, conversationId, typeof entries === "function" ? entries(conversationId) : entries);
      for (const [childId, childEntries] of Object.entries(children)) {
        writeBrainTranscript(brainDir, childId, typeof childEntries === "function" ? childEntries(conversationId) : childEntries);
      }
      server.requests.length = 0;
      const result = await syncTranscriptToLangfuse({ conversationId, transcriptPath, hookEventName: "Stop", ...payload }, { env, ...options });
      const posts = server.posts();
      return {
        conversationId,
        result,
        gets: server.gets().map((request) => request.url),
        getRequests: server.gets(),
        spans: posts.length === 1 ? otlpSpans(posts[0].body) : [],
        raw: posts.map((request) => request.raw).join("\n"),
      };
    },
  };
}

const promptConfig = ({ ruleFile }) => ({ releasePrompt: { name: PROMPT, file: ruleFile } });
const releaseOf = (span) => attrValues(span)["langfuse.release"];
const typeOf = (span) => attrValues(span)["langfuse.observation.type"];

/**
 * Every span carries `release` (or none when undefined); `status` sits in the header span's
 * observation and trace metadata and nowhere else.
 */
function assertRelease(spans, release, status, label = "") {
  assert.ok(spans.length > 0, `${label}: nothing was exported`);
  spans.forEach((span, i) => {
    const attrs = attrValues(span);
    assert.equal(attrs["langfuse.release"], release, `${label}: release of span ${i}`);
    const expected = i === 0 ? status : undefined;
    assert.equal(attrs["langfuse.observation.metadata.releaseStatus"], expected, `${label}: observation releaseStatus of span ${i}`);
    assert.equal(attrs["langfuse.trace.metadata.releaseStatus"], expected, `${label}: trace releaseStatus of span ${i}`);
  });
}

function assertNoKeyForms(text, where) {
  for (const form of KEY_FORMS) {
    assert.equal(text.includes(form), false, `${where} contains a key form (${form.slice(0, 6)}...)`);
  }
}

test("rule and skill file hashes match the shared test vectors", () => {
  assert.equal(ruleTextHash(V1_RULE), V1_SHA256);
  assert.equal(skillFileHash(S1_SKILL), S1_SHA256_BASE64);
});

test("without release, environment or skill settings nothing extra is read, requested or exported", async (t) => {
  // LANGFUSE_RELEASE and LANGFUSE_(TRACING_)ENVIRONMENT belong to other Langfuse tools; a skills
  // directory exists but is not configured.
  const s = await setup(t, {
    env: { LANGFUSE_RELEASE: "other-tool@7", LANGFUSE_ENVIRONMENT: "other-env", LANGFUSE_TRACING_ENVIRONMENT: "other-env" },
  });
  writeFile(path.join(s.skillsDir, "alpha", "SKILL.md"), S1_SKILL);

  const { result, gets, spans } = await s.stop();
  assert.deepEqual(result, BASIC_RESULT);
  assert.deepEqual(gets, []);
  for (const span of spans) {
    const keys = Object.keys(attrValues(span));
    assert.deepEqual(
      keys.filter(
        (key) => key === "langfuse.release" || key === "langfuse.environment" || key === SKILLS_ATTRIBUTE || key.endsWith("releaseStatus"),
      ),
      [],
    );
  }
  assert.equal(fs.existsSync(s.lookupDir), false, "no lookup cache is created");
});

/** A turn that starts a subagent: all four span kinds, for the root and for the subagent. */
const DELEGATING_STOP = {
  entries: [
    userInput(0, 0, "Delegate"),
    plannerResponse(1, 1, { tool_calls: [toolCall("invoke_subagent", { Prompt: "Build", Role: "Builder", TypeName: "self" })] }),
    toolResult(2, 2, invokeResultBody("child-fixed")),
    plannerResponse(3, 4, { content: "Started." }),
  ],
  children: {
    "child-fixed": (parentId) => [
      systemMessage(0, 3, parentId, "Build"),
      plannerResponse(1, 3, { tool_calls: [toolCall("run_command", { CommandLine: "make" })] }),
      toolResult(2, 5, "ok"),
    ],
  },
};
const DELEGATING_SPAN_TYPES = ["agent", "generation", "tool", "generation", "agent", "generation", "tool"];

test("a fixed release is set on every span without any lookup or status, with or without captureIo", async (t) => {
  for (const captureIo of [true, false]) {
    const s = await setup(t, { configFile: { release: "my-app@1.2.3", captureIo } });
    const { result, gets, spans } = await s.stop(DELEGATING_STOP);
    assert.equal(result.synced, true, result.error);
    assert.deepEqual(spans.map(typeOf), DELEGATING_SPAN_TYPES, "turn, generations, tool and the subagent's span, generation and tool");
    assertRelease(spans, "my-app@1.2.3", undefined, `captureIo ${captureIo}`);
    assert.deepEqual(gets, []);
    assert.equal(fs.existsSync(s.lookupDir), false);
  }
});

test("a configured environment is set on every span, with or without captureIo", async (t) => {
  for (const captureIo of [true, false]) {
    const s = await setup(t, { configFile: { environment: "test-env", captureIo } });
    const { result, gets, spans } = await s.stop(DELEGATING_STOP);
    assert.equal(result.synced, true, result.error);
    assert.deepEqual(spans.map(typeOf), DELEGATING_SPAN_TYPES, "turn, generations, tool and the subagent's span, generation and tool");
    spans.forEach((span, i) => {
      const attrs = attrValues(span);
      assert.equal(attrs["langfuse.environment"], "test-env", `captureIo ${captureIo}: environment of span ${i}`);
      if (!captureIo) {
        // The environment never brings conversation content along with it.
        const ioKeys = ["langfuse.observation.input", "langfuse.observation.output", "langfuse.trace.input", "langfuse.trace.output"];
        assert.deepEqual(
          ioKeys.filter((key) => Object.hasOwn(attrs, key)),
          [],
          `captureIo false: input/output on span ${i}`,
        );
      }
    });
    assert.deepEqual(gets, []);
  }
});

test("the newest Langfuse prompt version matching the rule file becomes the release, cached for a minute", async (t) => {
  const s = await setup(t, {
    configFile: promptConfig,
    langfuse: {
      prompts: {
        [PROMPT]: [
          { version: 1, prompt: RULE_A },
          { version: 2, prompt: RULE_B },
          { version: 3, prompt: RULE_A_CRLF }, // A again: the newest match wins, older ones are not even fetched.
        ],
        [`${PROMPT}-archive`]: [{ version: 1, prompt: RULE_A }],
      },
    },
  });
  s.writeRule(RULE_A);

  const first = await s.stop();
  assert.deepEqual(first.result, BASIC_RESULT);
  assertRelease(first.spans, `${PROMPT}@3`, "matched", "first Stop");
  assert.deepEqual(first.gets, [PROMPT_LIST_URL, promptVersionUrl(3)]);
  for (const request of first.getRequests) {
    assert.equal(request.headers.authorization, `Basic ${BASIC_TOKEN}`);
  }

  // The cache is private, and holds names, versions and hashes only.
  assert.equal(fs.statSync(s.lookupDir).mode & 0o777, 0o700);
  assert.equal(fs.statSync(s.cacheFile).mode & 0o777, 0o600);
  const { listedAt, ...entry } = s.readCache().prompts[0];
  assert.deepEqual(entry, { name: PROMPT, versions: [3, 2, 1], hashes: [[3, ruleSha(RULE_A)]] });
  assert.ok(Math.abs(Date.now() - listedAt) < 60_000);
  const cacheText = fs.readFileSync(s.cacheFile, "utf8");
  assert.equal(cacheText.includes("keep"), false, "the cache must not hold prompt or rule text");
  assertNoKeyForms(cacheText, "the cache");
  assert.deepEqual(fs.readdirSync(s.lookupDir), [path.basename(s.cacheFile)], "no temp file is left behind");

  // Within a minute nothing is requested again.
  const second = await s.stop();
  assertRelease(second.spans, `${PROMPT}@3`, "matched", "second Stop");
  assert.deepEqual(second.gets, []);

  // A changed rule file is compared with the versions not looked at yet, newest first.
  s.writeRule(RULE_B);
  const third = await s.stop();
  assertRelease(third.spans, `${PROMPT}@2`, "matched", "third Stop");
  assert.deepEqual(third.gets, [promptVersionUrl(2)]);

  // Text that no listed version has is released by its hash.
  s.writeRule(RULE_C);
  const fourth = await s.stop();
  assertRelease(fourth.spans, hashRelease(RULE_C), "unregistered", "fourth Stop");
  assert.deepEqual(fourth.gets, [promptVersionUrl(1)]);
});

test("an unregistered rule text is released as <name>#<sha12> (vector V1); only comparable text versions count", async (t) => {
  const s = await setup(t, { configFile: promptConfig });
  s.writeRule(V1_RULE);

  // The prompt does not exist at all.
  let stop = await s.stop();
  assertRelease(stop.spans, `${PROMPT}#f9ae9369e039`, "unregistered", "prompt not registered");
  assert.deepEqual(stop.gets, [PROMPT_LIST_URL]);

  // Chat prompts and prompts that reference other prompts are never treated as the rule text,
  // even when a referencing version has exactly the local text.
  const referencing = `${RULE_A}@@@langfusePrompt:name=shared|label=production@@@\n`;
  const other = await setup(t, {
    configFile: promptConfig,
    langfuse: {
      prompts: {
        [PROMPT]: [
          { version: 1, type: "chat", prompt: [{ role: "system", content: RULE_A }] },
          { version: 2, prompt: referencing },
        ],
      },
    },
  });
  other.writeRule(referencing);
  stop = await other.stop();
  assertRelease(stop.spans, hashRelease(referencing), "unregistered", "no comparable version");
  assert.deepEqual(stop.gets, [PROMPT_LIST_URL, promptVersionUrl(2), promptVersionUrl(1)]);
});

test("the prompt is found by exact name across list pages; a listing cut off at 5 pages is never read as unregistered", async (t) => {
  // The list filter is loose: 100 other prompts containing the name sort before the exact one.
  const noise = Object.fromEntries(
    Array.from({ length: 100 }, (_, i) => [`a${String(i).padStart(3, "0")}/${PROMPT}`, [{ version: 1, prompt: RULE_B }]]),
  );
  const s = await setup(t, { configFile: promptConfig, langfuse: { prompts: { ...noise, [PROMPT]: [{ version: 1, prompt: RULE_A }] } } });
  s.writeRule(RULE_A);
  let stop = await s.stop();
  assertRelease(stop.spans, `${PROMPT}@1`, "matched", "exact name on page 2");
  assert.deepEqual(stop.gets, [PROMPT_LIST_URL, PROMPT_LIST_URL.replace("page=1", "page=2"), promptVersionUrl(1)]);

  // The exact name would be on page 101: whether it is registered is unknown, not "no".
  const cut = await setup(t, {
    configFile: promptConfig,
    langfuse: { promptPageSize: 1, prompts: { ...noise, [PROMPT]: [{ version: 1, prompt: RULE_A }] } },
  });
  cut.writeRule(RULE_A);
  stop = await cut.stop();
  assert.deepEqual(stop.result, BASIC_RESULT);
  assertRelease(stop.spans, hashRelease(RULE_A), "unavailable", "listing cut off");
  assert.deepEqual(
    stop.gets,
    [1, 2, 3, 4, 5].map((page) => PROMPT_LIST_URL.replace("page=1", `page=${page}`)),
  );
  assert.equal(fs.existsSync(cut.cacheFile), false, "an incomplete listing is not cached");
});

test("a failing, redirecting, oversized or stalled lookup never stops the export", { timeout: 20_000 }, async (t) => {
  const other = await startServer(t);
  const isList = (url) => url.pathname === "/api/public/v2/prompts";
  const listWith = (meta) => (url, res) => isList(url) && (sendJson(res, 200, { data: [{ name: PROMPT, versions: [2] }], meta }), true);
  const NOT_CACHED = "not cached";
  const cases = [
    ["list answers 500", (url, res) => isList(url) && (sendJson(res, 500, { message: `boom ${SECRET_KEY}` }), true)],
    [
      "list redirects elsewhere",
      (url, res) => isList(url) && (res.writeHead(302, { Location: `${other.baseUrl}${url.pathname}${url.search}` }), res.end(), true),
    ],
    [
      // Valid JSON that would mean "not registered" if it were accepted despite its size.
      "list body is over 2 MiB",
      (url, res) => isList(url) && (sendJson(res, 200, { data: [], meta: { page: 1, totalPages: 0 }, pad: "x".repeat(2 * 1048576) }), true),
    ],
    ["list body is not JSON", (url, res) => isList(url) && (sendJson(res, 200, "<html>"), true)],
    ["list body has no meta", (url, res) => isList(url) && (sendJson(res, 200, { data: [] }), true)],
    ["list is never answered", (url) => isList(url), { lookupBudgetMs: 300 }],
    [
      "list body stops halfway",
      (url, res) => isList(url) && (res.writeHead(200, { "Content-Type": "application/json" }), res.write('{"data":['), true),
      { lookupBudgetMs: 300 },
    ],
    ["version answers 500", (url, res) => !isList(url) && (sendJson(res, 500, {}), true)],
    [
      "version answers with another version than asked for",
      (url, res) => !isList(url) && (sendJson(res, 200, { name: PROMPT, version: 1, type: "text", prompt: RULE_A }), true),
    ],
    // The page holding the prompt is believed only when its pagination makes sense.
    ["list page with the prompt has contradictory pagination", listWith({ page: 1, totalPages: 3, hasNextPage: false }), {}, NOT_CACHED],
    ["list page with the prompt is not the page asked for", listWith({ page: 2, totalPages: 2 }), {}, NOT_CACHED],
    ["list page with the prompt has an invalid page count", listWith({ page: 1, totalPages: -1 }), {}, NOT_CACHED],
    // The listing arrived, but once the time is up nothing more is done before the export.
    ["version is never answered", (url) => !isList(url), { lookupBudgetMs: 300 }, NOT_CACHED],
  ];
  for (const [label, intercept, options = {}, cached] of cases) {
    const s = await setup(t, { configFile: promptConfig, langfuse: { prompts: { [PROMPT]: [{ version: 2, prompt: RULE_A }] }, intercept } });
    s.writeRule(RULE_A);
    const stop = await s.stop({ options });
    assert.deepEqual(stop.result, BASIC_RESULT, `${label}: the export itself must succeed without an error`);
    assertRelease(stop.spans, hashRelease(RULE_A), "unavailable", label);
    assert.ok(stop.gets.length >= 1, `${label}: the lookup was attempted`);
    if (cached === NOT_CACHED) {
      assert.equal(fs.existsSync(s.lookupDir), false, `${label}: no lookup cache is written`);
    }
  }
  assert.equal(other.requests.length, 0, "a redirect target never receives a request");
});

test("an exact prompt match does not excuse missing or null pagination metadata", async (t) => {
  for (const [label, meta] of [
    ["null page", { page: null, totalPages: 1 }],
    ["missing page", { totalPages: 1 }],
    ["null totalPages", { page: 1, totalPages: null, hasNextPage: false }],
    ["null hasNextPage", { page: 1, totalPages: 1, hasNextPage: null }],
  ]) {
    await t.test(label, async (t) => {
      const s = await setup(t, {
        configFile: promptConfig,
        langfuse: {
          prompts: { [PROMPT]: [{ version: 2, prompt: RULE_A }] },
          intercept: (url, res) =>
            url.pathname === "/api/public/v2/prompts" &&
            (sendJson(res, 200, { data: [{ name: PROMPT, versions: [2] }], meta }), true),
        },
      });
      s.writeRule(RULE_A);
      const stop = await s.stop();
      assertRelease(stop.spans, hashRelease(RULE_A), "unavailable", label);
      assert.deepEqual(stop.gets, [PROMPT_LIST_URL]);
      assert.equal(fs.existsSync(s.lookupDir), false, "the invalid listing is not cached");
    });
  }
});

test("when Langfuse cannot be asked, a cached match is reported as matched_stale; without time for lookups only the cache is used", async (t) => {
  const s = await setup(t, {
    configFile: promptConfig,
    langfuse: { prompts: { [PROMPT]: [{ version: 3, prompt: RULE_A }] } },
  });
  s.writeRule(RULE_A);
  assertRelease((await s.stop()).spans, `${PROMPT}@3`, "matched", "cache filled");

  // More than a minute later Langfuse is down: the cached version is kept, marked as not re-confirmed.
  s.ageCache(120_000);
  s.server.state.intercept = (url, res) => (sendJson(res, 503, {}), true);
  let stop = await s.stop();
  assert.deepEqual(stop.result, BASIC_RESULT);
  assertRelease(stop.spans, `${PROMPT}@3`, "matched_stale", "Langfuse down");
  assert.deepEqual(stop.gets, [PROMPT_LIST_URL]);

  // A rule text the stale cache does not know cannot be called unregistered.
  s.writeRule(RULE_C);
  assertRelease((await s.stop()).spans, hashRelease(RULE_C), "unavailable", "Langfuse down, unknown text");
  s.writeRule(RULE_A);

  // Langfuse is back: the listing is refreshed and the match is confirmed again.
  s.server.state.intercept = null;
  stop = await s.stop();
  assertRelease(stop.spans, `${PROMPT}@3`, "matched", "Langfuse back");
  assert.deepEqual(stop.gets, [PROMPT_LIST_URL]);

  // timeoutMs 8000 leaves no time for lookups: no request is made, whatever the cache holds.
  s.setConfig({ ...promptConfig(s), timeoutMs: 8000 });
  stop = await s.stop();
  assertRelease(stop.spans, `${PROMPT}@3`, "matched", "no lookup time, current cache");
  s.ageCache(120_000);
  stop = await s.stop();
  assertRelease(stop.spans, `${PROMPT}@3`, "matched_stale", "no lookup time, old cache");
  fs.rmSync(s.cacheFile);
  const last = await s.stop();
  assertRelease(last.spans, hashRelease(RULE_A), "unavailable", "no lookup time, no cache");
  assert.deepEqual([stop.gets, last.gets], [[], []]);
});

test("a prompt version without a usable answer is neither skipped nor remembered: no older match is reported, and it is asked for again", async (t) => {
  const isVersion2 = (url) => url.pathname.startsWith("/api/public/v2/prompts/") && url.searchParams.get("version") === "2";
  const answers = [
    ["a text prompt without a body", (res) => sendJson(res, 200, { name: PROMPT, version: 2, type: "text" })],
    ["a type that is neither text nor chat", (res) => sendJson(res, 200, { name: PROMPT, version: 2, type: "other", prompt: RULE_A })],
    ["404 although the version is listed", (res) => sendJson(res, 404, { message: "Prompt not found" })],
    ["500", (res) => sendJson(res, 500, {})],
  ];
  for (const [label, answer] of answers) {
    const s = await setup(t, { configFile: promptConfig, langfuse: { prompts: { [PROMPT]: [{ version: 1, prompt: RULE_A }] } } });
    s.writeRule(RULE_A);
    assertRelease((await s.stop()).spans, `${PROMPT}@1`, "matched", `${label}: version 1 remembered`);

    // Version 2 is registered with the same text, but Langfuse does not give it out properly.
    s.server.state.prompts[PROMPT].push({ version: 2, prompt: RULE_A_CRLF });
    s.ageCache(120_000);
    s.server.state.intercept = (url, res) => isVersion2(url) && (answer(res), true);
    let stop = await s.stop();
    assert.deepEqual(stop.result, BASIC_RESULT, label);
    assertRelease(stop.spans, hashRelease(RULE_A), "unavailable", `${label}: the remembered version 1 is not reported in its place`);
    assert.deepEqual(stop.gets, [PROMPT_LIST_URL, promptVersionUrl(2)], label);
    assert.deepEqual(s.readCache().prompts[0].hashes, [[1, ruleSha(RULE_A)]], `${label}: nothing is remembered for version 2`);

    // Once Langfuse answers properly, version 2 is compared after all.
    s.server.state.intercept = null;
    stop = await s.stop();
    assertRelease(stop.spans, `${PROMPT}@2`, "matched", `${label}: recovered`);
    assert.deepEqual(stop.gets, [promptVersionUrl(2)], label);
  }
});

test("malformed prompt version bytes or chat bodies are not cached and are retried at the next Stop", async (t) => {
  for (const [label, answer] of [
    ["invalid UTF-8 inside otherwise valid JSON", (res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(Buffer.concat([
        Buffer.from(`{"name":"${PROMPT}","version":2,"type":"text","prompt":"`),
        Buffer.from([0xff]),
        Buffer.from('"}'),
      ]));
    }],
    ["chat prompt without an array body", (res) => sendJson(res, 200, { name: PROMPT, version: 2, type: "chat" })],
  ]) {
    await t.test(label, async (t) => {
      const s = await setup(t, { configFile: promptConfig, langfuse: { prompts: { [PROMPT]: [{ version: 2, prompt: RULE_A }] } } });
      s.writeRule(RULE_A);
      s.server.state.intercept = (url, res) => `${url.pathname}${url.search}` === promptVersionUrl(2) && (answer(res), true);
      let stop = await s.stop();
      assertRelease(stop.spans, hashRelease(RULE_A), "unavailable", label);
      assert.deepEqual(stop.gets, [PROMPT_LIST_URL, promptVersionUrl(2)]);
      assert.deepEqual(s.readCache().prompts[0].hashes, []);

      s.server.state.intercept = null;
      stop = await s.stop();
      assertRelease(stop.spans, `${PROMPT}@2`, "matched", "next Stop");
      assert.deepEqual(stop.gets, [promptVersionUrl(2)]);
    });
  }
});

test("a rule file that cannot be read leaves the release out, says so, and never blocks", { timeout: 20_000 }, async (t) => {
  const cases = [
    ["missing", () => {}],
    ["a FIFO", (file) => makeFifo(file)],
    ["a directory", (file) => fs.mkdirSync(file, { recursive: true })],
    ["over 1 MiB", (file) => writeFile(file, "x".repeat(1048577))],
    ["invalid UTF-8", (file) => writeFile(file, Buffer.from([0xff, 0xfe, 0x80]))],
  ];
  if (fs.existsSync("/proc/version")) {
    // A file that yields more bytes than it reported when opened, as one that grows while it is
    // read does: Linux reports size 0 for /proc files. It must not be hashed in part.
    assert.equal(fs.statSync("/proc/version").size, 0, "fixture: /proc/version reports no size");
    cases.push(["longer than its reported size", (file) => (fs.mkdirSync(path.dirname(file), { recursive: true }), fs.symlinkSync("/proc/version", file))]);
  }
  for (const [label, prepare] of cases) {
    const s = await setup(t, { configFile: promptConfig, langfuse: { prompts: { [PROMPT]: [{ version: 1, prompt: RULE_A }] } } });
    prepare(s.ruleFile);
    const stop = await s.stop();
    assert.deepEqual(stop.result, BASIC_RESULT, `rule file ${label}`);
    assertRelease(stop.spans, undefined, "unreadable", `rule file ${label}`);
    assert.deepEqual(stop.gets, [], `rule file ${label}`);
  }
});

test("a lookup cache that cannot be trusted is ignored, and a cache location that cannot be used never stops the export", { timeout: 20_000 }, async (t) => {
  const langfuse = { prompts: { [PROMPT]: [{ version: 3, prompt: RULE_A }] } };
  // A cache claiming that version 9 has the local rule text. Version 9 does not exist.
  const poisoned = (overrides = {}) =>
    JSON.stringify({
      schema: 1,
      prompts: [{ name: PROMPT, listedAt: Date.now(), versions: [9], hashes: [[9, ruleSha(RULE_A)]], ...overrides }],
    });
  const start = async () => {
    const s = await setup(t, { configFile: promptConfig, langfuse });
    s.writeRule(RULE_A);
    return s;
  };

  // Control: this very cache, well-formed, current and private to the user, is believed.
  const control = await start();
  control.plantCache(poisoned());
  const believed = await control.stop();
  assertRelease(believed.spans, `${PROMPT}@9`, "matched", "control");
  assert.deepEqual(believed.gets, []);

  const outside = path.join(makeTempDir(t), "elsewhere.json");
  const outsideText = poisoned();
  writeFile(outside, outsideText);
  // Each case differs from the control in the one way it names.
  const untrusted = [
    ["another schema", (s) => s.plantCache(poisoned().replace('"schema":1', '"schema":2'))],
    ["a malformed version list", (s) => s.plantCache(poisoned({ versions: [9, "9"] }))],
    // Malformed hash pairs are dropped one by one; the listing is kept and its versions are
    // compared afresh, newest first.
    ["hashes that are not lowercase hex", (s) => s.plantCache(poisoned({ versions: [3, 2], hashes: [[3, ruleSha(RULE_B).toUpperCase()], [2, 7], "x"] })), [3, 2]],
    ["not JSON", (s) => s.plantCache(`${poisoned()}}`)],
    ["over 1 MiB", (s) => s.plantCache(poisoned({ pad: "x".repeat(1048576) }))],
    ["a symlink", (s) => (s.makeLookupDir(), fs.symlinkSync(outside, s.cacheFile))],
    ["a FIFO", (s) => (s.makeLookupDir(), makeFifo(s.cacheFile))],
    // Whoever else can write the file could have written what it says.
    ["writable by its group", (s) => (s.plantCache(poisoned()), fs.chmodSync(s.cacheFile, 0o660))],
    ["writable by everyone", (s) => (s.plantCache(poisoned()), fs.chmodSync(s.cacheFile, 0o666))],
  ];
  for (const [label, prepare, versions = [3]] of untrusted) {
    const s = await start();
    prepare(s);
    const stop = await s.stop();
    assert.deepEqual(stop.result, BASIC_RESULT, `cache ${label}`);
    assertRelease(stop.spans, `${PROMPT}@3`, "matched", `cache ${label}`);
    // It is then replaced by a proper private cache file, not written through.
    assert.equal(fs.lstatSync(s.cacheFile).isFile(), true, `cache ${label}: replaced by a regular file`);
    assert.equal(fs.statSync(s.cacheFile).mode & 0o777, 0o600, `cache ${label}: replaced by a private file`);
    assert.deepEqual(s.readCache().prompts[0].versions, versions, `cache ${label}`);
  }
  assert.equal(fs.readFileSync(outside, "utf8"), outsideText, "a symlinked cache's target is never written through");

  // A listing dated more than 5 minutes ahead of the clock is not believed even as a fallback
  // while Langfuse is down; an old one is (as matched_stale).
  for (const [offsetMs, release, status] of [
    [-120_000, `${PROMPT}@9`, "matched_stale"],
    [10 * 60_000, hashRelease(RULE_A), "unavailable"],
  ]) {
    const s = await start();
    s.plantCache(poisoned({ listedAt: Date.now() + offsetMs }));
    s.server.state.intercept = (url, res) => (sendJson(res, 503, {}), true);
    assertRelease((await s.stop()).spans, release, status, `listing dated ${offsetMs} ms from now, Langfuse down`);
  }

  // A cache directory that is a symlink is neither read nor written, however private its target is.
  const linked = await start();
  const target = path.join(linked.tmp, "link-target");
  const targetFile = path.join(target, path.basename(linked.cacheFile));
  writeFile(targetFile, poisoned());
  fs.chmodSync(target, 0o700);
  fs.chmodSync(targetFile, 0o600);
  fs.mkdirSync(path.dirname(linked.lookupDir), { recursive: true });
  fs.symlinkSync(target, linked.lookupDir);
  let stop = await linked.stop();
  assert.deepEqual(stop.result, BASIC_RESULT);
  assertRelease(stop.spans, `${PROMPT}@3`, "matched", "cache directory is a symlink");
  assert.deepEqual(JSON.parse(fs.readFileSync(targetFile, "utf8")).prompts[0].versions, [9]);
  assert.deepEqual(fs.readdirSync(target), [path.basename(linked.cacheFile)]);

  // Nor is a cache directory that its group or everyone can write to: it is left as it is.
  for (const mode of [0o770, 0o777]) {
    const open = await start();
    open.plantCache(poisoned());
    fs.chmodSync(open.lookupDir, mode);
    stop = await open.stop();
    assert.deepEqual(stop.result, BASIC_RESULT);
    assertRelease(stop.spans, `${PROMPT}@3`, "matched", `cache directory with mode ${mode.toString(8)}`);
    assert.equal(fs.statSync(open.lookupDir).mode & 0o777, mode);
    assert.deepEqual(open.readCache().prompts[0].versions, [9]);
    assert.deepEqual(fs.readdirSync(open.lookupDir), [path.basename(open.cacheFile)]);
  }

  // A cache that cannot be written (its directory's place is taken by a file) costs nothing but the caching.
  const blocked = await start();
  writeFile(blocked.lookupDir, "not a directory");
  for (let i = 0; i < 2; i += 1) {
    stop = await blocked.stop();
    assert.deepEqual(stop.result, BASIC_RESULT);
    assertRelease(stop.spans, `${PROMPT}@3`, "matched", "cache cannot be written");
    assert.deepEqual(stop.gets, [PROMPT_LIST_URL, promptVersionUrl(3)], "every Stop looks up again");
  }
});

test("configured keys never reach a lookup URL, the cache, the exported spans or an error", async (t) => {
  const secretName = `team/${SECRET_KEY}`;
  const s = await setup(t, {
    configFile: ({ ruleFile, skillsDir }) => ({ releasePrompt: { name: secretName, file: ruleFile }, skillDirs: [skillsDir] }),
    langfuse: {
      // Langfuse even knows these names, so only the plugin's own checks keep them out of URLs.
      prompts: { [secretName]: [{ version: 1, prompt: RULE_A }] },
      skills: {
        alpha: { createdAt: "2026-12-01T00:00:00.000Z", versions: { 1: skillFiles({ "SKILL.md": "alpha" }) } },
        [PUBLIC_KEY]: { createdAt: "2026-12-01T00:00:00.000Z", versions: { 1: skillFiles({ "SKILL.md": "keyed" }) } },
      },
    },
  });
  s.writeRule(RULE_A);
  writeFile(path.join(s.skillsDir, "alpha", "SKILL.md"), "alpha");
  writeFile(path.join(s.skillsDir, PUBLIC_KEY, "SKILL.md"), "keyed"); // A valid skill name that is a key.

  const stop = await s.stop();
  assert.deepEqual(stop.result, BASIC_RESULT);
  assert.deepEqual(stop.gets, ["/api/public/skills?page=1&limit=100", "/api/public/skills/alpha?version=1"]);
  for (const url of stop.gets) {
    assertNoKeyForms(decodeURIComponent(url), "a lookup URL");
  }
  assertNoKeyForms(stop.raw, "the exported payload");
  assertNoKeyForms(fs.readFileSync(s.cacheFile, "utf8"), "the cache");
  // The rule text is still identified, under a redacted name, and the keyed skill is not reported.
  assertRelease(stop.spans, `team/[REDACTED]#${ruleSha(RULE_A).slice(0, 12)}`, "unavailable", "keyed prompt name");
  assert.equal(attrValues(stop.spans[1])[SKILLS_ATTRIBUTE], JSON.stringify([{ name: "alpha", version: 1 }]));

  // A fixed release containing a key is redacted like any other exported value.
  const fixed = await setup(t, { configFile: { release: `rel-${PUBLIC_KEY}` } });
  const fixedStop = await fixed.stop();
  assertRelease(fixedStop.spans, "rel-[REDACTED]", undefined, "keyed fixed release");
  assertNoKeyForms(fixedStop.raw, "the exported payload");

  // Key material arriving in a Langfuse response is not stored either.
  const echoing = await setup(t, {
    configFile: ({ skillsDir }) => ({ skillDirs: [skillsDir] }),
    langfuse: { skills: { alpha: { createdAt: `2026-12-01 (${SECRET_KEY})`, versions: { 1: skillFiles({ "SKILL.md": "alpha" }) } } } },
  });
  writeFile(path.join(echoing.skillsDir, "alpha", "SKILL.md"), "alpha");
  const echoed = await echoing.stop();
  assert.deepEqual(echoed.result, BASIC_RESULT);
  assertNoKeyForms(echoed.raw, "the exported payload");
  if (fs.existsSync(echoing.cacheFile)) {
    assertNoKeyForms(fs.readFileSync(echoing.cacheFile, "utf8"), "the cache");
  }
});

test("keys written percent-encoded in either hex case, and the Basic-auth token, are recognized in names, the release and the base URL", async (t) => {
  // The "/" makes the key's percent-encoded form depend on the hex case, and the Basic-auth
  // token of this pair consists of letters and digits only, so it can even name a skill.
  const secretKey = "sk-lf/ctx/secrets";
  const basic = base64(`${PUBLIC_KEY}:${secretKey}`);
  assert.match(basic, /^[A-Za-z0-9]{1,64}$/, "fixture: the Basic-auth token must be usable as a skill name");
  const lowerSecret = secretKey.replaceAll("/", "%2f");
  const encodedBasic = [...basic].map((char) => `%${char.charCodeAt(0).toString(16)}`).join("");
  /** Text with its percent-escapes resolved once, as a server or a log viewer would show it. */
  const unescaped = (text) => text.replace(/%([0-9a-fA-F]{2})/g, (_, hex) => String.fromCharCode(Number.parseInt(hex, 16)));
  const assertClean = (text, where) => {
    for (const form of [secretKey, lowerSecret, basic, encodedBasic]) {
      assert.equal(text.includes(form), false, `${where} contains a key form (${form.slice(0, 6)}...)`);
      assert.equal(unescaped(text).includes(form), false, `${where} contains a percent-encoded key form (${form.slice(0, 6)}...)`);
    }
  };

  for (const [label, keyed] of [
    ["the secret key with lowercase %2f", lowerSecret],
    ["the percent-encoded Basic-auth token", encodedBasic],
    ["the Basic-auth token", basic],
  ]) {
    // As a prompt name Langfuse even knows, next to a skill directory named after the token.
    const name = `team/${keyed}`;
    const s = await setup(t, {
      secretKey,
      configFile: ({ ruleFile, skillsDir }) => ({ releasePrompt: { name, file: ruleFile }, skillDirs: [skillsDir] }),
      langfuse: { prompts: { [name]: [{ version: 1, prompt: RULE_A }] } },
    });
    s.writeRule(RULE_A);
    writeFile(path.join(s.skillsDir, basic, "SKILL.md"), "keyed");
    const stop = await s.stop();
    assert.deepEqual(stop.result, BASIC_RESULT, label);
    assert.deepEqual(stop.gets, [], `${label}: no lookup request is made`);
    assertRelease(stop.spans, `team/[REDACTED]#${ruleSha(RULE_A).slice(0, 12)}`, "unavailable", label);
    assert.equal(stop.raw.includes("skills_available"), false, `${label}: the keyed skill is not reported`);
    assertClean(stop.raw, `${label}: the exported payload`);
    assert.equal(fs.existsSync(s.lookupDir), false, `${label}: nothing is cached`);

    // As a fixed release.
    const fixed = await setup(t, { secretKey, configFile: { release: `rel-${keyed}` } });
    const fixedStop = await fixed.stop();
    assertRelease(fixedStop.spans, "rel-[REDACTED]", undefined, `${label} as a fixed release`);
    assertClean(fixedStop.raw, `${label} as a fixed release: the exported payload`);
  }

  // A base URL whose path holds a key: every lookup URL would contain it, so none is requested.
  const keyedBase = await setup(t, {
    basePath: `/${PUBLIC_KEY}`,
    configFile: promptConfig,
    langfuse: { prompts: { [PROMPT]: [{ version: 1, prompt: RULE_A }] } },
  });
  keyedBase.writeRule(RULE_A);
  const stop = await keyedBase.stop();
  assert.deepEqual(stop.result, BASIC_RESULT);
  assert.deepEqual(stop.gets, []);
  assertRelease(stop.spans, hashRelease(RULE_A), "unavailable", "key in the base URL");
});

test("available skills are discovered in skillDirs order and matched to Langfuse versions by their whole file set", { timeout: 20_000 }, async (t) => {
  const createdAt = "2026-12-01T00:00:00.000Z";
  const s = await setup(t, {
    configFile: ({ tmp, skillsDir }) => ({ skillDirs: [skillsDir, path.join(tmp, "plugins", "*", "skills"), path.join(tmp, "missing")] }),
    langfuse: {
      skillsPageSize: 2,
      skillsMeta: "totalPages",
      skills: {
        // v1 and v2 both have the local SKILL.md (vector S1): the newest match is reported.
        alpha: {
          createdAt,
          versions: {
            1: [{ path: "SKILL.md", sha256Hash: S1_SHA256_BASE64 }],
            2: [{ path: "SKILL.md", sha256Hash: S1_SHA256_BASE64 }],
            3: skillFiles({ "SKILL.md": "a later alpha" }),
          },
        },
        // Same SKILL.md as the local skill, but another helper file: not the same version.
        beta: { createdAt, versions: { 1: skillFiles({ "SKILL.md": "beta", "references/guide.md": "registered guide" }) } },
        delta: { createdAt, versions: { 1: skillFiles({ "SKILL.md": "delta", "scripts/run.sh": "#!/bin/sh\n" }) } },
        dup: { createdAt, versions: { 1: skillFiles({ "SKILL.md": "dup from the first directory" }), 2: skillFiles({ "SKILL.md": "dup from a plugin" }) } },
        zeta: { createdAt, versions: { 1: skillFiles({ "SKILL.md": "zeta" }) } },
        linked: { createdAt, versions: { 1: skillFiles({ "SKILL.md": "linked" }) } },
        // Not a name Langfuse can hold: never looked up, even if a server were to list it.
        under_score: { createdAt, versions: { 1: skillFiles({ "SKILL.md": "not a Langfuse skill name" }) } },
        // Registered names whose local directories must not count as skills.
        gamma: { createdAt, versions: { 1: skillFiles({ "SKILL.md": "gamma" }) } },
        "fifo-skill": { createdAt, versions: { 1: skillFiles({ "SKILL.md": "fifo" }) } },
      },
    },
  });
  const plugins = path.join(s.tmp, "plugins");
  writeFile(path.join(s.skillsDir, "alpha", "SKILL.md"), S1_SKILL);
  writeFile(path.join(s.skillsDir, "beta", "SKILL.md"), "beta");
  writeFile(path.join(s.skillsDir, "beta", "references", "guide.md"), "local guide");
  writeFile(path.join(s.skillsDir, "delta", "SKILL.md"), "delta");
  writeFile(path.join(s.skillsDir, "delta", "scripts", "run.sh"), "#!/bin/sh\n");
  // Files Langfuse would not take as skill text are not part of a version.
  writeFile(path.join(s.skillsDir, "delta", "logo.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  writeFile(path.join(s.skillsDir, "delta", "data", "latin1.md"), Buffer.from([0x63, 0x61, 0x66, 0xe9]));
  writeFile(path.join(s.skillsDir, "delta", "data", "nul.txt"), "a\0b");
  writeFile(path.join(s.skillsDir, "delta", ".git", "notes.md"), "repository data");
  writeFile(path.join(s.skillsDir, "dup", "SKILL.md"), "dup from the first directory");
  writeFile(path.join(s.skillsDir, "under_score", "SKILL.md"), "not a Langfuse skill name");
  // A skill directory may be a symlink; a symlink inside a skill is not one of its files.
  writeFile(path.join(s.tmp, "elsewhere", "linked-src", "SKILL.md"), "linked");
  fs.symlinkSync(path.join(s.tmp, "elsewhere", "linked-src"), path.join(s.skillsDir, "linked"));
  fs.symlinkSync(path.join(s.tmp, "elsewhere", "linked-src", "SKILL.md"), path.join(s.skillsDir, "delta", "linked-notes.md"));
  // Not skills: hidden, an unusual name, no SKILL.md, a SKILL.md that is not a regular file.
  writeFile(path.join(s.skillsDir, ".hidden", "SKILL.md"), "hidden");
  writeFile(path.join(s.skillsDir, "bad name", "SKILL.md"), "bad");
  writeFile(path.join(s.skillsDir, "nofile", "README.md"), "no skill");
  makeFifo(path.join(s.skillsDir, "fifo-skill", "SKILL.md"));
  writeFile(path.join(plugins, "p1", "skills", "dup", "SKILL.md"), "dup from a plugin");
  writeFile(path.join(plugins, "p2", "skills", "zeta", "SKILL.md"), "zeta");
  writeFile(path.join(plugins, ".hid", "skills", "gamma", "SKILL.md"), "gamma");
  writeFile(path.join(plugins, "not-a-dir"), "file");

  const expected = [
    { name: "alpha", version: 2 },
    { name: "beta" },
    { name: "delta", version: 1 },
    { name: "dup", version: 1 },
    { name: "linked", version: 1 },
    { name: "under_score" },
    { name: "zeta", version: 1 },
  ];
  const skillsOf = (stop) => attrValues(stop.spans[1])[SKILLS_ATTRIBUTE];

  const first = await s.stop();
  assert.deepEqual(first.result, BASIC_RESULT);
  assert.equal(skillsOf(first), JSON.stringify(expected));
  const listUrl = (page) => `/api/public/skills?page=${page}&limit=100`;
  const versionUrl = (name, version) => `/api/public/skills/${name}?version=${version}`;
  assert.deepEqual(
    [...first.gets].sort(),
    [
      ...[1, 2, 3, 4, 5].map(listUrl),
      versionUrl("alpha", 3),
      versionUrl("alpha", 2),
      versionUrl("beta", 1),
      versionUrl("delta", 1),
      versionUrl("dup", 2),
      versionUrl("dup", 1),
      versionUrl("linked", 1),
      versionUrl("zeta", 1),
    ].sort(),
    "only names Langfuse can hold and lists are looked up, newest version first",
  );
  const cacheText = fs.readFileSync(s.cacheFile, "utf8");
  assert.equal(cacheText.includes("SKILL.md") || cacheText.includes(S1_SHA256_BASE64), false, "the cache holds no file paths or contents");

  // Within a minute nothing is requested again.
  const second = await s.stop();
  assert.equal(skillsOf(second), JSON.stringify(expected));
  assert.deepEqual(second.gets, []);

  // Version 3 of alpha is deleted and created again with the local content: its changed creation
  // time makes the plugin compare it afresh instead of trusting what it cached for "version 3".
  s.server.state.skills.alpha.versions[3] = [{ path: "SKILL.md", sha256Hash: S1_SHA256_BASE64 }];
  s.server.state.skills.alpha.createdAt = "2026-12-19T00:00:00.000Z";
  s.server.state.skillsMeta = "hasNextPage";
  s.ageCache(120_000);
  const third = await s.stop();
  assert.equal(skillsOf(third), JSON.stringify([{ name: "alpha", version: 3 }, ...expected.slice(1)]));
  assert.deepEqual([...third.gets].sort(), [...[1, 2, 3, 4, 5].map(listUrl), versionUrl("alpha", 3)].sort());
});

test("a skill version without a usable answer leaves the skill without a version, not with an older one, until Langfuse answers properly", async (t) => {
  const createdAt = "2026-12-01T00:00:00.000Z";
  const listUrl = "/api/public/skills?page=1&limit=100";
  const versionUrl = (version) => `/api/public/skills/alpha?version=${version}`;
  const skillsOf = (stop) => attrValues(stop.spans[1])[SKILLS_ATTRIBUTE];
  const files = skillFiles({ "SKILL.md": "alpha" });
  const start = async () => {
    const s = await setup(t, {
      configFile: ({ skillsDir }) => ({ skillDirs: [skillsDir] }),
      langfuse: { skills: { alpha: { createdAt, versions: { 1: files } } } },
    });
    writeFile(path.join(s.skillsDir, "alpha", "SKILL.md"), "alpha");
    return s;
  };

  const isVersion2 = (url) => url.pathname === "/api/public/skills/alpha" && url.searchParams.get("version") === "2";
  const answers = [
    ["500", (res) => sendJson(res, 500, {})],
    ["404 although the version is listed", (res) => sendJson(res, 404, { message: "Skill not found" })],
    ["files that are not a list", (res) => sendJson(res, 200, { name: "alpha", version: 2, files: "SKILL.md" })],
    ["a file without a valid hash", (res) => sendJson(res, 200, { name: "alpha", version: 2, files: [{ path: "SKILL.md", sha256Hash: "not-a-hash" }] })],
  ];
  for (const [label, answer] of answers) {
    const s = await start();
    assert.equal(skillsOf(await s.stop()), JSON.stringify([{ name: "alpha", version: 1 }]), `${label}: version 1 remembered`);

    // Version 2 is registered with the same files, but Langfuse does not give it out properly.
    s.server.state.skills.alpha.versions[2] = files;
    s.server.state.skills.alpha.createdAt = "2026-12-19T00:00:00.000Z";
    s.ageCache(120_000);
    s.server.state.intercept = (url, res) => isVersion2(url) && (answer(res), true);
    let stop = await s.stop();
    assert.deepEqual(stop.result, BASIC_RESULT, label);
    assert.equal(skillsOf(stop), JSON.stringify([{ name: "alpha" }]), `${label}: the remembered version 1 is not reported in its place`);
    assert.deepEqual(stop.gets, [listUrl, versionUrl(2)], label);
    assert.deepEqual(
      s.readCache().skills.items[0].versions.map(([version]) => version),
      [1],
      `${label}: nothing is remembered for version 2`,
    );

    // Once Langfuse answers properly, version 2 is compared after all.
    s.server.state.intercept = null;
    stop = await s.stop();
    assert.equal(skillsOf(stop), JSON.stringify([{ name: "alpha", version: 2 }]), `${label}: recovered`);
    assert.deepEqual(stop.gets, [versionUrl(2)], label);
  }

  // A skill listing is believed only when its pagination makes sense, even when it already
  // holds every skill that is looked for.
  for (const [label, meta] of [
    ["contradictory pagination", { page: 1, totalPages: 1, hasNextPage: true }],
    ["another page than asked for", { page: 2, totalPages: 2, hasNextPage: false }],
  ]) {
    const s = await start();
    s.server.state.intercept = (url, res) =>
      url.pathname === "/api/public/skills" &&
      (sendJson(res, 200, { data: [{ name: "alpha", latestVersion: 1, latestVersionCreatedAt: createdAt }], meta }), true);
    const stop = await s.stop();
    assert.deepEqual(stop.result, BASIC_RESULT, label);
    assert.equal(skillsOf(stop), JSON.stringify([{ name: "alpha" }]), `skill listing with ${label}`);
    assert.deepEqual(stop.gets, [listUrl], label);
    assert.equal(fs.existsSync(s.lookupDir), false, `skill listing with ${label}: not cached`);
  }
});

test("only a server-wide skill version failure prevents a sibling from fetching its version", async (t) => {
  for (const [label, alphaResponse, expected] of [
    ["404", () => new Response(null, { status: 404 }), [["beta", 1]]],
    ["malformed JSON", () => new Response("{"), [["beta", 1]]],
    ["503", () => new Response(null, { status: 503 }), []],
  ]) {
    await t.test(label, async (t) => {
      const { promise: alphaRequested, resolve: markAlphaRequested } = Promise.withResolvers();
      t.mock.method(globalThis, "fetch", async (url) => {
        switch (new URL(url).pathname) {
          case "/api/public/skills":
            return new Response(JSON.stringify({
              data: ["alpha", "beta"].map((name) => ({ name, latestVersion: 1, latestVersionCreatedAt: "2026-12-01T00:00:00.000Z" })),
              meta: { page: 1, totalPages: 1 },
            }));
          case "/api/public/skills/alpha":
            markAlphaRequested();
            return alphaResponse();
          case "/api/public/skills/beta":
            return new Response(JSON.stringify({ name: "beta", version: 1, files: skillFiles({ "SKILL.md": "beta" }) }));
          default:
            throw new Error("Unexpected lookup URL");
        }
      });
      const deadline = createDeadline(5000);
      t.after(() => deadline.dispose());
      const matched = await resolveSkillVersions({
        config: { baseUrl: "http://langfuse.invalid", publicKey: PUBLIC_KEY, secretKey: SECRET_KEY },
        skills: [
          { name: "alpha", fileSetKey: async () => sha256Hex(`SKILL.md\n${fileSha("alpha")}\n`) },
          { name: "beta", fileSetKey: async () => {
            await deadline.race(alphaRequested);
            // Let the in-memory alpha response settle before beta makes its first request.
            await new Promise(setImmediate);
            return sha256Hex(`SKILL.md\n${fileSha("beta")}\n`);
          } },
        ],
        cache: emptyLookupCache(),
        deadline,
        network: true,
      });
      assert.deepEqual([...matched], expected);
    });
  }
});

test("at most 64 directories are expanded and 100 skills reported, in skillDirs order", async (t) => {
  const s = await setup(t, {
    configFile: ({ tmp, skillsDir }) => ({ skillDirs: [skillsDir, path.join(tmp, "plugins", "*", "skills")] }),
  });
  const pad = (i) => String(i).padStart(3, "0");
  const range = (prefix, length) => Array.from({ length }, (_, i) => `${prefix}${pad(i)}`);
  const addSkills = (from, to) => {
    for (let i = from; i < to; i += 1) {
      writeFile(path.join(s.skillsDir, `s${pad(i)}`, "SKILL.md"), "s");
    }
  };
  const reported = (stop) => JSON.parse(attrValues(stop.spans[1])[SKILLS_ATTRIBUTE]).map((item) => item.name);
  for (let i = 0; i < 70; i += 1) {
    writeFile(path.join(s.tmp, "plugins", `p${pad(i)}`, "skills", `w${pad(i)}`, "SKILL.md"), "w");
  }

  // 1 plain directory + the first 63 of 70 wildcard matches = 64 directories.
  addSkills(0, 30);
  let stop = await s.stop();
  assert.deepEqual(stop.result, BASIC_RESULT);
  assert.deepEqual(reported(stop), [...range("s", 30), ...range("w", 63)]);
  assert.deepEqual(stop.gets, ["/api/public/skills?page=1&limit=100"]);

  // 50 + 63 skills: the first 100 in skillDirs order are reported, so Langfuse never drops the list.
  addSkills(30, 50);
  stop = await s.stop();
  assert.deepEqual(reported(stop), [...range("s", 50), ...range("w", 50)]);
});

test("release goes on every span, releaseStatus on header spans, and the skill list on generations and reads inside an available skill", async (t) => {
  const s = await setup(t, {
    configFile: ({ ruleFile, skillsDir }) => ({ releasePrompt: { name: PROMPT, file: ruleFile }, skillDirs: [skillsDir] }),
    langfuse: { prompts: { [PROMPT]: [{ version: 1, prompt: RULE_A }] } },
  });
  s.writeRule(RULE_A);
  writeFile(path.join(s.skillsDir, "alpha", "SKILL.md"), "alpha");
  writeFile(path.join(s.skillsDir, "beta", "SKILL.md"), "beta");
  const skillsJson = JSON.stringify([{ name: "alpha" }, { name: "beta" }]);

  const reads = [
    ["/home/u/.gemini/config/skills/alpha/SKILL.md", "DONE", true],
    ["C:\\cfg\\skills\\beta\\refs\\a.md", "DONE", true],
    ["/x/skills/unknown/SKILL.md", "DONE", false],
    ["/x/skills/../skills/alpha/SKILL.md", "DONE", false],
    ["/x/alpha/SKILL.md", "DONE", false],
    ["/x/skills/alpha/skills/beta/x.md", "DONE", false],
    ["/x/skills/alpha", "DONE", false],
    ["/x/skills/alpha/", "DONE", false], // The directory itself, not a file in it.
    ["/x/skills/alpha/missing.md", "ERROR", false],
  ];
  // Steps: the reads' results from 2 on, then run_command, invoke_subagent and the final answer.
  const after = 2 + reads.length;
  const stop = await s.stop({
    entries: [
      userInput(0, 0, "Use the skills"),
      plannerResponse(1, 1, {
        tool_calls: [
          ...reads.map(([Path]) => toolCall("read_file", { Path })),
          toolCall("run_command", { CommandLine: "cat /x/skills/alpha/SKILL.md" }),
          toolCall("invoke_subagent", { Prompt: "Help", Role: "Helper", TypeName: "self" }),
        ],
      }),
      ...reads.map(([, status], i) => toolResult(2 + i, 2 + i, "body", { status })),
      toolResult(after, after, "alpha"),
      toolResult(after + 1, after + 1, invokeResultBody("child-skills")),
      plannerResponse(after + 2, after + 3, { content: "Done." }),
    ],
    children: {
      "child-skills": (parentId) => [
        systemMessage(0, after + 2, parentId, "Help"),
        plannerResponse(1, after + 2, { tool_calls: [toolCall("read_file", { Path: "/p/skills/beta/SKILL.md" })] }),
        toolResult(2, after + 2, "beta"),
        plannerResponse(3, after + 2, { content: "Helped." }),
      ],
    },
  });
  assert.equal(stop.result.synced, true, stop.result.error);

  const [turn, ...rest] = stop.spans;
  const subagent = rest.find((span) => span.name === "antigravity.subagent");
  const generations = rest.filter((span) => typeOf(span) === "generation");
  const tools = rest.filter((span) => typeOf(span) === "tool");
  assert.deepEqual([generations.length, tools.length], [4, reads.length + 3]);

  for (const span of stop.spans) {
    assert.equal(releaseOf(span), `${PROMPT}@1`);
  }
  assert.equal(attrValues(turn)["langfuse.observation.metadata.releaseStatus"], "matched");
  assert.equal(attrValues(turn)["langfuse.trace.metadata.releaseStatus"], "matched");
  assert.equal(attrValues(subagent)["langfuse.observation.metadata.releaseStatus"], "matched");
  assert.equal(Object.hasOwn(attrValues(subagent), "langfuse.trace.metadata.releaseStatus"), false);
  for (const span of [...generations, ...tools]) {
    assert.deepEqual(
      Object.keys(attrValues(span)).filter((key) => key.endsWith("releaseStatus")),
      [],
    );
  }

  for (const span of [turn, subagent]) {
    assert.equal(Object.hasOwn(attrValues(span), SKILLS_ATTRIBUTE), false);
  }
  for (const span of generations) {
    assert.equal(attrValues(span)[SKILLS_ATTRIBUTE], skillsJson);
  }
  // Tool spans in step order: the root reads, run_command, invoke_subagent, the child's read.
  reads.forEach(([Path, , expected], i) => {
    const attrs = attrValues(tools[i]);
    assert.equal(attrs[SKILLS_ATTRIBUTE], expected ? skillsJson : undefined, `read of ${Path}`);
    assert.equal(attrs["langfuse.observation.input"], JSON.stringify({ Path }), "tool arguments are exported unchanged");
  });
  assert.equal(Object.hasOwn(attrValues(tools[reads.length]), SKILLS_ATTRIBUTE), false, "run_command");
  assert.equal(Object.hasOwn(attrValues(tools[reads.length + 1]), SKILLS_ATTRIBUTE), false, "invoke_subagent");
  assert.equal(attrValues(tools[reads.length + 2])[SKILLS_ATTRIBUTE], skillsJson, "the subagent's read of an available skill");
});

test("captureIo:false still sends the release but neither looks for nor reports skills", async (t) => {
  const s = await setup(t, {
    configFile: ({ ruleFile, skillsDir }) => ({ releasePrompt: { name: PROMPT, file: ruleFile }, skillDirs: [skillsDir], captureIo: false }),
    langfuse: {
      prompts: { [PROMPT]: [{ version: 1, prompt: RULE_A }] },
      skills: { alpha: { createdAt: "2026-12-01T00:00:00.000Z", versions: { 1: skillFiles({ "SKILL.md": "alpha" }) } } },
    },
  });
  s.writeRule(RULE_A);
  writeFile(path.join(s.skillsDir, "alpha", "SKILL.md"), "alpha");

  const stop = await s.stop({
    entries: [
      userInput(0, 0, "Hi"),
      plannerResponse(1, 1, { tool_calls: [toolCall("read_file", { Path: "/x/skills/alpha/SKILL.md" })] }),
      toolResult(2, 2, "alpha"),
      plannerResponse(3, 3, { content: "Done." }),
    ],
  });
  assert.deepEqual(stop.result, BASIC_RESULT);
  assertRelease(stop.spans, `${PROMPT}@1`, "matched", "captureIo off");
  assert.deepEqual(stop.gets, [PROMPT_LIST_URL, promptVersionUrl(1)]);
  assert.equal(stop.raw.includes("alpha"), false, "no skill name is sent");
  assert.equal(stop.raw.includes("skills_available"), false);
});

test("when an oversized span is cut down to its last step, the skill list is removed rather than sent as broken JSON", async (t) => {
  const s = await setup(t, { configFile: ({ skillsDir }) => ({ release: "my-app@1", skillDirs: [skillsDir] }) });
  writeFile(path.join(s.skillsDir, "alpha", "SKILL.md"), "alpha");
  // The first generation is sent together with its turn span, whose two copies of this 600 KB
  // path stay above 1 MiB until every value is cut to 256 bytes (the last shrinking step).
  const workspacePaths = [`/${"w".repeat(600_000)}`];

  const stop = await s.stop({ payload: { workspacePaths } });
  assert.deepEqual(stop.result, BASIC_RESULT);
  const [turn, firstGeneration, , laterGeneration] = stop.spans;
  assert.ok(Buffer.byteLength(attrValues(turn)["langfuse.observation.metadata.workspacePaths"], "utf8") <= 256, "the last shrinking step was reached");
  assert.equal(Object.hasOwn(attrValues(firstGeneration), SKILLS_ATTRIBUTE), false);
  assert.equal(releaseOf(firstGeneration), "my-app@1");
  // Spans that fit are untouched.
  assert.equal(attrValues(laterGeneration)[SKILLS_ATTRIBUTE], JSON.stringify([{ name: "alpha" }]));
});
