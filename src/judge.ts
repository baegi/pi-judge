/**
 * The authorizer-chain link itself: one `authorize()` per ask.
 *
 * Every miss defers — absence of a review means more prompting, never less:
 *
 *   1. project the ask (`buildAskView`); a value truncated for display is
 *      never reviewed (an allow would settle the elided span too);
 *   2. hard floor: path / external_directory families are never reviewed;
 *   3. surface floor: only bash asks reach the model (prompt is bash-shaped);
 *   4. session circuit: after `failureBudget` consecutive machinery failures,
 *      stop calling the model for the rest of the session;
 *   5. policy parity: if the deterministic engine already decided, defer;
 *   6. resolve hints (global + project + session), build the ask-only
 *      prompt (no conversation context — see prompt.ts), call the model;
 *   7. parse, map per mode, record under `pi_judge.decision` (hint counts
 *      included, so the log can answer "was this allow hint-driven?").
 */

import type {
  Authorizer,
  AuthorizerLog,
  PromptPermissionDetails,
} from "@gotgenes/pi-permission-system";

import type { JudgeConfig } from "./config.ts";
import { projectHintsFor } from "./hints.ts";
import { callModel, type RegistryLike } from "./model.ts";
import { buildAskView, buildPrompts, JUDGE_ASSISTANT_PREFILL, type AskView } from "./prompt.ts";
import type { JudgeEntryData, JudgeEntryKind } from "./entry-schema.ts";
import { clampText, SUMMARY_MAX_CHARS } from "./text.ts";
import { mapOutcome, parseFailureKind, parseVerdict, type Outcome } from "./verdict.ts";

export interface JudgeDeps {
  /** Fixed for this link's lifetime; a mode switch builds a fresh link. */
  config: JudgeConfig;
  registry: () => RegistryLike | undefined;
  cwd: () => string;
  /** The session's currently selected model, as a thunk: `authorize()` runs
   *  long after registration and the user may switch models between asks.
   *  Only consulted when `config.useCurrentModel` is true; `undefined` when
   *  no model is selected. */
  currentModel?: () => { provider: string; id: string } | undefined;
  /** Best-effort notification (captured at `session_start`; `authorize`
   *  receives no context). Failures/circuit trips only — verdicts ride
   *  `appendEntry`, since `notify` has no success level. */
  notify?: (message: string, level?: "info" | "warning" | "error") => void;
  /** Verdict surfacing as a custom session entry (see render.ts). Never
   *  enters LLM context. Optional — the review log records every decision. */
  appendEntry?: (data: JudgeEntryData) => void;
  /**
   * Session hints: `/judge hint`-only (user input, never the model).
   * Extension-owned so rebuilds keep them. `undefined` means none.
   */
  sessionHints?: () => string[];
}

/** The three hint tiers, resolved per review, with their counts for the log. */
interface ResolvedHints {
  list: string[];
  counts: { global: number; project: number; session: number };
}

/** Path-family surfaces: never reviewed, never allowed by this link. */
const PATH_FAMILY =
  /^(path|external_directory|path_read|path_write|external_directory_read|external_directory_write)$/;

function logText(text: string | null, max = 400): string | null {
  return text === null ? null : clampText(text, max);
}

/** Resolve hint tiers: global (config), project (segment-aware cwd
 *  prefix), session (extension state). Prose only — nothing parses it. */
function resolveHints(deps: JudgeDeps): ResolvedHints {
  const global = deps.config.globalHints;
  const project = projectHintsFor(deps.config.projectHints, deps.cwd());
  const session = deps.sessionHints?.() ?? [];
  return {
    list: [...global, ...project, ...session],
    counts: { global: global.length, project: project.length, session: session.length },
  };
}

/** Session state for one link: counters plus the circuit breaker. */
interface LinkState {
  /** Consecutive machinery failures; the circuit opens at `failureBudget`. */
  consecutiveFailures: number;
  /** Opened by `failureBudget` consecutive failures, or — in `active` mode — by
   *  the first deny. Once open, every later ask defers without a model call. */
  circuit: "failures" | "deny" | null;
  asks: number;
  reviews: number;
}

function tripCircuit(state: LinkState, deps: JudgeDeps, by: "failures" | "deny"): void {
  if (state.circuit) return;
  state.circuit = by;
  deps.notify?.(
    `pi-judge circuit open (${by}): the judge is offline for this session — you decide every ask`,
    "warning",
  );
}

/** The absolute floors (module doc steps 2-3): path families, then non-bash
 *  surfaces. `null` when the ask may reach the model. */
function gateSkip(view: AskView): { reason: "path-family" | "surface-not-bash" } | null {
  if (PATH_FAMILY.test(view.surface)) return { reason: "path-family" };
  if (view.surface !== "bash") return { reason: "surface-not-bash" };
  return null;
}

function recordSkip(
  log: AuthorizerLog,
  details: PromptPermissionDetails,
  reason: string,
  extra: Record<string, unknown> = {},
): void {
  log.review("pi_judge.skip", { requestId: details.requestId, reason, ...extra });
}

