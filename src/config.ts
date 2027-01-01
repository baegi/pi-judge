/**
 * Judge configuration: plain JSON read from
 * `<agentDir>/extensions/pi-judge/config.json`, validated
 * field-by-field with a default fallback for every rejected field. Problems
 * are reported as issues, never thrown. Anchored to the agent dir (like
 * pi-permission-system's config) so any install layout works.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { getAgentDir } from "@earendil-works/pi-coding-agent";

import { HINTS_MAX_PER_TIER, HINT_MAX_CHARS, normalizeHint, normalizeProjectKey } from "./hints.ts";

/** The name this link is registered under; the operator names it in
 *  pi-permission-system's `authorizerChain` to activate it. */
export const LINK_NAME = "pi-judge";

export type JudgeMode =
  /** Log every review verdict to the review log but always defer to the human. Dogfooding posture: measure the reviewer before arming it. */
  | "observe"
  /** Honor the reviewer's allow/deny; defer on everything else. */
  | "active"
  /** No review at all: the link is not registered, so no ask is ever touched
   *  and no model is ever called. A missing chain name is fail-safe upstream
   *  (skipped → defer), so `off` can never allow anything by accident. */
  | "off";

const MODES: readonly JudgeMode[] = ["observe", "active", "off"];

export interface JudgeConfig {
  /** Required, no default ships — unset provider/model fail-safe defers every review. Ignored while `useCurrentModel` is true (kept in the file for switching back). */
  provider: string;
  model: string;
  /** Judge with the model currently selected in the session (`/model`), resolved per review. While true, `provider`/`model` are ignored; a missing selection defers like any other unresolved model — no fallback to the static pair. Default false. */
  useCurrentModel: boolean;
  /** Per-review budget in ms; the abort signal spans the whole call. */
  timeoutMs: number;
  /** Cap on the judge's answer tokens. */
  maxTokens: number;
  /** Force direct-JSON generation: the request ends with a trailing assistant message carrying the opening of the verdict object (`{"summary": "`) so the model continues inside the JSON instead of thinking first. Only verified on llama.cpp; opt-in — servers that restart the turn or reject trailing assistant messages will defer (fail-safe) rather than misjudge. Default false. */
  assistantPrefill: boolean;
  /** Sampling temperature (0: same ask, same answer). */
  temperature: number;
  mode: JudgeMode;
  /** Maximum risk an "allow" verdict may carry in `active` mode; every band
   *  at or below it passes too (e.g. `"low"` auto-allows `none` and `low`).
   *  The risk scale is the judge's self-assessment, so the operator — not the
   *  model — decides how much self-grading it trusts. There is no value that
   *  disables auto-allow while keeping deny/defer: `mode: "observe"` is that
   *  posture. */
  maxAllowRisk: RiskLevel;
  /** Consecutive machinery failures (timeout / call failure / unresolved model) before the session circuit opens; every later ask defers without a model call. Resets on session restart. */
  failureBudget: number;
  /**
   * Global operator policy hints — prose preferences ("allow read-only
   * commands on homelab-1 via ssh") injected into the judge's prompt as
   * operator policy. Operator-authored only: this file lives outside the
   * project tree, and the agent can only modify it through a gated ask.
   */
  globalHints: string[];
  /**
   * Project hints keyed by absolute cwd (normalized: `~` expanded, realpath
   * applied), matched segment-aware — a key applies to the cwd itself and
   * every subdirectory of it. Stored operator-side like `globalHints`, so an agent
   * can never rewrite its own guidance by editing the repo.
   */
  projectHints: Record<string, string[]>;
}

/** Per-call budget used when no config value (or a direct caller) supplies one. */
export const DEFAULT_TIMEOUT_MS = 15_000;
/** Answer-token cap used when no config value (or a direct caller) supplies one. */
export const DEFAULT_MAX_TOKENS = 512;
/** `AbortSignal.timeout` throws above 2^31 - 1; a hand-written timeout beyond
 *  that would throw past the fail-safe, so config rejects it up front. */
const MAX_TIMEOUT_MS = 2_147_483_647;

export const DEFAULT_CONFIG: JudgeConfig = {
  // provider/model are required: no default ships. Unset → every review
  // fail-safe defers with a "not configured" message (see model.ts).
  provider: "",
  model: "",
  useCurrentModel: false,
  timeoutMs: DEFAULT_TIMEOUT_MS,
  maxTokens: DEFAULT_MAX_TOKENS,
  assistantPrefill: false,
  temperature: 0,
  mode: "observe",
  maxAllowRisk: "low",
  failureBudget: 3,
  globalHints: [],
  projectHints: {},
};

/** Validate a hand-written hint array (config.json or a `/judge` write):
 *  valid entries are kept in order, rejected ones reported as issues, the
 *  per-tier cap enforced. Shared by the `globalHints` and `projectHints` loaders. */
