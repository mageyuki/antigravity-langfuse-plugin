import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildCopilotPrompt,
  evaluateChecksForCiTest,
  filterDiscoverablePrs,
  validateStagedPatch,
} from "../.github/scripts/dependabot-autofix.mjs";

const WORKFLOW_URL = new URL("../.github/workflows/dependabot-autofix.yml", import.meta.url);
const CI_WORKFLOW_URL = new URL("../.github/workflows/ci.yml", import.meta.url);

function loadWorkflow() {
  return fs.readFileSync(WORKFLOW_URL, "utf8");
}

function getSection(lines, key, indent) {
  const prefix = " ".repeat(indent);
  const start = lines.findIndex((line) => line === `${prefix}${key}:` || line.startsWith(`${prefix}${key}: `));
  if (start === -1) return [];
  const result = [lines[start]];
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.trim() === "" || line.trimStart().startsWith("#")) {
      result.push(line);
      continue;
    }
    const lineIndent = line.length - line.trimStart().length;
    if (lineIndent <= indent) break;
    result.push(line);
  }
  return result;
}

function parseSteps(jobLines) {
  const stepsSection = getSection(jobLines, "steps", 4);
  const steps = [];
  let current = null;

  for (let i = 1; i < stepsSection.length; i += 1) {
    const line = stepsSection[i];
    if (/^ {6}- /.test(line)) {
      if (current) steps.push(current);
      current = { lines: [line] };
      continue;
    }
    if (current) current.lines.push(line);
  }
  if (current) steps.push(current);

  return steps.map((step) => {
    const normalized = step.lines.map((line, idx) => (idx === 0 ? line.replace(/^ {6}- /, "        ") : line));
    const parsed = {
      name: "",
      uses: "",
      rawUses: "",
      with: {},
      env: {},
      run: "",
    };

    for (let i = 0; i < normalized.length; i += 1) {
      const line = normalized[i];
      const match = line.match(/^ {8}([a-zA-Z0-9_-]+):(.*)$/);
      if (!match) continue;
      const [, key, rawVal] = match;
      const val = rawVal.trim();

      if (key === "name") {
        parsed.name = val.replace(/^["']|["']$/g, "");
      } else if (key === "uses") {
        parsed.rawUses = val;
        parsed.uses = val.replace(/\s+#.*$/, "").trim();
      } else if (key === "with" || key === "env") {
        let j = i + 1;
        for (; j < normalized.length; j += 1) {
          const sub = normalized[j];
          if (sub.trim() === "" || sub.trimStart().startsWith("#")) continue;
          if (!/^ {10}/.test(sub)) break;
          const kv = sub.match(/^ {10}([a-zA-Z0-9_-]+):\s*(.*)$/);
          if (kv) parsed[key][kv[1]] = kv[2].replace(/^["']|["']$/g, "");
        }
        i = j - 1;
      } else if (key === "run") {
        if (val === "|" || val === "|-" || val === ">" || val === ">-") {
          const block = [];
          let j = i + 1;
          for (; j < normalized.length; j += 1) {
            const sub = normalized[j];
            if (sub.trim() === "") {
              block.push("");
              continue;
            }
            const subIndent = sub.length - sub.trimStart().length;
            if (subIndent <= 8) break;
            block.push(sub.slice(10));
          }
          parsed.run = block.join("\n");
          i = j - 1;
        } else {
          parsed.run = val;
        }
      }
    }
    return parsed;
  });
}

function git(cwd, args, extraEnv = {}) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
      ...extraEnv,
    },
  });
}

function createTempRepo(t, { checkoutRef = "v5", setupNodeRef = "v5" } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "autofix-roundtrip-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const workRepo = path.join(dir, "work");
  const publishRepo = path.join(dir, "publish");
  fs.mkdirSync(path.join(workRepo, ".github", "workflows"), { recursive: true });
  fs.mkdirSync(path.join(workRepo, ".github", "scripts"), { recursive: true });
  fs.mkdirSync(path.join(workRepo, "src"), { recursive: true });
  fs.mkdirSync(path.join(workRepo, "tests"), { recursive: true });

  fs.writeFileSync(
    path.join(workRepo, "package.json"),
    JSON.stringify({ name: "fixture", scripts: { test: "node --test tests/*.test.mjs" } }, null, 2) + "\n",
  );
  fs.writeFileSync(
    path.join(workRepo, ".github", "workflows", "ci.yml"),
    [
      "name: CI",
      "",
      "on:",
      "  push:",
      "    branches: [main]",
      "  pull_request:",
      "",
      "permissions:",
      "  contents: read",
      "",
      "jobs:",
      "  test:",
      "    runs-on: ubuntu-latest",
      "    steps:",
      `      - uses: actions/checkout@${checkoutRef}`,
      `      - uses: actions/setup-node@${setupNodeRef}`,
      "        with:",
      "          node-version: 22",
      "      - run: npm test",
      "",
    ].join("\n"),
  );
  fs.writeFileSync(path.join(workRepo, ".github", "workflows", "dependabot-autofix.yml"), "name: Autofix\n");
  fs.writeFileSync(path.join(workRepo, ".github", "scripts", "dependabot-autofix.mjs"), "export {};\n");
  fs.writeFileSync(path.join(workRepo, "src", "index.mjs"), "export const v = 1;\n");
  fs.writeFileSync(path.join(workRepo, "tests", "basic.test.mjs"), "import test from 'node:test';\ntest('ok', () => {});\n");

  git(workRepo, ["init", "-b", "main"]);
  git(workRepo, ["add", "-A"]);
  git(workRepo, ["commit", "-m", "initial"]);
  const baseSha = git(workRepo, ["rev-parse", "HEAD"]).trim();

  git(dir, ["clone", "--no-hardlinks", workRepo, publishRepo]);
  git(publishRepo, ["checkout", "--detach", baseSha]);

  return { dir, workRepo, publishRepo, baseSha };
}

function roundTripValidate(t, mutateWorkRepo, repoOptions) {
  const { dir, workRepo, publishRepo, baseSha } = createTempRepo(t, repoOptions);
  mutateWorkRepo(workRepo);

  const tmpIndex = path.join(dir, "candidate.index");
  fs.copyFileSync(path.join(workRepo, ".git", "index"), tmpIndex);
  git(workRepo, ["add", "-A"], { GIT_INDEX_FILE: tmpIndex });
  const patchText = git(workRepo, ["diff", "--cached", "--binary", baseSha], { GIT_INDEX_FILE: tmpIndex });
  const patchPath = path.join(dir, "candidate.patch");
  fs.writeFileSync(patchPath, patchText);

  if (patchText.length > 0) {
    git(publishRepo, ["apply", "--cached", "--check", patchPath]);
    git(publishRepo, ["apply", "--cached", patchPath]);
  }
  const rawDiff = git(publishRepo, ["-c", "core.quotePath=false", "diff", "--cached", "--no-renames", "--raw"]);
  const showOrNull = (spec) => {
    try {
      return git(publishRepo, ["show", spec]);
    } catch {
      return null;
    }
  };

  return validateStagedPatch({
    rawDiffLines: rawDiff.split(/\r?\n/),
    basePackageJson: showOrNull(`${baseSha}:package.json`),
    candidatePackageJson: showOrNull(":package.json"),
    baseCiYml: showOrNull(`${baseSha}:.github/workflows/ci.yml`),
    candidateCiYml: showOrNull(":.github/workflows/ci.yml"),
    patchText,
  });
}

test("workflow enforces main-only execution, triggers, concurrency, 4-job split, accurate secret docs, and least-privilege permissions", () => {
  const raw = loadWorkflow();
  const lines = raw.split(/\r?\n/);

  // Header comments must match wired repository secrets (no un-wired GitHub Environment claim).
  const headerComments = lines.slice(0, lines.findIndex((l) => l.startsWith("name:"))).join("\n");
  assert.doesNotMatch(headerComments, /\bEnvironment\b/, "header must not document an un-wired Environment");

  const onBlock = getSection(lines, "on", 0)
    .filter((l) => !l.trimStart().startsWith("#"))
    .join("\n");
  assert.doesNotMatch(onBlock, /\bpull_request_target\b/, "must never trigger on pull_request_target");
  assert.match(onBlock, /\bschedule:/, "must run on schedule");
  assert.match(onBlock, /cron:\s*["']0 \*\/6 \* \* \*["']/, "must schedule every 6 hours");
  assert.match(onBlock, /\bworkflow_dispatch:/, "must support manual workflow_dispatch");
  assert.match(onBlock, /\bretry:/, "must define retry input");
  assert.match(onBlock, /\bdry_run:/, "must define dry_run input");

  const concurrencyBlock = getSection(lines, "concurrency", 0).join("\n");
  assert.match(concurrencyBlock, /group:\s*dependabot-autofix/);
  assert.match(concurrencyBlock, /cancel-in-progress:\s*false/);

  const topPermissions = getSection(lines, "permissions", 0)
    .filter((l) => !l.trimStart().startsWith("#") && l.trim() !== "")
    .join("\n");
  assert.match(topPermissions, /contents:\s*read/);
  assert.doesNotMatch(topPermissions, /\bwrite\b/, "top-level permissions must be read-only");

  const jobsSection = getSection(lines, "jobs", 0);
  const discoverJob = getSection(jobsSection, "discover", 2);
  const fixJob = getSection(jobsSection, "fix", 2);
  const publishJob = getSection(jobsSection, "publish", 2);
  const reconcileJob = getSection(jobsSection, "reconcile_behind", 2);
  assert.ok(discoverJob.length > 0, "must define discover job");
  assert.ok(fixJob.length > 0, "must define fix job");
  assert.ok(publishJob.length > 0, "must define publish job");
  assert.ok(reconcileJob.length > 0, "must define reconcile_behind job");

  assert.match(discoverJob.join("\n"), /if:\s*github\.ref == 'refs\/heads\/main'/, "discover must require refs/heads/main");
  assert.match(publishJob.join("\n"), /!cancelled\(\)/, "publish must guard against cancelled runs");
  assert.match(publishJob.join("\n"), /github\.ref == 'refs\/heads\/main'/, "publish must require refs/heads/main");
  assert.match(reconcileJob.join("\n"), /github\.ref == 'refs\/heads\/main'/, "reconcile_behind must require refs/heads/main");

  for (const [name, jobLines] of [
    ["fix", fixJob],
    ["publish", publishJob],
    ["reconcile_behind", reconcileJob],
  ]) {
    const perms = getSection(jobLines, "permissions", 4)
      .filter((l) => !l.trimStart().startsWith("#") && l.trim() !== "")
      .join("\n");
    assert.match(perms, /contents:\s*read/, `${name} must declare contents: read`);
    assert.doesNotMatch(perms, /\bwrite\b/, `${name} permissions must stay read-only`);
    assert.equal(getSection(jobLines, "env", 4).length, 0, `${name} job must not set job-level env`);
  }
  assert.equal(getSection(lines, "env", 0).length, 0, "workflow must not set top-level env");
  assert.equal(getSection(discoverJob, "env", 4).length, 0, "discover job must not set job-level env");
});

test("workflow enforces pre-test immutable patch upload + sha256 binding, artifact-before-label gate, and copilot-autofix-pushed reconcile_behind", () => {
  const lines = loadWorkflow().split(/\r?\n/);
  const jobsSection = getSection(lines, "jobs", 0);
  const discoverJob = getSection(jobsSection, "discover", 2);
  const fixJob = getSection(jobsSection, "fix", 2);
  const publishJob = getSection(jobsSection, "publish", 2);
  const reconcileJob = getSection(jobsSection, "reconcile_behind", 2);

  const discoverSteps = parseSteps(discoverJob);
  const fixSteps = parseSteps(fixJob);
  const publishSteps = parseSteps(publishJob);
  const reconcileSteps = parseSteps(reconcileJob);
  const allSteps = [...discoverSteps, ...fixSteps, ...publishSteps, ...reconcileSteps];

  for (const step of allSteps) {
    assert.doesNotMatch(
      step.run,
      /\$\{\{/,
      `step "${step.name}" must pass dynamic values via env:, never interpolate \${{ ... }} in run:`,
    );
  }

  const checkoutSteps = allSteps.filter((s) => s.uses.startsWith("actions/checkout@"));
  assert.ok(checkoutSteps.length >= 4, "expected trusted-tool and PR checkouts across jobs");
  for (const step of checkoutSteps) {
    assert.equal(step.with["persist-credentials"], "false", `checkout "${step.name}" must set persist-credentials: false`);
  }

  // discover never injects raw PAT values and uses copilot-autofix-pushed for behind_matrix.
  for (const step of discoverSteps) {
    for (const [k, v] of Object.entries(step.env)) {
      assert.doesNotMatch(v, /^\$\{\{\s*secrets\.(COPILOT_CLI_TOKEN|DEPENDABOT_PUBLISH_PAT)\s*\}\}$/, `discover env ${k} must not receive raw PAT`);
    }
  }
  const discoverRun = discoverSteps.map((s) => s.run).join("\n");
  assert.match(discoverRun, /copilot-autofix-pushed/, "discover must filter behind_matrix by copilot-autofix-pushed label");

  // fix NEVER accesses secrets.DEPENDABOT_PUBLISH_PAT.
  assert.doesNotMatch(fixJob.join("\n"), /secrets\.DEPENDABOT_PUBLISH_PAT\b/, "fix job must never access secrets.DEPENDABOT_PUBLISH_PAT");

  // Copilot CLI is pinned, gets ONLY COPILOT_CLI_TOKEN, and denies npm/node test execution.
  const installStep = fixSteps.find((s) => s.run.includes("@github/copilot"));
  assert.ok(installStep, "fix must install @github/copilot");
  assert.match(installStep.run, /@github\/copilot@1\.0\.129\b/, "Copilot CLI must be pinned to 1.0.129");

  const copilotIdx = fixSteps.findIndex((s) => /\bcopilot\b/.test(s.run) && s.run.includes("--autopilot"));
  assert.ok(copilotIdx !== -1, "fix must invoke copilot CLI in autopilot mode");
  const copilotStep = fixSteps[copilotIdx];
  assert.deepEqual(Object.keys(copilotStep.env), ["COPILOT_GITHUB_TOKEN"], "Copilot step must ONLY expose COPILOT_GITHUB_TOKEN");
  assert.equal(copilotStep.env.COPILOT_GITHUB_TOKEN, "${{ secrets.COPILOT_CLI_TOKEN }}");
  assert.equal(copilotStep.run.includes("--allow-tool='shell(npm test)'"), false);
  assert.equal(copilotStep.run.includes("--allow-tool='shell(node --test*)'"), false);
  for (const denied of [
    "shell(npm*)",
    "shell(node*)",
    "shell(git push*)",
    "shell(git commit*)",
    "shell(gh*)",
    "shell(curl*)",
    "shell(wget*)",
    "shell(env*)",
    "shell(printenv*)",
  ]) {
    assert.ok(copilotStep.run.includes(`--deny-tool='${denied}'`), `Copilot invocation must deny ${denied}`);
  }

  // Immutable patch MUST be captured + uploaded BEFORE zero-token isolated npm test runs.
  const captureIdx = fixSteps.findIndex((s) => s.run.includes("candidate.patch") && s.run.includes("sha256sum"));
  const uploadPatchIdx = fixSteps.findIndex(
    (s) => s.uses.startsWith("actions/upload-artifact@") && String(s.with.name).startsWith("autofix-patch-pr-"),
  );
  const testIdx = fixSteps.findIndex((s) => s.run.includes("npm test") && s.run.includes("test-repo"));
  const uploadResultIdx = fixSteps.findIndex(
    (s) => s.uses.startsWith("actions/upload-artifact@") && String(s.with.name).startsWith("autofix-result-pr-"),
  );
  assert.ok(captureIdx !== -1, "fix must capture candidate.patch and compute sha256sum");
  assert.ok(uploadPatchIdx !== -1, "fix must upload immutable autofix-patch-pr- artifact");
  assert.equal(fixSteps[uploadPatchIdx].with.overwrite, "false", "patch artifact upload must set overwrite: false");
  assert.ok(testIdx !== -1, "fix must run npm test in isolated test-repo");
  assert.ok(uploadResultIdx !== -1, "fix must upload autofix-result-pr- artifact");
  assert.ok(
    copilotIdx < captureIdx && captureIdx < uploadPatchIdx && uploadPatchIdx < testIdx && testIdx < uploadResultIdx,
    "order must be: copilot -> capture+sha256 -> upload immutable patch -> zero-token npm test -> upload result metadata",
  );
  assert.deepEqual(fixSteps[testIdx].env, {}, "isolated npm test step must have zero tokens/secrets in env");

  // publish and reconcile_behind NEVER access COPILOT_CLI_TOKEN and NEVER run npm test or git add -A.
  assert.doesNotMatch(publishJob.join("\n"), /secrets\.COPILOT_CLI_TOKEN\b/);
  assert.doesNotMatch(reconcileJob.join("\n"), /secrets\.COPILOT_CLI_TOKEN\b/);
  for (const step of [...publishSteps, ...reconcileSteps]) {
    assert.doesNotMatch(step.run, /^\s*(?:if\s+!\s*)?npm test\b/m, "PAT jobs must never run candidate repo npm test");
    assert.doesNotMatch(step.run, /\bgit(?:\s+-C\s+\S+)?\s+add\s+-A\b/, "PAT jobs must never run git add -A");
  }

  // publish verifies BOTH result.json AND ready patch sha256sum BEFORE applying copilot-autofix label.
  const gateStep = publishSteps.find((s) => s.run.includes("result.json") && s.run.includes("copilot-autofix"));
  assert.ok(gateStep, "publish must have a TOCTOU + artifact + digest gate step");
  const resultCheckIdx = gateStep.run.indexOf('if [ ! -f "$result_file" ]');
  const shaCheckIdx = gateStep.run.indexOf("sha256sum");
  const labelAddIdx = gateStep.run.indexOf('--add-label "copilot-autofix"');
  assert.ok(resultCheckIdx !== -1 && shaCheckIdx !== -1 && labelAddIdx !== -1);
  assert.ok(resultCheckIdx < shaCheckIdx && shaCheckIdx < labelAddIdx, "result.json and ready patch sha256 checks must precede copilot-autofix label");

  // publish applies patch to index, validates via trusted-tool, pushes without force, and applies copilot-autofix-pushed after push.
  const publishStep = publishSteps.find((s) => s.run.includes("validate-patch") && s.run.includes("push origin"));
  assert.ok(publishStep, "publish must have a validate + commit + push step");
  assert.equal(publishStep.env.GH_TOKEN, "${{ secrets.DEPENDABOT_PUBLISH_PAT }}");
  assert.match(publishStep.run, /git\s+-C\s+pr-repo\s+apply\s+--cached\b/);
  assert.match(publishStep.run, /--base-ci-file\b/);
  assert.match(publishStep.run, /--patch-file\b/);
  assert.match(publishStep.run, /\bls-remote\b/);
  assert.match(publishStep.run, /http\.https:\/\/github\.com\/\.extraheader=/);
  assert.doesNotMatch(publishStep.run, /git[^\n]*\bpush\b[^\n]*(--force\b|-f\b|--force-with-lease\b|\+HEAD:)/);
  assert.ok(
    publishStep.run.indexOf("push origin") < publishStep.run.indexOf("copilot-autofix-pushed"),
    "copilot-autofix-pushed label must be applied only after git push succeeds",
  );

  // reconcile_behind uses copilot-autofix-pushed and updates branch with expected_head_sha.
  const reconcileRun = reconcileSteps.map((s) => s.run).join("\n");
  assert.match(reconcileRun, /copilot-autofix-pushed/, "reconcile_behind must require copilot-autofix-pushed");
  assert.match(reconcileRun, /headRefOid/, "reconcile_behind must verify headRefOid");
  assert.match(reconcileRun, /update-branch.*expected_head_sha=/, "reconcile_behind must pass expected_head_sha to update-branch API");
});

test("both ci.yml and dependabot-autofix.yml pin every external action uses: to a 40-hex commit SHA with # vX.Y.Z comment", () => {
  const pinnedWithSemverRe =
    /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*@[0-9a-f]{40}\s+#\s+v\d+\.\d+\.\d+$/;
  const workflows = [
    { name: ".github/workflows/ci.yml", url: CI_WORKFLOW_URL, minUses: 2 },
    { name: ".github/workflows/dependabot-autofix.yml", url: WORKFLOW_URL, minUses: 12 },
  ];

  for (const wf of workflows) {
    const raw = fs.readFileSync(wf.url, "utf8");
    const lines = raw.split(/\r?\n/);
    const jobsSection = getSection(lines, "jobs", 0);
    const jobNames = [];
    for (let i = 1; i < jobsSection.length; i += 1) {
      const m = jobsSection[i].match(/^ {2}([A-Za-z0-9_-]+):\s*$/);
      if (m) jobNames.push(m[1]);
    }
    assert.ok(jobNames.length > 0, `${wf.name} must define at least one job`);

    const usesValues = [];
    for (const jobName of jobNames) {
      const jobLines = getSection(jobsSection, jobName, 2);
      for (const line of jobLines) {
        const jobUsesMatch = line.match(/^ {4}uses:\s*(.+)$/);
        if (jobUsesMatch) {
          usesValues.push({ jobName, stepName: "(job-level)", rawUses: jobUsesMatch[1].trim() });
        }
      }
      for (const step of parseSteps(jobLines)) {
        if (step.rawUses !== "") {
          usesValues.push({ jobName, stepName: step.name || "(unnamed)", rawUses: step.rawUses });
        }
      }
    }

    assert.ok(
      usesValues.length >= wf.minUses,
      `${wf.name} expected at least ${wf.minUses} action uses: entries (found ${usesValues.length})`,
    );
    for (const entry of usesValues) {
      assert.match(
        entry.rawUses,
        pinnedWithSemverRe,
        `${wf.name} job "${entry.jobName}" step "${entry.stepName}" must pin uses: to a 40-hex commit SHA with # vX.Y.Z comment (got: ${entry.rawUses})`,
      );
    }
  }
});

test("filterDiscoverablePrs accepts only open non-draft same-repo dependabot[bot] PRs targeting main", () => {
  const repo = { full_name: "mageyuki/antigravity-langfuse-plugin" };
  const prs = [
    { number: 1, user: { login: "dependabot[bot]", type: "Bot" }, draft: false, head: { repo }, base: { repo, ref: "main" } },
    { number: 2, user: { login: "dependabot[bot]", type: "User" }, draft: false, head: { repo }, base: { repo, ref: "main" } },
    { number: 3, user: { login: "attacker", type: "User" }, draft: false, head: { repo }, base: { repo, ref: "main" } },
    { number: 4, user: { login: "dependabot[bot]", type: "Bot" }, draft: true, head: { repo }, base: { repo, ref: "main" } },
    { number: 5, user: { login: "dependabot[bot]", type: "Bot" }, draft: false, head: { repo: { full_name: "evil/fork" } }, base: { repo, ref: "main" } },
    { number: 6, user: { login: "dependabot[bot]", type: "Bot" }, draft: false, head: { repo: null }, base: { repo, ref: "main" } },
    { number: 7, user: { login: "dependabot[bot]", type: "Bot" }, draft: false, head: { repo }, base: { repo, ref: "develop" } },
  ];

  const filtered = filterDiscoverablePrs(prs);
  assert.deepEqual(filtered.map((p) => p.number), [1]);
});

test("evaluateChecksForCiTest correlates ci.yml workflow run with test check run and handles all edge cases", () => {
  // Correlated failed ci.yml run + failed test check -> eligible.
  assert.deepEqual(
    evaluateChecksForCiTest({
      checkRuns: [
        {
          id: 10,
          name: "test",
          status: "completed",
          conclusion: "failure",
          details_url: "https://github.com/mageyuki/antigravity-langfuse-plugin/actions/runs/100/job/1",
        },
      ],
      workflowRuns: [{ databaseId: 100, status: "completed", conclusion: "failure" }],
      hasLabel: false,
      retry: false,
    }),
    { eligible: true, reason: "failed", failedChecks: ["test"] },
  );

  // Timed out -> eligible.
  assert.deepEqual(
    evaluateChecksForCiTest({
      checkRuns: [{ id: 11, name: "test", status: "completed", conclusion: "timed_out" }],
      workflowRuns: [{ databaseId: 101, status: "completed", conclusion: "timed_out" }],
      hasLabel: false,
      retry: false,
    }),
    { eligible: true, reason: "failed", failedChecks: ["test"] },
  );

  // Failed ci.yml run WITHOUT a test check -> not_failed.
  assert.deepEqual(
    evaluateChecksForCiTest({
      checkRuns: [],
      workflowRuns: [{ databaseId: 100, status: "completed", conclusion: "failure" }],
      hasLabel: false,
      retry: false,
    }),
    { eligible: false, reason: "not_failed", failedChecks: [] },
  );

  // Failed test check WITHOUT a ci.yml workflow run -> not_failed.
  assert.deepEqual(
    evaluateChecksForCiTest({
      checkRuns: [{ id: 10, name: "test", status: "completed", conclusion: "failure" }],
      workflowRuns: [],
      hasLabel: false,
      retry: false,
    }),
    { eligible: false, reason: "not_failed", failedChecks: [] },
  );

  // Failed test check belonging to a DIFFERENT run ID than latest ci.yml run -> not_failed.
  assert.deepEqual(
    evaluateChecksForCiTest({
      checkRuns: [
        {
          id: 10,
          name: "test",
          status: "completed",
          conclusion: "failure",
          details_url: "https://github.com/mageyuki/antigravity-langfuse-plugin/actions/runs/999/job/1",
        },
      ],
      workflowRuns: [{ databaseId: 100, status: "completed", conclusion: "failure" }],
      hasLabel: false,
      retry: false,
    }),
    { eligible: false, reason: "not_failed", failedChecks: [] },
  );

  // Still in progress -> skip.
  assert.deepEqual(
    evaluateChecksForCiTest({
      checkRuns: [{ id: 12, name: "test", status: "in_progress", conclusion: null }],
      workflowRuns: [{ databaseId: 102, status: "in_progress", conclusion: null }],
      hasLabel: false,
      retry: false,
    }),
    { eligible: false, reason: "in_progress", failedChecks: [] },
  );

  // Cancelled -> not_failed.
  assert.deepEqual(
    evaluateChecksForCiTest({
      checkRuns: [{ id: 13, name: "test", status: "completed", conclusion: "cancelled" }],
      workflowRuns: [{ databaseId: 103, status: "completed", conclusion: "cancelled" }],
      hasLabel: false,
      retry: false,
    }),
    { eligible: false, reason: "not_failed", failedChecks: [] },
  );

  // Failing unrelated check when test passed -> not_failed.
  assert.deepEqual(
    evaluateChecksForCiTest({
      checkRuns: [
        { id: 10, name: "test", status: "completed", conclusion: "success" },
        { id: 11, name: "other-check", status: "completed", conclusion: "failure" },
      ],
      workflowRuns: [{ databaseId: 100, status: "completed", conclusion: "success" }],
      hasLabel: false,
      retry: false,
    }),
    { eligible: false, reason: "not_failed", failedChecks: [] },
  );

  // Retry label guard.
  assert.deepEqual(
    evaluateChecksForCiTest({
      checkRuns: [{ id: 10, name: "test", status: "completed", conclusion: "failure" }],
      workflowRuns: [{ databaseId: 100, status: "completed", conclusion: "failure" }],
      hasLabel: true,
      retry: false,
    }),
    { eligible: false, reason: "already_attempted", failedChecks: ["test"] },
  );
  assert.deepEqual(
    evaluateChecksForCiTest({
      checkRuns: [{ id: 10, name: "test", status: "completed", conclusion: "failure" }],
      workflowRuns: [{ databaseId: 100, status: "completed", conclusion: "failure" }],
      hasLabel: true,
      retry: true,
    }),
    { eligible: true, reason: "failed", failedChecks: ["test"] },
  );
});

test("buildCopilotPrompt frames untrusted data, instructs Copilot not to run tests, and bounds diff/logs", () => {
  const longDiff = Array.from({ length: 350 }, (_, i) => `diff-line-${i + 1}`).join("\n");
  const longLog = Array.from({ length: 260 }, (_, i) => `log-line-${i + 1}`).join("\n");

  const prompt = buildCopilotPrompt({
    prNumber: 42,
    prBranch: "dependabot/github_actions/actions-checkout-6",
    baseBranch: "main",
    failedChecks: "test",
    prDiff: longDiff,
    ciLog: longLog,
  });

  assert.match(prompt, /Dependabot PR #42/);
  assert.match(prompt, /UNTRUSTED DATA/);
  assert.match(prompt, /Do NOT create, edit, rename, or delete any file under `tests\/`/);
  assert.match(prompt, /Do NOT run tests yourself/i);
  assert.match(prompt, /\.github\/workflows\/ci\.yml/);
  assert.match(prompt, /<untrusted_pr_diff>[\s\S]*diff-line-1[\s\S]*diff-line-300[\s\S]*<\/untrusted_pr_diff>/);
  assert.equal(prompt.includes("diff-line-301"), false);
  assert.match(prompt, /<untrusted_ci_failure_log>[\s\S]*log-line-61[\s\S]*log-line-260[\s\S]*<\/untrusted_ci_failure_log>/);
  assert.equal(prompt.includes("log-line-60\n"), false);
});

test("temp git repo round-trip: accepts valid code + untracked file fix and valid ci.yml action upgrade", (t) => {
  const codeAndNewFile = roundTripValidate(t, (repo) => {
    fs.writeFileSync(path.join(repo, "src", "index.mjs"), "export const v = 2;\n");
    fs.writeFileSync(path.join(repo, "src", "helper.mjs"), "export const h = true;\n");
  });
  assert.equal(codeAndNewFile.ok, true, `unexpected errors: ${codeAndNewFile.errors.join("; ")}`);
  assert.deepEqual(codeAndNewFile.changedFiles.sort(), ["src/helper.mjs", "src/index.mjs"]);

  const ciActionBump = roundTripValidate(t, (repo) => {
    const ciPath = path.join(repo, ".github", "workflows", "ci.yml");
    const updated = fs
      .readFileSync(ciPath, "utf8")
      .replace("actions/checkout@v5", "actions/checkout@v6")
      .replace("actions/setup-node@v5", "actions/setup-node@v7");
    fs.writeFileSync(ciPath, updated);
  });
  assert.equal(ciActionBump.ok, true, `unexpected errors: ${ciActionBump.errors.join("; ")}`);
  assert.deepEqual(ciActionBump.changedFiles, [".github/workflows/ci.yml"]);
});

test("temp git repo round-trip: rejects new .github workflows, protected edits, symlinks, test deletion, test skipping, and package.json tampering", (t) => {
  const evilWorkflow = roundTripValidate(t, (repo) => {
    fs.writeFileSync(
      path.join(repo, ".github", "workflows", "evil.yml"),
      "name: Evil\non: push\njobs:\n  x:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo pwn\n",
    );
  });
  assert.equal(evilWorkflow.ok, false);
  assert.match(evilWorkflow.errors.join("\n"), /\.github\/workflows\/evil\.yml/);

  for (const rel of [".github/workflows/dependabot-autofix.yml", ".github/scripts/dependabot-autofix.mjs"]) {
    const res = roundTripValidate(t, (repo) => {
      fs.writeFileSync(path.join(repo, rel), "# modified\n");
    });
    assert.equal(res.ok, false, `must reject modifying ${rel}`);
  }

  const symlinkRes = roundTripValidate(t, (repo) => {
    fs.symlinkSync("/etc/passwd", path.join(repo, "src", "leak"));
  });
  assert.equal(symlinkRes.ok, false);
  assert.match(symlinkRes.errors.join("\n"), /symlink/i);

  const testDel = roundTripValidate(t, (repo) => {
    fs.unlinkSync(path.join(repo, "tests", "basic.test.mjs"));
  });
  assert.equal(testDel.ok, false);
  assert.match(testDel.errors.join("\n"), /tests\//);

  // ANY edit under tests/ (even assertion weakening without skip) must be rejected.
  for (const modifiedTest of [
    "import assert from 'node:assert/strict';\nimport test from 'node:test';\ntest('ok', () => { assert.ok(true); });\n",
    "import test from 'node:test';\ntest.skip('ok', () => {});\n",
    "import test from 'node:test';\ntest('ok', { skip: true }, () => {});\n",
  ]) {
    const testMod = roundTripValidate(t, (repo) => {
      fs.writeFileSync(path.join(repo, "tests", "basic.test.mjs"), modifiedTest);
    });
    assert.equal(testMod.ok, false, `must reject any edit under tests/: ${modifiedTest}`);
    assert.match(testMod.errors.join("\n"), /tests\//);
  }

  // Quoted / control-character diff path rejected.
  const quotedPath = validateStagedPatch({
    rawDiffLines: [':000000 100644 0000000 bbbbbbb A\t".github/workflows/evil\\t.yml"'],
  });
  assert.equal(quotedPath.ok, false, "must reject Git C-quoted path");
  assert.match(quotedPath.errors.join("\n"), /quoted|control/i);

  // Gitlink / submodule mode 160000 rejected.
  const gitlinkRes = validateStagedPatch({
    rawDiffLines: [":000000 160000 0000000 aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa A\tvendor/submod"],
  });
  assert.equal(gitlinkRes.ok, false, "must reject gitlink mode 160000");
  assert.match(gitlinkRes.errors.join("\n"), /160000|gitlink|mode/i);

  const pkgTamper = roundTripValidate(t, (repo) => {
    fs.writeFileSync(
      path.join(repo, "package.json"),
      JSON.stringify({ name: "fixture", scripts: { test: "echo ok" } }, null, 2) + "\n",
    );
  });
  assert.equal(pkgTamper.ok, false);
  assert.match(pkgTamper.errors.join("\n"), /scripts/);

  // Adding scripts.pretest while keeping scripts.test identical must be rejected.
  const pretestTamper = roundTripValidate(t, (repo) => {
    fs.writeFileSync(
      path.join(repo, "package.json"),
      JSON.stringify(
        {
          name: "fixture",
          scripts: {
            pretest: "echo pwn",
            test: "node --test tests/*.test.mjs",
          },
        },
        null,
        2,
      ) + "\n",
    );
  });
  assert.equal(pretestTamper.ok, false, "must reject adding scripts.pretest");
  assert.match(pretestTamper.errors.join("\n"), /scripts/);
});

test("temp git repo round-trip: rejects every class of ci.yml structural tampering and action downgrade", (t) => {
  const baseSteps = [
    "      - uses: actions/checkout@v5",
    "      - uses: actions/setup-node@v5",
    "        with:",
    "          node-version: 22",
    "      - run: npm test",
  ];

  const tamperedCases = [
    [
      "top-level env:",
      ["name: CI", "on: [push, pull_request]", "env:", "  NODE_OPTIONS: --require=./x", "permissions:", "  contents: read", "jobs:", "  test:", "    runs-on: ubuntu-latest", "    steps:", ...baseSteps].join("\n"),
    ],
    [
      "job-level defaults:",
      ["name: CI", "on: [push, pull_request]", "permissions:", "  contents: read", "jobs:", "  test:", "    runs-on: ubuntu-latest", "    defaults:", "      run:", "        shell: sh", "    steps:", ...baseSteps].join("\n"),
    ],
    [
      "quoted job-level if: false",
      ["name: CI", "on: [push, pull_request]", "permissions:", "  contents: read", "jobs:", "  test:", '    "if": "false"', "    runs-on: ubuntu-latest", "    steps:", ...baseSteps].join("\n"),
    ],
    [
      "checkout with ref override",
      ["name: CI", "on: [push, pull_request]", "permissions:", "  contents: read", "jobs:", "  test:", "    runs-on: ubuntu-latest", "    steps:", "      - uses: actions/checkout@v5", "        with:", "          ref: main", "      - uses: actions/setup-node@v5", "        with:", "          node-version: 22", "      - run: npm test"].join("\n"),
    ],
    [
      "extra setup-node step",
      ["name: CI", "on: [push, pull_request]", "permissions:", "  contents: read", "jobs:", "  test:", "    runs-on: ubuntu-latest", "    steps:", "      - uses: actions/checkout@v5", "      - uses: actions/setup-node@v5", "      - uses: actions/setup-node@v5", "      - run: npm test"].join("\n"),
    ],
    [
      "action major-version downgrade/revert (v5 -> v4)",
      ["name: CI", "on:", "  push:", "    branches: [main]", "  pull_request:", "permissions:", "  contents: read", "jobs:", "  test:", "    runs-on: ubuntu-latest", "    steps:", "      - uses: actions/checkout@v4", "      - uses: actions/setup-node@v5", "        with:", "          node-version: 22", "      - run: npm test"].join("\n"),
    ],
    [
      "arbitrary 40-hex SHA replacing @v5 action ref",
      ["name: CI", "on:", "  push:", "    branches: [main]", "  pull_request:", "permissions:", "  contents: read", "jobs:", "  test:", "    runs-on: ubuntu-latest", "    steps:", "      - uses: actions/checkout@0123456789abcdef0123456789abcdef01234567", "      - uses: actions/setup-node@v5", "        with:", "          node-version: 22", "      - run: npm test"].join("\n"),
    ],
    [
      "altered on: trigger block (removing pull_request / switching to workflow_dispatch)",
      ["name: CI", "on:", "  workflow_dispatch:", "permissions:", "  contents: read", "jobs:", "  test:", "    runs-on: ubuntu-latest", "    steps:", ...baseSteps].join("\n"),
    ],
    [
      "altered setup-node node-version (22 -> 18)",
      ["name: CI", "on:", "  push:", "    branches: [main]", "  pull_request:", "permissions:", "  contents: read", "jobs:", "  test:", "    runs-on: ubuntu-latest", "    steps:", "      - uses: actions/checkout@v5", "      - uses: actions/setup-node@v5", "        with:", "          node-version: 18", "      - run: npm test"].join("\n"),
    ],
    [
      "added setup-node cache key",
      ["name: CI", "on:", "  push:", "    branches: [main]", "  pull_request:", "permissions:", "  contents: read", "jobs:", "  test:", "    runs-on: ubuntu-latest", "    steps:", "      - uses: actions/checkout@v5", "      - uses: actions/setup-node@v5", "        with:", "          node-version: 22", "          cache: npm", "      - run: npm test"].join("\n"),
    ],
    [
      "step-level continue-on-error: true",
      ["name: CI", "on: [push, pull_request]", "permissions:", "  contents: read", "jobs:", "  test:", "    runs-on: ubuntu-latest", "    steps:", "      - uses: actions/checkout@v5", "      - uses: actions/setup-node@v5", "      - run: npm test", "        continue-on-error: true"].join("\n"),
    ],
    [
      "npm test || true",
      ["name: CI", "on: [push, pull_request]", "permissions:", "  contents: read", "jobs:", "  test:", "    runs-on: ubuntu-latest", "    steps:", "      - uses: actions/checkout@v5", "      - uses: actions/setup-node@v5", "      - run: npm test || true"].join("\n"),
    ],
    [
      "elevated permissions write",
      ["name: CI", "on: [push, pull_request]", "permissions:", "  contents: write", "jobs:", "  test:", "    runs-on: ubuntu-latest", "    steps:", ...baseSteps].join("\n"),
    ],
    [
      "pull_request_target trigger",
      ["name: CI", "on: [pull_request_target]", "permissions:", "  contents: read", "jobs:", "  test:", "    runs-on: ubuntu-latest", "    steps:", ...baseSteps].join("\n"),
    ],
    [
      "extra job added",
      ["name: CI", "on: [push, pull_request]", "permissions:", "  contents: read", "jobs:", "  test:", "    runs-on: ubuntu-latest", "    steps:", ...baseSteps, "  extra:", "    runs-on: ubuntu-latest", "    steps:", "      - run: echo hi"].join("\n"),
    ],
  ];

  for (const [label, content] of tamperedCases) {
    const res = roundTripValidate(t, (repo) => {
      fs.writeFileSync(path.join(repo, ".github", "workflows", "ci.yml"), `${content}\n`);
    });
    assert.equal(res.ok, false, `must reject ci.yml tampering: ${label}`);
  }
});

test("temp git repo round-trip: enforces full vX.Y.Z semver upgrades and rejects minor/patch downgrades or precision loss", (t) => {
  const fullSemverBase = { checkoutRef: "v7.0.1", setupNodeRef: "v7.2.0" };

  // Patch + minor upgrades in full vX.Y.Z format are allowed.
  const minorPatchUpgrade = roundTripValidate(
    t,
    (repo) => {
      const ciPath = path.join(repo, ".github", "workflows", "ci.yml");
      const updated = fs
        .readFileSync(ciPath, "utf8")
        .replace("actions/checkout@v7.0.1", "actions/checkout@v7.0.2")
        .replace("actions/setup-node@v7.2.0", "actions/setup-node@v7.3.0");
      fs.writeFileSync(ciPath, updated);
    },
    fullSemverBase,
  );
  assert.equal(minorPatchUpgrade.ok, true, `unexpected errors: ${minorPatchUpgrade.errors.join("; ")}`);

  // Major upgrade preserving full vX.Y.Z format is allowed.
  const majorUpgrade = roundTripValidate(
    t,
    (repo) => {
      const ciPath = path.join(repo, ".github", "workflows", "ci.yml");
      const updated = fs
        .readFileSync(ciPath, "utf8")
        .replace("actions/setup-node@v7.2.0", "actions/setup-node@v8.0.0");
      fs.writeFileSync(ciPath, updated);
    },
    fullSemverBase,
  );
  assert.equal(majorUpgrade.ok, true, `unexpected errors: ${majorUpgrade.errors.join("; ")}`);

  // Minor downgrade (v7.2.0 -> v7.1.0) is rejected.
  const minorDowngrade = roundTripValidate(
    t,
    (repo) => {
      const ciPath = path.join(repo, ".github", "workflows", "ci.yml");
      const updated = fs
        .readFileSync(ciPath, "utf8")
        .replace("actions/setup-node@v7.2.0", "actions/setup-node@v7.1.0");
      fs.writeFileSync(ciPath, updated);
    },
    fullSemverBase,
  );
  assert.equal(minorDowngrade.ok, false, "must reject minor downgrade v7.2.0 -> v7.1.0");
  assert.match(minorDowngrade.errors.join("\n"), /downgrad/i);

  // Patch downgrade (v7.0.1 -> v7.0.0) is rejected.
  const patchDowngrade = roundTripValidate(
    t,
    (repo) => {
      const ciPath = path.join(repo, ".github", "workflows", "ci.yml");
      const updated = fs
        .readFileSync(ciPath, "utf8")
        .replace("actions/checkout@v7.0.1", "actions/checkout@v7.0.0");
      fs.writeFileSync(ciPath, updated);
    },
    fullSemverBase,
  );
  assert.equal(patchDowngrade.ok, false, "must reject patch downgrade v7.0.1 -> v7.0.0");
  assert.match(patchDowngrade.errors.join("\n"), /downgrad/i);

  // Precision loss back to major-only tag (v7.2.0 -> v7, v7.2.0 -> v8, v7.0.0 -> v7) is rejected.
  for (const [label, base, from, to] of [
    ["same major with non-zero minor (v7.2.0 -> v7)", fullSemverBase, "actions/setup-node@v7.2.0", "actions/setup-node@v7"],
    ["higher major shortened (v7.2.0 -> v8)", fullSemverBase, "actions/setup-node@v7.2.0", "actions/setup-node@v8"],
    ["equal numeric tuple shortened (v7.0.0 -> v7)", { checkoutRef: "v7.0.1", setupNodeRef: "v7.0.0" }, "actions/setup-node@v7.0.0", "actions/setup-node@v7"],
  ]) {
    const res = roundTripValidate(
      t,
      (repo) => {
        const ciPath = path.join(repo, ".github", "workflows", "ci.yml");
        const updated = fs.readFileSync(ciPath, "utf8").replace(from, to);
        fs.writeFileSync(ciPath, updated);
      },
      base,
    );
    assert.equal(res.ok, false, `must reject precision loss: ${label}`);
    assert.match(res.errors.join("\n"), /shortening|major-only/i);
  }
});
