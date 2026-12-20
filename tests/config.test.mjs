import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { resolveLangfuseConfig } from "../src/config.mjs";
import { isolatedEnv, makeTempDir, writeJson } from "./helpers.mjs";

const KEYS = { LANGFUSE_PUBLIC_KEY: "pk-lf-env", LANGFUSE_SECRET_KEY: "sk-lf-env-secret" };

function defaultConfigPath(env) {
  return path.join(env.XDG_CONFIG_HOME, "antigravity-langfuse", "config.json");
}

test("env vars alone configure the exporter, with generic defaults for everything else", (t) => {
  const tmp = makeTempDir(t);

  assert.deepEqual(resolveLangfuseConfig(isolatedEnv(tmp, KEYS)), {
    config: {
      baseUrl: "https://cloud.langfuse.com",
      publicKey: "pk-lf-env",
      secretKey: "sk-lf-env-secret",
      traceName: "antigravity.turn",
      turnSpanName: "antigravity.turn",
      generationName: "antigravity.generation",
      agentName: "antigravity",
      captureIo: true,
      timeoutMs: 3000,
    },
  });

  const overridden = resolveLangfuseConfig(
    isolatedEnv(tmp, {
      ...KEYS,
      LANGFUSE_HOST: "https://host-fallback.example.com",
      AGY_LANGFUSE_TRACE_NAME: "t.name",
      AGY_LANGFUSE_TURN_SPAN_NAME: "turn.name",
      AGY_LANGFUSE_GENERATION_NAME: "gen.name",
      AGY_LANGFUSE_AGENT_NAME: "agent-x",
      AGY_LANGFUSE_CAPTURE_IO: "false",
      AGY_LANGFUSE_TIMEOUT_MS: "1500",
    }),
  ).config;
  assert.equal(overridden.baseUrl, "https://host-fallback.example.com");
  assert.equal(overridden.traceName, "t.name");
  assert.equal(overridden.turnSpanName, "turn.name");
  assert.equal(overridden.generationName, "gen.name");
  assert.equal(overridden.agentName, "agent-x");
  assert.equal(overridden.captureIo, false);
  assert.equal(overridden.timeoutMs, 1500);

  // LANGFUSE_BASE_URL wins over the LANGFUSE_HOST fallback.
  const both = resolveLangfuseConfig(
    isolatedEnv(tmp, { ...KEYS, LANGFUSE_HOST: "https://host.example.com", LANGFUSE_BASE_URL: "https://base.example.com/" }),
  );
  assert.equal(both.config.baseUrl, "https://base.example.com");
});

test("sources merge with precedence env > config file > credentialFile", (t) => {
  const tmp = makeTempDir(t);
  const credentialPath = path.join(tmp, "creds", "lf.json");
  writeJson(credentialPath, {
    baseUrl: "https://cred.example.com",
    publicKey: "pk-from-cred",
    secretKey: "sk-from-cred",
  });
  const env = isolatedEnv(tmp);
  writeJson(defaultConfigPath(env), {
    credentialFile: credentialPath,
    traceName: "cfg.trace",
    captureIo: false,
    timeoutMs: 2500,
  });

  // credentialFile alone supplies baseUrl and both keys.
  let config = resolveLangfuseConfig(env).config;
  assert.equal(config.baseUrl, "https://cred.example.com");
  assert.equal(config.publicKey, "pk-from-cred");
  assert.equal(config.secretKey, "sk-from-cred");
  assert.equal(config.traceName, "cfg.trace");
  assert.equal(config.captureIo, false);
  assert.equal(config.timeoutMs, 2500);

  // The config file overrides the credentialFile field by field.
  writeJson(defaultConfigPath(env), {
    credentialFile: credentialPath,
    baseUrl: "https://cfg.example.com",
    publicKey: "pk-from-cfg",
    traceName: "cfg.trace",
    captureIo: false,
    timeoutMs: 2500,
  });
  config = resolveLangfuseConfig(env).config;
  assert.equal(config.baseUrl, "https://cfg.example.com");
  assert.equal(config.publicKey, "pk-from-cfg");
  assert.equal(config.secretKey, "sk-from-cred");

  // Env vars override both files.
  config = resolveLangfuseConfig({
    ...env,
    LANGFUSE_BASE_URL: "https://env.example.com",
    LANGFUSE_SECRET_KEY: "sk-from-env",
    AGY_LANGFUSE_TRACE_NAME: "env.trace",
    AGY_LANGFUSE_CAPTURE_IO: "1",
    AGY_LANGFUSE_TIMEOUT_MS: "900",
  }).config;
  assert.equal(config.baseUrl, "https://env.example.com");
  assert.equal(config.publicKey, "pk-from-cfg");
  assert.equal(config.secretKey, "sk-from-env");
  assert.equal(config.traceName, "env.trace");
  assert.equal(config.captureIo, true);
  assert.equal(config.timeoutMs, 900);

  // LANGFUSE_CREDENTIAL_FILE replaces the config file's credentialFile.
  const otherCredentialPath = path.join(tmp, "creds", "other.json");
  writeJson(otherCredentialPath, { publicKey: "pk-other", secretKey: "sk-other" });
  config = resolveLangfuseConfig({ ...env, LANGFUSE_CREDENTIAL_FILE: otherCredentialPath }).config;
  assert.equal(config.secretKey, "sk-other");
  assert.equal(config.publicKey, "pk-from-cfg", "config file still beats the credential file");
});

