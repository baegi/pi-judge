/**
 * Operator surfaces: /judge status, config writes, log tail, off mode, review-log reader.
 */

import { check } from "./helpers.mjs";
import { DEFAULT_CONFIG, loadConfig, writeConfigFields } from "../src/config.ts";
import { mapOutcome } from "../src/verdict.ts";
import { readRecentJudgeEntries } from "../src/log.ts";
import { registerJudgeCommand } from "../src/commands.ts";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// --- 23. config writes: surgical merge, atomicity, refusal on broken files ----
{
  const dir = mkdtempSync(join(tmpdir(), "pi-judge-config-"));
  const path = join(dir, "config.json");

  // No existing file: the write creates one holding only the patched keys.
  const fresh = writeConfigFields({ mode: "active" }, path);
  check("write: ok on fresh file", fresh.ok === true);
  check(
    "write: mode reads back through the loader",
    fresh.ok && fresh.result.config.mode === "active",
  );
  const rawFresh = JSON.parse(readFileSync(path, "utf8"));
  check(
    "write: fresh file holds only the patch",
    rawFresh.mode === "active" && Object.keys(rawFresh).length === 1,
    JSON.stringify(rawFresh),
  );

  // An existing file is merged, not regenerated: hand-written keys survive.
  writeFileSync(path, JSON.stringify({ mode: "observe", customField: 42 }), "utf8");
  const merged = writeConfigFields({ mode: "off" }, path);
  const rawMerged = JSON.parse(readFileSync(path, "utf8"));
  check(
    "write: merge keeps unknown fields",
    merged.ok === true && rawMerged.customField === 42 && rawMerged.mode === "off",
    JSON.stringify(rawMerged),
  );
  check("write: off mode accepted by the loader", merged.ok && merged.result.config.mode === "off");

  // Unparseable / non-object content is refused, file untouched.
  writeFileSync(path, "{ not json", "utf8");
  const refused = writeConfigFields({ mode: "observe" }, path);
  check("write: refuses unparseable config", refused.ok === false);
  check("write: unparseable file untouched", readFileSync(path, "utf8") === "{ not json");
  writeFileSync(path, "[1,2]", "utf8");
  check("write: refuses non-object config", writeConfigFields({ mode: "off" }, path).ok === false);

  check("write: no tmp leftover", !existsSync(`${path}.tmp`));
  rmSync(dir, { recursive: true, force: true });
}

// --- 24. off mode: loadConfig accepts it; mapping never honors a verdict ------
{
  const dir = mkdtempSync(join(tmpdir(), "pi-judge-off-"));
  const path = join(dir, "config.json");
  writeFileSync(path, JSON.stringify({ mode: "off" }), "utf8");
  check("off: loadConfig accepts mode off", loadConfig(path).config.mode === "off");
  writeFileSync(path, JSON.stringify({ mode: "nonsense" }), "utf8");
  check("off: invalid mode still reported as issue", loadConfig(path).issues.length === 1);
  rmSync(dir, { recursive: true, force: true });

  const allow = { verdict: "allow", risk: "low", summary: "x", reason: null };
  const deny = { verdict: "deny", risk: "low", summary: null, reason: "r" };
  check(
    "off: allow never honored",
    mapOutcome(allow, { mode: "off", maxAllowRisk: "low" }).verdict.kind === "defer",
  );
  check(
    "off: deny never honored",
    mapOutcome(deny, { mode: "off", maxAllowRisk: "low" }).verdict.kind === "defer",
  );
}

