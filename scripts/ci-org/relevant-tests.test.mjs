// Tests for relevant-tests.mjs. Run: npm run test:ci-org
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { evaluate, parseDiff, plan } from "./relevant-tests.mjs";

const SCRIPT = fileURLToPath(new URL("./relevant-tests.mjs", import.meta.url));
const DIRS = ["force-app", "lib/chunkedcursoriterator/force-app", "examples"];
const CLS = "force-app/main/default/classes/A.cls";
const M = (path, status = "M") => ({ status, path });

test("parseDiff reads NUL-separated status and path pairs", () => {
  assert.deepEqual(parseDiff("M\0a b.cls\0D\0c.cls\0"), [M("a b.cls"), M("c.cls", "D")]);
  assert.deepEqual(parseDiff(""), []);
});

test("an Apex-only change is relevant, with one entry for a class and its meta file", () => {
  const p = plan(
    [M(CLS), M(`${CLS}-meta.xml`), M("examples/t/B.trigger", "A"), M("docs/ci.md")],
    DIRS,
  );
  assert.equal(p.tests, "relevant");
  assert.deepEqual(p.sources, ["examples/t/B.trigger", CLS]);
  assert.equal(p.changes.length, 3);
});

test("LWC next to Apex is deployed as a bundle", () => {
  const p = plan([M(CLS), M("force-app/main/default/lwc/x/__tests__/x.test.js")], DIRS);
  assert.deepEqual([p.tests, p.sources], ["relevant", [CLS, "force-app/main/default/lwc/x"]]);
});

for (const [name, change] of [
  ["object metadata", M("force-app/main/default/objects/X__c/fields/Y__c.field-meta.xml")],
  ["a deleted class", M("force-app/main/default/classes/Old.cls", "D")],
  ["a deleted LWC file", M("force-app/main/default/lwc/x/x.css", "D")],
  ["the submodule", M("lib/chunkedcursoriterator")],
  ["the scratch org definition", M("config/project-scratch-def.json")],
  ["the workflow", M(".github/workflows/apex-tests.yml")],
  ["this script", M("scripts/ci-org/relevant-tests.mjs")],
]) {
  test(`${name} selects all tests, also next to Apex`, () => {
    const p = plan([M(CLS), change], DIRS);
    assert.deepEqual([p.tests, p.sources], ["all", []]);
    assert.ok(p.reason.includes(change.path));
  });
}

test("a change with no Apex selects all tests", () => {
  assert.equal(plan([M("docs/ci.md")], DIRS).tests, "all");
  assert.equal(plan([], DIRS).tests, "all");
});

const deployed = (runTestResult, over = {}) => ({
  status: 0,
  result: { success: true, status: "Succeeded", details: { runTestResult } },
  ...over,
});

test("evaluate: passed, failed, and none", () => {
  assert.equal(evaluate(deployed({ numTestsRun: "4", numFailures: "0" })).outcome, "passed");
  assert.equal(evaluate(deployed({ numTestsRun: 0 })).outcome, "none");
  assert.equal(evaluate(deployed(undefined)).outcome, "none");
  assert.equal(evaluate(null).outcome, "failed");
  assert.equal(evaluate({ status: 1, message: "INVALID" }).outcome, "failed");
});

test("evaluate: a class that the org already had is not a selection to trust", () => {
  const json = deployed({ numTestsRun: 4 });
  json.result.files = [{ type: "ApexClass", fullName: "A", state: "Unchanged" }];
  assert.equal(evaluate(json).outcome, "none");
  json.result.files = [
    { type: "ApexClass", fullName: "A", state: "Changed" },
    { type: "LightningComponentBundle", fullName: "x", state: "Unchanged" },
  ];
  assert.equal(evaluate(json).outcome, "passed");
});

test("evaluate: one failure is an object, not a list, and is named", () => {
  const failures = { name: "ATest", methodName: "m", message: "boom" };
  const e = evaluate(deployed({ numTestsRun: 4, numFailures: 1, failures }));
  assert.equal(e.outcome, "failed");
  assert.ok(e.lines.includes("Test ATest.m: boom"));
});

// The shape of the second trial: all tests passed, and one class was below 75%.
const lowCoverage = (over = {}) => ({
  status: 1,
  result: {
    ...{ done: true, success: false, status: "Failed", numberTestsTotal: 4 },
    ...{ numberTestErrors: 0, numberComponentErrors: 0 },
    details: {
      runTestResult: { numTestsRun: 4, codeCoverageWarnings: { name: "A", message: "low" } },
    },
    ...over,
  },
});

