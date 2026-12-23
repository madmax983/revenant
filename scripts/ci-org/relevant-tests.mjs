#!/usr/bin/env node
// Runs only the Apex tests that relate to a pull request (issue #342).
//
//   plan  compares the change with a base commit. It selects "relevant" when the change to
//         the package folders is only added or modified Apex, else "all". It writes the
//         changed Apex files to --files.
//   run   deploys those files with the test level RunRelevantTests. The level looks at the
//         components in the deployment, so the deployment must hold only the change. It is a
//         dry run: the workflow has already deployed everything.
//
// Run: node scripts/ci-org/relevant-tests.mjs plan --base <commit> [--head <commit>] --files <path>
//      node scripts/ci-org/relevant-tests.mjs run --files <path> --result <path>
// Env: GITHUB_OUTPUT, GITHUB_STEP_SUMMARY (both optional).
import { execFileSync, spawnSync } from "node:child_process";
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

const APEX = /\.(cls|trigger)(-meta\.xml)?$/;
/** Files that decide what a CI org is, or how the tests run. A change here runs all tests. */
const CI_SETUP = [
  /^\.github\/workflows\/apex-tests\.yml$/,
  /^\.github\/actions\//,
  /^scripts\/ci-org\//,
  /^config\/project-scratch-def\.json$/,
  /^sfdx-project\.json$/,
  /^\.forceignore$/,
  /^\.gitmodules$/,
];

/** Parses `git diff --name-status -z --no-renames`. Returns [{ status, path }]. */
export function parseDiff(text) {
  const parts = text.split("\0").filter(Boolean);
  const out = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    out.push({ status: parts[i], path: parts[i + 1] });
  }
  return out;
}

/**
 * Selects the tests for a change. Returns { tests, reason, files }: tests is "relevant" or
 * "all", and files holds the Apex source files to deploy. Anything the test level may not
 * trace back to a test (metadata, a deleted class, the submodule) selects "all".
 */
export function plan(changes, packageDirs) {
  const all = (reason) => ({ tests: "all", reason, files: [] });
  const files = new Set();
  for (const { status, path } of changes) {
    if (CI_SETUP.some((re) => re.test(path))) return all(`${path} is part of the CI setup`);
    // A submodule change shows as the submodule folder, which holds a package folder.
    const inPackage = packageDirs.some(
      (dir) => path.startsWith(`${dir}/`) || dir.startsWith(`${path}/`),
    );
    // LWC has its own Jest job, and no Apex test depends on it.
    if (!inPackage || /\/lwc\//.test(path)) continue;
    if (!APEX.test(path)) return all(`${path} is not Apex`);
    if (status !== "A" && status !== "M") return all(`${path} has the change type ${status}`);
    files.add(path.replace(/-meta\.xml$/, ""));
  }
  if (files.size === 0) return all("the change has no Apex");
  return {
    tests: "relevant",
    reason: `the change to the package folders is only Apex (${files.size} files)`,
    files: [...files].sort(),
  };
}

/**
 * Reads the `sf project deploy start --json` output. Returns { outcome, lines }: outcome is
 * "passed", "failed" or "none". "none" is a good deployment that ran no test: the caller
 * must run all tests, so that such a run is never green.
 */
export function evaluate(json) {
  const r = json?.result;
  const tests = r?.details?.runTestResult ?? {};
  const list = (v) => (v == null ? [] : Array.isArray(v) ? v : [v]);
  const ran = Number(tests.numTestsRun ?? r?.numberTestsCompleted ?? 0);
  const failures = list(tests.failures);
  const warnings = list(tests.codeCoverageWarnings);
  const lines = [
    `Deployment: ${r?.status ?? json?.name ?? "no result"}`,
    `Tests run: ${ran}, failing: ${Number(tests.numFailures ?? failures.length)}`,
    `Test time: ${Math.round(Number(tests.totalTime ?? 0) / 1000)} s`,
    ...(r ? [] : [`Error: ${json?.message ?? "the CLI printed no JSON"}`]),
    ...list(r?.details?.componentFailures).map((f) => `Component ${f.fullName}: ${f.problem}`),
    ...failures.map((f) => `Test ${f.name}.${f.methodName}: ${f.message}`),
    ...warnings.map((w) => `Coverage ${w.name ?? ""}: ${w.message}`),
  ];
  const good = json?.status === 0 && r?.success === true && failures.length === 0;
  if (!good) return { outcome: "failed", lines };
  return { outcome: ran > 0 ? "passed" : "none", lines };
}

function output(env, name, value) {
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `${name}=${value}\n`);
}

