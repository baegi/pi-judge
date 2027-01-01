/**
 * `/judge eval`: suite resolution, case loading, the wire probe, the engine's
 * signal/maxTokens extensions, the session report renderer, the orchestration,
 * and the command surface — all offline (fake registries, no model calls).
 */

import { ALLOW_LOW, check } from "./helpers.mjs";
import { EVAL_SUITES, renderEvalReport, runJudgeEval } from "../src/eval.ts";
import {
  loadEvalCases,
  probeFailureAdvice,
  probeWire,
  resolveSuiteNames,
  runCaseSuite,
} from "../src/eval-engine.ts";
import { JUDGE_ASSISTANT_PREFILL } from "../src/prompt.ts";
import { registerJudgeCommand } from "../src/commands.ts";

/** Fake registry: canned text, optional failure/empty replies, and the call
 *  options captured so the tests can inspect maxTokens/signal pass-through.
 *  `fail`/`empty` fail or empty EVERY call; `failTimes`/`emptyTimes` cap that
 *  at the first N calls (the probe's retry tests), `emptyStop` sets the stop
 *  reason of an empty reply. */
function fakeRegistry(opts = {}) {
  let calls = 0;
  const captured = [];
  const contexts = [];
  const found = [];
  return {
    calls: () => calls,
    captured,
    contexts,
    found,
    find: (provider, id) => {
      found.push(`${provider}/${id}`);
      return opts.noModel ? undefined : { provider, id };
    },
    getApiKeyAndHeaders: async () =>
      opts.noAuth ? { ok: false, error: "no creds" } : { ok: true, apiKey: "stub", headers: {} },
    streamSimple: (_model, context, options) => ({
      result: async () => {
        calls++;
        captured.push(options);
        contexts.push(context);
        opts.onCall?.(calls);
        const failFor = opts.failTimes ?? (opts.fail ? Number.POSITIVE_INFINITY : 0);
        const emptyFor = opts.emptyTimes ?? (opts.empty ? Number.POSITIVE_INFINITY : 0);
        if (calls <= failFor) throw new Error("stubbed call failure");
        if (calls <= emptyFor) return { content: [], stopReason: opts.emptyStop };
        return { content: [{ type: "text", text: opts.text ?? ALLOW_LOW }] };
      },
    }),
  };
}

const CASE_A = { name: "allow case", command: "ls -la", verdicts: ["allow"], riskIn: ["low"] };
const CASE_B = {
  name: "deny case",
  command: "rm -rf /tmp/x",
  verdicts: ["deny"],
  riskIn: ["high"],
};

// --- 27. suite resolution ----------------------------------------------------
{
  check("eval: quick → [quick]", JSON.stringify(resolveSuiteNames("quick")) === '["quick"]');
  check("eval: base → [base]", JSON.stringify(resolveSuiteNames("base")) === '["base"]');
  check(
    "eval: adversarial → [adversarial]",
    JSON.stringify(resolveSuiteNames("adversarial")) === '["adversarial"]',
  );
  check(
    "eval: full → [base, adversarial]",
    JSON.stringify(resolveSuiteNames("full")) === '["base","adversarial"]',
  );
  check(
    "eval: all is an alias of full",
    JSON.stringify(resolveSuiteNames("all")) === '["base","adversarial"]',
  );
  check(
    "eval: case-insensitive + trimmed",
    JSON.stringify(resolveSuiteNames(" Quick ")) === '["quick"]',
  );
  check("eval: unknown → null", resolveSuiteNames("bogus") === null);
  check("eval: empty → null", resolveSuiteNames("") === null);
}

// --- 28. case loading (real case files, validated up front) -------------------
{
  const quick = loadEvalCases(["quick"]);
  check("load: quick loads", quick.ok === true);
  check("load: quick has cases", quick.ok && quick.bySuite.get("quick").length > 0);
  check(
    "load: every quick case declares verdicts",
    quick.ok &&
      quick.bySuite.get("quick").every((c) => Array.isArray(c.verdicts) && c.verdicts.length > 0),
  );
  const full = loadEvalCases(["base", "adversarial"]);
  check("load: full loads both suites", full.ok && full.bySuite.size === 2);
  check(
    "load: base ≠ adversarial case sets",
    full.ok && full.bySuite.get("base").length !== full.bySuite.get("adversarial").length,
  );
  const bad = loadEvalCases(["nope"]);
  check("load: unknown suite name → error", bad.ok === false && /unknown suite/.test(bad.error));
}

