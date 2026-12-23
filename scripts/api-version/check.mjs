// Every apiVersion in force-app and examples must equal sourceApiVersion in sfdx-project.json.
// A file on an older version runs with older Apex rules: before 67.0, SOQL and DML with no
// access mode run in system mode, and a class with no sharing declaration can skip sharing.
// lib/ is a submodule with its own version, so it is not checked. No org needed.
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const DIRS = ["force-app", "examples"];

/** Returns the files whose apiVersion differs: [{ file, version }], and the count checked. */
export function findMismatches(root) {
  const expected = JSON.parse(readFileSync(join(root, "sfdx-project.json"), "utf8")).sourceApiVersion;
  const mismatches = [];
  let checked = 0;
  for (const dir of DIRS) {
    for (const entry of readdirSync(join(root, dir), { recursive: true })) {
      if (!entry.endsWith("-meta.xml")) continue;
      const path = join(root, dir, entry);
      const version = readFileSync(path, "utf8").match(/<apiVersion>\s*([^<\s]+)\s*<\/apiVersion>/)?.[1];
      // Only some metadata types have an API version, but every class and trigger must.
      if (!version && !/\.(cls|trigger)-meta\.xml$/.test(entry)) continue;
      checked++;
      if (version !== expected) mismatches.push({ file: relative(root, path), version: version ?? "none" });
    }
  }
  return { expected, checked, mismatches };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { expected, checked, mismatches } = findMismatches(fileURLToPath(new URL("../..", import.meta.url)));
  for (const { file, version } of mismatches) console.error(`${file}: ${version}, expected ${expected}`);
  if (mismatches.length || !checked) {
    console.error(`${mismatches.length} of ${checked} files are not on API ${expected}.`);
    process.exit(1);
  }
  console.log(`${checked} files are on API ${expected}.`);
}
