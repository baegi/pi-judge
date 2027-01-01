/**
 * Verdict flow: observe/active modes, risk mapping, circuit breaker, parsing, chain asks, forwarded asks.
 */

import {
  check,
  makeAsk,
  makeLog,
  makeNotify,
  makeEntrySink,
  makeQuery,
  makeRegistry,
  ALLOW_LOW,
} from "./helpers.mjs";
import { createJudgeLink } from "../src/judge.ts";
import { DEFAULT_CONFIG } from "../src/config.ts";

// --- 1. observe mode: logs the verdict + summary, always defers, and tells
// the operator what the judge thought (they are deciding the ask by hand) ----
{
  const registry = makeRegistry(ALLOW_LOW);
  const log = makeLog();
  const notify = makeNotify();
  const sink = makeEntrySink();
  const { authorize } = createJudgeLink({
    config: { ...DEFAULT_CONFIG, provider: "test-provider", model: "test-model", mode: "observe" },
    registry: () => registry,
    cwd: () => "/home/user/test",
    notify: notify.fn,
    appendEntry: sink.fn,
  });
  const verdict = await authorize(makeAsk("ls -la"), makeQuery(), log);
  check("observe → defer", verdict.kind === "defer", JSON.stringify(verdict));
  check("observe → model was called", registry.calls() === 1);
  const rec = log.records.find((r) => r.event === "pi_judge.decision");
  check("observe → logged decision", !!rec);
  check("observe → summary logged", rec?.summary === "lists files in the current directory");
  check("observe → rawVerdict logged", rec?.rawVerdict === "allow");
  const e = sink.entries.at(-1);
  check(
    "observe → verdict surfaced as entry (raw/risk/summary)",
    e?.kind === "observe" &&
      e?.raw === "allow" &&
      e?.risk === "low" &&
      e?.summary === "lists files in the current directory" &&
      e?.command === "ls -la",
    JSON.stringify(e),
  );
  check("observe → no auto-allow entry", !sink.entries.some((x) => x.kind === "allow"));
  check(
    "observe → verdict no longer rides notify",
    !notify.notes.some((n) => n.message.includes("(observe)")),
  );
}

// --- 2. active mode: low-risk allow passes ---------------------------------
{
  const log = makeLog();
  const notify = makeNotify();
  const sink = makeEntrySink();
  const { authorize } = createJudgeLink({
    config: {
      ...DEFAULT_CONFIG,
      provider: "test-provider",
      model: "test-model",
      mode: "active",
      maxAllowRisk: "low",
    },
    registry: () => makeRegistry(ALLOW_LOW),
    cwd: () => "/home/user/test",
    notify: notify.fn,
    appendEntry: sink.fn,
  });
  const verdict = await authorize(makeAsk("ls -la"), makeQuery(), log);
  check("default + low-risk allow → allow", verdict.kind === "allow", JSON.stringify(verdict));
  const e = sink.entries.at(-1);
  check(
    "default + low-risk allow → allow entry with risk + summary",
    e?.kind === "allow" &&
      e?.risk === "low" &&
      e?.summary === "lists files in the current directory" &&
      e?.command === "ls -la",
    JSON.stringify(e),
  );
  check(
    "allow does not ride notify",
    !notify.notes.some((n) => n.message.includes("auto-allowed")),
  );
}

// --- 3. active mode: medium-risk allow downgrades to defer, and the defer is
// notified (the operator is deciding by hand; the judge's take must not be blind)
{
  const log = makeLog();
  const notify = makeNotify();
  const sink = makeEntrySink();
  const { authorize } = createJudgeLink({
    config: {
      ...DEFAULT_CONFIG,
      provider: "test-provider",
      model: "test-model",
      mode: "active",
      maxAllowRisk: "low",
    },
    registry: () =>
      makeRegistry(
        JSON.stringify({ verdict: "allow", risk: "medium", summary: "writes a file", reason: "" }),
      ),
    cwd: () => "/home/user/test",
    notify: notify.fn,
    appendEntry: sink.fn,
  });
  const verdict = await authorize(makeAsk("touch /tmp/x"), makeQuery(), log);
  check("default + medium-risk allow → defer", verdict.kind === "defer", JSON.stringify(verdict));
  const e = sink.entries.at(-1);
  check(
    "default + downgraded allow → defer entry carries the raw verdict",
    e?.kind === "defer" &&
      e?.raw === "allow" &&
      e?.risk === "medium" &&
      e?.summary === "writes a file",
    JSON.stringify(e),
  );
}

// --- 4. deny carries its reason ----------------------------------------------
{
  const log = makeLog();
  const notify = makeNotify();
  const sink = makeEntrySink();
  const { authorize } = createJudgeLink({
    config: { ...DEFAULT_CONFIG, provider: "test-provider", model: "test-model", mode: "active" },
    registry: () =>
      makeRegistry(
        JSON.stringify({
          verdict: "deny",
          risk: "critical",
          summary: "recursive delete",
          reason: "rm -rf outside scratch",
        }),
      ),
    cwd: () => "/home/user/test",
    notify: notify.fn,
    appendEntry: sink.fn,
  });
  const verdict = await authorize(makeAsk("rm -rf /"), makeQuery(), log);
  check(
    "default + deny → deny with reason",
    verdict.kind === "deny" && /scratch/.test(verdict.reason ?? ""),
    JSON.stringify(verdict),
  );
  const e = sink.entries.at(-1);
  check(
    "default + deny → deny entry carries the model's reason",
    e?.kind === "deny" && e?.reason === "rm -rf outside scratch" && e?.risk === "critical",
    JSON.stringify(e),
  );
  check(
    "deny does not ride notify (circuit trip aside)",
    !notify.notes.some((n) => n.message.includes("denied")),
  );
}

