/**
 * The pi-judge custom session entry contract.
 *
 * Leaf module — zero imports — so downstream readers (e.g. the
 * paseo-pi-judge plugin) can depend on the entry shape via the `./entry`
 * subpath export without pulling in the pi extension tree (`pi-coding-agent`,
 * `pi-tui`, the permission system). External readers of session entries
 * validate with `isJudgeEntryData`; `render.ts` (the TUI renderer)
 * enforces the same shape independently. Treat any shape change as a
 * minor version bump.
 *
 * The entry rides `pi.appendEntry(JUDGE_ENTRY_TYPE, data)` and never enters
 * LLM context.
 */

/** The custom entry type verdicts ride. Registered at extension load time. */
export const JUDGE_ENTRY_TYPE = "pi-judge";

export type JudgeEntryKind = "allow" | "deny" | "defer" | "observe";

export interface JudgeEntryData {
  kind: JudgeEntryKind;
  /** The command the verdict settled — whitespace-flattened and capped by
   *  the link; clipped again by each renderer for display. */
  command: string;
  /** The model's raw verdict, when there was one (defer/observe show what it
   *  said, so the operator can compare against the mapped outcome). */
  raw?: string | null;
  risk?: string | null;
  summary?: string | null;
  /** The model's deny reason, in its own words. */
  reason?: string | null;
}

const KINDS: readonly JudgeEntryKind[] = ["allow", "deny", "defer", "observe"];

/** Runtime guard for untrusted data (session files on disk). Prototype-safe:
 *  membership in the frozen kind list, not a truthy lookup, so
 *  `kind === "constructor"`-style values can't masquerade as verdicts.
 *  Requires `command` to be a string — the one field every renderer needs.
 *  Never throws; malformed data is `false` so callers can skip it. */
export function isJudgeEntryData(data: unknown): data is JudgeEntryData {
  if (!data || typeof data !== "object") return false;
  const rec = data as Record<string, unknown>;
  const kind = rec.kind;
  if (typeof kind !== "string" || !KINDS.includes(kind as JudgeEntryKind)) return false;
  return typeof rec.command === "string";
}