function takeHintList(value: unknown, keyPath: string, issues: ConfigIssue[]): string[] {
  if (!Array.isArray(value)) {
    issues.push({ path: keyPath, message: "expected an array of hint strings, kept default" });
    return [];
  }
  const out: string[] = [];
  for (const [i, entry] of value.entries()) {
    if (out.length >= HINTS_MAX_PER_TIER) {
      issues.push({
        path: `${keyPath}[${i}]`,
        message: `over the ${HINTS_MAX_PER_TIER}-hint per-tier cap, dropped`,
      });
      continue;
    }
    const hint = normalizeHint(entry);
    if (hint === null) {
      issues.push({
        path: `${keyPath}[${i}]`,
        message: `expected a non-empty string under ${HINT_MAX_CHARS} characters, dropped`,
      });
      continue;
    }
    out.push(hint);
  }
  return out;
}

export interface ConfigIssue {
  path: string;
  message: string;
}

export interface LoadResult {
  config: JudgeConfig;
  issues: ConfigIssue[];
  /** Path the config was read from, or `null` when only defaults applied. */
  sourcePath: string | null;
}

const CONFIG_DIR_NAME = "pi-judge";

/** The single config location: `<agentDir>/extensions/pi-judge/config.json` —
 *  beside pi-permission-system's own config dir, independent of where this
 *  extension's code is installed from. */
export function configPath(): string {
  return join(getAgentDir(), "extensions", CONFIG_DIR_NAME, "config.json");
}

/** Valid risk labels, lowest blast radius first — the order verdict.ts and
 *  eval-engine.ts compare risk by index. `RiskLevel` is the union of these
 *  labels; anything parsed from the wild is narrowed through this tuple. */
export const RISK_ORDER = ["none", "low", "medium", "high", "critical"] as const;
export type RiskLevel = (typeof RISK_ORDER)[number];

/** The operator-facing `provider/model` label; an unset pair says what to do.
 *  Shared by the status render, the eval start notice, and the registration
 *  log line so the three can never disagree. */
export function modelLabel(config: Pick<JudgeConfig, "provider" | "model">): string {
  return config.provider && config.model
    ? `${config.provider}/${config.model}`
    : "(unset — set provider/model in config.json)";
}

/** Model label for a live session: with `useCurrentModel`, the selected
 *  model (or its absence); otherwise the static pair. */