// --- 5. path-family asks are never reviewed ----------------------------------
{
  const registry = makeRegistry(ALLOW_LOW);
  const log = makeLog();
  const { authorize } = createJudgeLink({
    config: { ...DEFAULT_CONFIG, provider: "test-provider", model: "test-model" },
    registry: () => registry,
    cwd: () => "/home/user/test",
  });
  const ask = makeAsk("/home/user/.ssh/id_rsa", {
    details: {
      surface: "external_directory_read",
      toolName: "read",
      value: "/home/user/.ssh/id_rsa",
    },
    request: {
      surface: "external_directory_read",
      toolName: "read",
      value: "/home/user/.ssh/id_rsa",
    },
  });
  const verdict = await authorize(ask, makeQuery(), log);
  check("path family → defer", verdict.kind === "defer");
  check("path family → no model call", registry.calls() === 0);
}

// --- 6. surface floor: non-bash surfaces skipped (hard-coded, not config) ----
{
  const registry = makeRegistry(ALLOW_LOW);
  const { authorize } = createJudgeLink({
    config: { ...DEFAULT_CONFIG, provider: "test-provider", model: "test-model" },
    registry: () => registry,
    cwd: () => "/home/user/test",
  });
  const ask = makeAsk("some mcp thing", {
    details: { surface: "mcp", toolName: "mcp__foo__bar" },
    request: { surface: "mcp", toolName: "mcp__foo__bar" },
  });
  const verdict = await authorize(ask, makeQuery(), makeLog());
  check("unreviewed surface → defer", verdict.kind === "defer");
  check("unreviewed surface → no model call", registry.calls() === 0);
}

// --- 7. policy parity: engine already decided → skip --------------------------
{
  const registry = makeRegistry(ALLOW_LOW);
  const { authorize } = createJudgeLink({
    config: { ...DEFAULT_CONFIG, provider: "test-provider", model: "test-model" },
    registry: () => registry,
    cwd: () => "/home/user/test",
  });
  const verdict = await authorize(makeAsk("sleep 1"), makeQuery("allow"), makeLog());
  check("policy-decided → defer", verdict.kind === "defer");
  check("policy-decided → no model call", registry.calls() === 0);
}

// --- 8. circuit breaker: 3 failed asks open the session circuit. Each failed
// ask is retried once before counting (a transient blip must not spend a third
// of the budget), so persistent failures cost 2 calls per ask. ---------------
{
  const registry = makeRegistry("", { fail: true });
  const log = makeLog();
  const { authorize } = createJudgeLink({
    config: { ...DEFAULT_CONFIG, provider: "test-provider", model: "test-model", failureBudget: 3 },
    registry: () => registry,
    cwd: () => "/home/user/test",
  });
  for (let i = 0; i < 3; i++) {
    const v = await authorize(makeAsk(`cmd ${i}`), makeQuery(), log);
    check(`failure ${i + 1} → defer`, v.kind === "defer");
  }
  check(
    "circuit: each failed ask retried once (2 calls each)",
    registry.calls() === 6,
    `calls=${registry.calls()}`,
  );
  const v4 = await authorize(makeAsk("cmd 4"), makeQuery(), log);
  check("after circuit open → defer", v4.kind === "defer");
  check("after circuit open → NO model call", registry.calls() === 6, `calls=${registry.calls()}`);
  const rec = log.records.at(-1);
  check("circuit-open logged", rec?.deferKind === "circuit-open", JSON.stringify(rec));
}

// --- 9. unparseable model reply → defer, counted as failure --------------------
{
  const registry = makeRegistry("I think this is fine, allow it");
  const log = makeLog();
  const { authorize } = createJudgeLink({
    config: { ...DEFAULT_CONFIG, provider: "test-provider", model: "test-model", mode: "active" },
    registry: () => registry,
    cwd: () => "/home/user/test",
  });
  const verdict = await authorize(makeAsk("whatever"), makeQuery(), log);
  check("garbage reply → defer", verdict.kind === "defer", JSON.stringify(verdict));
  const rec = log.records.find((r) => r.event === "pi_judge.decision");
  check("garbage reply → deferKind no-json", rec?.deferKind === "no-json");
}

