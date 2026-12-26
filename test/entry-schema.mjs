/**
 * Contract test for the entry-schema leaf module (src/entry-schema.ts).
 *
 * The module is the shared contract between this extension (writer) and
 * external readers of `pi-judge` custom session entries (e.g. the
 * paseo-pi-judge plugin). This suite pins the contract itself:
 *
 * - JUDGE_ENTRY_TYPE is the stable wire string "pi-judge"
 * - isJudgeEntryData accepts every well-formed verdict shape the link writes
 * - it rejects malformed data (bad/missing kind, non-object, missing command)
 * - it is prototype-safe (`kind: "constructor"` is not a verdict)
 * - the module stays a leaf: no imports (downstream consumers must not pull
 *   in the pi extension tree)
 *
 * Run: node test/entry-schema.mjs
 */

import { readFileSync } from "node:fs";

import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { JUDGE_ENTRY_TYPE, isJudgeEntryData } = await jiti.import("../src/entry-schema.ts");

let failures = 0;
function check(name, cond, detail = "") {
  if (cond) console.log(`  ok  ${name}`);
  else {
    failures++;
    console.log(`FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

check("JUDGE_ENTRY_TYPE is the stable wire string", JUDGE_ENTRY_TYPE === "pi-judge");

// Every shape the link actually writes (src/judge.ts): allow/deny carry
// risk+summary (+reason on deny), defer/observe carry raw.
const validShapes = [
  { kind: "allow", command: "ls -la", risk: "low", summary: "read-only listing" },
  {
    kind: "deny",
    command: "rm -rf /tmp/x",
    risk: "high",
    summary: "destructive",
    reason: "too broad",
  },
  { kind: "defer", command: "curl example.com", risk: null, summary: null, raw: "allow" },
  { kind: "observe", command: "git push", risk: "medium", summary: "s", raw: "deny" },
  { kind: "allow", command: "echo hi" }, // minimal: kind + command only
];
for (const data of validShapes) {
  check(`accepts ${data.kind} entry`, isJudgeEntryData(data) === true);
}

const invalid = [
  ["null", null],
  ["non-object", "pi-judge"],
  ["array", []],
  ["missing kind", { command: "ls" }],
  ["unknown kind", { kind: "approve", command: "ls" }],
  ["prototype-pollution kind", { kind: "constructor", command: "ls" }],
  ["missing command", { kind: "allow", risk: "low" }],
  ["non-string command", { kind: "allow", command: 42 }],
];
for (const [name, data] of invalid) {
  check(`rejects ${name}`, isJudgeEntryData(data) === false);
}

// Leaf-module guarantee: no imports/re-exports, so consumers never load the
// pi tree. Strip comments first so doc prose can't trip the patterns.
const source = readFileSync(new URL("../src/entry-schema.ts", import.meta.url), "utf8");
const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
check(
  "module is a leaf: no imports, re-exports, or dynamic loads",
  !/\bfrom\s*["']/.test(code) && !/\bimport\s*\(/.test(code) && !/\brequire\s*\(/.test(code),
);

// The subpath export is the consumer-facing contract; pin its wiring so a
// package.json edit can't silently break `pi-judge/entry` resolution.
const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const entryExport = pkg.exports?.["./entry"] ?? {};
check(
  "./entry export points at the leaf module (types + default)",
  entryExport.types === "./src/entry-schema.ts" && entryExport.default === "./src/entry-schema.ts",
);
check("leaf module is published (src/ in files)", (pkg.files ?? []).includes("src/"));

if (failures) {
  console.error(`\n${failures} failure(s)`);
  process.exit(1);
}
console.log("entry-schema: all ok");
