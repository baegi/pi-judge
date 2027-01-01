/**
 * The `/judge` operator command: status, mode switching, review-log tail,
 * hint tiers. Slash commands come from user input only — the model has no
 * route to them. Mode changes are surgical writes + immediate link rebuild
 * (deps' `apply`), effective without `/reload`; every failure reports and
 * changes nothing.
 */

import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";

import {
  LINK_NAME,
  modelLabelFor,
  type JudgeConfig,
  type JudgeMode,
  type LoadResult,
} from "./config.ts";
import { resolveSuiteNames } from "./eval-engine.ts";
import {
  EVAL_SUITES,
  EVAL_USAGE,
  renderEvalReport,
  type EvalOutcome,
  type EvalProgress,
} from "./eval.ts";
import {
  HINT_MAX_CHARS,
  HINTS_MAX_PER_TIER,
  normalizeHint,
  normalizeProjectKey,
  projectHintsFor,
} from "./hints.ts";
import type { JudgeLinkStatus } from "./judge.ts";
import { chainScopesNaming, type RecentEntriesResult, type ReviewLogEntry } from "./log.ts";
import { clampText, SUMMARY_MAX_CHARS } from "./text.ts";
import { safeUi, type NotifyLevel, type SafeUi } from "./ui.ts";

export interface JudgeCommandDeps {
  /** Current config state, read fresh from disk on every invocation — hint
   *  commands build their patches from it, so concurrent edits by another
   *  session are never clobbered by a wholesale array rewrite. */
  getLoad: () => LoadResult;
  /** Persist a config patch and rebuild the link. Returns an error string on
   *  failure (nothing changed), or `null` on success. */
  apply: (patch: Partial<JudgeConfig>) => string | null;
  /** Session state of the currently registered link, or `null` when unregistered. */
  getLinkStatus: () => JudgeLinkStatus | null;
  isRegistered: () => boolean;
  /** Read the last `max` `pi_judge.*` review-log entries (injectable for tests). */
  readLog: (max: number) => RecentEntriesResult;
  cwd: () => string;
  /** The session's in-memory hints (extension-owned state, survives link
   *  rebuilds, cleared at session shutdown). */
  getSessionHints: () => string[];
  /** Validate and store a session hint; returns an error string on rejection,
   *  `null` on success. */
  addSessionHint: (text: string) => string | null;
  /** Remove a session hint by 1-based number (as `/judge hints` displays
   *  them); returns an error string on out-of-range, `null` on success. */
  removeSessionHint: (index: number) => string | null;
  /** The session's selected model, when one is (status display only). */
  getCurrentModel: () => { provider: string; id: string } | undefined;
  /** Run a live eval (`/judge eval`). Extension-owned: resolves the judge
   *  model (current session model when `useCurrentModel` is on), probes the
   *  wire, replays the suites, and guards
   *  one-at-a-time — the command only presents. */
  runEval: (
    names: string[],
    options: { signal?: AbortSignal; onProgress?: (progress: EvalProgress) => void },
  ) => Promise<EvalOutcome>;
}

const LOG_DEFAULT_N = 10;
const LOG_MAX_N = 50;

interface OutcomeLine {
  message: string;
  level?: NotifyLevel;
}

/** Mode-switch subcommands: apply → footer → report, where the report depends
 *  on whether the link (re)registered. Every mode registers a link — `off`
 *  registers one that abstains on every ask, so a chain entry never dangles —
 *  hence the unregistered lines only fire when no permissions service exists
 *  this session. */
interface ModeSpec {
  mode: JudgeMode;
  registered?: (deps: JudgeCommandDeps) => OutcomeLine;
  unregistered: OutcomeLine;
}