/** Everything a `pi_judge.decision` record carries; the call sites assemble
 *  it once instead of passing eight positionals. */
interface DecisionRecord {
  details: PromptPermissionDetails;
  view: AskView;
  config: JudgeConfig;
  outcome: Outcome;
  latencyMs: number;
  hintCounts: ResolvedHints["counts"];
  /** The model this review targeted (empty when no model could be named). */
  modelId: string;
  modelSource: "current" | "config";
  /** What tripped the circuit, when it was open at decision time. */
  circuitBy: "failures" | "deny" | null;
}

/** Resolve the model this review targets. With `useCurrentModel`, the live
 *  selection wins and an empty selection yields empty strings — `callModel`'s
 *  guard then defers as `model-unresolved`, with no fallback to the static
 *  pair. Fixed mode reads `provider`/`model` from config. */
function resolveTarget(deps: JudgeDeps): {
  provider: string;
  modelId: string;
  label: string;
  source: "current" | "config";
} {
  if (!deps.config.useCurrentModel) {
    const { provider, model } = deps.config;
    return {
      provider,
      modelId: model,
      label: provider && model ? `${provider}/${model}` : "",
      source: "config",
    };
  }
  const current = deps.currentModel?.();
  // An empty-string id is no selection: it would only produce a bogus
  // "prov/" or "/id" label and a confusing lookup failure downstream.
  return current?.provider && current.id
    ? {
        provider: current.provider,
        modelId: current.id,
        label: `${current.provider}/${current.id}`,
        source: "current",
      }
    : { provider: "", modelId: "", label: "", source: "current" };
}

function record(log: AuthorizerLog, r: DecisionRecord): void {
  const { details, view, config, outcome, hintCounts, circuitBy, modelId, modelSource } = r;
  log.review("pi_judge.decision", {
    requestId: details.requestId,
    mode: config.mode,
    modelId,
    modelSource,
    surface: view.surface,
    floor: view.floor,
    command: logText(view.value, 300),
    // Whole chain + as-typed command: the verdict settled all of it.
    chain: view.chain?.map((c) => logText(c, 200)) ?? null,
    fullCommand: logText(view.fullCommand, 500),
    // Counts, not text: "was this allow hint-driven?" without duplicating config.
    hints: hintCounts,
    verdict: outcome.verdict.kind,
    rawVerdict: outcome.raw?.verdict ?? null,
    risk: outcome.risk,
    summary: logText(outcome.summary, SUMMARY_MAX_CHARS),
    reason: logText(outcome.reason),
    deferKind: outcome.deferKind,
    circuit: circuitBy,
    latencyMs: r.latencyMs,
    forwarded: view.forwarded,
  });
}

export interface JudgeLinkStatus {
  /** Session circuit state; `null` while closed. */
  circuit: "failures" | "deny" | null;
  /** Consecutive machinery failures so far this session. */
  consecutiveFailures: number;
  /** Asks the link has seen this session (including floor skips). */
  asks: number;
  /** Asks that reached a parsed model verdict this session. */
  reviews: number;
  /** Hint counts per tier as of the status read (for `/judge status`). */
  hints: { global: number; project: number; session: number };
}

export interface JudgeLink {
  authorize: Authorizer["authorize"];
  /** Read face of the link's session state (circuit, counters) for `/judge status`. */
  status(): JudgeLinkStatus;
}

export function createJudgeLink(deps: JudgeDeps): JudgeLink {
  const state: LinkState = { consecutiveFailures: 0, circuit: null, asks: 0, reviews: 0 };

  const authorize: Authorizer["authorize"] = async (details, query, log) => {
    // Off mode keeps the link registered — a chain entry with no link makes
    // the gate warn on every ask — but abstains completely: no ask view, no
    // log entry, no model call. The gate's own rules decide.
    if (deps.config.mode === "off") return { kind: "defer" };
    state.asks++;
    const config = deps.config;
    const view = buildAskView(details, deps.cwd());
    if (!view) {
      recordSkip(log, details, "no-ask-view");
      return { kind: "defer" };
    }

    // 1b. truncation floor: the allow would settle the elided span too (module doc).
    if (view.truncated) {
      recordSkip(log, details, "value-truncated", { chars: view.value.length });
      return { kind: "defer" };
    }

    // 2/3. hard floor (path families) + surface floor (bash only) — both
    // absolute; the prompt is bash-shaped by design (module doc steps 2-3).
    // Gate on the view's surface — the same projection the prompt and the
    // policy-parity query use, not a second, possibly divergent source.
    const floor = gateSkip(view);
    if (floor) {
      recordSkip(log, details, floor.reason, { surface: view.surface });
      return { kind: "defer" };
    }

    const hints = resolveHints(deps);

    // 4. session circuit
    if (state.circuit) {
      const target = resolveTarget(deps);
      record(log, {
        details,
        view,
        config,
        outcome: mapOutcome(null, {
          mode: config.mode,
          deferKind: "circuit-open",
          maxAllowRisk: config.maxAllowRisk,
        }),
        latencyMs: 0,
        hintCounts: hints.counts,
        modelId: target.label,
        modelSource: target.source,
        circuitBy: state.circuit,
      });
      return { kind: "defer" };
    }

    // 5. policy parity (defensive: asks should only reach the chain when the
    //    engine is undecided, but the query is cheap and the guard is honest).
    try {
      const check = query.checkPermission(view.surface, view.value, details.agentName ?? undefined);
      if (check.state !== "ask") {
        recordSkip(log, details, "policy-decided", { state: check.state });
        return { kind: "defer" };
      }
    } catch {
      // A query failure must not strand the ask: fall through to review.
    }

    return reviewAsk(deps, state, details, view, hints, log);
  };

  return {
    authorize,
    status: () => ({
      circuit: state.circuit,
      consecutiveFailures: state.consecutiveFailures,
      asks: state.asks,
      reviews: state.reviews,
      hints: resolveHints(deps).counts,
    }),
  };
}

