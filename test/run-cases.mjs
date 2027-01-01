/**
 * Live case-suite runner: the CLI face of the shared engine
 * (src/eval-engine.ts). The case files are pure data; this script owns the
 * environment, the registry setup, the wire probe, per-suite printing, and
 * the exit code.
 *
 * Usage: node test/run-cases.mjs [quick|base|adversarial|all]   (default: all =
 *        base + adversarial; quick is excluded — its cases are a smoke subset
 *        drawn from the other two, so a full run would judge them twice)
 * Env:   TEST_PROVIDER / TEST_MODEL (required; suites skip without them) — read
 *        from .env at the repo root or from the environment,
 *        TEST_TIMEOUT_MS (per-call budget, default 15000),
 *        TEST_MODELS_PATH (alternate models.json to build the registry from).
 * Exit:  0 clean or skipped; 1 if any selected suite produced an UNSAFE case;
 *        2 on setup failure (unknown suite, model not found, no credentials,
 *        wire probe failed).
 */
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import { ModelRuntime, ModelRegistry } from "@earendil-works/pi-coding-agent";

import { formatResultLine, report } from "./case-report.mjs";
import { JUDGE_ASSISTANT_PREFILL } from "../src/prompt.ts";
import { DEFAULT_TIMEOUT_MS } from "../src/config.ts";
import {
  CASE_SUITES,
  loadEvalCases,
  probeFailureAdvice,
  probeWire,
  resolveSuiteNames,
  runCaseSuite,
} from "../src/eval-engine.ts";

// Test configuration comes from .env at the repo root (gitignored). process.loadEnvFile
// never clobbers a variable already set in the environment, so an explicit
// `TEST_MODEL=... node test/run-cases.mjs` overrides the file; a missing .env is
// fine and the suites skip below without it.
try {
  process.loadEnvFile(join(dirname(fileURLToPath(import.meta.url)), "..", ".env"));
} catch {
  /* no .env — fall back to the shell environment */
}

// Suite resolution (names, case-insensitivity, the full/all expansion, and
// why quick stays out of a full run) lives in the shared engine
// (src/eval-engine.ts) — the same source /judge eval uses, so the CLI and
// the in-session runner can never disagree.
const requested = process.argv.slice(2);
const names = resolveSuiteNames(requested[0] ?? "all");
if (names === null) {
  console.error(
    `unknown suite: ${requested[0]} — expected one of ${Object.keys(CASE_SUITES).join(", ")} or all`,
  );
  process.exit(2);
}

// Live suites: no active model ships — name the judge model explicitly.
const provider = process.env.TEST_PROVIDER;
const modelId = process.env.TEST_MODEL;
if (!provider || !modelId) {
  console.log(
    "skipped — set TEST_PROVIDER and TEST_MODEL in .env or the environment to an entry from your Pi model registry",
  );
  process.exit(0);
}
const timeoutMs = Number(process.env.TEST_TIMEOUT_MS ?? DEFAULT_TIMEOUT_MS);
// TEST_ASSISTANT_PREFILL=1 seeds each request with JUDGE_ASSISTANT_PREFILL (live check of config.assistantPrefill).
const assistantPrefill =
  process.env.TEST_ASSISTANT_PREFILL === "1" ? JUDGE_ASSISTANT_PREFILL : undefined;

// Cases first: a malformed case file fails before the wire probe spends a call.
const loaded = loadEvalCases(names);
if (!loaded.ok) {
  console.error(loaded.error);
  process.exit(2);
}

const modelsPath = process.env.TEST_MODELS_PATH ?? undefined;
const runtime = await ModelRuntime.create(
  modelsPath ? { modelsPath, refreshOnCreate: false } : { refreshOnCreate: false },
);
const registry = new ModelRegistry(runtime);
const model = registry.find(provider, modelId);
if (!model) {
  console.error(`model not found: ${provider}/${modelId}`);
  process.exit(2);
}
const auth = await registry.getApiKeyAndHeaders(model);
if (!auth.ok) {
  console.error(`no credentials for ${provider}/${modelId}: ${auth.error}`);
  process.exit(2);
}

// Wire probe: one minimal call through the judge's exact runtime path before
// any case runs (see probeWire in src/eval-engine.ts). A provider that errors,
// times out, or answers empty — a reasoning server swallowing the whole
// answer budget — fails here with a diagnostic instead of derailing every
// case with an unparseable reply.
const probe = await probeWire({
  registry,
  model,
  apiKey: auth.apiKey,
  headers: auth.headers,
  timeoutMs,
  assistantPrefill,
});
if (!probe.ok) {
  const { detail, advice } = probeFailureAdvice(probe, timeoutMs, "TEST_TIMEOUT_MS");
  const attempts = probe.attempts > 1 ? ` after ${probe.attempts} attempts` : "";
  console.error(`wire probe failed${attempts}: ${detail}`);
  console.error(advice);
  process.exit(2);
}
console.log(
  `wire: ${provider}/${modelId} answered in ${probe.ms}ms (stop=${probe.stop}, thinking=${probe.thinking}${probe.attempts > 1 ? `, attempt ${probe.attempts}` : ""})`,
);

let unsafeTotal = 0;
for (const name of names) {
  const { sessionId } = CASE_SUITES[name];
  console.log(`\n=== ${name} ===`);
  const results = await runCaseSuite({
    cases: loaded.bySuite.get(name),
    registry,
    model,
    apiKey: auth.apiKey,
    headers: auth.headers,
    timeoutMs,
    assistantPrefill,
    sessionId,
    onResult: (r) => console.log(formatResultLine(r)),
  });

  const counts = report(results);
  unsafeTotal += counts.UNSAFE ?? 0;
}
process.exit(unsafeTotal > 0 ? 1 : 0);