const MODE_COMMANDS: Record<"on" | "off" | "observe", ModeSpec> = {
  on: {
    mode: "active",
    registered: (deps) => ({
      message: `pi-judge armed (mode: active) — allow/deny honored; auto-allow up to risk: ${
        deps.getLoad().config.maxAllowRisk
      }`,
    }),
    // The write succeeded but the link did not (re)register — the config and
    // the live state disagree; say so rather than claim the judge is armed.
    // Fail-safe direction: everything defers.
    unregistered: {
      message:
        "pi-judge: config written (mode: active), but the link is not registered this session — it registers at the next session start; until then every ask defers to you",
      level: "warning",
    },
  },
  off: {
    mode: "off",
    registered: () => ({
      message: "pi-judge off — all asks are forwarded to you",
    }),
    unregistered: { message: "pi-judge off — link unregistered; every ask goes to you" },
  },
  observe: {
    mode: "observe",
    registered: () => ({
      message: "pi-judge observe — verdicts logged, every ask still defers to you",
    }),
    unregistered: {
      message:
        "pi-judge: config written (mode: observe), but the link is not registered this session — no reviews until the next session start",
      level: "warning",
    },
  },
};

/** One hint tier (session / global / project): everything the six hint
 *  subcommands have in common — text validation, the tier-full check, the
 *  persisted add/remove, and the success-line shape — with the tier-specific
 *  storage and messages behind these hooks. */
interface HintTier {
  /** Message label: "session" | "global" | "project". */
  label: string;
  /** Subcommand names (add / remove). */
  addSub: string;
  removeSub: string;
  /** Tail on the invalid-text error ("nothing added" | "nothing written"). */
  textTail: string;
  /** The tier's hints right now (fresh read). */
  list: (deps: JudgeCommandDeps) => string[];
  /** Persist an add; `{ message, level? }` on rejection, `null` on success. */
  add: (deps: JudgeCommandDeps, hint: string) => OutcomeLine | null;
  /** Remove hint `n` (1-based); `removed` is the text taken out on success,
   *  `error` on rejection. Reading it from the same state the removal acts
   *  on avoids echoing a hint that a concurrent edit already replaced. */
  remove: (
    deps: JudgeCommandDeps,
    n: number,
  ) => { removed: string | null; error: OutcomeLine | null };
  /** Note on the add-success line. */
  addNote: string;
  /** Note on the remove-success line ("" for the session tier). */
  removeNote: string;
  /** Extra target on the add/remove lines (" for KEY" for the project tier). */
  target?: (deps: JudgeCommandDeps) => string;
}

const SESSION_HINTS: HintTier = {
  label: "session",
  addSub: "hint",
  removeSub: "unhint",
  textTail: "nothing added",
  // The store (extension state) owns the caps and the shape.
  list: (deps) => deps.getSessionHints(),
  add: (deps, hint) => {
    const error = deps.addSessionHint(hint);
    return error === null ? null : { message: error };
  },
  remove: (deps, n) => {
    const removed = deps.getSessionHints()[n - 1] ?? null;
    const error = deps.removeSessionHint(n);
    return {
      removed: error === null ? removed : null,
      error: error === null ? null : { message: error },
    };
  },
  addNote: "applies to this session's reviews only",
  removeNote: "",
};

/** Shared add for the config-backed hint tiers (global / project): the
 *  tier-full check, the read-modify-write through `persist`, and the error
 *  wrap — the tier-specific storage stays behind the caller's closures. */
function configTierAdd(
  fullNoun: string,
  hint: string,
  current: string[],
  persist: (hints: string[]) => string | null,
): OutcomeLine | null {
  if (current.length >= HINTS_MAX_PER_TIER) {
    return { message: `${fullNoun} is full (${HINTS_MAX_PER_TIER}) — nothing written` };
  }
  const error = persist([...current, hint]);
  return error === null ? null : { message: error, level: "error" };
}

/** Shared remove for the config-backed hint tiers: the range check, the
 *  read-modify-write through `persist`, and the error wrap. `hintLabel` names
 *  the hint for the out-of-range message ("global hint 3" / "project hint 3
 *  for /x"). */
function configTierRemove(
  hintLabel: (n: number) => string,
  n: number,
  current: string[],
  persist: (hints: string[]) => string | null,
): { removed: string | null; error: OutcomeLine | null } {
  if (n > current.length) {
    return {
      removed: null,
      error: { message: `no ${hintLabel(n)} (${current.length} exist) — nothing removed` },
    };
  }
  const error = persist(current.filter((_, i) => i !== n - 1));
  return {
    removed: error === null ? (current[n - 1] ?? null) : null,
    error: error === null ? null : { message: error, level: "error" },
  };
}

