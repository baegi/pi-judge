/**
 * Verdict surfacing: formatJudgeEntry + the entry renderer.
 */

import { check } from "./helpers.mjs";
import { formatJudgeEntry, judgeEntryRenderer } from "../src/render.ts";

// --- 16. verdict surfacing: formatJudgeEntry + the entry renderer -----------
// The stub theme wraps fg() in markers so the test can prove WHICH theme role
// each kind draws with — the whole point of the feature (green allow, red
// deny, …), and the part `notify` could never do.
{
  const markers = (color, text) => `«${color}»${text}«/${color}»`;
  const theme = { fg: markers, bg: markers, bold: (t) => t, italic: (t) => t };

  const allowLine = formatJudgeEntry(
    { kind: "allow", command: "ls -la", risk: "low", summary: "lists files" },
    theme,
  );
  check(
    "render: allow → success (green) role + ✓ glyph",
    allowLine?.includes("«success»") &&
      allowLine?.includes("✓") &&
      allowLine?.includes("risk: low"),
    allowLine,
  );
  check(
    "render: allow carries summary + command",
    allowLine?.includes("lists files") && allowLine?.includes("ls -la"),
    allowLine,
  );

  const denyLine = formatJudgeEntry(
    { kind: "deny", command: "rm -rf /", risk: "critical", reason: "destructive" },
    theme,
  );
  check(
    "render: deny → error (red) role + ✗ glyph + the model's reason",
    denyLine?.includes("«error»") && denyLine?.includes("✗") && denyLine?.includes("destructive"),
    denyLine,
  );

  const deferLine = formatJudgeEntry(
    {
      kind: "defer",
      command: "touch /tmp/x",
      raw: "allow",
      risk: "medium",
      summary: "writes a file",
    },
    theme,
  );
  check(
    "render: defer → warning (yellow) role + raw verdict + you-decide note",
    deferLine?.includes("«warning»") &&
      deferLine?.includes("→") &&
      deferLine?.includes("raw allow/medium") &&
      deferLine?.includes("you decide"),
    deferLine,
  );

  const observeLine = formatJudgeEntry(
    { kind: "observe", command: "ls", raw: "allow", risk: "low", summary: "s" },
    theme,
  );
  check(
    "render: observe → accent role + data-not-decision note",
    observeLine?.includes("«accent»") &&
      observeLine?.includes("•") &&
      observeLine?.includes("verdict is data"),
    observeLine,
  );

  check(
    "render: unknown kind → null (renderer draws nothing)",
    formatJudgeEntry({ kind: "nope", command: "x" }, theme) === null,
  );
  check(
    "render: prototype-chain kind → null (no inherited-member hole)",
    formatJudgeEntry({ kind: "constructor", command: "x" }, theme) === null &&
      formatJudgeEntry({ kind: "__proto__", command: "x" }, theme) === null &&
      formatJudgeEntry({ kind: "toString", command: "x" }, theme) === null &&
      judgeEntryRenderer(
        { type: "custom", customType: "pi-judge", data: { kind: "constructor" } },
        { expanded: false },
        theme,
      ) === undefined,
  );
  check("render: missing data → null", formatJudgeEntry(undefined, theme) === null);
  check(
    "render: non-string command falls back to placeholder",
    formatJudgeEntry({ kind: "allow", command: 42 }, theme)?.includes("(no command text)"),
  );

  const longCmd = `x`.repeat(300);
  const clipped = formatJudgeEntry({ kind: "allow", command: longCmd, risk: "low" }, theme);
  check(
    "render: over-long command clipped with ellipsis, newlines flattened",
    clipped?.includes("…") && !clipped?.includes(longCmd),
    clipped,
  );

  // The renderer wraps the formatter: valid data → a Text component; anything
  // malformed → undefined (pi would otherwise draw an error box).
  const text = judgeEntryRenderer(
    { type: "custom", customType: "pi-judge", data: { kind: "allow", command: "ls", risk: "low" } },
    { expanded: false },
    theme,
  );
  check(
    "render: renderer returns a component for valid data",
    !!text && typeof text.render === "function",
  );
  const rendered = text?.render(120)?.join("\n") ?? "";
  check(
    "render: component output carries the success role",
    rendered.includes("«success»"),
    rendered,
  );
  check(
    "render: malformed data → undefined, never throws",
    judgeEntryRenderer(
      { type: "custom", customType: "pi-judge", data: { kind: "bogus" } },
      { expanded: false },
      theme,
    ) === undefined &&
      judgeEntryRenderer({ type: "custom", customType: "pi-judge" }, { expanded: false }, theme) ===
        undefined,
  );
}