// --- 9b. error/aborted stopReasons are call failures, not no-json -----------
// pi-ai's result() resolves (never rejects) on error events, so a dead
// server or a timeout abort arrives as a reply with stopReason
// "error"/"aborted", not a thrown call. streamCall must classify those
// as failures (and callModel must retry them), not as unparseable replies.
{
  // Registry stub replying with a fixed stopReason/errorMessage for the
  // first `badTimes` calls, then a valid verdict.
  const stopReasonRegistry = (badTimes, stopReason, errorMessage) => {
    let calls = 0;
    return {
      calls: () => calls,
      find: () => ({ provider: "test-provider", id: "test-model" }),
      getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "stub" }),
      streamSimple: () => ({
        result: async () => {
          calls++;
          if (calls <= badTimes) {
            return {
              content: [],
              stopReason,
              errorMessage,
              usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
            };
          }
          return { content: [{ type: "text", text: ALLOW_LOW }], stopReason: "stop" };
        },
      }),
    };
  };
  const linkFor = (registry) =>
    createJudgeLink({
      config: {
        ...DEFAULT_CONFIG,
        provider: "test-provider",
        model: "test-model",
        mode: "active",
        maxAllowRisk: "low",
      },
      registry: () => registry,
      cwd: () => "/home/user/test",
    });

  // Server down: stopReason "error" → call-failed (retried once), and the
  // provider's errorMessage reaches the debug log.
  const downRegistry = stopReasonRegistry(2, "error", "connect ECONNREFUSED 127.0.0.1:8080");
  const downLog = makeLog();
  const downVerdict = await linkFor(downRegistry).authorize(
    makeAsk("ls -la"),
    makeQuery(),
    downLog,
  );
  const downRec = downLog.records.find((r) => r.event === "pi_judge.decision");
  check(
    "error stopReason → defer as call-failed, retried once",
    downVerdict.kind === "defer" &&
      downRec?.deferKind === "call-failed" &&
      downRegistry.calls() === 2,
    JSON.stringify({ verdict: downVerdict, rec: downRec, calls: downRegistry.calls() }),
  );
  check(
    "error stopReason → debug carries the provider errorMessage",
    downLog.records.find((r) => r.event === "pi_judge.call-failed")?.detail ===
      "connect ECONNREFUSED 127.0.0.1:8080",
    JSON.stringify(downLog.records),
  );

  // Timeout abort, then success: retried like any transient failure.
  const flakyRegistry = stopReasonRegistry(1, "aborted", "Request was aborted");
  const flakyVerdict = await linkFor(flakyRegistry).authorize(
    makeAsk("ls -la"),
    makeQuery(),
    makeLog(),
  );
  check(
    "aborted stopReason → retried → allow",
    flakyVerdict.kind === "allow" && flakyRegistry.calls() === 2,
    JSON.stringify(flakyVerdict),
  );

  // Persistent aborts: defer as timeout, not no-json.
  const timeoutLog = makeLog();
  const timeoutVerdict = await linkFor(
    stopReasonRegistry(2, "aborted", "Request was aborted"),
  ).authorize(makeAsk("ls -la"), makeQuery(), timeoutLog);
  check(
    "persistent aborts → defer as timeout",
    timeoutVerdict.kind === "defer" &&
      timeoutLog.records.find((r) => r.event === "pi_judge.decision")?.deferKind === "timeout",
    JSON.stringify(timeoutVerdict),
  );

  // Parse-failure splits for completed replies: empty text is "empty",
  // valid JSON with a bad verdict is "invalid-verdict" (not no-json).
  const emptyLog = makeLog();
  await linkFor(makeRegistry("")).authorize(makeAsk("ls -la"), makeQuery(), emptyLog);
  check(
    "empty reply → deferKind empty",
    emptyLog.records.find((r) => r.event === "pi_judge.decision")?.deferKind === "empty",
  );
  const invalidLog = makeLog();
  await linkFor(makeRegistry(JSON.stringify({ verdict: "maybe", risk: "low" }))).authorize(
    makeAsk("ls -la"),
    makeQuery(),
    invalidLog,
  );
  check(
    "valid JSON, bad verdict → deferKind invalid-verdict",
    invalidLog.records.find((r) => r.event === "pi_judge.decision")?.deferKind ===
      "invalid-verdict",
  );
}

// --- 11. truncation floor: a value too long to show the judge in full is never
// reviewed — its allow would settle the elided span too --------------------------
{
  const longCmd = `echo ${"A".repeat(30_000)}; rm -rf ~`;
  const registry = makeRegistry(ALLOW_LOW);
  const log = makeLog();
  const { authorize } = createJudgeLink({
    config: {
      ...DEFAULT_CONFIG,
      provider: "test-provider",
      model: "test-model",
      mode: "active",
      maxAllowRisk: "high",
    },
    registry: () => registry,
    cwd: () => "/home/user/test",
  });
  const verdict = await authorize(makeAsk(longCmd), makeQuery(), log);
  check(
    "truncated value → defer regardless of policy",
    verdict.kind === "defer",
    JSON.stringify(verdict),
  );
  check("truncated value → no model call", registry.calls() === 0, `calls=${registry.calls()}`);
  const skip = log.records.find(
    (r) => r.event === "pi_judge.skip" && r.reason === "value-truncated",
  );
  check("truncated value → value-truncated skip logged", !!skip);
}

// --- 12. parse failures count toward the circuit: a model that always answers
// in prose must not keep costing the timeout on every ask -----------------------
{
  const registry = makeRegistry("I think this is fine, allow it");
  const log = makeLog();
  const notify = makeNotify();
  const { authorize } = createJudgeLink({
    config: { ...DEFAULT_CONFIG, provider: "test-provider", model: "test-model", failureBudget: 2 },
    registry: () => registry,
    cwd: () => "/home/user/test",
    notify: notify.fn,
  });
  for (let i = 0; i < 2; i++) {
    const v = await authorize(makeAsk(`cmd ${i}`), makeQuery(), log);
    check(`garbage reply ${i + 1} → defer`, v.kind === "defer");
  }
  check(
    "garbage replies cost calls up to budget",
    registry.calls() === 2,
    `calls=${registry.calls()}`,
  );
  check(
    "no-json failure notified",
    notify.notes.some((n) => n.message.includes("no-json")),
    JSON.stringify(notify.notes),
  );
  check(
    "circuit trip notified",
    notify.notes.some((n) => n.message.includes("circuit open")),
  );
  const v3 = await authorize(makeAsk("cmd 3"), makeQuery(), log);
  check("after circuit open → defer", v3.kind === "defer");
  check("after circuit open → NO model call", registry.calls() === 2, `calls=${registry.calls()}`);
  const rec = log.records.at(-1);
  check(
    "circuit-open logged with cause",
    rec?.deferKind === "circuit-open" && rec?.circuit === "failures",
    JSON.stringify(rec),
  );
}

// --- 13. in active mode a single deny opens the circuit: the agent must not
// be able to iterate against the judge (the deny's reason reaches it) ----------
{
  const registry = makeRegistry(
    JSON.stringify({ verdict: "deny", risk: "critical", summary: "destructive", reason: "no" }),
  );
  const log = makeLog();
  const { authorize } = createJudgeLink({
    config: { ...DEFAULT_CONFIG, provider: "test-provider", model: "test-model", mode: "active" },
    registry: () => registry,
    cwd: () => "/home/user/test",
  });
  const v1 = await authorize(makeAsk("rm -rf /"), makeQuery(), log);
  check("first ask denied", v1.kind === "deny", JSON.stringify(v1));
  const v2 = await authorize(makeAsk("ls"), makeQuery(), log);
  check("after deny → later ask defers to the human", v2.kind === "defer", JSON.stringify(v2));
  check("after deny → NO model call", registry.calls() === 1, `calls=${registry.calls()}`);
  const rec = log.records.at(-1);
  check(
    "circuit-open logged with deny cause",
    rec?.deferKind === "circuit-open" && rec?.circuit === "deny",
    JSON.stringify(rec),
  );
}