test("evaluate: low coverage of one class is a warning when every test passed", () => {
  const e = evaluate(lowCoverage());
  assert.equal(e.outcome, "passed");
  assert.ok(e.lines.includes("Coverage A: low"));
});

test("evaluate: low coverage does not hide another failure", () => {
  for (const over of [
    { numberTestErrors: 1 },
    { numberComponentErrors: 1 },
    { numberTestsTotal: 5 },
    { errorMessage: "UNKNOWN_EXCEPTION" },
    { status: "Canceled" },
    { details: { runTestResult: { numTestsRun: 4 } } },
  ]) {
    assert.equal(evaluate(lowCoverage(over)).outcome, "failed", JSON.stringify(over));
  }
});

// Runs the script with a fake `sf` that prints `json` and records its arguments.
function runWithFakeSf(json) {
  const dir = mkdtempSync(join(tmpdir(), "relevant-"));
  const sf = join(dir, "sf");
  writeFileSync(sf, `#!/bin/sh\nprintf '%s\\n' "$@" > "${dir}/args"\ncat "${dir}/out.json"\n`);
  chmodSync(sf, 0o755);
  writeFileSync(join(dir, "out.json"), JSON.stringify(json));
  writeFileSync(join(dir, "files.json"), JSON.stringify({ base: "b", sources: [CLS], changes: [] }));
  const r = spawnSync(
    process.execPath,
    [SCRIPT, "run", "--files", join(dir, "files.json"), "--result", join(dir, "r/deploy.json")],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${dir}${delimiter}${process.env.PATH}`,
        GITHUB_OUTPUT: join(dir, "output"),
        GITHUB_STEP_SUMMARY: join(dir, "summary"),
      },
    },
  );
  const read = (f) => readFileSync(join(dir, f), "utf8");
  return { status: r.status, args: read("args").split("\n"), output: read("output") };
}

test("run deploys only the changed Apex with RunRelevantTests", () => {
  const r = runWithFakeSf(deployed({ numTestsRun: 4 }));
  assert.equal(r.status, 0);
  assert.equal(r.output, "run_all=false\n");
  assert.equal(r.args[r.args.indexOf("--test-level") + 1], "RunRelevantTests");
  assert.equal(r.args[r.args.indexOf("--source-dir") + 1], CLS);
});

test("run asks for all tests when none was relevant, and fails on a failure", () => {
  const none = runWithFakeSf(deployed({ numTestsRun: 0 }));
  assert.deepEqual([none.status, none.output], [0, "run_all=true\n"]);
  assert.equal(runWithFakeSf({ status: 1, message: "INVALID" }).status, 1);
});

test("base deploys the old files, then puts the change back, also after a failure", () => {
  const dir = mkdtempSync(join(tmpdir(), "relevant-git-"));
  const bin = mkdtempSync(join(tmpdir(), "relevant-bin-"));
  const added = CLS.replace("A.cls", "New.cls");
  const git = (...args) => {
    const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: dir });
    assert.equal(r.status, 0, String(r.stderr));
  };
  const write = (path, text) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  };
  git("init", "-q");
  write("sfdx-project.json", JSON.stringify({ packageDirectories: [{ path: "force-app" }] }));
  write(CLS, "old");
  git("add", ".");
  git("commit", "-qm", "base");
  write(CLS, "new");
  write(added, "added");
  git("add", ".");
  git("commit", "-qm", "change");
  // The fake sf records what the project holds during the deployment, and then fails.
  writeFileSync(join(bin, "sf"), `#!/bin/sh\ncat ${CLS} > "${bin}/seen"\nls ${dirname(CLS)} >> "${bin}/seen"\nexit 1\n`);
  chmodSync(join(bin, "sf"), 0o755);
  const run = (...args) =>
    spawnSync(process.execPath, [SCRIPT, ...args, "--files", join(bin, "plan.json")], {
      cwd: dir,
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${bin}${delimiter}${process.env.PATH}`,
        GITHUB_OUTPUT: join(bin, "output"),
        GITHUB_STEP_SUMMARY: join(bin, "summary"),
      },
    });
  assert.equal(run("plan", "--base", "HEAD^1").status, 0);
  assert.equal(readFileSync(join(bin, "output"), "utf8"), "tests=relevant\n");
  assert.equal(run("base").status, 1);
  assert.equal(readFileSync(join(bin, "seen"), "utf8"), "oldA.cls\n");
  assert.equal(readFileSync(join(dir, CLS), "utf8"), "new");
  assert.ok(existsSync(join(dir, added)));
});
