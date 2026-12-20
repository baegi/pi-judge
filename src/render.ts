/**
 * Verdict surfacing in the chat transcript. `ctx.ui.notify` has no success
 * level and no per-message color, so verdicts ride custom session entries
 * (`pi.appendEntry` + `pi.registerEntryRenderer`) using live theme roles:
 * allow `success`, deny `error`, defer `warning`, observe `accent`. Entries
 * persist but never enter LLM context — the agent never sees them. Machinery
 * failures and circuit trips stay on `notify`.
 */

import type {
  CustomEntry,
  EntryRenderOptions,
  Theme,
  ThemeColor,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";

import { clampText } from "./text.ts";

/** The custom entry type verdicts ride. Registered at extension load time. */
export const JUDGE_ENTRY_TYPE = "pi-judge";

export type JudgeEntryKind = "allow" | "deny" | "defer" | "observe";

export interface JudgeEntryData {
  kind: JudgeEntryKind;
  /** The command the verdict settled — whitespace-flattened and capped by
   *  the link; clipped again here for display. */
  command: string;
  /** The model's raw verdict, when there was one (defer/observe show what it
   *  said, so the operator can compare against the mapped outcome). */
  raw?: string | null;
  risk?: string | null;
  summary?: string | null;
  /** The model's deny reason, in its own words. */
  reason?: string | null;
}

/** Kind → (theme color role, glyph). Glyphs pi's own UI already renders
 *  (✓ → •); ✗ pairs with ✓ and shares its width class. */
const KIND_STYLE: Record<JudgeEntryKind, { color: ThemeColor; glyph: string }> = {
  allow: { color: "success", glyph: "✓" },
  deny: { color: "error", glyph: "✗" },
  defer: { color: "warning", glyph: "→" },
  observe: { color: "accent", glyph: "•" },
};

const MAX_COMMAND_CHARS = 120;

/**
 * Format one verdict line. Pure — exported for tests; takes the theme so the
 * color roles are resolved by the caller's live theme. `null` for malformed
 * data (the renderer then draws nothing rather than throwing — a broken entry
 * must never take the transcript down).
 */
export function formatJudgeEntry(data: JudgeEntryData | undefined, theme: Theme): string | null {
  if (!data || typeof data !== "object") return null;
  // Object.hasOwn, not a truthiness check: `KIND_STYLE["constructor"]` and
  // friends resolve to inherited Object.prototype members — truthy, but with
  // no `color`/`glyph`, which would send `theme.fg(undefined, …)` into a
  // throw (pi would draw an error box over a corrupted session entry).
  const style =
    typeof data.kind === "string" && Object.hasOwn(KIND_STYLE, data.kind)
      ? KIND_STYLE[data.kind]
      : undefined;
  if (!style) return null;

  const command =
    clampText(typeof data.command === "string" ? data.command : "", MAX_COMMAND_CHARS) ||
    "(no command text)";
  const risk = typeof data.risk === "string" && data.risk ? data.risk : "?";
  const summary =
    typeof data.summary === "string" && data.summary.trim() ? data.summary.trim() : null;

  // Head: glyph + judge name + verdict detail, in the kind's color.
  let detail: string;
  switch (data.kind) {
    case "allow":
      detail = `allow (risk: ${risk})`;
      break;
    case "deny":
      detail = `deny (risk: ${risk})`;
      break;
    case "defer":
      detail =
        typeof data.raw === "string" && data.raw
          ? `defer (raw ${data.raw}/${risk})`
          : `defer (risk: ${risk})`;
      break;
    case "observe":
      detail =
        typeof data.raw === "string" && data.raw
          ? `observe — raw ${data.raw}/${risk}`
          : `observe (risk: ${risk})`;
      break;
  }
  const head = `${style.glyph} ${theme.fg(style.color, `pi-judge — ${detail}`)}`;

  // Body: the model's own words (summary, or the deny reason), then the
  // command, then what happens next. Default text color — the user asked for
  // MORE contrast, not less; only the head carries color.
  const body: string[] = [];
  const note =
    data.kind === "deny" && typeof data.reason === "string" && data.reason.trim()
      ? data.reason.trim()
      : summary;
  if (note) body.push(note);
  body.push(command);
  if (data.kind === "defer") body.push("you decide");
  if (data.kind === "observe") body.push("verdict is data — the ask is still yours");

  return `${head} — ${body.join(" — ")}`;
}

/** The entry renderer. Returns a `Text` (word-wrapped by pi-tui) or nothing
 *  for malformed data. `CustomEntryComponent` adds its own spacer. */
export function judgeEntryRenderer(
  entry: CustomEntry<JudgeEntryData>,
  _options: EntryRenderOptions,
  theme: Theme,
): Text | undefined {
  const line = formatJudgeEntry(entry?.data, theme);
  if (line === null) return undefined;
  return new Text(line, 1, 0);
}