function summary(env, title, lines) {
  console.log(lines.join("\n"));
  if (env.GITHUB_STEP_SUMMARY) {
    appendFileSync(env.GITHUB_STEP_SUMMARY, `### ${title}\n\n${lines.join("\n\n")}\n`);
  }
}

function runPlan({ base, head = "HEAD", files }, env) {
  // git would read a value that starts with "-" as an option.
  if (!base || base.startsWith("-") || head.startsWith("-")) {
    throw new Error("plan needs --base <commit>.");
  }
  const diff = execFileSync(
    "git",
    ["diff", "--name-status", "-z", "--no-renames", base, head, "--"],
    { encoding: "utf8", maxBuffer: 1 << 28 },
  );
  const project = JSON.parse(readFileSync("sfdx-project.json", "utf8"));
  let result = plan(parseDiff(diff), project.packageDirectories.map((d) => d.path));
  // --head selects the files, but the deployment uses the checked-out code.
  const gone = result.files.find((f) => !existsSync(f));
  if (gone) result = { tests: "all", reason: `${gone} is not in the checked-out code`, files: [] };
  writeFileSync(files, JSON.stringify(result.files));
  output(env, "tests", result.tests);
  summary(env, "Apex test selection", [`Tests: ${result.tests}, because ${result.reason}.`]);
}

function runTests({ files, result }, env) {
  const sources = JSON.parse(readFileSync(files, "utf8"));
  if (sources.length === 0) throw new Error("run needs at least one Apex file.");
  mkdirSync(dirname(result), { recursive: true });
  // The JSON goes to the file directly. With coverage it can be too large for a pipe buffer.
  const fd = openSync(result, "w");
  try {
    spawnSync(
      "sf",
      [
        ...["project", "deploy", "start", "--target-org", "ci", "--dry-run"],
        ...["--ignore-conflicts", "--test-level", "RunRelevantTests", "--wait", "60", "--json"],
        ...sources.flatMap((f) => ["--source-dir", f]),
      ],
      { stdio: ["ignore", fd, "inherit"] },
    );
  } finally {
    closeSync(fd);
  }
  let json = null;
  try {
    json = JSON.parse(readFileSync(result, "utf8"));
  } catch {
    // evaluate() reports a missing result as a failure.
  }
  const { outcome, lines } = evaluate(json);
  summary(env, "Relevant Apex tests", lines);
  output(env, "run_all", outcome === "none");
  if (outcome === "none") console.log("::warning::No relevant test ran. Running all tests.");
  if (outcome === "failed") throw new Error("The relevant Apex tests did not pass.");
}

export function parseArgs(argv) {
  const [command, ...rest] = argv;
  const out = { command };
  for (let i = 0; i < rest.length; i += 2) {
    const key = {
      "--base": "base",
      "--head": "head",
      "--files": "files",
      "--result": "result",
    }[rest[i]];
    if (!key || rest[i + 1] === undefined) throw new Error(`Bad argument: ${rest[i]}`);
    out[key] = rest[i + 1];
  }
  return out;
}

export function main(argv, env = process.env) {
  const args = parseArgs(argv);
  if (args.command === "plan" && args.files) return runPlan(args, env);
  if (args.command === "run" && args.files && args.result) return runTests(args, env);
  throw new Error("Usage: relevant-tests.mjs plan --base <commit> [--head <commit>] --files <path> | run --files <path> --result <path>");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(`::error::${error.message}`);
    process.exit(1);
  }
}