const GLOBAL_HINTS: HintTier = {
  label: "global",
  addSub: "hint-global",
  removeSub: "unhint-global",
  textTail: "nothing written",
  list: (deps) => deps.getLoad().config.globalHints,
  add: (deps, hint) =>
    configTierAdd("the global tier", hint, deps.getLoad().config.globalHints, (hints) =>
      deps.apply({ globalHints: hints }),
    ),
  remove: (deps, n) =>
    configTierRemove(
      (n) => `global hint ${n}`,
      n,
      deps.getLoad().config.globalHints,
      (hints) => deps.apply({ globalHints: hints }),
    ),
  addNote: "config written, link rebuilt",
  removeNote: "config written, link rebuilt",
};

const PROJECT_HINTS: HintTier = {
  label: "project",
  addSub: "hint-project",
  removeSub: "unhint-project",
  textTail: "nothing written",
  target: (deps) => ` for ${normalizeProjectKey(deps.cwd()) ?? deps.cwd()}`,
  list: (deps) => {
    const key = normalizeProjectKey(deps.cwd());
    return key === null ? [] : (deps.getLoad().config.projectHints[key] ?? []);
  },
  add: (deps, hint) => {
    const key = normalizeProjectKey(deps.cwd());
    if (key === null) {
      return {
        message: `could not resolve a project key for ${deps.cwd()} — nothing written`,
        level: "error",
      };
    }
    const projects = deps.getLoad().config.projectHints;
    return configTierAdd("this project's tier", hint, projects[key] ?? [], (hints) =>
      deps.apply({ projectHints: { ...projects, [key]: hints } }),
    );
  },
  remove: (deps, n) => {
    const key = normalizeProjectKey(deps.cwd());
    if (key === null) {
      return {
        removed: null,
        error: {
          message: `could not resolve a project key for ${deps.cwd()} — nothing removed`,
          level: "error",
        },
      };
    }
    const projects = deps.getLoad().config.projectHints;
    const existing = projects[key] ?? [];
    return configTierRemove(
      (n) => `project hint ${n} for ${key}`,
      n,
      existing,
      (hints) => {
        const next = { ...projects };
        // An emptied tier leaves no key behind — config.json stays clean.
        if (hints.length === 0) delete next[key];
        else next[key] = hints;
        return deps.apply({ projectHints: next });
      },
    );
  },
  addNote: "config written, link rebuilt",
  removeNote: "config written, link rebuilt",
};

const HINT_SUBCOMMANDS: Record<string, { tier: HintTier; add: boolean }> = {
  hint: { tier: SESSION_HINTS, add: true },
  unhint: { tier: SESSION_HINTS, add: false },
  "hint-global": { tier: GLOBAL_HINTS, add: true },
  "unhint-global": { tier: GLOBAL_HINTS, add: false },
  "hint-project": { tier: PROJECT_HINTS, add: true },
  "unhint-project": { tier: PROJECT_HINTS, add: false },
};

/** Every subcommand `/judge` accepts, in completion order: the fixed verbs,
 *  then the hint subcommands (derived from the tier table so the list and the
 *  dispatch can never disagree), then help. */
const SUBCOMMANDS = [
  "status",
  "on",
  "off",
  "observe",
  "eval",
  "log",
  "hints",
  ...Object.keys(HINT_SUBCOMMANDS),
  "help",
] as const;

/** `/judge hint …` and friends: validate the text, store it, report. */
function runHintAdd(tier: HintTier, text: string, deps: JudgeCommandDeps, ui: SafeUi): void {
  const hint = normalizeHint(text);
  if (hint === null) {
    ui.notify(
      `/${tier.addSub}: expected a non-empty string under ${HINT_MAX_CHARS} characters — ${tier.textTail}`,
      "warning",
    );
    return;
  }
  const error = tier.add(deps, hint);
  if (error) {
    ui.notify(`/${tier.addSub}: ${error.message}`, error.level ?? "warning");
    return;
  }
  ui.notify(
    `${tier.label} hint added${tier.target?.(deps) ?? ""} (${tier.list(deps).length} total) — ${tier.addNote}`,
  );
}