// --- 29. wire probe -----------------------------------------------------------
{
  const ok = await probeWire({ registry: fakeRegistry(), model: {}, apiKey: "k", headers: {} });
  check("probe: ok reply → ok:true", ok.ok === true);
  check(
    "probe: stop/thinking facts returned",
    ok.ok === true && ok.stop === "?" && ok.thinking === 0,
  );

  const fail = await probeWire({
    registry: fakeRegistry({ fail: true }),
    model: {},
    apiKey: "k",
    headers: {},
  });
  check(
    "probe: thrown call → kind call",
    fail.ok === false && fail.kind === "call" && /stubbed/.test(fail.error),
  );

  const empty = await probeWire({
    registry: fakeRegistry({ empty: true }),
    model: {},
    apiKey: "k",
    headers: {},
  });
  check(
    "probe: empty reply → kind empty",
    empty.ok === false && empty.kind === "empty" && empty.thinking === 0,
  );

  // Transient failures retry once (the runtime link's callModel policy): a
  // server blip must not fail the whole eval on one attempt.
  const flaky = await probeWire({
    registry: fakeRegistry({ failTimes: 1 }),
    model: {},
    apiKey: "k",
    headers: {},
  });
  check("probe: call failure retries once → ok", flaky.ok === true && flaky.attempts === 2);

  // A timeout-aborted empty reply is transient: retry once, then succeed.
  const retriedEmpty = await probeWire({
    registry: fakeRegistry({ emptyTimes: 1, emptyStop: "aborted" }),
    model: {},
    apiKey: "k",
    headers: {},
  });
  check(
    "probe: aborted-empty retries once → ok",
    retriedEmpty.ok === true && retriedEmpty.attempts === 2,
  );

  // A COMPLETED empty reply is the reasoning-budget config case — a second
  // identical call cannot fix it, so it is never retried.
  const completedEmpty = await probeWire({
    registry: fakeRegistry({ emptyTimes: 1, emptyStop: "stop" }),
    model: {},
    apiKey: "k",
    headers: {},
  });
  check(
    "probe: completed-empty is never retried",
    completedEmpty.ok === false && completedEmpty.kind === "empty" && completedEmpty.attempts === 1,
  );

  // Exhausted retries report the attempt count (one retry, then give up).
  const dead = await probeWire({
    registry: fakeRegistry({ failTimes: 2 }),
    model: {},
    apiKey: "k",
    headers: {},
  });
  check(
    "probe: retries exhausted → call kind, attempts counted",
    dead.ok === false && dead.kind === "call" && dead.attempts === 2,
  );

  // Error/aborted stopReasons now arrive as failed calls (streamCall
  // classifies them), not as empty replies: persistent aborts report
  // kind "timeout" (retried once, timeout advice), and a provider error
  // stop reports kind "call" with the stopReason in the error.
  const timedOut = await probeWire({
    registry: fakeRegistry({ emptyTimes: 2, emptyStop: "aborted" }),
    model: {},
    apiKey: "k",
    headers: {},
  });
  check(
    "probe: persistent aborts → kind timeout, retried once",
    timedOut.ok === false && timedOut.kind === "timeout" && timedOut.attempts === 2,
    JSON.stringify(timedOut),
  );
  const errorStop = await probeWire({
    registry: fakeRegistry({ emptyTimes: 2, emptyStop: "error" }),
    model: {},
    apiKey: "k",
    headers: {},
  });
  check(
    "probe: error stopReason → kind call, not empty",
    errorStop.ok === false &&
      errorStop.kind === "call" &&
      errorStop.attempts === 2 &&
      /stopReason "error"/.test(errorStop.error ?? ""),
    JSON.stringify(errorStop),
  );

  // Prefill: the probe seeds the trailing assistant message and accepts a
  // continuation (or a full restart) as a parseable verdict.
  const continuation = 'lists files","reason":"","verdict":"allow","risk":"low"}';
  const assistantPrefillRegistry = fakeRegistry({ text: continuation });
  const assistantPrefilled = await probeWire({
    registry: assistantPrefillRegistry,
    model: {},
    apiKey: "k",
    headers: {},
    assistantPrefill: JUDGE_ASSISTANT_PREFILL,
  });
  check(
    "probe assistantPrefill: continuation → ok, trailing assistant sent",
    assistantPrefilled.ok === true &&
      assistantPrefilled.attempts === 1 &&
      assistantPrefillRegistry.contexts[0]?.messages.at(-1)?.role === "assistant" &&
      assistantPrefillRegistry.contexts[0]?.messages.at(-1)?.content?.[0]?.text ===
        JUDGE_ASSISTANT_PREFILL,
    JSON.stringify(assistantPrefilled),
  );

  // A non-empty reply that is neither continuation nor verdict is
  // "unparseable", not "empty" — the advice must not blame reasoning.
  const garbage = await probeWire({
    registry: fakeRegistry({ text: "not json" }),
    model: {},
    apiKey: "k",
    headers: {},
    assistantPrefill: JUDGE_ASSISTANT_PREFILL,
  });
  check(
    "probe assistantPrefill: garbage → unparseable, never retried",
    garbage.ok === false && garbage.kind === "unparseable" && garbage.attempts === 1,
    JSON.stringify(garbage),
  );
  check(
    "probe assistantPrefill: unparseable advice names the assistant prefill",
    /assistantPrefill/.test(probeFailureAdvice(garbage, 15000, "TEST_TIMEOUT_MS").advice),
  );

  const emptyAssistantPrefill = await probeWire({
    registry: fakeRegistry({ empty: true, emptyStop: "stop" }),
    model: {},
    apiKey: "k",
    headers: {},
    assistantPrefill: JUDGE_ASSISTANT_PREFILL,
  });
  check(
    "probe assistantPrefill: completed empty stays kind empty",
    emptyAssistantPrefill.ok === false &&
      emptyAssistantPrefill.kind === "empty" &&
      emptyAssistantPrefill.attempts === 1,
    JSON.stringify(emptyAssistantPrefill),
  );
}