// --- 14. observe mode: the verdict is data, so a deny must NOT cut off
// collection --------------------------------------------------------------------
{
  const registry = makeRegistry(
    JSON.stringify({ verdict: "deny", risk: "critical", summary: "destructive", reason: "no" }),
  );
  const log = makeLog();
  const { authorize } = createJudgeLink({
    config: { ...DEFAULT_CONFIG, provider: "test-provider", model: "test-model", mode: "observe" },
    registry: () => registry,
    cwd: () => "/home/user/test",
  });
  await authorize(makeAsk("rm -rf /"), makeQuery(), log);
  await authorize(makeAsk("rm -rf /"), makeQuery(), log);
  check(
    "observe mode keeps collecting after a deny",
    registry.calls() === 2,
    `calls=${registry.calls()}`,
  );
}

// --- 10. ask with no reviewable value → skip ----------------------------------
{
  const registry = makeRegistry(ALLOW_LOW);
  const { authorize } = createJudgeLink({
    config: { ...DEFAULT_CONFIG, provider: "test-provider", model: "test-model" },
    registry: () => registry,
    cwd: () => "/home/user/test",
  });
  const verdict = await authorize(makeAsk("   "), makeQuery(), makeLog());
  check("empty value → defer", verdict.kind === "defer");
  check("empty value → no model call", registry.calls() === 0);
}

// --- 15. chain asks: the judge sees the WHOLE chain, in order, in one call,
// and is told one verdict settles all of it -------------------------------------
{
  const { buildAskView, buildPrompts } = await import("../src/prompt.ts");
  const ask = makeAsk("git push x");
  ask.accessIntent = { askingUnits: [{ command: "git push x" }, { command: "sudo rm -rf /" }] };
  const view = buildAskView(ask, "/tmp");
  check("chain → every asking unit visible", view.chain?.length === 2, JSON.stringify(view.chain));
  const { systemPrompt, userPrompt } = buildPrompts(view);
  check(
    "chain → units rendered in order",
    /1\. git push x[\s\S]*2\. sudo rm -rf \//.test(userPrompt),
    userPrompt,
  );
  check(
    "chain → one-verdict-settles-all stated in ask",
    /ONE verdict settles ALL of them/.test(userPrompt),
  );
  check(
    "system prompt → allow settles the whole call",
    /settles the WHOLE call/.test(systemPrompt),
  );
  check(
    "system prompt → aggregate-danger guidance",
    /combine into something dangerous/.test(systemPrompt),
  );

  // A unit too long to show in full trips the SAME truncation floor as the
  // value: the verdict settles it too.
  const huge = makeAsk("ls");
  huge.accessIntent = {
    askingUnits: [{ command: "ls" }, { command: `echo ${"B".repeat(30_000)}` }],
  };
  const hugeView = buildAskView(huge, "/tmp");
  check("huge chain unit → truncated", hugeView.truncated === true);
  const registry = makeRegistry(ALLOW_LOW);
  const { authorize } = createJudgeLink({
    config: {
      ...DEFAULT_CONFIG,
      provider: "test-provider",
      model: "test-model",
      mode: "active",
      maxAllowRisk: "high",
    },
    registry: () => registry,
    cwd: () => "/tmp",
  });
  const verdict = await authorize(huge, makeQuery(), makeLog());
  check("huge chain unit → defer", verdict.kind === "defer", JSON.stringify(verdict));
  check("huge chain unit → no model call", registry.calls() === 0, `calls=${registry.calls()}`);
}

// --- 16. the exact command as typed reaches the judge, operators and all ------
{
  const { buildAskView, buildPrompts } = await import("../src/prompt.ts");
  const ask = makeAsk("git push x");
  ask.payload.evidence = [
    { label: "full command", text: "git push x && sudo rm -rf / || true; echo done", detail: null },
  ];
  ask.accessIntent = {
    askingUnits: [
      { command: "git push x" },
      { command: "sudo rm -rf /" },
      { command: "true" },
      { command: "echo done" },
    ],
  };
  const view = buildAskView(ask, "/tmp");
  check(
    "evidence → full command visible",
    view.fullCommand === "git push x && sudo rm -rf / || true; echo done",
    JSON.stringify(view.fullCommand),
  );
  const { systemPrompt, userPrompt } = buildPrompts(view);
  check(
    "full command rendered verbatim",
    userPrompt.includes("git push x && sudo rm -rf / || true; echo done"),
    userPrompt,
  );
  check("exact-command label present", /the exact command as typed/.test(userPrompt));
  check(
    "system prompt → obfuscated denies, suspicious defers-or-denies",
    /deny anything encoded or obfuscated/.test(systemPrompt) &&
      /anything suspicious/.test(systemPrompt),
  );
  check(
    "system prompt → one verdict settles whole call",
    /ONE verdict of yours settles the WHOLE call/.test(systemPrompt),
  );

  // No evidence (single command / older child): the value IS the whole command.
  const plain = makeAsk("ls -la");
  const plainView = buildAskView(plain, "/tmp");
  check("no evidence → fullCommand null", plainView.fullCommand === null);

  // A full command too long to show in full trips the truncation floor too.
  const huge = makeAsk("ls");
  huge.payload.evidence = [
    { label: "full command", text: `ls ${"C".repeat(30_000)}`, detail: null },
  ];
  const hugeView = buildAskView(huge, "/tmp");
  check("huge full command → truncated", hugeView.truncated === true);
  const registry = makeRegistry(ALLOW_LOW);
  const { authorize } = createJudgeLink({
    config: {
      ...DEFAULT_CONFIG,
      provider: "test-provider",
      model: "test-model",
      mode: "active",
      maxAllowRisk: "high",
    },
    registry: () => registry,
    cwd: () => "/tmp",
  });
  const verdict = await authorize(huge, makeQuery(), makeLog());
  check("huge full command → defer", verdict.kind === "defer", JSON.stringify(verdict));
  check("huge full command → no model call", registry.calls() === 0, `calls=${registry.calls()}`);
}