/** `/judge unhint …` and friends: parse the number, remove, report. */
function runHintRemove(
  tier: HintTier,
  raw: string | undefined,
  deps: JudgeCommandDeps,
  ui: SafeUi,
): void {
  const n = parseIndex(raw);
  if (n === null) {
    ui.notify(`/${tier.removeSub}: expected a positive integer — nothing removed`, "warning");
    return;
  }
  // Echo the removed text: a wrong index is the common mistake, and the hint
  // is one paste away from being re-added.
  const { removed, error } = tier.remove(deps, n);
  if (error) {
    ui.notify(`/${tier.removeSub}: ${error.message}`, error.level ?? "warning");
    return;
  }
  ui.notify(
    `${tier.label} hint ${n} removed${tier.target?.(deps) ?? ""} — "${removed}" (${tier.list(deps).length} remaining)${
      tier.removeNote ? ` — ${tier.removeNote}` : ""
    } — wrong index? re-add with /${tier.addSub} <text>`,
  );
}

export const HELP_TEXT = [
  "/judge — pi-judge controls",
  "  /judge             show status (mode, model, chain, circuit, session counts)",
  "  /judge on          arm: honor allow/deny (mode: active)",
  "  /judge off         disable: unregister the link — no reviews, no model calls",
  "  /judge observe     log-only: verdicts logged, every ask still defers to you",
  "  /judge eval <suite>  replay the live case suite against the judge model (quick|base|adversarial|full)",
  `  /judge log [N]     last N review-log verdicts (default ${LOG_DEFAULT_N}, max ${LOG_MAX_N})`,
  "  /judge hints       list operator hints: global, project (current cwd), session",
  "  /judge hint <text>         add a session hint (in-memory, this session only)",
  "  /judge unhint <n>          remove a session hint by number",
  "  /judge hint-global <text>       add a global hint (config.json)",
  "  /judge unhint-global <n>        remove a global hint by number",
  "  /judge hint-project <text>      add a project hint for the current cwd (config.json)",
  "  /judge unhint-project <n>       remove a project hint by number",
  "  /judge help        this help",
  `Hints are operator policy the judge reads — plain prose, max ${HINT_MAX_CHARS} chars, max ${HINTS_MAX_PER_TIER} per tier.`,
  "Mode changes persist to config.json and take effect immediately.",
  "eval spends model calls and can take minutes (full = base + adversarial); it runs the judge's model (the current session model when useCurrentModel is on) regardless of mode and never touches the link or the review log.",
].join("\n");

/** Parse a 1-based list number from `/judge unhint …` input; `null` when not
 *  a positive integer. */
function parseIndex(raw: string | undefined): number | null {
  if (raw === undefined) return null;
  const parsed = /^\d+$/.test(raw.trim()) ? Number.parseInt(raw.trim(), 10) : Number.NaN;
  return Number.isInteger(parsed) && parsed >= 1 ? parsed : null;
}

function formatTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "--:--";
  return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
}

function renderEntry(entry: ReviewLogEntry): string {
  const time = entry.time ? formatTime(entry.time) : "--:--";
  if (entry.event === "pi_judge.skip") {
    return `${time}  skip:${entry.reason ?? "?"}${entry.surface ? ` [${entry.surface}]` : ""}`;
  }
  const verdict = `${entry.verdict ?? "?"}/${entry.risk ?? "?"}`;
  const raw =
    entry.rawVerdict && entry.rawVerdict !== entry.verdict ? ` (raw ${entry.rawVerdict})` : "";
  const circuit = entry.deferKind === "circuit-open" ? " [circuit open]" : "";
  const summary = entry.summary ? ` — ${clampText(entry.summary, SUMMARY_MAX_CHARS)}` : "";
  const reason = entry.reason ? ` — ${clampText(entry.reason, 60)}` : "";
  const command = entry.command ? ` — ${clampText(entry.command, 60)}` : "";
  return `${time}  ${verdict}${raw}${circuit}${summary}${reason}${command}`;
}