test("config and credential paths expand a leading ~ and relative credentialFile paths resolve from the config file", (t) => {
  const tmp = makeTempDir(t);
  const env = isolatedEnv(tmp);
  writeJson(path.join(env.HOME, "secrets", "lf.json"), { publicKey: "pk-home", secretKey: "sk-home" });
  writeJson(path.join(env.HOME, "agy", "config.json"), { credentialFile: "~/secrets/lf.json" });

  let config = resolveLangfuseConfig({ ...env, AGY_LANGFUSE_CONFIG: "~/agy/config.json" }).config;
  assert.equal(config.publicKey, "pk-home");

  config = resolveLangfuseConfig({ ...env, LANGFUSE_CREDENTIAL_FILE: "~/secrets/lf.json" }).config;
  assert.equal(config.secretKey, "sk-home");

  writeJson(path.join(env.HOME, "agy", "relative.json"), { credentialFile: "../secrets/lf.json" });
  config = resolveLangfuseConfig({ ...env, AGY_LANGFUSE_CONFIG: "~/agy/relative.json" }).config;
  assert.equal(config.publicKey, "pk-home");
});

test("enabled:false and AGY_LANGFUSE_ENABLED disable export before any credential is needed", (t) => {
  const tmp = makeTempDir(t);
  const env = isolatedEnv(tmp, KEYS);

  // Config file disables even with valid env credentials and a missing credential file.
  writeJson(defaultConfigPath(env), { enabled: false, credentialFile: path.join(tmp, "missing.json") });
  assert.deepEqual(resolveLangfuseConfig(env), { skipped: "disabled" });

  // Env re-enables over the config file.
  writeJson(defaultConfigPath(env), { enabled: false });
  assert.equal(resolveLangfuseConfig({ ...env, AGY_LANGFUSE_ENABLED: "true" }).config.publicKey, "pk-lf-env");

  // Env kill switch wins without even parsing a broken config file.
  fs.writeFileSync(defaultConfigPath(env), "{ broken");
  for (const value of ["0", "false", "FALSE"]) {
    assert.deepEqual(resolveLangfuseConfig({ ...env, AGY_LANGFUSE_ENABLED: value }), { skipped: "disabled" });
  }
});

test("missing credentials skip quietly, even when other settings are invalid", (t) => {
  const tmp = makeTempDir(t);
  const env = isolatedEnv(tmp);

  assert.deepEqual(resolveLangfuseConfig(env), { skipped: "no_credentials" });
  assert.deepEqual(resolveLangfuseConfig({ ...env, LANGFUSE_PUBLIC_KEY: "pk-only" }), { skipped: "no_credentials" });
  assert.deepEqual(resolveLangfuseConfig({ ...env, LANGFUSE_SECRET_KEY: "  " }), { skipped: "no_credentials" });
  assert.deepEqual(
    resolveLangfuseConfig({ ...env, LANGFUSE_SECRET_KEY: "sk-only", LANGFUSE_BASE_URL: "http://example.com" }),
    { skipped: "no_credentials" },
  );

  // The environment is only resolved once credentials are found.
  writeJson(defaultConfigPath(env), { environment: 123 });
  assert.deepEqual(resolveLangfuseConfig(env), { skipped: "no_credentials" });
  assert.deepEqual(resolveLangfuseConfig({ ...env, AGY_LANGFUSE_ENVIRONMENT: "Bad" }), { skipped: "no_credentials" });
});