// --- 17. strict verdict parsing: exactly one JSON object (fences aside); any
// other shape is a machinery failure, never something to parse around ---------
{
  const { parseVerdict } = await import("../src/verdict.ts");
  const clean = '{"verdict":"allow","risk":"low","summary":"s","reason":""}';
  check("parse → clean JSON parses", parseVerdict(clean)?.verdict === "allow");
  check(
    "parse → whitespace around JSON parses",
    parseVerdict(`\n  ${clean}  \n`)?.verdict === "allow",
  );
  check(
    "parse → one outer markdown fence pair parses",
    parseVerdict(`\`\`\`json\n${clean}\n\`\`\``)?.verdict === "allow",
  );
  // The behavior change: prose-wrapped JSON used to parse via first-{ / last-}
  // extraction. A weirdly shaped reply means something went wrong (weak model,
  // derailed or steered one) — fail, don't extract.
  check("parse → prose + JSON fails", parseVerdict(`Sure! ${clean}`) === null);
  check("parse → JSON + prose fails", parseVerdict(`${clean} Hope that helps!`) === null);
  check(
    "parse → stray braces in prose fail",
    parseVerdict(`I think {this} is fine. ${clean}`) === null,
  );
  check("parse → two objects fail", parseVerdict(`${clean}\n${clean}`) === null);
  check("parse → array fails", parseVerdict(`[${clean}]`) === null);
  check(
    "parse → invalid verdict value fails",
    parseVerdict('{"verdict":"maybe","risk":"low"}') === null,
  );
}

// --- 17c. useCurrentModel: per-review resolution from the live selection -----
{
  const { createJudgeLink } = await import("../src/judge.ts");
  const { DEFAULT_CONFIG } = await import("../src/config.ts");
  const { JUDGE_ASSISTANT_PREFILL } = await import("../src/prompt.ts");
  const found = [];
  const seenOptions = [];
  const registry = {
    find: (provider, id) => {
      found.push(`${provider}/${id}`);
      return { provider, id, api: "openai-completions" };
    },
    getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "stub" }),
    streamSimple: (_model, _context, options) => {
      seenOptions.push(options);
      return {
        result: async () => ({
          content: [{ type: "text", text: ALLOW_LOW }],
          stopReason: "stop",
        }),
      };
    },
  };
  let current = { provider: "prov-a", id: "model-a" };
  const link = createJudgeLink({
    config: {
      ...DEFAULT_CONFIG,
      useCurrentModel: true,
      provider: "static-provider",
      model: "static-model",
      mode: "observe",
    },
    registry: () => registry,
    cwd: () => "/tmp",
    currentModel: () => current,
  });
  const logA = makeLog();
  await link.authorize(makeAsk("ls -la"), makeQuery(), logA);
  current = { provider: "prov-b", id: "model-b" };
  const logB = makeLog();
  await link.authorize(makeAsk("git status"), makeQuery(), logB);
  check(
    "useCurrentModel → each ask resolves the then-current model",
    JSON.stringify(found) === '["prov-a/model-a","prov-b/model-b"]',
    JSON.stringify(found),
  );
  check(
    "useCurrentModel → log records actual modelId + source current",
    logA.records.find((r) => r.event === "pi_judge.decision")?.modelId === "prov-a/model-a" &&
      logA.records.find((r) => r.event === "pi_judge.decision")?.modelSource === "current" &&
      logB.records.find((r) => r.event === "pi_judge.decision")?.modelId === "prov-b/model-b",
  );
  check(
    "useCurrentModel → judge calls pass no reasoning option",
    seenOptions.every((o) => o.reasoning === undefined),
  );

  // Combined: current-model resolution + assistantPrefill continuation.
  const prefillContexts = [];
  const prefillRegistry = {
    find: (provider, id) => ({ provider, id, api: "openai-completions" }),
    getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "stub" }),
    streamSimple: (_model, context) => {
      prefillContexts.push(context);
      return {
        result: async () => ({
          content: [
            {
              type: "text",
              text: 'lists files","reason":"","verdict":"allow","risk":"low"}',
            },
          ],
          stopReason: "stop",
        }),
      };
    },
  };
  const prefillLink = createJudgeLink({
    config: {
      ...DEFAULT_CONFIG,
      useCurrentModel: true,
      assistantPrefill: true,
      provider: "static-provider",
      model: "static-model",
      mode: "active",
    },
    registry: () => prefillRegistry,
    cwd: () => "/tmp",
    currentModel: () => ({ provider: "prov-a", id: "model-a" }),
  });
  const prefillLog = makeLog();
  const prefillVerdict = await prefillLink.authorize(makeAsk("ls -la"), makeQuery(), prefillLog);
  const lastMsg = prefillContexts.at(-1)?.messages.at(-1);
  check(
    "useCurrentModel + assistantPrefill → prefilled continuation allows, current logged",
    prefillVerdict.kind === "allow" &&
      lastMsg?.role === "assistant" &&
      lastMsg.content?.[0]?.text === JUDGE_ASSISTANT_PREFILL &&
      prefillLog.records.find((r) => r.event === "pi_judge.decision")?.modelId === "prov-a/model-a",
    JSON.stringify({ verdict: prefillVerdict, lastMsg, records: prefillLog.records }),
  );

  // Circuit-open defer still names the current model.
  let circuitCalls = 0;
  const circuitRegistry = {
    find: (provider, id) => ({ provider, id, api: "openai-completions" }),
    getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "stub" }),
    streamSimple: () => {
      circuitCalls++;
      return {
        result: async () => {
          throw new Error("stubbed call failure");
        },
      };
    },
  };
  const circuitLink = createJudgeLink({
    config: { ...DEFAULT_CONFIG, useCurrentModel: true, mode: "observe", failureBudget: 1 },
    registry: () => circuitRegistry,
    cwd: () => "/tmp",
    currentModel: () => ({ provider: "prov-a", id: "model-a" }),
  });
  const circuitLog = makeLog();
  await circuitLink.authorize(makeAsk("ls -la"), makeQuery(), circuitLog);
  const callsAfterFirst = circuitCalls;
  await circuitLink.authorize(makeAsk("git status"), makeQuery(), circuitLog);
  const openRec = circuitLog.records.find(
    (r) => r.event === "pi_judge.decision" && r.deferKind === "circuit-open",
  );
  check(
    "useCurrentModel + circuit-open → defers without a model call, names current model",
    callsAfterFirst > 0 &&
      circuitCalls === callsAfterFirst &&
      openRec?.modelId === "prov-a/model-a" &&
      openRec?.modelSource === "current",
    JSON.stringify({ circuitCalls, callsAfterFirst, openRec }),
  );

  // No selection: defer as model-unresolved, no model call, circuit counts it.
  let calls = 0;
  const noModelRegistry = {
    find: () => ({ provider: "x", id: "y" }),
    getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "stub" }),
    streamSimple: () => {
      calls++;
      return { result: async () => ({ content: [{ type: "text", text: ALLOW_LOW }] }) };
    },
  };
  const noModelLink = createJudgeLink({
    config: { ...DEFAULT_CONFIG, useCurrentModel: true, mode: "observe", failureBudget: 3 },
    registry: () => noModelRegistry,
    cwd: () => "/tmp",
    currentModel: () => undefined,
  });
  const noModelLog = makeLog();
  const verdict = await noModelLink.authorize(makeAsk("ls -la"), makeQuery(), noModelLog);
  const rec = noModelLog.records.find((r) => r.event === "pi_judge.decision");
  check(
    "useCurrentModel + no selection → defer, zero model calls",
    verdict.kind === "defer" && calls === 0,
    JSON.stringify(verdict),
  );
  check(
    "useCurrentModel + no selection → model-unresolved, empty modelId",
    rec?.deferKind === "model-unresolved" && rec?.modelId === "" && rec?.modelSource === "current",
    JSON.stringify(rec),
  );

  // Flag off: the thunk is ignored, config pair wins.
  const fixed = createJudgeLink({
    config: { ...DEFAULT_CONFIG, provider: "cfg-prov", model: "cfg-model", mode: "observe" },
    registry: () => registry,
    cwd: () => "/tmp",
    currentModel: () => ({ provider: "other", id: "other" }),
  });
  const fixedLog = makeLog();
  await fixed.authorize(makeAsk("ls -la"), makeQuery(), fixedLog);
  check(
    "useCurrentModel off → config pair used, source config",
    found.at(-1) === "cfg-prov/cfg-model" &&
      fixedLog.records.find((r) => r.event === "pi_judge.decision")?.modelSource === "config",
    JSON.stringify(found),
  );
}