/** Module doc steps 6-7: prompt, model call, parse/map, record, surface.
 *  Machinery failures (call error OR unparseable reply) count toward the
 *  circuit — a prose-only model must not burn the timeout per ask. */
async function reviewAsk(
  deps: JudgeDeps,
  state: LinkState,
  details: PromptPermissionDetails,
  view: AskView,
  hints: ResolvedHints,
  log: AuthorizerLog,
) {
  const config = deps.config;
  const { systemPrompt, userPrompt } = buildPrompts(view, hints.list);

  const target = resolveTarget(deps);
  const assistantPrefill = config.assistantPrefill ? JUDGE_ASSISTANT_PREFILL : undefined;
  const result = await callModel(
    deps.registry(),
    target.provider,
    target.modelId,
    systemPrompt,
    userPrompt,
    {
      timeoutMs: config.timeoutMs,
      maxTokens: config.maxTokens,
      temperature: config.temperature,
      assistantPrefill,
    },
  );

  const parsed = result.ok ? parseVerdict(result.text, assistantPrefill) : null;
  if (!parsed) {
    state.consecutiveFailures++;
    if (state.consecutiveFailures >= config.failureBudget) tripCircuit(state, deps, "failures");
    const kind = result.ok ? parseFailureKind(result.text, assistantPrefill) : result.kind;
    const outcome = mapOutcome(null, {
      mode: config.mode,
      deferKind: kind,
      maxAllowRisk: config.maxAllowRisk,
    });
    record(log, {
      details,
      view,
      config,
      outcome,
      latencyMs: result.latencyMs,
      hintCounts: hints.counts,
      modelId: target.label,
      modelSource: target.source,
      circuitBy: state.circuit,
    });
    if (result.ok) {
      // An assistant-prefilled reply is only the continuation: log it rejoined so the
      // debug record shows the JSON the model actually produced.
      const displayText =
        assistantPrefill && !parseVerdict(result.text)
          ? assistantPrefill + result.text
          : result.text;
      log.debug("pi_judge.unparseable", {
        requestId: details.requestId,
        rawReply: logText(displayText, 500),
        consecutiveFailures: state.consecutiveFailures,
      });
    } else {
      log.debug("pi_judge.call-failed", {
        requestId: details.requestId,
        kind: result.kind,
        detail: logText(result.detail ?? null, 200),
        consecutiveFailures: state.consecutiveFailures,
      });
    }
    deps.notify?.(
      `pi-judge review failed (${kind}): ${logText(view.value, 80)} — deferring to you`,
      "warning",
    );
    return outcome.verdict;
  }

  state.consecutiveFailures = 0;
  state.reviews++;
  const outcome = mapOutcome(parsed, { mode: config.mode, maxAllowRisk: config.maxAllowRisk });
  record(log, {
    details,
    view,
    config,
    outcome,
    latencyMs: result.latencyMs,
    hintCounts: hints.counts,
    modelId: target.label,
    modelSource: target.source,
    circuitBy: state.circuit,
  });

  // Verdict as a custom session entry (colored in render.ts); failures and
  // circuit trips stay on `notify`. Observe surfaces the raw verdict as
  // data; active surfaces the mapped one. `raw` rides defer/observe.
  const entryCommand = logText(view.fullCommand ?? view.value, 400) ?? "";
  const entryKind: JudgeEntryKind =
    config.mode === "observe"
      ? "observe"
      : outcome.verdict.kind === "allow" || outcome.verdict.kind === "deny"
        ? outcome.verdict.kind
        : "defer";
  deps.appendEntry?.({
    kind: entryKind,
    command: entryCommand,
    risk: outcome.risk,
    summary: outcome.summary,
    ...(entryKind === "observe" || entryKind === "defer"
      ? { raw: outcome.raw?.verdict ?? null }
      : {}),
    ...(outcome.verdict.kind === "deny" ? { reason: outcome.verdict.reason ?? null } : {}),
  });
  // A deny is a rogue-agent / injection signal: stop auto-adjudicating so
  // the agent cannot iterate against the judge until a human decides.
  if (entryKind === "deny") tripCircuit(state, deps, "deny");
  return outcome.verdict;
}