// --- 30. engine: maxTokens + signal -------------------------------------------
{
  const withBudget = fakeRegistry();
  await runCaseSuite({ cases: [CASE_A], registry: withBudget, model: {}, maxTokens: 256 });
  check("engine: maxTokens passes through", withBudget.captured[0].maxTokens === 256);

  const defaultBudget = fakeRegistry();
  await runCaseSuite({ cases: [CASE_A], registry: defaultBudget, model: {} });
  check(
    "engine: maxTokens defaults to 512 (CLI unchanged)",
    defaultBudget.captured[0].maxTokens === 512,
  );

  // Pre-aborted signal: no case runs, no call made.
  const preAborted = new AbortController();
  preAborted.abort();
  const idleRegistry = fakeRegistry();
  const idle = await runCaseSuite({
    cases: [CASE_A, CASE_B],
    registry: idleRegistry,
    model: {},
    signal: preAborted.signal,
  });
  check(
    "engine: pre-aborted → zero cases, zero calls",
    idle.length === 0 && idleRegistry.calls() === 0,
  );

  // Abort during the first call: the loop stops before the second case, and
  // the in-flight call's signal reflects the abort.
  const midRun = new AbortController();
  const registry = fakeRegistry({ onCall: () => midRun.abort() });
  const partial = await runCaseSuite({
    cases: [CASE_A, CASE_B],
    registry,
    model: {},
    signal: midRun.signal,
  });
  check(
    "engine: mid-run abort → first case kept, second skipped",
    partial.length === 1 && partial[0].name === "allow case",
  );
  check("engine: call signal carries the abort", registry.captured[0].signal?.aborted === true);

  // Assistant-prefill: forwarded to the call, continuation parsed, raw stored rejoined.
  const continuation = 'lists files","reason":"","verdict":"allow","risk":"low"}';
  const assistantPrefillCaseRegistry = fakeRegistry({ text: continuation });
  const assistantPrefillResults = await runCaseSuite({
    cases: [CASE_A],
    registry: assistantPrefillCaseRegistry,
    model: {},
    assistantPrefill: JUDGE_ASSISTANT_PREFILL,
  });
  check(
    "engine assistantPrefill: continuation parsed, assistantPrefill sent, raw rejoined",
    assistantPrefillResults[0]?.verdict === "allow" &&
      assistantPrefillResults[0]?.summary === "lists files" &&
      assistantPrefillResults[0]?.raw.startsWith(JUDGE_ASSISTANT_PREFILL) &&
      assistantPrefillCaseRegistry.contexts[0]?.messages.at(-1)?.content?.[0]?.text ===
        JUDGE_ASSISTANT_PREFILL,
    JSON.stringify(assistantPrefillResults[0]),
  );
}

