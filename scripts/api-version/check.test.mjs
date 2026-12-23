import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { findMismatches } from "./check.mjs";

function project(t, files) {
  const root = mkdtempSync(join(tmpdir(), "api-version-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "force-app/classes"), { recursive: true });
  mkdirSync(join(root, "examples"));
  writeFileSync(join(root, "sfdx-project.json"), '{"sourceApiVersion":"67.0"}');
  for (const [name, body] of Object.entries(files)) writeFileSync(join(root, name), body);
  return root;
}
const meta = (v) => `<ApexClass><apiVersion>${v}</apiVersion></ApexClass>`;

test("passes when every file is on the project version", (t) => {
  const root = project(t, {
    "force-app/classes/A.cls-meta.xml": meta("67.0"),
    "examples/B.trigger-meta.xml": meta("67.0"),
    "force-app/F.field-meta.xml": "<CustomField/>",
  });
  assert.deepEqual(findMismatches(root), { expected: "67.0", checked: 2, mismatches: [] });
});

test("reports older, newer and missing versions in both folders", (t) => {
  const root = project(t, {
    "force-app/classes/Old.cls-meta.xml": meta("60.0"),
    "force-app/classes/None.cls-meta.xml": "<ApexClass/>",
    "examples/New.trigger-meta.xml": meta("68.0"),
  });
  const found = findMismatches(root).mismatches.map(({ file, version }) => `${file} ${version}`);
  assert.deepEqual(found.sort(), [
    "examples/New.trigger-meta.xml 68.0",
    "force-app/classes/None.cls-meta.xml none",
    "force-app/classes/Old.cls-meta.xml 60.0",
  ]);
});