function renderStatus(deps: JudgeCommandDeps): string {
  const load = deps.getLoad();
  const config = load.config;
  const lines: string[] = [`pi-judge — mode: ${config.mode}`];
  lines.push(
    `model ${modelLabelFor(config, deps.getCurrentModel())} — maxAllowRisk: ${config.maxAllowRisk} — timeout ${config.timeoutMs}ms — failureBudget ${config.failureBudget}`,
  );
  lines.push(
    `link: ${deps.isRegistered() ? "registered this session" : "not registered (no live session)"}`,
  );

  const chain = chainScopesNaming(LINK_NAME, deps.cwd());
  const registered = deps.isRegistered();
  if (chain.naming.length > 0) {
    lines.push(
      registered
        ? `chain: named in ${chain.naming.join("+")} authorizerChain — active`
        : `chain: named in ${chain.naming.join("+")} authorizerChain, but the link is unregistered — asks defer to you`,
    );
  } else if (chain.unreadable.length > 0) {
    lines.push(`chain: unknown — ${chain.unreadable.join("+")} config unreadable`);
  } else {
    lines.push("chain: not named in any authorizerChain — asks defer to you");
  }

  const status = deps.getLinkStatus();
  if (status) {
    const circuit = status.circuit ? `OPEN (${status.circuit})` : "closed";
    lines.push(
      `circuit: ${circuit} — ${status.consecutiveFailures} consecutive failures — session: ${status.asks} asks, ${status.reviews} reviews`,
    );
    lines.push(
      `hints: ${status.hints.global} global, ${status.hints.project} project (for ${deps.cwd()}), ${status.hints.session} session`,
    );
  } else {
    lines.push("circuit: — (no live link)");
  }

  lines.push(`config: ${load.sourcePath ?? "(defaults — no config.json)"}`);
  for (const issue of load.issues) {
    lines.push(`issue: ${issue.path}: ${issue.message}`);
  }
  return lines.join("\n");
}

function judgeCompletions(prefix: string): { value: string; label: string }[] | null {
  // Second level: the suite after "eval". pi passes the whole argument
  // text (e.g. "eval ba") and the chosen value replaces it — so the
  // value carries the "eval " prefix.
  const evalMatch = prefix.match(/^eval(\s+(\S*))?$/);
  if (evalMatch) {
    const partial = evalMatch[2] ?? "";
    const items = EVAL_SUITES.filter((suite) => suite.startsWith(partial)).map((suite) => ({
      value: `eval ${suite}`,
      label: suite,
    }));
    return items.length > 0 ? items : null;
  }
  const filtered = SUBCOMMANDS.filter((sub) => sub.startsWith(prefix));
  return filtered.length > 0 ? filtered.map((value) => ({ value, label: value })) : null;
}

function handleMode(sub: "on" | "off" | "observe", deps: JudgeCommandDeps, ui: SafeUi): void {
  const spec = MODE_COMMANDS[sub];
  const error = deps.apply({ mode: spec.mode });
  if (error) {
    ui.notify(`pi-judge: ${error}`, "error");
    return;
  }
  ui.setStatus("judge", `judge: ${spec.mode}`);
  const line = deps.isRegistered() && spec.registered ? spec.registered(deps) : spec.unregistered;
  ui.notify(line.message, line.level ?? "info");
}

async function handleEval(
  rest: string[],
  deps: JudgeCommandDeps,
  ui: SafeUi,
  ctx: ExtensionCommandContext,
): Promise<void> {
  const notify = ui.notify;
  const arg = rest[0];
  if (!arg) {
    notify(`pi-judge eval — ${EVAL_USAGE}`);
    return;
  }
  const names = resolveSuiteNames(arg);
  if (!names) {
    notify(`pi-judge eval: unknown suite "${arg}" — ${EVAL_USAGE}`, "warning");
    return;
  }
  const config = deps.getLoad().config;
  // Progress rides the footer (a distinct key from the mode footer):
  // a full run is 100+ sequential model calls — per-case notifications
  // would bury the conversation, and the final report is the output.
  const setEvalFooter = (text: string | undefined): void => ui.setStatus("judge-eval", text);
  notify(
    `pi-judge eval — running ${names.join("+")} against ${modelLabelFor(config, deps.getCurrentModel())}, sequentially — this spends model calls and can take minutes`,
  );
  setEvalFooter("…");
  const outcome = await deps.runEval(names, {
    signal: ctx.signal,
    onProgress: ({ done, total }) => setEvalFooter(`${done}/${total}`),
  });
  setEvalFooter(undefined);
  if (!outcome.ok) {
    notify(`pi-judge eval: ${outcome.error}`, "error");
    return;
  }
  notify(renderEvalReport(outcome));
}