test("unreadable or malformed explicit sources fail with fixed messages that never echo file contents", (t) => {
  const tmp = makeTempDir(t);
  const env = isolatedEnv(tmp, KEYS);
  const leaked = "sk-must-not-leak";

  const cases = [
    ["explicit config file missing", { AGY_LANGFUSE_CONFIG: path.join(tmp, "nope.json") }, null, /config file/],
    ["default config file malformed", {}, `{ "secretKey": "${leaked}", `, /Invalid JSON in Langfuse config file/],
    [
      "default config file malformed, even with a valid AGY_LANGFUSE_ENVIRONMENT",
      { AGY_LANGFUSE_ENVIRONMENT: "prod" },
      `{ "secretKey": "${leaked}", `,
      /Invalid JSON in Langfuse config file/,
    ],
    ["config file not an object", {}, JSON.stringify([leaked]), /expected a JSON object/],
    ["config field wrong type", {}, JSON.stringify({ captureIo: "no", secretKey: leaked }), /captureIo/],
    ["timeoutMs not positive", {}, JSON.stringify({ timeoutMs: 0 }), /timeoutMs/],
    ["credentialFile missing", { LANGFUSE_CREDENTIAL_FILE: path.join(tmp, "missing-cred.json") }, null, /credential file/],
    ["env boolean invalid", { AGY_LANGFUSE_CAPTURE_IO: "maybe" }, null, /AGY_LANGFUSE_CAPTURE_IO/],
    ["env timeout invalid", { AGY_LANGFUSE_TIMEOUT_MS: "3s" }, null, /AGY_LANGFUSE_TIMEOUT_MS/],
  ];
  for (const [label, extraEnv, configText, expected] of cases) {
    fs.rmSync(defaultConfigPath(env), { force: true });
    if (configText !== null) {
      fs.mkdirSync(path.dirname(defaultConfigPath(env)), { recursive: true });
      fs.writeFileSync(defaultConfigPath(env), configText);
    }
    assert.throws(
      () => resolveLangfuseConfig({ ...env, ...extraEnv }),
      (err) => {
        assert.match(err.message, expected, label);
        assert.equal(err.message.includes(leaked), false, `${label}: file contents echoed`);
        assert.equal(err.message.includes("sk-lf-env-secret"), false, `${label}: env secret echoed`);
        return true;
      },
      label,
    );
  }

  // Oversized timeouts are clamped below the 10 s hook timeout so the hook can still print {} and exit.
  fs.rmSync(defaultConfigPath(env), { force: true });
  assert.equal(resolveLangfuseConfig({ ...env, AGY_LANGFUSE_TIMEOUT_MS: "999999" }).config.timeoutMs, 8000);
  writeJson(defaultConfigPath(env), { timeoutMs: 10000 });
  assert.equal(resolveLangfuseConfig(env).config.timeoutMs, 8000);
  assert.equal(resolveLangfuseConfig({ ...env, AGY_LANGFUSE_TIMEOUT_MS: "8000" }).config.timeoutMs, 8000);
});

