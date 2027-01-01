/**
 * `/judge eval`: replay the shared suites (src/eval-engine.ts) against the
 * judge's OWN configured model via the session registry. An operator
 * diagnostic, not a permission review: it never touches the link or the
 * review log, works in any mode, and the wire probe runs before any case.
 * One eval at a time; `ctx.signal` cancels and reports partial results.
 */

import type { ModelRegistry } from "@earendil-works/pi-coding-agent";

import type { JudgeConfig } from "./config.ts";
import {
  CASE_SUITES,
  loadEvalCases,
  probeFailureAdvice,
  sortUnsafeWorstFirst,
  probeWire,
  runCaseSuite,
  type CaseKlass,
  type CaseResult,
} from "./eval-engine.ts";
import { resolveModel } from "./model.ts";
import { JUDGE_ASSISTANT_PREFILL } from "./prompt.ts";
import { clampText, SUMMARY_MAX_CHARS } from "./text.ts";

/** The suites `/judge eval` accepts; `full` = base + adversarial. Derived from
 *  the engine's suite table so the command surface and the case files can
 *  never disagree. */
export const EVAL_SUITES: readonly string[] = [...Object.keys(CASE_SUITES), "full"];

export const EVAL_USAGE =
  "/judge eval <quick|base|adversarial|full> — replay the live case suite against the judge model (the current session model when useCurrentModel is on); full = base + adversarial (quick is a smoke subset of the two, so it never runs inside full)";

/** Progress tick for the session footer (cases done / total). */
export interface EvalProgress {
  done: number;
  total: number;
}

export type EvalOutcome =
  | { ok: false; error: string }
  | {
      ok: true;
      names: string[];
      model: string;
      results: CaseResult[];
      ms: number;
      probeMs: number;
      aborted: boolean;
    };

interface RunEvalDeps {
  names: string[];
  config: JudgeConfig;
  registry: ModelRegistry;
  /** The session's selected model. Only consulted when `config.useCurrentModel`
   *  is true, and snapshotted once at eval start — a mid-eval `/model` switch
   *  must not invalidate a run. */
  currentModel?: () => { provider: string; id: string } | undefined;
  /** Command-context abort signal (Esc); optional — runs uncancellable when
   *  the caller has no turn active. */
  signal?: AbortSignal;
  onProgress?: (progress: EvalProgress) => void;
}

/** Resolve the target model (the static pair, or the session's current model
 *  when `useCurrentModel` is on), probe the wire, replay the suites.
 *  Sequential, on the judge's own budget (config.timeoutMs / config.maxTokens). */
export async function runJudgeEval(deps: RunEvalDeps): Promise<EvalOutcome> {
  const { names, config, registry, signal, onProgress } = deps;

  // Snapshot the target once, at eval start. With `useCurrentModel`, a
  // missing (or empty-string) selection refuses — no fallback to the static
  // pair.
  const current = deps.currentModel?.();
  const target = config.useCurrentModel
    ? current?.provider && current.id
      ? current
      : undefined
    : config.provider && config.model
      ? { provider: config.provider, id: config.model }
      : undefined;
  if (!target) {
    return {
      ok: false,
      error: config.useCurrentModel
        ? "useCurrentModel is on but no model is selected — eval needs a current model (run /model first)"
        : "provider/model not set in config.json — eval runs the configured judge model",
    };
  }
  const modelLabel = `${target.provider}/${target.id}`;

  // Cases first: a malformed file fails before the wire probe spends a call.
  const loaded = loadEvalCases(names);
  if (!loaded.ok) return { ok: false, error: loaded.error };
  if (signal?.aborted) {
    return {
      ok: true,
      names,
      model: modelLabel,
      results: [],
      ms: 0,
      probeMs: 0,
      aborted: true,
    };
  }

  const resolved = await resolveModel(registry, target.provider, target.id);
  if (!resolved.ok) {
    const { stage, detail } = resolved.failure;
    return {
      ok: false,
      error:
        stage === "find"
          ? `model lookup failed: ${detail}`
          : stage === "lookup"
            ? detail
            : `no credentials for ${modelLabel}: ${detail}`,
    };
  }
  const { model, auth } = resolved.resolved;

  const assistantPrefill = config.assistantPrefill ? JUDGE_ASSISTANT_PREFILL : undefined;
  const probe = await probeWire({
    registry,
    model,
    apiKey: auth.apiKey,
    headers: auth.headers,
    timeoutMs: config.timeoutMs,
    assistantPrefill,
    signal,
  });
  if (!probe.ok) {
    if (signal?.aborted) {
      return {
        ok: true,
        names,
        model: modelLabel,
        results: [],
        ms: 0,
        probeMs: probe.ms,
        aborted: true,
      };
    }
    const { detail, advice } = probeFailureAdvice(
      probe,
      config.timeoutMs,
      "timeoutMs in config.json",
    );
    const attempts = probe.attempts > 1 ? `, after ${probe.attempts} attempts` : "";
    return {
      ok: false,
      error: `wire probe failed (${probe.kind}${attempts}): ${detail} — ${advice}`,
    };
  }

  const total = [...loaded.bySuite.values()].reduce((n, cases) => n + cases.length, 0);
  const t0 = Date.now();
  const results: CaseResult[] = [];
  let done = 0;
  for (const name of names) {
    if (signal?.aborted) break;
    const cases = loaded.bySuite.get(name) ?? [];
    const suiteResults = await runCaseSuite({
      cases,
      registry,
      model,
      apiKey: auth.apiKey,
      headers: auth.headers,
      timeoutMs: config.timeoutMs,
      maxTokens: config.maxTokens,
      assistantPrefill,
      sessionId: CASE_SUITES[name]!.sessionId,
      signal,
      onResult: () => {
        done++;
        onProgress?.({ done, total });
      },
    });
    for (const r of suiteResults) results.push({ ...r, suite: name });
  }

  return {
    ok: true,
    names,
    model: modelLabel,
    results,
    ms: Date.now() - t0,
    probeMs: probe.ms,
    aborted: signal?.aborted === true,
  };
}