export function modelLabelFor(
  config: Pick<JudgeConfig, "provider" | "model" | "useCurrentModel">,
  current?: { provider: string; id: string },
): string {
  if (config.useCurrentModel) {
    return current ? `current (${current.provider}/${current.id})` : "current (none selected)";
  }
  return modelLabel(config);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function loadConfig(path: string = configPath()): LoadResult {
  const issues: ConfigIssue[] = [];
  // Clone the mutable hints too: a shallow spread would alias DEFAULT_CONFIG's
  // array/object, so any in-place mutation of a returned config would
  // corrupt the default for every later loadConfig() call.
  const config: JudgeConfig = {
    ...DEFAULT_CONFIG,
    globalHints: [...DEFAULT_CONFIG.globalHints],
    projectHints: Object.fromEntries(
      Object.entries(DEFAULT_CONFIG.projectHints).map(([key, hints]) => [key, [...hints]]),
    ),
  };

  if (!existsSync(path)) {
    return { config, issues, sourcePath: null };
  }

  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    issues.push({ path, message: `unparseable JSON — ${String(err)}` });
    return { config, issues, sourcePath: path };
  }

  if (!isRecord(raw)) {
    issues.push({ path, message: "top level must be an object" });
    return { config, issues, sourcePath: path };
  }

  const takeString = (key: "provider" | "model"): void => {
    const value = raw[key];
    if (value === undefined) return;
    if (typeof value === "string" && value.trim()) {
      config[key] = value.trim();
    } else {
      issues.push({ path, message: `${key}: expected a non-empty string, kept default` });
    }
  };

  const takePositiveInt = (
    key: "timeoutMs" | "maxTokens" | "failureBudget",
    cap?: number,
  ): void => {
    const value = raw[key];
    if (value === undefined) return;
    if (
      typeof value === "number" &&
      Number.isInteger(value) &&
      value > 0 &&
      (cap === undefined || value <= cap)
    ) {
      config[key] = value;
    } else {
      issues.push({
        path,
        message: `${key}: expected a positive integer${cap ? ` up to ${cap}` : ""}, kept default`,
      });
    }
  };

  const takeBoolean = (key: "useCurrentModel" | "assistantPrefill"): void => {
    const value = raw[key];
    if (value === undefined) return;
    if (typeof value === "boolean") {
      config[key] = value;
    } else {
      issues.push({ path, message: `${key}: expected a boolean, kept default` });
    }
  };

  takeString("provider");
  takeString("model");
  takeBoolean("useCurrentModel");
  takePositiveInt("timeoutMs", MAX_TIMEOUT_MS);
  takePositiveInt("maxTokens");
  takePositiveInt("failureBudget");

  takeBoolean("assistantPrefill");

  // temperature: any number in [0, 2]; 0 is the sane reviewer default.
  if (raw.temperature !== undefined) {
    const value = raw.temperature;
    if (typeof value === "number" && value >= 0 && value <= 2) {
      config.temperature = value;
    } else {
      issues.push({ path, message: "temperature: expected a number in [0, 2], kept default" });
    }
  }

  if (raw.mode !== undefined) {
    if (MODES.includes(raw.mode as JudgeMode)) {
      config.mode = raw.mode as JudgeMode;
    } else {
      issues.push({
        path,
        message: `mode: expected "observe", "active" or "off", kept "${config.mode}"`,
      });
    }
  }

  if (raw.maxAllowRisk !== undefined) {
    const value = typeof raw.maxAllowRisk === "string" ? raw.maxAllowRisk.trim() : null;
    const matched = value === null ? undefined : RISK_ORDER.find((risk) => risk === value);
    if (matched) {
      config.maxAllowRisk = matched;
    } else {
      issues.push({
        path,
        message: `maxAllowRisk: expected one of ${RISK_ORDER.join("/")}, kept default`,
      });
    }
  }

  if (raw.globalHints !== undefined) {
    config.globalHints = takeHintList(raw.globalHints, `${path}#globalHints`, issues);
  }

  if (raw.projectHints !== undefined) {
    if (!isRecord(raw.projectHints)) {
      issues.push({
        path: `${path}#projectHints`,
        message: "expected an object of cwd → hint array, kept default",
      });
    } else {
      const projects: Record<string, string[]> = {};
      for (const [rawKey, rawValue] of Object.entries(raw.projectHints)) {
        const key = normalizeProjectKey(rawKey);
        if (key === null) {
          issues.push({
            path: `${path}#projectHints`,
            message: `project key "${rawKey}": expected an absolute path or ~/path, skipped`,
          });
          continue;
        }
        // Duplicate normalized keys (e.g. a symlink pair) merge rather than
        // clobber — both spellings were meant to carry hints. The per-tier
        // cap is enforced on the merged tier, not per raw key.
        const hints = takeHintList(rawValue, `${path}#projectHints[${key}]`, issues);
        const merged = [...(projects[key] ?? []), ...hints];
        if (merged.length > HINTS_MAX_PER_TIER) {
          issues.push({
            path: `${path}#projectHints[${key}]`,
            message: `merged tier over the ${HINTS_MAX_PER_TIER}-hint per-tier cap, truncated`,
          });
          projects[key] = merged.slice(0, HINTS_MAX_PER_TIER);
        } else {
          projects[key] = merged;
        }
      }
      config.projectHints = projects;
    }
  }

  // Unknown keys are reported, never silently swallowed: a typo'd field
  // (maxAllowRisk spelled wrong, timeoutMs…) would otherwise pass unnoticed
  // while the operator believes it is in effect. Derived from DEFAULT_CONFIG
  // so a new field cannot be added without being recognized here.
  const known = new Set<string>(Object.keys(DEFAULT_CONFIG));
  for (const key of Object.keys(raw)) {
    if (!known.has(key)) {
      issues.push({ path, message: `unknown field "${key}" — ignored` });
    }
  }

  return { config, issues, sourcePath: path };
}

type ConfigWriteResult = { ok: true; result: LoadResult } | { ok: false; error: string };

/**
 * Surgical config update for operator commands (`/judge …`): read the existing
 * raw JSON — refusing to overwrite content this extension could not parse —
 * set only the patched keys, and rewrite atomically (temp file + rename), so
 * hand-written fields the loader ignores survive untouched.
 *
 * The patch is typed, so only values this extension validates can be written;
 * the post-write `loadConfig` re-validates and reports anything odd as an
 * issue. Nothing here can throw past the `ok` result: a failed write leaves
 * the previous file exactly as it was.
 */
export function writeConfigFields(
  patch: Partial<JudgeConfig>,
  path: string = configPath(),
): ConfigWriteResult {
  let base: Record<string, unknown> = {};
  if (existsSync(path)) {
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(path, "utf8"));
    } catch (err) {
      return {
        ok: false,
        error: `existing config is unparseable — refusing to overwrite — ${String(err)}`,
      };
    }
    if (!isRecord(raw)) {
      return { ok: false, error: "existing config is not an object — refusing to overwrite" };
    }
    base = raw;
  }

  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  try {
    // Fresh installs have no config dir yet; /judge writes must create it.
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(tmp, `${JSON.stringify({ ...base, ...patch }, null, 2)}\n`, "utf8");
    // Same-directory rename → atomic on POSIX.
    renameSync(tmp, path);
  } catch (err) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // best-effort cleanup
    }
    return { ok: false, error: `write failed — ${String(err)}` };
  }

  return { ok: true, result: loadConfig(path) };
}