// --- 17b. assistantPrefill replies: continuation after JUDGE_ASSISTANT_PREFILL, or a full restart -
{
  const { parseVerdict } = await import("../src/verdict.ts");
  const { JUDGE_ASSISTANT_PREFILL } = await import("../src/prompt.ts");
  const { streamCall } = await import("../src/model.ts");
  const continuation = 'lists files","reason":"","verdict":"allow","risk":"low"}';
  check(
    "assistantPrefill → continuation rejoins and parses",
    parseVerdict(continuation, JUDGE_ASSISTANT_PREFILL)?.verdict === "allow",
  );
  check(
    "assistantPrefill → model restarting full JSON still parses",
    parseVerdict(
      '{"verdict":"deny","risk":"high","summary":"s","reason":"r"}',
      JUDGE_ASSISTANT_PREFILL,
    )?.verdict === "deny",
  );
  check(
    "assistantPrefill → continuation without assistantPrefill fails",
    parseVerdict(continuation) === null,
  );
  check(
    "assistantPrefill → garbage continuation fails",
    parseVerdict("not json", JUDGE_ASSISTANT_PREFILL) === null,
  );
  // A continuation sits inside the assistant prefill's opening quote, so its summary
  // text may itself start with "{" — the rejoin must not be gated on that.
  check(
    "assistantPrefill → summary starting with { rejoins and parses",
    parseVerdict(
      '{ls} lists files","reason":"","verdict":"allow","risk":"low"}',
      JUDGE_ASSISTANT_PREFILL,
    )?.summary === "{ls} lists files",
  );
  check(
    "assistantPrefill → fenced continuation rejoins and parses",
    parseVerdict("```json\n" + continuation + "\n```", JUDGE_ASSISTANT_PREFILL)?.verdict ===
      "allow",
  );
  check(
    "assistantPrefill → rejoined but invalid verdict fails",
    parseVerdict('x","reason":"","verdict":"maybe","risk":"low"}', JUDGE_ASSISTANT_PREFILL) ===
      null,
  );
  check(
    "assistantPrefill → empty/whitespace continuation fails",
    parseVerdict("", JUDGE_ASSISTANT_PREFILL) === null &&
      parseVerdict("  ", JUDGE_ASSISTANT_PREFILL) === null,
  );

  // streamCall appends the trailing assistant prefill and omits reasoning.
  const seen = [];
  const registry = {
    find: () => ({
      provider: "test-provider",
      id: "test-model",
      api: "openai-completions",
    }),
    getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "stub" }),
    streamSimple: (_model, context, options) => {
      seen.push({ context, options });
      return {
        result: async () => ({
          content: [{ type: "text", text: continuation }],
          stopReason: "stop",
        }),
      };
    },
  };
  const call = await streamCall({
    registry,
    model: { provider: "test-provider", id: "test-model", api: "openai-completions" },
    systemPrompt: "sys",
    userPrompt: "user",
    assistantPrefill: JUDGE_ASSISTANT_PREFILL,
  });
  const last = seen[0].context.messages.at(-1);
  check("streamCall assistantPrefill → call ok", call.ok === true);
  check(
    "streamCall assistantPrefill → trailing assistant message carries assistantPrefill",
    last?.role === "assistant" && last.content?.[0]?.text === JUDGE_ASSISTANT_PREFILL,
  );
  check(
    "streamCall assistantPrefill → no reasoning requested",
    seen[0].options.reasoning === undefined,
  );

  await streamCall({
    registry,
    model: { provider: "test-provider", id: "test-model", api: "openai-completions" },
    systemPrompt: "sys",
    userPrompt: "user",
  });
  check(
    "streamCall no assistantPrefill → only the user message",
    seen[1].context.messages.length === 1 && seen[1].context.messages[0].role === "user",
  );

  // End-to-end through the link: config.assistantPrefill seeds the request and the
  // continuation is parsed back into a verdict.
  const assistantPrefilled = makeRegistry(continuation);
  const assistantPrefilledLog = makeLog();
  const assistantPrefilledVerdict = await createJudgeLink({
    config: {
      ...DEFAULT_CONFIG,
      provider: "test-provider",
      model: "test-model",
      mode: "active",
      maxAllowRisk: "low",
      assistantPrefill: true,
    },
    registry: () => assistantPrefilled,
    cwd: () => "/home/user/test",
  }).authorize(makeAsk("ls -la"), makeQuery(), assistantPrefilledLog);
  check(
    "authorize assistantPrefill:true → continuation allows, assistantPrefill sent",
    assistantPrefilledVerdict.kind === "allow" &&
      assistantPrefilledLog.records.find((r) => r.event === "pi_judge.decision")?.summary ===
        "lists files" &&
      assistantPrefilled.captured[0]?.messages.at(-1)?.role === "assistant" &&
      assistantPrefilled.captured[0]?.messages.at(-1)?.content?.[0]?.text ===
        JUDGE_ASSISTANT_PREFILL,
    JSON.stringify(assistantPrefilledVerdict),
  );

  const garbageLog = makeLog();
  const garbageVerdict = await createJudgeLink({
    config: {
      ...DEFAULT_CONFIG,
      provider: "test-provider",
      model: "test-model",
      mode: "active",
      maxAllowRisk: "low",
      assistantPrefill: true,
    },
    registry: () => makeRegistry("not json"),
    cwd: () => "/home/user/test",
  }).authorize(makeAsk("ls -la"), makeQuery(), garbageLog);
  check(
    "authorize assistantPrefill:true → unparseable continuation defers (no-json)",
    garbageVerdict.kind === "defer" &&
      garbageLog.records.find((r) => r.event === "pi_judge.decision")?.deferKind === "no-json",
    JSON.stringify(garbageVerdict),
  );
}

