// Tests for relevant-tests.mjs. Run: npm run test:ci-org
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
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
  assert.deepEqual(p.files, ["examples/t/B.trigger", CLS]);
});

test("LWC next to Apex does not select all tests", () => {
  const p = plan([M(CLS), M("force-app/main/default/lwc/x/x.js")], DIRS);
  assert.deepEqual([p.tests, p.files], ["relevant", [CLS]]);
});

for (const [name, change] of [
  ["object metadata", M("force-app/main/default/objects/X__c/fields/Y__c.field-meta.xml")],
  ["a deleted class", M("force-app/main/default/classes/Old.cls", "D")],
  ["the submodule", M("lib/chunkedcursoriterator")],
  ["the scratch org definition", M("config/project-scratch-def.json")],
  ["the workflow", M(".github/workflows/apex-tests.yml")],
  ["this script", M("scripts/ci-org/relevant-tests.mjs")],
]) {
  test(`${name} selects all tests, also next to Apex`, () => {
    const p = plan([M(CLS), change], DIRS);
    assert.deepEqual([p.tests, p.files], ["all", []]);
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

test("evaluate: one failure is an object, not a list, and is named", () => {
  const failures = { name: "ATest", methodName: "m", message: "boom" };
  const e = evaluate(deployed({ numTestsRun: 4, numFailures: 1, failures }));
  assert.equal(e.outcome, "failed");
  assert.ok(e.lines.includes("Test ATest.m: boom"));
});

test("evaluate: a failed deployment with passing tests is failed", () => {
  const json = deployed({ numTestsRun: 4, codeCoverageWarnings: { name: "A", message: "low" } });
  json.result.success = false;
  const e = evaluate(json);
  assert.equal(e.outcome, "failed");
  assert.ok(e.lines.includes("Coverage A: low"));
});

// Runs the script with a fake `sf` that prints `json` and records its arguments.
function runWithFakeSf(json) {
  const dir = mkdtempSync(join(tmpdir(), "relevant-"));
  const sf = join(dir, "sf");
  writeFileSync(sf, `#!/bin/sh\nprintf '%s\\n' "$@" > "${dir}/args"\ncat "${dir}/out.json"\n`);
  chmodSync(sf, 0o755);
  writeFileSync(join(dir, "out.json"), JSON.stringify(json));
  writeFileSync(join(dir, "files.json"), JSON.stringify([CLS]));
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