test("baseUrl allows https and loopback http by default and rejects other plain http unless allowInsecureHttp", (t) => {
  const tmp = makeTempDir(t);
  const env = isolatedEnv(tmp, KEYS);
  const resolveUrl = (baseUrl, extra = {}) => resolveLangfuseConfig({ ...env, LANGFUSE_BASE_URL: baseUrl, ...extra }).config.baseUrl;

  assert.equal(resolveUrl("https://cloud.langfuse.com"), "https://cloud.langfuse.com");
  assert.equal(resolveUrl("https://langfuse.example.com/sub/path/"), "https://langfuse.example.com/sub/path");
  assert.equal(resolveUrl("http://127.0.0.1:3000"), "http://127.0.0.1:3000");
  assert.equal(resolveUrl("http://localhost:3000/"), "http://localhost:3000");
  assert.equal(resolveUrl("http://[::1]:3000"), "http://[::1]:3000");

  assert.throws(() => resolveUrl("http://example.com"), /example\.com/);
  assert.throws(() => resolveUrl("http://127.0.0.2:3000"), /127\.0\.0\.2/);
  assert.equal(resolveUrl("http://example.com", { AGY_LANGFUSE_ALLOW_INSECURE_HTTP: "1" }), "http://example.com");
  writeJson(defaultConfigPath(env), { allowInsecureHttp: true });
  assert.equal(resolveUrl("http://example.com"), "http://example.com");
  assert.throws(() => resolveUrl("http://example.com", { AGY_LANGFUSE_ALLOW_INSECURE_HTTP: "0" }), /example\.com/);
  fs.rmSync(defaultConfigPath(env));

  for (const bad of ["ftp://langfuse.example.com", "not a url", "https://user:pass@langfuse.example.com"]) {
    assert.throws(
      () => resolveUrl(bad),
      (err) => {
        assert.match(err.message, /Invalid Langfuse baseUrl/);
        assert.equal(err.message.includes("pass"), false, "embedded password echoed");
        return true;
      },
      bad,
    );
  }
});

test("release, releasePrompt, skillDirs and environment are absent unless configured; paths resolve from the config file and env vars win", (t) => {
  const tmp = makeTempDir(t);
  const env = isolatedEnv(tmp, KEYS);
  const configDir = path.dirname(defaultConfigPath(env));

  // LANGFUSE_RELEASE, LANGFUSE_ENVIRONMENT and LANGFUSE_TRACING_ENVIRONMENT belong to other
  // Langfuse tools and are never read.
  const otherTools = { LANGFUSE_RELEASE: "other-tool@7", LANGFUSE_ENVIRONMENT: "other-env", LANGFUSE_TRACING_ENVIRONMENT: "other-env" };
  const plain = resolveLangfuseConfig({ ...env, ...otherTools }).config;
  for (const key of ["release", "releasePrompt", "skillDirs", "environment"]) {
    assert.equal(Object.hasOwn(plain, key), false, `${key} must be absent by default`);
  }
  // A null environment means "not set", and the credential file never supplies one.
  const credentialPath = path.join(tmp, "creds", "lf.json");
  writeJson(credentialPath, { publicKey: "pk-cred", secretKey: "sk-cred", environment: "cred-env" });
  writeJson(defaultConfigPath(env), { credentialFile: credentialPath, environment: null });
  assert.equal(Object.hasOwn(resolveLangfuseConfig({ ...env, ...otherTools }).config, "environment"), false);

  writeJson(defaultConfigPath(env), { release: "  my-app@1.2.3  " });
  assert.equal(resolveLangfuseConfig(env).config.release, "my-app@1.2.3");

  writeJson(defaultConfigPath(env), {
    releasePrompt: { name: "team/AGENTS", file: "rules/AGENTS.md" },
    skillDirs: ["skills", "~/plugins/*/skills", "/abs/skills"],
  });
  let config = resolveLangfuseConfig(env).config;
  assert.equal(Object.hasOwn(config, "release"), false);
  assert.deepEqual(config.releasePrompt, { name: "team/AGENTS", file: path.join(configDir, "rules", "AGENTS.md") });
  assert.deepEqual(config.skillDirs, [path.join(configDir, "skills"), path.join(env.HOME, "plugins", "*", "skills"), "/abs/skills"]);

  writeJson(defaultConfigPath(env), { releasePrompt: { name: "team/AGENTS", file: "~/rules/AGENTS.md" } });
  assert.equal(resolveLangfuseConfig(env).config.releasePrompt.file, path.join(env.HOME, "rules", "AGENTS.md"));

  // AGY_LANGFUSE_RELEASE replaces both `release` and `releasePrompt` of the config file.
  config = resolveLangfuseConfig({ ...env, AGY_LANGFUSE_RELEASE: " env-release " }).config;
  assert.equal(config.release, "env-release");
  assert.equal(Object.hasOwn(config, "releasePrompt"), false);
  writeJson(defaultConfigPath(env), { release: "file-release", skillDirs: ["skills"] });
  assert.equal(resolveLangfuseConfig({ ...env, AGY_LANGFUSE_RELEASE: "env-release" }).config.release, "env-release");

  // AGY_LANGFUSE_SKILL_DIRS replaces the config file's list. Empty segments are ignored, so a
  // stray delimiter never stands for the working directory.
  const d = path.delimiter;
  config = resolveLangfuseConfig({ ...env, AGY_LANGFUSE_SKILL_DIRS: `${d}~/a${d}${d} /abs/b ${d}` }).config;
  assert.deepEqual(config.skillDirs, [path.join(env.HOME, "a"), "/abs/b"]);
  assert.deepEqual(resolveLangfuseConfig({ ...env, AGY_LANGFUSE_SKILL_DIRS: "rel/dir" }).config.skillDirs, [path.resolve("rel/dir")]);

  // environment is trimmed. A valid AGY_LANGFUSE_ENVIRONMENT wins and makes the config file's
  // value irrelevant, even an invalid one; a blank one counts as unset.
  writeJson(defaultConfigPath(env), { environment: "  staging_2  " });
  assert.equal(resolveLangfuseConfig(env).config.environment, "staging_2");
  assert.equal(resolveLangfuseConfig({ ...env, AGY_LANGFUSE_ENVIRONMENT: " prod-1 " }).config.environment, "prod-1");
  assert.equal(resolveLangfuseConfig({ ...env, AGY_LANGFUSE_ENVIRONMENT: "   " }).config.environment, "staging_2");
  for (const invalid of [123, "Bad"]) {
    writeJson(defaultConfigPath(env), { environment: invalid });
    assert.equal(resolveLangfuseConfig({ ...env, AGY_LANGFUSE_ENVIRONMENT: "prod" }).config.environment, "prod", String(invalid));
  }
});