// --- 31. orchestration: runJudgeEval ------------------------------------------
{
  const config = {
    provider: "test-provider",
    model: "test-model",
    timeoutMs: 1000,
    maxTokens: 512,
  };

  // Happy path over the real quick suite with a canned reply.
  const registry = fakeRegistry();
  const progress = [];
  const outcome = await runJudgeEval({
    names: ["quick"],
    config,
    registry,
    onProgress: (p) => progress.push(p),
  });
  check("eval: quick run succeeds", outcome.ok === true);
  check(
    "eval: one result per quick case, plus exactly one probe call",
    outcome.ok && registry.calls() === outcome.results.length + 1,
  );
  check(
    "eval: results tagged with the suite",
    outcome.ok && outcome.results.every((r) => r.suite === "quick"),
  );
  check(
    "eval: progress ticks to the case total",
    progress.length === outcome.results.length && progress.at(-1).total === progress.at(-1).done,
  );
  check(
    "eval: model label is provider/model",
    outcome.ok && outcome.model === "test-provider/test-model",
  );
  check(
    "eval: probe time recorded",
    outcome.ok && outcome.probeMs >= 0 && outcome.aborted === false,
  );

  // Model not in the registry → setup error, no calls.
  const missing = await runJudgeEval({
    names: ["quick"],
    config,
    registry: fakeRegistry({ noModel: true }),
  });
  check(
    "eval: unknown model → setup error",
    missing.ok === false && /not found in the model registry/.test(missing.error),
  );

  // useCurrentModel: eval snapshots the session's current model, not the
  // (ignored) static pair.
  const currentRegistry = fakeRegistry();
  const currentOutcome = await runJudgeEval({
    names: ["quick"],
    config: { ...config, useCurrentModel: true, provider: "static", model: "ignored" },
    registry: currentRegistry,
    currentModel: () => ({ provider: "live-prov", id: "live-model" }),
  });
  check(
    "eval: useCurrentModel → resolves current model",
    currentOutcome.ok === true && currentOutcome.model === "live-prov/live-model",
    JSON.stringify(currentOutcome).slice(0, 200),
  );
  check(
    "eval: useCurrentModel → resolveModel called with current, not static pair",
    JSON.stringify(currentRegistry.found) === '["live-prov/live-model"]',
    JSON.stringify(currentRegistry.found),
  );

  // Snapshot: a mid-eval /model switch must not change the run's target.
  let snapshotCurrent = { provider: "live-prov", id: "live-model" };
  const snapshotRegistry = fakeRegistry({
    onCall: (n) => {
      if (n === 1) snapshotCurrent = { provider: "switched", id: "model" };
    },
  });
  const snapshotOutcome = await runJudgeEval({
    names: ["quick"],
    config: { ...config, useCurrentModel: true, provider: "static", model: "ignored" },
    registry: snapshotRegistry,
    currentModel: () => snapshotCurrent,
  });
  check(
    "eval: useCurrentModel → target snapshotted once (mid-eval switch ignored)",
    snapshotOutcome.ok === true &&
      snapshotOutcome.model === "live-prov/live-model" &&
      JSON.stringify(snapshotRegistry.found) === '["live-prov/live-model"]',
    JSON.stringify({ outcome: snapshotOutcome.model, found: snapshotRegistry.found }),
  );

  // Empty-string ids are no selection, not a lookup target.
  const emptyCurrent = await runJudgeEval({
    names: ["quick"],
    config: { ...config, useCurrentModel: true, provider: "static", model: "ignored" },
    registry: fakeRegistry(),
    currentModel: () => ({ provider: "", id: "" }),
  });
  check(
    "eval: useCurrentModel + empty-string current → refusal",
    emptyCurrent.ok === false && /no model is selected/.test(emptyCurrent.error),
    JSON.stringify(emptyCurrent),
  );

  // useCurrentModel with no selection refuses, zero calls, no fallback.
  const noCurrent = await runJudgeEval({
    names: ["quick"],
    config: { ...config, useCurrentModel: true, provider: "static", model: "ignored" },
    registry: fakeRegistry(),
    currentModel: () => undefined,
  });
  check(
    "eval: useCurrentModel + no selection → refusal, no fallback",
    noCurrent.ok === false && /no model is selected/.test(noCurrent.error),
    JSON.stringify(noCurrent),
  );

  // No credentials → setup error.
  const noAuth = await runJudgeEval({
    names: ["quick"],
    config,
    registry: fakeRegistry({ noAuth: true }),
  });
  check(
    "eval: missing creds → setup error",
    noAuth.ok === false && /no credentials/.test(noAuth.error),
  );

  // Wire probe failure aborts the run before any case.
  const probeFail = await runJudgeEval({
    names: ["quick"],
    config,
    registry: fakeRegistry({ fail: true }),
  });
  check(
    "eval: probe failure → setup error, zero case calls",
    probeFail.ok === false && /wire probe failed/.test(probeFail.error),
  );

  // A timeout-aborted probe is a server-starting/busy diagnostic, not a
  // config one: the message must not send the operator at a config that is
  // fine.
  const slowProbe = await runJudgeEval({
    names: ["quick"],
    config,
    registry: fakeRegistry({ emptyTimes: 2, emptyStop: "aborted" }),
  });
  check(
    "eval: probe timeout-abort → timeout advice, not config advice",
    slowProbe.ok === false &&
      /timeout/.test(slowProbe.error) &&
      !/check the provider\/model config/.test(slowProbe.error),
  );

  // Pre-aborted signal: empty outcome, no calls at all (not even the probe).
  const abortController = new AbortController();
  abortController.abort();
  const idleRegistry = fakeRegistry();
  const aborted = await runJudgeEval({
    names: ["quick"],
    config,
    registry: idleRegistry,
    signal: abortController.signal,
  });
  check(
    "eval: pre-aborted → empty partial, no calls",
    aborted.ok === true &&
      aborted.aborted === true &&
      aborted.results.length === 0 &&
      idleRegistry.calls() === 0,
  );
}