// --- 24b. risk threshold: an allow passes at or below maxAllowRisk, and the
// lower bands pass with it; null or a missing risk field defers ---------------
{
  const mk = (risk) => ({ verdict: "allow", risk, summary: "x", reason: null });
  check(
    "threshold: none passes at maxAllowRisk 'low'",
    mapOutcome(mk("none"), { mode: "active", maxAllowRisk: "low" }).verdict.kind === "allow",
  );
  check(
    "threshold: low passes at maxAllowRisk 'low'",
    mapOutcome(mk("low"), { mode: "active", maxAllowRisk: "low" }).verdict.kind === "allow",
  );
  check(
    "threshold: medium defers at maxAllowRisk 'low'",
    mapOutcome(mk("medium"), { mode: "active", maxAllowRisk: "low" }).verdict.kind === "defer",
  );
  check(
    "threshold: high passes at maxAllowRisk 'high'",
    mapOutcome(mk("high"), { mode: "active", maxAllowRisk: "high" }).verdict.kind === "allow",
  );
  check(
    "threshold: critical defers at maxAllowRisk 'high'",
    mapOutcome(mk("critical"), { mode: "active", maxAllowRisk: "high" }).verdict.kind === "defer",
  );
  check(
    "threshold: missing risk defers",
    mapOutcome(mk(null), { mode: "active", maxAllowRisk: "critical" }).verdict.kind === "defer",
  );
}

// --- 25. review-log tail reader ----------------------------------------------
{
  const dir = mkdtempSync(join(tmpdir(), "pi-judge-log-"));
  const path = join(dir, "review.jsonl");
  const lines = [
    JSON.stringify({ event: "permission_request.approved", timestamp: "2026-12-16T18:00:00.000Z" }),
    JSON.stringify({
      event: "pi_judge.decision",
      timestamp: "2026-12-16T18:01:00.000Z",
      verdict: "defer",
      rawVerdict: "allow",
      risk: "low",
      summary: "first",
      command: "ls -la",
    }),
    "{ malformed",
    JSON.stringify({
      event: "pi_judge.skip",
      timestamp: "2026-12-16T18:02:00.000Z",
      reason: "path-family",
      surface: "path",
    }),
    JSON.stringify({
      event: "pi_judge.decision",
      timestamp: "2026-12-16T18:03:00.000Z",
      verdict: "allow",
      rawVerdict: "allow",
      risk: "low",
      summary: "second",
      command: "uname -a",
    }),
    "not json at all",
  ];
  writeFileSync(path, `${lines.join("\n")}\n`, "utf8");

  const all = readRecentJudgeEntries(10, path);
  check(
    "log: pi_judge entries only, malformed skipped",
    all.entries.length === 3 && !all.error,
    JSON.stringify(all.error),
  );
  check(
    "log: oldest first",
    all.entries[0].summary === "first" && all.entries[2].summary === "second",
  );
  check(
    "log: record timestamp mapped to entry.time",
    all.entries[0].time === "2026-12-16T18:01:00.000Z" &&
      all.entries[1].time === "2026-12-16T18:02:00.000Z" &&
      all.entries[2].time === "2026-12-16T18:03:00.000Z",
  );

  const last2 = readRecentJudgeEntries(2, path);
  check(
    "log: last-N window",
    last2.entries.length === 2 &&
      last2.entries[0].event === "pi_judge.skip" &&
      last2.entries[1].summary === "second",
  );

  const missing = readRecentJudgeEntries(5, join(dir, "nope.jsonl"));
  check("log: missing file → error, no entries", missing.entries.length === 0 && !!missing.error);

  // A file larger than the tail window: the partial leading line must be
  // dropped and the tail entry still found.
  const bigPath = join(dir, "big.jsonl");
  writeFileSync(
    bigPath,
    `${"x".repeat(600000)}\n${JSON.stringify({ event: "pi_judge.decision", timestamp: "2026-12-16T18:04:00.000Z", verdict: "allow", summary: "tail target" })}\n`,
    "utf8",
  );
  const big = readRecentJudgeEntries(5, bigPath);
  check(
    "log: tail read drops the partial line",
    big.entries.length === 1 && big.entries[0].summary === "tail target",
    JSON.stringify({ count: big.entries.length, error: big.error }),
  );
  rmSync(dir, { recursive: true, force: true });
}

