#!/usr/bin/env node
// Runs only the Apex tests that relate to a pull request (issue #342).
//
//   plan  compares the change with a base commit. It selects "relevant" when the change to
//         the package folders is only added or modified Apex and LWC, else "all". It writes
//         the change to --files.
//   base  deploys every package folder, with the changed files as they are in the base commit.
//   run   deploys the change with the test level RunRelevantTests, as a dry run.
//
// The order matters. Salesforce drops a class from the selection when the org already has the
// same class. So the org must hold the base, and not the change, before "run".
//
// Run: node scripts/ci-org/relevant-tests.mjs plan --base <commit> [--head <commit>] --files <path>
//      node scripts/ci-org/relevant-tests.mjs base --files <path>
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
  rmSync,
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
 * Selects the tests for a change. Returns { tests, reason, sources, changes }: tests is
 * "relevant" or "all", sources holds the paths to deploy, and changes holds the changed files. Anything the test level may not
 * trace back to a test (metadata, a deleted class, the submodule) selects "all".
 */
export function plan(changes, packageDirs) {
  const all = (reason) => ({ tests: "all", reason, sources: [], changes: [] });
  const apex = new Set();
  const bundles = new Set();
  const inPackages = [];
  for (const { status, path } of changes) {
    if (CI_SETUP.some((re) => re.test(path))) return all(`${path} is part of the CI setup`);
    // A submodule change shows as the submodule folder, which holds a package folder.
    const inPackage = packageDirs.some(
      (dir) => path.startsWith(`${dir}/`) || dir.startsWith(`${path}/`),
    );
    if (!inPackage) continue;
    const bundle = path.match(/^.*\/lwc\/[^/]+(?=\/)/)?.[0];
    if (!bundle && !APEX.test(path)) return all(`${path} is not Apex or LWC`);
    if (status !== "A" && status !== "M") return all(`${path} has the change type ${status}`);
    if (bundle) bundles.add(bundle);
    else apex.add(path.replace(/-meta\.xml$/, ""));
    inPackages.push({ status, path });
  }
  if (apex.size === 0) return all("the change has no Apex");
  return {
    tests: "relevant",
    reason: `the change to the package folders is only Apex and LWC (${apex.size} Apex files)`,
    sources: [...apex, ...bundles].sort(),
    changes: inPackages,
  };
}

/**
 * Reads the `sf project deploy start --json` output. Returns { outcome, lines }: outcome is
 * "passed", "failed" or "none". "none" is a good deployment with a selection that cannot be
 * trusted: it ran no test, or the org already had one of the classes. The caller must run all
 * tests, so that such a run is never green.
 *
 * Salesforce fails the deployment when the selected tests cover less than 75% of one class.
 * That alone is "passed" with a warning: the project gate is the org-wide coverage of the
 * nightly run, and some classes are below 75% with all tests too.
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
  const same = list(r?.files).filter((f) => /^Apex/.test(f.type) && f.state === "Unchanged");
  const unchanged = [...new Set(same.map((f) => f.fullName))];
  lines.push(...unchanged.map((name) => `The org already had this version of ${name}`));
  const noFailure =
    failures.length === 0 &&
    list(r?.details?.componentFailures).length === 0 &&
    Number(r?.numberComponentErrors ?? 0) === 0 &&
    Number(r?.numberTestErrors ?? 0) === 0;
  const onlyCoverage =
    r?.done === true &&
    r?.status === "Failed" &&
    !r?.errorMessage &&
    warnings.length > 0 &&
    ran > 0 &&
    ran === Number(r?.numberTestsTotal);
  const good = noFailure && ((json?.status === 0 && r?.success === true) || onlyCoverage);
  if (!good) return { outcome: "failed", lines };
  return { outcome: ran > 0 && unchanged.length === 0 ? "passed" : "none", lines };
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
  const gone = result.sources.find((f) => !existsSync(f));
  if (gone) result = { ...plan([], []), reason: `${gone} is not in the checked-out code` };
  const { sources, changes } = result;
  writeFileSync(files, JSON.stringify({ base, sources, changes }));
  output(env, "tests", result.tests);
  summary(env, "Apex test selection", [`Tests: ${result.tests}, because ${result.reason}.`]);
}

function readPlan(files) {
  const saved = JSON.parse(readFileSync(files, "utf8"));
  if (saved.sources.length === 0) throw new Error("The plan has no file to deploy.");
  return saved;
}

function deployBase({ files }) {
  const { base, changes } = readPlan(files);
  const git = (...args) => execFileSync("git", args, { stdio: "inherit" });
  const paths = changes.map((c) => c.path);
  const modified = changes.filter((c) => c.status === "M").map((c) => c.path);
  let status;
  try {
    if (modified.length > 0) git("checkout", base, "--", ...modified);
    for (const c of changes) if (c.status === "A") rmSync(c.path, { force: true });
    status = spawnSync(
      "sf",
      ["project", "deploy", "start", "--target-org", "ci", "--ignore-conflicts", "--wait", "60"],
      { stdio: "inherit" },
    ).status;
  } finally {
    git("checkout", "HEAD", "--", ...paths);
  }
  if (status !== 0) throw new Error("The deployment of the base failed.");
}

function runTests({ files, result }, env) {
  const { sources } = readPlan(files);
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
  for (const line of lines.filter((l) => l.startsWith("Coverage "))) console.log(`::warning::${line}`);
  output(env, "run_all", outcome === "none");
  if (outcome === "none") console.log("::warning::The selection cannot be trusted. Running all tests.");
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
  if (args.command === "base" && args.files) return deployBase(args);
  if (args.command === "run" && args.files && args.result) return runTests(args, env);
  throw new Error("Usage: relevant-tests.mjs plan --base <commit> [--head <commit>] --files <path> | base --files <path> | run --files <path> --result <path>");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(`::error::${error.message}`);
    process.exit(1);
  }
}