test("invalid release, environment and skill settings are rejected with messages that never echo the value", (t) => {
  const tmp = makeTempDir(t);
  const env = isolatedEnv(tmp, KEYS);
  const leaked = "sk-must-not-leak";
  const prompt = (fields) => ({ releasePrompt: { name: "team/AGENTS", file: "AGENTS.md", ...fields } });

  const cases = [
    ["release not a string", { release: 7 }, {}, /"release"/],
    ["release over 200 bytes", { release: `${leaked}${"é".repeat(100)}` }, {}, /"release"/],
    ["release with a control character", { release: `${leaked}\u0007x` }, {}, /"release"/],
    ["release with |", { release: `${leaked}|x` }, {}, /"release"/],
    ["release starting with /", { release: `/${leaked}` }, {}, /"release"/],
    ["release ending with /", { release: `${leaked}/` }, {}, /"release"/],
    ["release with //", { release: `${leaked}//x` }, {}, /"release"/],
    ["release with a lone surrogate", { release: `${leaked}\ud800x` }, {}, /"release"/],
    // A blank release is a mistake, not "no release": it must not quietly give way to releasePrompt.
    ["release blank", { release: "   " }, {}, /"release"/],
    ["release blank next to releasePrompt", { release: "", ...prompt() }, {}, /"release"/],
    ["release and releasePrompt together", { release: leaked, ...prompt() }, {}, /either "release" or "releasePrompt"/],
    ["releasePrompt not an object", { releasePrompt: leaked }, {}, /"releasePrompt"/],
    ["releasePrompt with an unknown key", prompt({ [leaked]: 1 }), {}, /"releasePrompt"/],
    ["releasePrompt without name", { releasePrompt: { file: "AGENTS.md" } }, {}, /"releasePrompt\.name"/],
    ["releasePrompt with an invalid name", prompt({ name: `${leaked}//x` }), {}, /"releasePrompt\.name"/],
    ["releasePrompt without file", { releasePrompt: { name: "team/AGENTS" } }, {}, /"releasePrompt\.file"/],
    ["releasePrompt with NUL in the name", prompt({ name: `${leaked}\u0000x` }), {}, /"releasePrompt\.name"/],
    ["releasePrompt with a blank file", prompt({ file: "  " }), {}, /"releasePrompt\.file"/],
    ["releasePrompt with NUL in the file", prompt({ file: `${leaked}\u0000.md` }), {}, /"releasePrompt\.file"/],
    ["releasePrompt with a lone surrogate in the file", prompt({ file: `${leaked}\udc00.md` }), {}, /"releasePrompt\.file"/],
    ["skillDirs not an array", { skillDirs: leaked }, {}, /"skillDirs"/],
    ["skillDirs empty", { skillDirs: [] }, {}, /"skillDirs"/],
    ["skillDirs with a blank element", { skillDirs: [leaked, "  "] }, {}, /"skillDirs"/],
    ["skillDirs with an empty element", { skillDirs: [""] }, {}, /"skillDirs"/],
    ["skillDirs with a non-string element", { skillDirs: [leaked, 1] }, {}, /"skillDirs"/],
    ["skillDirs with 33 elements", { skillDirs: Array.from({ length: 33 }, (_, i) => `d${i}`) }, {}, /"skillDirs"/],
    ["config file checked even when the env overrides it", { release: `${leaked}|x` }, { AGY_LANGFUSE_RELEASE: "ok" }, /"release"/],
    ["env release invalid", {}, { AGY_LANGFUSE_RELEASE: `${leaked}|x` }, /AGY_LANGFUSE_RELEASE/],
    ["environment a number", { environment: 123 }, {}, /"environment"/],
    ["environment a boolean", { environment: true }, {}, /"environment"/],
    ["environment an object", { environment: { [leaked]: 1 } }, {}, /"environment"/],
    // A blank environment is a mistake, not "no environment".
    ["environment empty", { environment: "" }, {}, /"environment"/],
    ["environment blank", { environment: "   " }, {}, /"environment"/],
    // Langfuse may silently rewrite these or store them as "default", so they are errors instead.
    ["environment with uppercase", { environment: `${leaked}X` }, {}, /"environment"/],
    ["environment over 40 characters", { environment: `${leaked}${"a".repeat(41 - leaked.length)}` }, {}, /"environment"/],
    ["environment starting with langfuse", { environment: `langfuse-${leaked}` }, {}, /"environment"/],
    ["environment with a forbidden character", { environment: `${leaked}.x` }, {}, /"environment"/],
    // An invalid env value never falls back to the config file.
    ["env environment invalid next to a valid file value", { environment: "staging" }, { AGY_LANGFUSE_ENVIRONMENT: `${leaked}X` }, /AGY_LANGFUSE_ENVIRONMENT/],
    ["env skill dirs naming no directory", {}, { AGY_LANGFUSE_SKILL_DIRS: `${path.delimiter}${path.delimiter}` }, /AGY_LANGFUSE_SKILL_DIRS/],
    [
      "env skill dirs with 33 directories",
      {},
      { AGY_LANGFUSE_SKILL_DIRS: Array.from({ length: 33 }, (_, i) => `/d${i}`).join(path.delimiter) },
      /AGY_LANGFUSE_SKILL_DIRS/,
    ],
  ];
  for (const [label, configFile, extraEnv, expected] of cases) {
    writeJson(defaultConfigPath(env), configFile);
    assert.throws(
      () => resolveLangfuseConfig({ ...env, ...extraEnv }),
      (err) => {
        assert.match(err.message, expected, label);
        assert.equal(err.message.includes(leaked), false, `${label}: value echoed`);
        return true;
      },
      label,
    );
  }

  // Exactly 200 bytes, exactly 32 directories and exactly 40 characters are still accepted.
  writeJson(defaultConfigPath(env), {
    release: "é".repeat(100),
    skillDirs: Array.from({ length: 32 }, (_, i) => `d${i}`),
    environment: "e".repeat(40),
  });
  const { config } = resolveLangfuseConfig(env);
  assert.equal(config.release, "é".repeat(100));
  assert.equal(config.skillDirs.length, 32);
  assert.equal(config.environment, "e".repeat(40));

  // A disabled exporter and missing credentials still win over invalid release settings.
  writeJson(defaultConfigPath(env), { enabled: false, release: "a|b", skillDirs: [] });
  assert.deepEqual(resolveLangfuseConfig(env), { skipped: "disabled" });
  writeJson(defaultConfigPath(env), {});
  assert.deepEqual(resolveLangfuseConfig({ ...isolatedEnv(tmp), AGY_LANGFUSE_RELEASE: "a|b", AGY_LANGFUSE_SKILL_DIRS: path.delimiter }), {
    skipped: "no_credentials",
  });
});