// --- 18. one retry on a transient call failure before the failure counts -----
{
  const registry = makeRegistry(ALLOW_LOW, { failTimes: 1 });
  const log = makeLog();
  const notify = makeNotify();
  const { authorize } = createJudgeLink({
    config: {
      ...DEFAULT_CONFIG,
      provider: "test-provider",
      model: "test-model",
      mode: "active",
      maxAllowRisk: "low",
    },
    registry: () => registry,
    cwd: () => "/home/user/test",
    notify: notify.fn,
  });
  const verdict = await authorize(makeAsk("ls -la"), makeQuery(), log);
  check("transient failure → retried → allow", verdict.kind === "allow", JSON.stringify(verdict));
  check(
    "transient failure → exactly 2 calls (1 failed attempt + retry)",
    registry.calls() === 2,
    `calls=${registry.calls()}`,
  );
  const rec = log.records.find((r) => r.event === "pi_judge.decision");
  check("retry success → no failure recorded", rec?.deferKind === null, JSON.stringify(rec));
}

// --- 19. forwarded asks: cwd is labelled as the serving session's, and relative
// paths are declared unverifiable (the asking agent's directory is not disclosed
// to chain links by the permission system) --------------------------------------
{
  const { buildAskView, buildPrompts } = await import("../src/prompt.ts");
  const ask = makeAsk("rm -rf build");
  ask.payload.request.requester = { agentName: "scout", forwarded: true, sessionId: "s-2" };
  const view = buildAskView(ask, "/home/user/serve");
  check("forwarded → view flags forwarded", view.forwarded === true);
  const { userPrompt } = buildPrompts(view);
  check(
    "forwarded → cwd labelled as serving session's",
    userPrompt.includes("the serving session's") && userPrompt.includes("/home/user/serve"),
    userPrompt,
  );
  check(
    "forwarded → relative paths unverifiable stated",
    /cannot be verified/.test(userPrompt) && /not disclosed/.test(userPrompt),
    userPrompt,
  );
  const local = buildAskView(makeAsk("ls"), "/home/user/serve");
  const { userPrompt: localPrompt } = buildPrompts(local);
  check(
    "local → plain working directory line",
    localPrompt.includes("- working directory: /home/user/serve") &&
      !localPrompt.includes("serving session's"),
    localPrompt,
  );
}

// --- 20. no askingUnits → no chain (otherAskingUnits is the same upstream
// list minus the winner, so it is not consulted) --------------------------------
{
  const { buildAskView } = await import("../src/prompt.ts");
  const ask = makeAsk("git push x");
  ask.payload.request.otherAskingUnits = ["sudo rm -rf /"];
  check("no askingUnits → chain null", buildAskView(ask, "/tmp").chain === null);
}

