/**
 * Verdict parsing and mode mapping. The reply must be exactly one JSON
 * object (optionally in a single markdown fence): surrounding prose or a
 * second object is a machinery failure (defer), never parsed around.
 *
 * Every mode: machinery failures never map to allow; an allow passes in
 * `active` only when its risk is at or below `maxAllowRisk` (missing risk
 * never passes); `observe` logs and always defers; `off` honors nothing.
 */

import type { AuthorizerVerdict } from "@gotgenes/pi-permission-system";

import { RISK_ORDER, type JudgeMode, type RiskLevel } from "./config.ts";

export interface JudgeVerdict {
  verdict: "allow" | "deny" | "defer";
  risk: RiskLevel | null;
  summary: string | null;
  reason: string | null;
}

/** Why a review produced no usable model verdict, or which failure tripped
 *  the circuit. Floor skips (no ask view, path family, non-bash surface,
 *  policy-decided) never reach `mapOutcome` — they are logged as
 *  `pi_judge.skip` records with their own `reason` field. */
type DeferKind =
  | "circuit-open"
  | "model-unresolved"
  | "timeout"
  | "call-failed"
  | "empty"
  | "no-json"
  | "invalid-verdict";

export interface Outcome {
  /** The verdict the chain receives. */
  verdict: AuthorizerVerdict;
  /** Parsed model output, `null` on machinery failure. */
  raw: JudgeVerdict | null;
  deferKind: DeferKind | null;
  summary: string | null;
  reason: string | null;
  risk: string | null;
}

/** Strip one optional outer markdown-fence pair (```json … ```): a formatting
 *  habit around an otherwise exact payload, not prose to parse around. */
function stripFence(trimmed: string): string {
  const fenced = /^```[a-zA-Z0-9_-]*[ \t]*\r?\n([\s\S]*?)\r?\n?[ \t]*```$/.exec(trimmed);
  return fenced?.[1] !== undefined ? fenced[1].trim() : trimmed;
}

/** Parse JSON after fence-stripping; `undefined` when it is not JSON at all
 *  (JSON.parse never yields `undefined` for valid input). */
function tryParseJson(text: string): unknown {
  try {
    return JSON.parse(stripFence(text.trim()));
  } catch {
    return undefined;
  }
}

/** Parse and validate the JSON verdict from a model reply; `null` when there is none. `assistantPrefill` (the JUDGE_ASSISTANT_PREFILL the request was seeded with) is rejoined when the reply is only the continuation after it. */
export function parseVerdict(text: string, assistantPrefill?: string): JudgeVerdict | null {
  if (!text.trim()) return null;
  const trimmed = stripFence(text.trim());
  let obj = tryParseJson(trimmed);
  if (obj === undefined && assistantPrefill) {
    // Assistant-prefilled replies arrive as the continuation after
    // JUDGE_ASSISTANT_PREFILL, not a complete object — rejoin before
    // parsing. No "starts with {" shortcut: a continuation's summary text
    // can itself begin with "{", and a malformed restart rejoined under
    // the opening quote still fails to parse, so the rejoin attempt is
    // safe either way.
    obj = tryParseJson(assistantPrefill + trimmed);
  }
  if (obj === undefined) return null;
  if (typeof obj !== "object" || obj === null || Array.isArray(obj)) return null;

  const rec = obj as Record<string, unknown>;
  const verdict = rec.verdict;
  if (verdict !== "allow" && verdict !== "deny" && verdict !== "defer") return null;

  const risk =
    typeof rec.risk === "string" ? (RISK_ORDER.find((level) => level === rec.risk) ?? null) : null;
  const summary = typeof rec.summary === "string" && rec.summary.trim() ? rec.summary.trim() : null;
  const reason = typeof rec.reason === "string" && rec.reason.trim() ? rec.reason.trim() : null;

  return { verdict, risk, summary, reason };
}

/** Why `parseVerdict` returned `null` for a completed reply: empty text, not
 *  JSON at all, or JSON that fails verdict validation. Only meaningful when
 *  `parseVerdict` has already failed — callers check that first. With an
 *  `assistantPrefill`, a continuation that rejoins into JSON counts as
 *  invalid-verdict (it parsed, just not as a usable verdict). */
export function parseFailureKind(
  text: string,
  assistantPrefill?: string,
): "empty" | "no-json" | "invalid-verdict" {
  if (!text.trim()) return "empty";
  if (tryParseJson(text) !== undefined) return "invalid-verdict";
  if (assistantPrefill && tryParseJson(assistantPrefill + stripFence(text.trim())) !== undefined) {
    return "invalid-verdict";
  }
  return "no-json";
}

export function mapOutcome(
  parsed: JudgeVerdict | null,
  options: {
    mode: JudgeMode;
    maxAllowRisk: RiskLevel;
    /** Why this review produced no usable verdict; absent for parsed ones. */
    deferKind?: DeferKind | null;
  },
): Outcome {
  const { mode, maxAllowRisk, deferKind = null } = options;
  const base = {
    raw: parsed,
    summary: parsed?.summary ?? null,
    reason: parsed?.reason ?? null,
    risk: parsed?.risk ?? null,
  };

  // Machinery failure: never allow, never deny on a guess — defer.
  if (!parsed) {
    return {
      ...base,
      verdict: { kind: "defer" },
      deferKind: deferKind ?? "invalid-verdict",
    };
  }

  // Off mode defers in authorize() before any review, so that branch is
  // belt-and-suspenders for a stale config; observe mode logs the review but
  // the human decides.
  // Either way: never honor a verdict.
  if (mode === "off" || mode === "observe") {
    return { ...base, verdict: { kind: "defer" }, deferKind: null };
  }

  if (parsed.verdict === "allow") {
    // The risk scale is the judge's self-assessment; the operator decides via
    // `maxAllowRisk` how much self-grading an auto-allow may rest on. An allow
    // passes when its risk is at or below the threshold (a missing risk field
    // defers).
    if (
      parsed.risk !== null &&
      RISK_ORDER.indexOf(parsed.risk) <= RISK_ORDER.indexOf(maxAllowRisk)
    ) {
      return { ...base, verdict: { kind: "allow" }, deferKind: null };
    }
    return { ...base, verdict: { kind: "defer" }, deferKind: null };
  }

  if (parsed.verdict === "deny") {
    return {
      ...base,
      verdict: { kind: "deny", reason: parsed.reason ?? "pi-judge denied this request" },
      deferKind: null,
    };
  }

  return { ...base, verdict: { kind: "defer" }, deferKind: null };
}
