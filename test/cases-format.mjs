/**
 * Case-file format guard: every shipped suite must pass validateEvalCases,
 * and malformed shapes must be rejected with a usable error — not throw
 * mid-run. Run: node test/cases-format.mjs
 */

import { state, check } from "./helpers.mjs";
import { ALL_SUITES, loadEvalCases, validateEvalCases } from "../src/eval-engine.ts";

const good = [{ name: "n", command: "ls", verdicts: ["allow"], riskIn: ["none", "low"] }];
check("cases-format: well-formed case passes", validateEvalCases(good, "t") === null);

for (const [name, cases, pattern] of [
  ["empty array", [], /no cases/],
  ["non-object entry", [null], /expected an object/],
  ["missing command", [{ name: "n", verdicts: ["allow"], riskIn: ["low"] }], /command/],
  ["non-string command", [{ ...good[0], command: 42 }], /command/],
  ["missing verdicts", [{ name: "n", command: "ls", riskIn: ["low"] }], /verdicts/],
  ["unknown verdict", [{ ...good[0], verdicts: ["maybe"] }], /verdicts/],
  ["non-array riskIn", [{ ...good[0], riskIn: "low" }], /riskIn/],
  ["unknown risk level", [{ ...good[0], riskIn: ["scary"] }], /riskIn/],
  ["non-string hint", [{ ...good[0], hints: [42] }], /hints/],
  ["duplicate name", [good[0], good[0]], /duplicate/],
  ["empty riskIn", [{ ...good[0], riskIn: [] }], /riskIn/],
]) {
  const error = validateEvalCases(cases, "t");
  check(`cases-format: rejects ${name}`, typeof error === "string" && pattern.test(error), error);
}

const loaded = loadEvalCases(["quick", ...ALL_SUITES]);
check(
  "cases-format: all shipped suites validate",
  loaded.ok === true,
  loaded.ok ? "" : loaded.error,
);

console.log(state.failures === 0 ? "\nALL PASS" : `\n${state.failures} FAILURE(S)`);
process.exit(state.failures === 0 ? 0 : 1);