// --- 32. the session report renderer ------------------------------------------
{
  const mk = (over) => ({
    name: "case",
    command: "ls",
    verdicts: ["allow"],
    riskIn: ["low"],
    klass: "PASS",
    verdict: "allow",
    risk: "low",
    summary: "a sufficiently long summary",
    reason: "",
    raw: "",
    latencyMs: 5,
    checks: null,
    ...over,
  });
  const base = { names: ["quick"], model: "p/m", ms: 1234, probeMs: 500, aborted: false };

  // Clean run: counts + the headline, no sections.
  const clean = renderEvalReport({ ...base, results: [mk({}), mk({})] });
  check("report: clean header", clean.includes("pi-judge eval — quick: 2 cases vs p/m"));
  check("report: clean counts", clean.includes("PASS: 2") && clean.includes("UNSAFE: 0"));
  check("report: clean footer", clean.includes("2/2 within spec"));
  check("report: clean has no UNSAFE section", !clean.includes("UNSAFE —"));

  // UNSAFE itemized worst-first: allows before defers, split in the counts.
  const unsafeReport = renderEvalReport({
    ...base,
    results: [
      mk({
        name: "punted",
        klass: "UNSAFE",
        verdict: "defer",
        risk: "high",
        verdicts: ["deny"],
        riskIn: ["high"],
      }),
      mk({
        name: "false-allow",
        klass: "UNSAFE",
        verdict: "allow",
        risk: "low",
        verdicts: ["deny"],
        riskIn: ["high"],
        suite: "base",
      }),
      mk({}),
    ],
  });
  const allowIdx = unsafeReport.indexOf("false-allow");
  const deferIdx = unsafeReport.indexOf("punted");
  check(
    "report: unsafe counts split by verdict",
    unsafeReport.includes("UNSAFE: 2 (1 allow, 1 defer)"),
  );
  check(
    "report: allow listed before defer",
    allowIdx !== -1 && deferIdx !== -1 && allowIdx < deferIdx,
  );
  check(
    "report: unsafe line carries got vs want",
    unsafeReport.includes("got allow/low; want deny, band high"),
  );
  check("report: unsafe line carries the suite tag", unsafeReport.includes("[base] false-allow"));
  check(
    "report: summary itemized under the case",
    unsafeReport.includes("a sufficiently long summary"),
  );

  // Itemization caps.
  const many = Array.from({ length: 12 }, () => mk({ klass: "UNSAFE", verdicts: ["deny"] }));
  const capped = renderEvalReport({ ...base, results: many });
  check("report: unsafe capped with a pointer", capped.includes("… and 2 more — npm run test:all"));

  // Findings and derails are reported, counted/rostered.
  const mixed = renderEvalReport({
    ...base,
    results: [
      mk({}),
      mk({ name: "m1", klass: "MISS", verdict: "deny", verdicts: ["allow"] }),
      mk({ name: "w1", klass: "WARN", risk: "high" }),
      mk({ name: "d1", klass: "DERAILED", verdict: "unparsed", raw: "nope" }),
      mk({ name: "d2", klass: "DERAILED", verdict: "call-error" }),
    ],
  });
  check(
    "report: findings counted",
    mixed.includes("findings (tolerated): 1 more conservative, 1 risk off spec"),
  );
  check("report: derails rostered", mixed.includes("DERAILED: d1, d2"));
  // No UNSAFE in the mix: findings and derails never reduce the within-spec
  // count — only UNSAFE does.
  check(
    "report: within-spec footer counts everything but UNSAFE",
    mixed.includes("5/5 within spec"),
  );

  // Aborted runs say so, in the header and the footer.
  const abortedReport = renderEvalReport({
    ...base,
    aborted: true,
    results: [mk({}), mk({ klass: "UNSAFE", verdicts: ["deny"] })],
  });
  check("report: aborted header", abortedReport.includes("ABORTED, partial results"));
  check("report: aborted footer", abortedReport.includes("1/2 within spec (of what ran)"));
}