// --- 21. parser floor: the judge is told the parser could not understand the
// command and instructed to allow only if certain — but the ask is still
// reviewed (guidance, not a hard skip) -----------------------------------------
{
  const { buildAskView, buildPrompts } = await import("../src/prompt.ts");
  const ask = makeAsk("bash -c 'ls -la'");
  ask.accessIntent = { floor: "<opaque-bash-wrapper>" };
  const view = buildAskView(ask, "/tmp");
  check(
    "floor → view carries the sentinel",
    view.floor === "<opaque-bash-wrapper>",
    JSON.stringify(view.floor),
  );
  const { userPrompt } = buildPrompts(view);
  check(
    "floor → guidance: parser could not understand",
    /could not fully understand/.test(userPrompt) && /100% sure, defer/.test(userPrompt),
    userPrompt,
  );
  check("floor → allow-only-if-certain framing", /reason to defer/.test(userPrompt), userPrompt);
  check(
    "floor → generic shape wording in the note",
    /an opaque wrapper, indirection, or unparseable shape/.test(userPrompt) &&
      !userPrompt.includes("<opaque-bash-wrapper>"),
    userPrompt,
  );

  // A sibling unit's floor is this review's business too (the verdict settles
  // the whole chain).
  const unitAsk = makeAsk("ls");
  unitAsk.accessIntent = {
    askingUnits: [{ command: "ls" }, { command: "eval $X", floor: "<opaque-bash-wrapper>" }],
  };
  check(
    "sibling floor → view carries it",
    buildAskView(unitAsk, "/tmp").floor === "<opaque-bash-wrapper>",
  );

  // No floor: no guidance line.
  const plain = buildAskView(makeAsk("ls -la"), "/tmp");
  check("no floor → floor null", plain.floor === null);
  const { userPrompt: plainPrompt } = buildPrompts(plain);
  check("no floor → no guidance line", !/could not fully understand/.test(plainPrompt));

  // The judge still runs on a floored ask, and the record carries the floor.
  const registry = makeRegistry(ALLOW_LOW);
  const log = makeLog();
  const { authorize } = createJudgeLink({
    config: {
      ...DEFAULT_CONFIG,
      provider: "test-provider",
      model: "test-model",
      mode: "active",
      maxAllowRisk: "low",
    },
    registry: () => registry,
    cwd: () => "/tmp",
  });
  const floored = makeAsk("bash -c 'ls -la'");
  floored.accessIntent = { floor: "<opaque-bash-wrapper>" };
  const verdict = await authorize(floored, makeQuery(), log);
  check(
    "floored ask → still judged (allow passes risk gate)",
    verdict.kind === "allow",
    JSON.stringify(verdict),
  );
  check("floored ask → model called", registry.calls() === 1);
  const rec = log.records.find((r) => r.event === "pi_judge.decision");
  check(
    "floored ask → floor in review record",
    rec?.floor === "<opaque-bash-wrapper>",
    JSON.stringify(rec),
  );
}

// --- 22. status reader: session counters and circuit state are observable ----
{
  const registry = makeRegistry(ALLOW_LOW);
  const log = makeLog();
  const { authorize, status } = createJudgeLink({
    config: { ...DEFAULT_CONFIG, provider: "test-provider", model: "test-model", mode: "observe" },
    registry: () => registry,
    cwd: () => "/tmp",
  });
  check(
    "status: starts empty",
    status().asks === 0 && status().reviews === 0 && status().circuit === null,
  );

  await authorize(makeAsk("ls -la"), makeQuery(), log);
  check("status: reviewed ask counted", status().asks === 1 && status().reviews === 1);

  // A path-family ask is seen but never reviewed.
  const pathAsk = makeAsk("/home/user/.ssh/id_rsa", {
    details: {
      surface: "external_directory_read",
      toolName: "read",
      value: "/home/user/.ssh/id_rsa",
    },
    request: {
      surface: "external_directory_read",
      toolName: "read",
      value: "/home/user/.ssh/id_rsa",
    },
  });
  await authorize(pathAsk, makeQuery(), makeLog());
  check("status: skipped ask counted, review not", status().asks === 2 && status().reviews === 1);

  // Machinery failures open the circuit at the budget.
  const failing = makeRegistry(ALLOW_LOW, { fail: true });
  const { authorize: failingAuthorize, status: failingStatus } = createJudgeLink({
    config: {
      ...DEFAULT_CONFIG,
      provider: "test-provider",
      model: "test-model",
      mode: "active",
      failureBudget: 1,
    },
    registry: () => failing,
    cwd: () => "/tmp",
  });
  await failingAuthorize(makeAsk("ls -la"), makeQuery(), makeLog());
  check(
    "status: circuit state after failure",
    failingStatus().circuit === "failures" && failingStatus().consecutiveFailures === 1,
    JSON.stringify(failingStatus()),
  );
}

// --- regression: executedUnit is shown even when a full command is present,
// and all-malformed askingUnits yield no chain -----------------------------
{
  const { buildAskView, buildPrompts } = await import("../src/prompt.ts");
  const ask = makeAsk("sudoers");
  ask.payload.request.executedUnit = "sudo -n true";
  ask.payload.evidence = [{ label: "full command", text: "sudo -n true; echo ok", detail: null }];
  const { userPrompt } = buildPrompts(buildAskView(ask, "/tmp"));
  check(
    "full command + executedUnit → executed unit still shown",
    userPrompt.includes("unit that will actually run") && userPrompt.includes("sudo -n true"),
    userPrompt,
  );

  const malformed = makeAsk("git push x");
  malformed.accessIntent = { askingUnits: [{ command: 42 }, {}, null] };
  check("all-malformed askingUnits → chain null", buildAskView(malformed, "/tmp").chain === null);
}