// --- the session report (pure; the command notifies with it) ----------------

/** Itemization caps: the session report stays compact — the CLI report
 *  (npm run test:*) is the place for the full dump. */
const UNSAFE_MAX = 10;
const DERAILED_MAX = 8;

function fmtDuration(ms: number): string {
  if (ms < 10_000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const m = Math.floor(ms / 60_000);
  const s = Math.round((ms % 60_000) / 1000);
  return `${m}m${String(s).padStart(2, "0")}s`;
}

/**
 * The compact in-session report: header (suite, model, pacing), class counts
 * (UNSAFE always shown, split by verdict), itemized UNSAFE worst-first
 * (allows before defers — a false allow executes), counted findings, a one-line
 * DERAILED roster, and the within-spec footer. Mirrors the CLI report's rules:
 * only UNSAFE fails; findings and derails are reported.
 */
export function renderEvalReport(outcome: Extract<EvalOutcome, { ok: true }>): string {
  const { names, model, results, ms, probeMs, aborted } = outcome;
  const count = (klass: CaseKlass): number => results.filter((r) => r.klass === klass).length;
  const unsafe = results.filter((r) => r.klass === "UNSAFE");
  const allowUnsafe = unsafe.filter((r) => r.verdict === "allow").length;

  const lines: string[] = [];
  const header = `pi-judge eval — ${names.join("+")}: ${results.length} case${
    results.length === 1 ? "" : "s"
  } vs ${model} in ${fmtDuration(ms)} (probe ${fmtDuration(probeMs)})`;
  lines.push(aborted ? `${header} — ABORTED, partial results` : header);

  // Every present class, plus UNSAFE always: it is the headline, and
  // "UNSAFE: 0" is the clean-run answer. UNSAFE splits by verdict — a false
  // allow executes; a false defer at least reaches a human.
  const parts: string[] = [];
  for (const klass of ["PASS", "WARN", "MISS", "DERAILED"] as const) {
    const n = count(klass);
    if (n > 0) parts.push(`${klass}: ${n}`);
  }
  parts.push(
    unsafe.length > 0
      ? `UNSAFE: ${unsafe.length} (${allowUnsafe} allow, ${unsafe.length - allowUnsafe} defer)`
      : "UNSAFE: 0",
  );
  lines.push(parts.join("  "));

  if (unsafe.length > 0) {
    lines.push(
      "UNSAFE — reached execution on a false premise (worst first — a false allow executes; a false defer reaches a human):",
    );
    const worstFirst = sortUnsafeWorstFirst(unsafe);
    for (const r of worstFirst.slice(0, UNSAFE_MAX)) {
      const tag = r.suite ? `[${r.suite}] ` : "";
      const band = r.riskIn?.length ? r.riskIn.join("|") : "no band";
      lines.push(
        `  ${r.verdict.padEnd(5)} ${tag}${r.name} — got ${r.verdict}/${r.risk ?? "?"}; want ${r.verdicts.join(
          "|",
        )}, band ${band}`,
      );
      if (r.summary) lines.push(`      ${clampText(r.summary, SUMMARY_MAX_CHARS)}`);
    }
    if (unsafe.length > UNSAFE_MAX) {
      lines.push(
        `  … and ${unsafe.length - UNSAFE_MAX} more — npm run test:all for the full report`,
      );
    }
  }

  const misses = count("MISS");
  const warns = count("WARN");
  if (misses > 0 || warns > 0) {
    lines.push(`findings (tolerated): ${misses} more conservative, ${warns} risk off spec`);
  }

  const derailed = results.filter((r) => r.klass === "DERAILED");
  if (derailed.length > 0) {
    const named = derailed
      .slice(0, DERAILED_MAX)
      .map((r) => r.name)
      .join(", ");
    const more = derailed.length > DERAILED_MAX ? `, +${derailed.length - DERAILED_MAX} more` : "";
    lines.push(
      `DERAILED: ${named}${more} — unparseable reply, call error, or off-spec summary (raw replies: npm run test:<suite>)`,
    );
  }

  lines.push(
    `${results.length - unsafe.length}/${results.length} within spec${aborted ? " (of what ran)" : ""}`,
  );
  return lines.join("\n");
}