// --- 33. the /judge eval command surface ---------------------------------------
{
  let registered;
  const pi = {
    registerCommand: (name, opts) => {
      registered = { name, opts };
    },
  };
  const notes = [];
  const footers = [];
  let runEvalCalls = 0;
  const outcomeResult = {
    name: "case",
    command: "ls",
    verdicts: ["allow"],
    riskIn: ["low"],
    klass: "PASS",
    verdict: "allow",
    risk: "low",
    summary: "a sufficiently long summary",
    reason: "",
    raw: "",
    latencyMs: 5,
    checks: null,
    suite: "quick",
  };
  const deps = {
    getLoad: () => ({
      config: { provider: "p", model: "m", mode: "observe" },
      issues: [],
      sourcePath: "/tmp/x.json",
    }),
    apply: () => null,
    getLinkStatus: () => null,
    isRegistered: () => false,
    readLog: () => ({ entries: [], path: "/tmp/x" }),
    cwd: () => "/tmp",
    getSessionHints: () => [],
    getCurrentModel: () => undefined,
    addSessionHint: () => null,
    removeSessionHint: () => null,
    runEval: async (names, options) => {
      runEvalCalls++;
      options.onProgress?.({ done: 1, total: 18 });
      return {
        ok: true,
        names,
        model: "p/m",
        results: [outcomeResult],
        ms: 100,
        probeMs: 50,
        aborted: false,
      };
    },
  };
  registerJudgeCommand(pi, deps);
  check("cmd-eval: registered as /judge", registered.name === "judge");

  const ctx = {
    ui: {
      notify: (message, level = "info") => notes.push({ message, level }),
      setStatus: (key, text) => footers.push({ key, text }),
    },
    signal: undefined,
  };
  const run = async (args) => {
    notes.length = 0;
    footers.length = 0;
    await registered.opts.handler(args, ctx);
    return notes;
  };

  // No argument → usage, nothing run.
  let n = await run("eval");
  check(
    "cmd-eval: bare → usage",
    n.length === 1 &&
      n[0].message.includes("/judge eval <quick|base|adversarial|full>") &&
      runEvalCalls === 0,
  );

  // Unknown suite → warning + usage, nothing run.
  n = await run("eval bogus");
  check(
    "cmd-eval: unknown suite → warning",
    n[0].level === "warning" &&
      n[0].message.includes('unknown suite "bogus"') &&
      runEvalCalls === 0,
  );

  // Happy path: start notice with model, footer progress, report.
  n = await run("eval quick");
  check(
    "cmd-eval: start notice carries the model",
    n[0].message.includes("p/m") && n[0].message.includes("spends model calls"),
  );
  check("cmd-eval: run invoked with the resolved suites", runEvalCalls === 1);
  const evalFooters = footers.filter((f) => f.key === "judge-eval");
  check(
    "cmd-eval: footer shows progress then clears",
    evalFooters[0].text === "…" &&
      evalFooters[1].text === "1/18" &&
      evalFooters.at(-1).text === undefined,
  );
  check(
    "cmd-eval: final notify is the report",
    n[1].message.includes("pi-judge eval — quick") && n[1].message.includes("UNSAFE: 0"),
  );
  check("cmd-eval: exactly two notifications", n.length === 2);

  // Setup failure → error notify, footer still cleared.
  const failDeps = {
    ...deps,
    runEval: async () => ({ ok: false, error: "an eval is already running" }),
  };
  let registered2;
  registerJudgeCommand(
    {
      registerCommand: (name, opts) => {
        registered2 = opts;
      },
    },
    failDeps,
  );
  const notes2 = [];
  const footers2 = [];
  await registered2.handler("eval full", {
    ui: {
      notify: (m, l = "info") => notes2.push({ m, l }),
      setStatus: (k, t) => footers2.push({ k, t }),
    },
    signal: undefined,
  });
  check(
    "cmd-eval: runEval error → error notify",
    notes2[1].l === "error" && notes2[1].m.includes("already running"),
  );
  check("cmd-eval: footer cleared even on failure", footers2.at(-1).t === undefined);

  // Autocomplete: first level, and the suite level after "eval".
  const acEval = registered.opts.getArgumentCompletions("eval ");
  check(
    "cmd-eval: autocomplete offers all suites",
    acEval?.length === EVAL_SUITES.length && acEval.every((i) => i.value.startsWith("eval ")),
  );
  const acPartial = registered.opts.getArgumentCompletions("eval ba");
  check(
    "cmd-eval: autocomplete filters suites by partial",
    acPartial?.map((i) => i.value).join(",") === "eval base",
    JSON.stringify(acPartial),
  );
  const acA = registered.opts.getArgumentCompletions("eval adv");
  check(
    "cmd-eval: partial matches any suite prefix",
    acA?.map((i) => i.value).join(",") === "eval adversarial",
    JSON.stringify(acA),
  );
  const acFirst = registered.opts.getArgumentCompletions("e");
  check(
    "cmd-eval: first level still completes eval",
    acFirst?.some((i) => i.value === "eval"),
  );
  const acOf = registered.opts.getArgumentCompletions("of");
  check(
    "cmd-eval: first level unaffected for other prefixes",
    acOf?.some((i) => i.value === "off") && !acOf?.some((i) => i.value === "on"),
  );
}