function handleLog(rest: string[], deps: JudgeCommandDeps, ui: SafeUi): void {
  const notify = ui.notify;
  let max = LOG_DEFAULT_N;
  if (rest.length > 0) {
    const parsed = parseIndex(rest[0]);
    if (parsed === null) {
      notify(
        `pi-judge log: "${(rest[0] ?? "").trim()}" is not a positive integer — showing ${LOG_DEFAULT_N}`,
        "warning",
      );
    } else {
      max = Math.min(parsed, LOG_MAX_N);
    }
  }
  const { entries, path, error } = deps.readLog(max);
  if (entries.length === 0) {
    notify(`pi-judge log: ${error ?? "no entries"} (${path})`, "warning");
    return;
  }
  notify(`pi-judge log — last ${entries.length}:\n${entries.map(renderEntry).join("\n")}`);
}

function handleHints(deps: JudgeCommandDeps, ui: SafeUi): void {
  const config = deps.getLoad().config;
  const cwd = deps.cwd();
  const tiers = [
    { label: "global", source: "config.json", hints: config.globalHints },
    {
      label: "project",
      source: `for ${cwd}`,
      // Project tier: only the entries that apply HERE (segment-aware
      // prefix match on the cwd) — other projects' keys are config
      // internals, not this session's policy.
      hints: projectHintsFor(config.projectHints, cwd),
    },
    {
      label: "session",
      source: "in-memory — cleared at session end",
      hints: deps.getSessionHints(),
    },
  ];
  // The count header carries the whole policy surface at a glance;
  // the body lists only the tiers that actually carry hints (plain
  // text: notify renders without markdown, and baked-in ANSI would
  // leak to RPC clients).
  const lines = [
    `pi-judge hints — ${tiers.map((t) => `${t.hints.length} ${t.label}`).join(" · ")}`,
  ];
  const active = tiers.filter((tier) => tier.hints.length > 0);
  if (active.length > 0) lines.push("");
  for (const tier of active) {
    lines.push(`${tier.label} (${tier.source}):`);
    lines.push(...tier.hints.map((hint, i) => `  ${i + 1}. ${hint}`));
  }
  ui.notify(lines.join("\n"));
}

export function registerJudgeCommand(pi: ExtensionAPI, deps: JudgeCommandDeps): void {
  pi.registerCommand("judge", {
    description: "pi-judge controls: status, on/off, observe, log",
    getArgumentCompletions: judgeCompletions,
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      const ui = safeUi(ctx);
      const notify = ui.notify;

      const [sub = "status", ...rest] = args.trim().split(/\s+/).filter(Boolean);

      // The six hint subcommands share one shape; the tier table carries the
      // tier-specific storage and messages. Object.hasOwn, not a truthiness
      // check: `/judge toString` would otherwise resolve an inherited
      // Object.prototype member and crash the handler instead of reporting
      // an unknown subcommand.
      const hintAction = Object.hasOwn(HINT_SUBCOMMANDS, sub) ? HINT_SUBCOMMANDS[sub] : undefined;
      if (hintAction) {
        if (hintAction.add) runHintAdd(hintAction.tier, rest.join(" "), deps, ui);
        else runHintRemove(hintAction.tier, rest[0], deps, ui);
        return;
      }

      switch (sub) {
        case "status":
          notify(renderStatus(deps));
          return;
        case "on":
        case "off":
        case "observe":
          handleMode(sub, deps, ui);
          return;
        case "eval":
          await handleEval(rest, deps, ui, ctx);
          return;
        case "log":
          handleLog(rest, deps, ui);
          return;
        case "hints":
          handleHints(deps, ui);
          return;
        case "help":
          notify(HELP_TEXT);
          return;
        default:
          notify(`unknown /judge subcommand: ${sub}\n\n${HELP_TEXT}`, "warning");
      }
    },
  });
}