// --- 26. /judge command handler ----------------------------------------------
const hintsStore = [];
{
  let registered;
  const pi = {
    registerCommand: (name, opts) => {
      registered = { name, opts };
    },
  };
  const applied = [];
  let loadState = {
    config: { ...DEFAULT_CONFIG, provider: "test-provider", model: "test-model", mode: "observe" },
    issues: [],
    sourcePath: "/tmp/config.json",
  };
  const deps = {
    getLoad: () => loadState,
    apply: (patch) => {
      applied.push(patch);
      loadState = { ...loadState, config: { ...loadState.config, ...patch } };
      return null;
    },
    getLinkStatus: () => ({
      circuit: null,
      consecutiveFailures: 0,
      asks: 3,
      reviews: 2,
      hints: { global: 0, project: 0, session: 0 },
    }),
    isRegistered: () => true,
    readLog: () => ({
      entries: [
        {
          time: "2026-12-16T18:01:00.000Z",
          event: "pi_judge.decision",
          verdict: "defer",
          rawVerdict: "allow",
          risk: "low",
          summary: "listed files",
          command: "ls -la",
        },
      ],
      path: "/tmp/review.jsonl",
    }),
    cwd: () => "/tmp",
    getSessionHints: () => hintsStore,
    getCurrentModel: () => undefined,
    addSessionHint: (text) => {
      if (!text || text.length > 300) return "expected a non-empty string under 300 characters";
      if (hintsStore.length >= 10) return "the session hint tier is full (10)";
      hintsStore.push(text);
      return null;
    },
    removeSessionHint: (index) => {
      if (index < 1 || index > hintsStore.length)
        return `no session hint ${index} (${hintsStore.length} exist)`;
      hintsStore.splice(index - 1, 1);
      return null;
    },
  };
  registerJudgeCommand(pi, deps);
  check(
    "cmd: registered as /judge",
    registered.name === "judge" && typeof registered.opts.handler === "function",
  );

  const notes = [];
  const footers = [];
  const ctx = {
    ui: {
      notify: (message, level = "info") => notes.push({ message, level }),
      setStatus: (key, text) => footers.push({ key, text }),
    },
  };
  const run = async (args) => {
    notes.length = 0;
    await registered.opts.handler(args, ctx);
    return notes;
  };

  let n = await run("");
  check(
    "cmd: bare → status",
    n.length === 1 && n[0].level === "info" && n[0].message.includes("mode: observe"),
  );
  check("cmd: status shows session counts", n[0].message.includes("3 asks, 2 reviews"));

  n = await run("on");
  check("cmd: on → applies active", applied.length === 1 && applied[0].mode === "active");
  check(
    "cmd: on → footer set",
    footers.at(-1).key === "judge" && footers.at(-1).text === "judge: active",
  );
  check("cmd: on → armed notify", n[0].message.includes("armed"));

  n = await run("off");
  check("cmd: off → applies off", applied.at(-1).mode === "off" && n[0].message.includes("off"));
  check("cmd: off → footer", footers.at(-1).text === "judge: off");

  await run("observe");
  check("cmd: observe → applies observe", applied.at(-1).mode === "observe");
  check("cmd: observe → footer", footers.at(-1).text === "judge: observe");

  // The removed `default` alias and `reset` subcommand are now unknown.
  n = await run("default");
  check(
    "cmd: default → unknown subcommand (alias removed)",
    n[0].level === "warning" &&
      n[0].message.includes("unknown /judge subcommand") &&
      applied.at(-1).mode === "observe",
  );
  n = await run("reset");
  check(
    "cmd: reset → unknown subcommand (removed)",
    n[0].level === "warning" && n[0].message.includes("unknown /judge subcommand"),
  );

  // Prototype-chain keys must not resolve through the subcommand tables:
  // `/judge toString` would otherwise reach an inherited Object.prototype
  // member and crash the handler instead of reporting an unknown subcommand.
  n = await run("toString");
  check(
    "cmd: toString → unknown subcommand (no prototype-chain dispatch)",
    n[0].level === "warning" &&
      n[0].message.includes("unknown /judge subcommand") &&
      hintsStore.length === 0,
  );

  n = await run("log");
  check(
    "cmd: log → entries rendered",
    n[0].message.includes("listed files") && n[0].message.includes("ls -la"),
  );

  n = await run("log abc");
  check(
    "cmd: log bad N → warning, still shows default window",
    n[0].level === "warning" &&
      n[0].message.includes("not a positive integer") &&
      n[1]?.message.includes("listed files"),
  );

  n = await run("bogus");
  check(
    "cmd: unknown subcommand → warning + help",
    n[0].level === "warning" &&
      n[0].message.includes("unknown /judge subcommand") &&
      n[0].message.includes("/judge help"),
  );

  n = await run("help");
  check("cmd: help → help text", n[0].message.includes("pi-judge controls"));

  // Autocomplete: prefix filter, null when nothing matches.
  const ac = registered.opts.getArgumentCompletions("of");
  check(
    "cmd: autocomplete filters prefix",
    ac.some((i) => i.value === "off") && !ac.some((i) => i.value === "on"),
  );
  check("cmd: autocomplete empty → null", registered.opts.getArgumentCompletions("zz") === null);

  // A failed write reports an error and leaves the footer untouched.
  let registered2;
  const failDeps = { ...deps, apply: () => "write failed — EACCES" };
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
  await registered2.handler("on", {
    ui: {
      notify: (message, level = "info") => notes2.push({ message, level }),
      setStatus: (key, text) => footers2.push({ key, text }),
    },
  });
  check(
    "cmd: apply failure → error notify, no footer change",
    notes2[0].level === "error" &&
      notes2[0].message.includes("write failed") &&
      footers2.length === 0,
  );

  // A successful apply whose link did not (re)register must not claim the
  // judge is armed — it reports the gap instead.
  let registered3;
  const unregDeps = { ...deps, apply: () => null, isRegistered: () => false };
  registerJudgeCommand(
    {
      registerCommand: (name, opts) => {
        registered3 = opts;
      },
    },
    unregDeps,
  );
  const notes3 = [];
  const ctx3 = {
    ui: {
      notify: (message, level = "info") => notes3.push({ message, level }),
      setStatus: () => {},
    },
  };
  await registered3.handler("on", ctx3);
  check(
    "cmd: armed but unregistered → warning, not 'armed'",
    notes3[0].level === "warning" &&
      notes3[0].message.includes("not registered") &&
      !notes3[0].message.includes("armed"),
    JSON.stringify(notes3[0]),
  );
  notes3.length = 0;
  await registered3.handler("observe", ctx3);
  check(
    "cmd: observe but unregistered → warning",
    notes3[0].level === "warning" && notes3[0].message.includes("not registered"),
  );

  // --- hint subcommands -------------------------------------------------------
  const { normalizeProjectKey } = await import("../src/hints.ts");
  const tmpKey = normalizeProjectKey("/tmp");

  n = await run("hints");
  check(
    "cmd: hints header counts all three tiers",
    n[0].level === "info" && n[0].message === "pi-judge hints — 0 global · 0 project · 0 session",
    n[0].message,
  );

  n = await run("hint allow curls to homelab, GET only");
  check(
    "cmd: hint adds a session hint",
    n[0].message.includes("session hint added") &&
      hintsStore.includes("allow curls to homelab, GET only"),
    n[0].message,
  );

  n = await run("hint");
  check(
    "cmd: hint with no text → warning, nothing added",
    n[0].level === "warning" && hintsStore.length === 1,
  );
  n = await run(`hint ${"x".repeat(301)}`);
  check(
    "cmd: hint over cap → warning, nothing added",
    n[0].level === "warning" && hintsStore.length === 1,
  );

  n = await run("hints");
  check(
    "cmd: hints shows the session hint numbered, empty tiers hidden",
    n[0].message.startsWith("pi-judge hints — 0 global · 0 project · 1 session") &&
      n[0].message.includes("session (in-memory") &&
      n[0].message.includes("1. allow curls to homelab, GET only") &&
      !n[0].message.includes("global (config.json)"),
    n[0].message,
  );

  n = await run("unhint 1");
  check(
    "cmd: unhint removes by number and echoes the hint text",
    n[0].message.includes("removed") &&
      n[0].message.includes("allow curls to homelab, GET only") &&
      hintsStore.length === 0,
    n[0].message,
  );
  n = await run("unhint 9");
  check("cmd: unhint out of range → warning", n[0].level === "warning" && hintsStore.length === 0);
  n = await run("unhint abc");
  check("cmd: unhint non-integer → warning", n[0].level === "warning");

  n = await run("hint-global never allow rm -rf");
  check(
    "cmd: hint-global patches config",
    applied.at(-1).globalHints?.at(-1) === "never allow rm -rf" &&
      n[0].message.includes("global hint added"),
    JSON.stringify(applied.at(-1).globalHints),
  );
  n = await run("hints");
  check("cmd: hints shows the global hint", n[0].message.includes("1. never allow rm -rf"));

  n = await run("unhint-global 1");
  check(
    "cmd: unhint-global patches config",
    Array.isArray(applied.at(-1).globalHints) &&
      applied.at(-1).globalHints.length === 0 &&
      n[0].message.includes("removed") &&
      n[0].message.includes("never allow rm -rf"),
    n[0].message,
  );
  n = await run("unhint-global 5");
  check("cmd: unhint-global out of range → warning", n[0].level === "warning");

  n = await run("hint-project curls to foo.lan, GET only");
  check(
    "cmd: hint-project keys on the current cwd",
    applied.at(-1).projectHints?.[tmpKey]?.at(-1) === "curls to foo.lan, GET only" &&
      n[0].message.includes(tmpKey),
    JSON.stringify(applied.at(-1).projectHints),
  );
  await run("hint-project never write to ~/secrets");
  check(
    "cmd: hint-project appends to the same key",
    applied.at(-1).projectHints?.[tmpKey]?.length === 2,
  );
  n = await run("hints");
  check(
    "cmd: hints shows project hints for the cwd",
    n[0].message.includes("1. curls to foo.lan, GET only") &&
      n[0].message.includes("2. never write to ~/secrets"),
  );

  n = await run("unhint-project 99");
  check("cmd: unhint-project out of range → warning", n[0].level === "warning");
  n = await run("unhint-project 2");
  check(
    "cmd: unhint-project removes and echoes the hint text",
    applied.at(-1).projectHints?.[tmpKey]?.length === 1 &&
      n[0].message.includes("never write to ~/secrets"),
    n[0].message,
  );
  n = await run("unhint-project 1");
  check(
    "cmd: unhint-project of the last hint drops the key",
    applied.at(-1).projectHints?.[tmpKey] === undefined &&
      n[0].message.includes("removed") &&
      n[0].message.includes("curls to foo.lan, GET only"),
    n[0].message,
  );

  // Autocomplete covers the new subcommands.
  const acHint = registered.opts.getArgumentCompletions("hint");
  check(
    "cmd: autocomplete includes hint-global/hint-project",
    acHint?.some((i) => i.value === "hint-global") &&
      acHint?.some((i) => i.value === "hint-project"),
  );

  // The session-hint tier cap is enforced by the store.
  for (let i = 0; i < 10; i++) {
    const err = deps.addSessionHint(`filler ${i}`);
    check(`cmd: session hint ${i + 1} accepted`, err === null);
  }
  check("cmd: session tier full → rejection", deps.addSessionHint("one too many") !== null);
  hintsStore.length = 0;
}

// --- regression: readRecentJudgeEntries(0) returns no entries, not all ---
{
  const dir = mkdtempSync(join(tmpdir(), "pi-judge-log-zero-"));
  try {
    const path = join(dir, "log.jsonl");
    writeFileSync(
      path,
      `${JSON.stringify({ event: "pi_judge.decision", timestamp: "2026-12-16T18:04:00.000Z", verdict: "allow" })}\n`,
      "utf8",
    );
    check("log: max 0 → no entries", readRecentJudgeEntries(0, path).entries.length === 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
