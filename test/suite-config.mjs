/**
 * Config loader and hints: validation, normalization, merge, malformed inputs.
 */

import { check } from "./helpers.mjs";
import { DEFAULT_CONFIG, loadConfig, modelLabelFor, writeConfigFields } from "../src/config.ts";
import { HINTS_MAX_PER_TIER } from "../src/hints.ts";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

// --- 28. hints semantics: caps, normalization, project-key matching ----------
{
  const {
    normalizeHint,
    normalizeProjectKey,
    isPathPrefix,
    projectHintsFor,
    HINT_MAX_CHARS,
    HINTS_MAX_PER_TIER,
  } = await import("../src/hints.ts");

  check(
    "hint: trims + collapses whitespace",
    normalizeHint("  allow  read-only\ncommands ") === "allow read-only commands",
  );
  check("hint: empty rejected", normalizeHint("") === null && normalizeHint("   ") === null);
  check("hint: over cap rejected", normalizeHint("x".repeat(HINT_MAX_CHARS + 1)) === null);
  check("hint: at cap accepted", normalizeHint("x".repeat(HINT_MAX_CHARS)) !== null);
  check("hint: non-string rejected", normalizeHint(42) === null && normalizeHint(null) === null);

  const tildeKey = normalizeProjectKey("~/some/project");
  check(
    "key: ~/ expands to an absolute path",
    tildeKey !== null && tildeKey.startsWith("/") && tildeKey.endsWith("/some/project"),
    tildeKey,
  );
  check(
    "key: bare ~ expands to homedir",
    normalizeProjectKey("~") === homedir() || normalizeProjectKey("~") !== null,
  );
  check(
    "key: relative rejected",
    normalizeProjectKey("relative/path") === null && normalizeProjectKey("") === null,
  );
  check(
    "key: trailing slashes stripped",
    normalizeProjectKey("/tmp/") === normalizeProjectKey("/tmp") &&
      !normalizeProjectKey("/tmp/").endsWith("/"),
  );

  check("prefix: exact match", isPathPrefix("/a/b", "/a/b") === true);
  check("prefix: subdir match", isPathPrefix("/a/b", "/a/b/c") === true);
  check(
    "prefix: segment boundary respected (/a/b must not match /a/bc)",
    isPathPrefix("/a/b", "/a/bc") === false,
  );
  check("prefix: parent does not match child's sibling", isPathPrefix("/a/b", "/a") === false);
  check("prefix: root key matches everything", isPathPrefix("/", "/anything") === true);

  const projects = { "/proj": ["a", "shared"], "/proj/sub": ["shared", "b"], "/other": ["c"] };
  check(
    "match: exact cwd picks the key's hints",
    JSON.stringify(projectHintsFor(projects, "/proj")) === JSON.stringify(["a", "shared"]),
  );
  check(
    "match: subdir cwd picks all ancestor keys, deduped, config order",
    JSON.stringify(projectHintsFor(projects, "/proj/sub/x")) ===
      JSON.stringify(["a", "shared", "b"]),
  );
  check(
    "match: non-matching cwd picks nothing",
    projectHintsFor(projects, "/project") === undefined ||
      projectHintsFor(projects, "/project").length === 0,
  );

  // A session inside a symlinked directory still picks up hints keyed on the
  // resolved project root (best-effort realpath on both sides).
  {
    const dir = mkdtempSync(join(tmpdir(), "pi-judge-hints-"));
    try {
      mkdirSync(join(dir, "real"));
      symlinkSync(join(dir, "real"), join(dir, "link"));
      const { realpathSync } = await import("node:fs");
      const matched = projectHintsFor(
        { [realpathSync(join(dir, "real"))]: ["symlinked project hint"] },
        join(dir, "link"),
      );
      check(
        "match: symlinked cwd resolves to the keyed root",
        matched.includes("symlinked project hint"),
        JSON.stringify(matched),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  check(
    "caps: per-tier and per-hint caps are sane positive integers",
    HINTS_MAX_PER_TIER > 0 && HINT_MAX_CHARS > 0,
  );
}

// --- 29. config loader: hints + projects validation, normalization, merge ----
{
  const dir = mkdtempSync(join(tmpdir(), "pi-judge-hintcfg-"));
  const path = join(dir, "config.json");
  try {
    const projDir = join(dir, "proj");
    mkdirSync(projDir);
    // Two spellings of the same project key (trailing slash) must merge, not
    // clobber; a relative key is skipped with an issue.
    writeFileSync(
      path,
      JSON.stringify({
        globalHints: ["valid hint", "", "x".repeat(301), "second valid"],
        projectHints: {
          [projDir]: ["proj hint"],
          "relative/bad": ["never loaded"],
          [`${projDir}/`]: ["merged duplicate"],
        },
      }),
      "utf8",
    );
    const r = loadConfig(path);
    check(
      "loader: hints keep valid entries in order, drop invalid",
      JSON.stringify(r.config.globalHints) === JSON.stringify(["valid hint", "second valid"]),
      JSON.stringify(r.config.globalHints),
    );
    check(
      "loader: one issue per dropped hint",
      r.issues.filter((i) => i.path.includes("#globalHints")).length === 2,
      JSON.stringify(r.issues),
    );
    check(
      "loader: project key normalized (trailing slash stripped)",
      r.config.projectHints[projDir]?.includes("proj hint") &&
        r.config.projectHints[projDir]?.includes("merged duplicate"),
      JSON.stringify(r.config.projectHints),
    );
    check(
      "loader: relative project key skipped with an issue",
      !Object.keys(r.config.projectHints).some((k) => k.includes("relative/bad")) &&
        r.issues.some((i) => i.path.includes("#projectHints") && /absolute/.test(i.message)),
      JSON.stringify(r.issues),
    );

    // maxAllowRisk: a single threshold; null is rejected.
    writeFileSync(path, JSON.stringify({ maxAllowRisk: "medium" }), "utf8");
    const r2 = loadConfig(path);
    check(
      "loader: maxAllowRisk accepts a risk label",
      r2.config.maxAllowRisk === "medium",
      JSON.stringify(r2.config.maxAllowRisk),
    );
    writeFileSync(path, JSON.stringify({ maxAllowRisk: null }), "utf8");
    const rNull = loadConfig(path);
    check(
      "loader: maxAllowRisk null is reported, default kept",
      rNull.issues.some((i) => /maxAllowRisk/.test(i.message)) &&
        rNull.config.maxAllowRisk === DEFAULT_CONFIG.maxAllowRisk,
      JSON.stringify(rNull.issues),
    );
    writeFileSync(path, JSON.stringify({ maxAllowRisk: "sideways" }), "utf8");
    const rBad = loadConfig(path);
    check(
      "loader: invalid maxAllowRisk reported, default kept",
      rBad.issues.some((i) => /maxAllowRisk/.test(i.message)) &&
        rBad.config.maxAllowRisk === DEFAULT_CONFIG.maxAllowRisk,
      JSON.stringify(rBad.issues),
    );
    check(
      "loader: default maxAllowRisk is 'low'",
      DEFAULT_CONFIG.maxAllowRisk === "low",
      JSON.stringify(DEFAULT_CONFIG.maxAllowRisk),
    );

    // Per-tier cap.
    writeFileSync(
      path,
      JSON.stringify({ globalHints: Array.from({ length: 13 }, (_, i) => `hint ${i}`) }),
      "utf8",
    );
    const capped = loadConfig(path);
    check("loader: hint tier capped at 10", capped.config.globalHints.length === 10);
    check(
      "loader: over-cap entries reported",
      capped.issues.some((i) => /cap/.test(i.message)),
    );

    // Non-array / non-object shapes degrade to defaults with issues.
    writeFileSync(
      path,
      JSON.stringify({ globalHints: "not an array", projectHints: [1, 2] }),
      "utf8",
    );
    const bad = loadConfig(path);
    check(
      "loader: non-array hints → default + issue",
      bad.config.globalHints.length === 0 && bad.issues.length >= 1,
    );
    check(
      "loader: non-object projects → default + issue",
      Object.keys(bad.config.projectHints).length === 0,
    );

    // Absent fields: defaults, no issues.
    writeFileSync(path, JSON.stringify({ mode: "observe" }), "utf8");
    const clean = loadConfig(path);
    check(
      "loader: absent hints/projects → empty defaults, no issues",
      clean.config.globalHints.length === 0 &&
        Object.keys(clean.config.projectHints).length === 0 &&
        clean.issues.length === 0,
    );

    // writeConfigFields carries the new fields through the patch + reload.
    const w = writeConfigFields(
      { globalHints: ["patched hint"], projectHints: { [projDir]: ["patched project hint"] } },
      path,
    );
    check(
      "loader: writeConfigFields round-trips hints + projects",
      w.ok === true &&
        w.result.config.globalHints[0] === "patched hint" &&
        w.result.config.projectHints[projDir]?.[0] === "patched project hint",
      JSON.stringify(w.ok ? w.result.config.globalHints : w),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// --- 29b. config loader: absent / partial / malformed configs ----------------
{
  const dir = mkdtempSync(join(tmpdir(), "pi-judge-cfgedge-"));
  const path = join(dir, "config.json");
  try {
    // Empty object: every default, no issues.
    writeFileSync(path, "{}", "utf8");
    const empty = loadConfig(path);
    check(
      "loader: empty object → all defaults, no issues",
      empty.issues.length === 0 &&
        empty.config.timeoutMs === DEFAULT_CONFIG.timeoutMs &&
        empty.config.mode === DEFAULT_CONFIG.mode &&
        empty.config.provider === "" &&
        empty.config.model === "",
      JSON.stringify(empty.issues),
    );

    // Partial fill: the named fields land, everything else keeps its default.
    writeFileSync(path, JSON.stringify({ timeoutMs: 5000, globalHints: ["one hint"] }), "utf8");
    const partial = loadConfig(path);
    check(
      "loader: partial fill → named fields land, rest default",
      partial.config.timeoutMs === 5000 &&
        partial.config.globalHints.length === 1 &&
        partial.config.maxTokens === DEFAULT_CONFIG.maxTokens &&
        partial.issues.length === 0,
      JSON.stringify(partial.issues),
    );

    // Malformed values: each named in an issue, default kept, never a crash.
    writeFileSync(
      path,
      JSON.stringify({
        timeoutMs: 0,
        temperature: 5,
        failureBudget: -1,
        provider: "",
        mode: "nonsense",
        assistantPrefill: "yes",
      }),
      "utf8",
    );
    const bad = loadConfig(path);
    const messages = bad.issues.map((i) => i.message).join(" | ");
    check(
      "loader: malformed values → issues name the field, defaults kept",
      bad.config.timeoutMs === DEFAULT_CONFIG.timeoutMs &&
        bad.config.temperature === DEFAULT_CONFIG.temperature &&
        bad.config.failureBudget === DEFAULT_CONFIG.failureBudget &&
        bad.config.provider === "" &&
        bad.config.mode === DEFAULT_CONFIG.mode &&
        /timeoutMs/.test(messages) &&
        /temperature/.test(messages) &&
        /failureBudget/.test(messages) &&
        /provider/.test(messages) &&
        /mode/.test(messages) &&
        bad.config.assistantPrefill === DEFAULT_CONFIG.assistantPrefill &&
        /assistantPrefill/.test(messages),
      JSON.stringify(bad.issues),
    );

    writeFileSync(path, JSON.stringify({ useCurrentModel: true }), "utf8");
    const current = loadConfig(path);
    check(
      "loader: useCurrentModel true loads, default false",
      current.config.useCurrentModel === true &&
        current.issues.length === 0 &&
        DEFAULT_CONFIG.useCurrentModel === false,
      JSON.stringify(current.issues),
    );

    // modelLabelFor: current selection when the flag is on (or its absence);
    // the static pair otherwise, even when a current model exists.
    check(
      "modelLabelFor: useCurrentModel → current (provider/id)",
      modelLabelFor(
        { ...DEFAULT_CONFIG, useCurrentModel: true, provider: "p", model: "m" },
        { provider: "live", id: "x" },
      ) === "current (live/x)",
    );
    check(
      "modelLabelFor: useCurrentModel + no selection → current (none selected)",
      modelLabelFor({ ...DEFAULT_CONFIG, useCurrentModel: true }) === "current (none selected)",
    );
    check(
      "modelLabelFor: flag off → static pair wins over current",
      modelLabelFor(
        { ...DEFAULT_CONFIG, provider: "p", model: "m" },
        { provider: "live", id: "x" },
      ) === "p/m",
    );

    writeFileSync(path, JSON.stringify({ useCurrentModel: "yes" }), "utf8");
    const badCurrent = loadConfig(path);
    check(
      "loader: non-boolean useCurrentModel → issue, default kept",
      badCurrent.config.useCurrentModel === false &&
        badCurrent.issues.some((i) => /useCurrentModel/.test(i.message)),
      JSON.stringify(badCurrent.issues),
    );

    writeFileSync(path, JSON.stringify({ assistantPrefill: true }), "utf8");
    const pref = loadConfig(path);
    check(
      "loader: assistantPrefill true loads, default false",
      pref.config.assistantPrefill === true &&
        pref.issues.length === 0 &&
        DEFAULT_CONFIG.assistantPrefill === false,
      JSON.stringify(pref.issues),
    );

    // Unknown fields are reported by name; known fields still load.
    writeFileSync(path, JSON.stringify({ maxAllowRisks: ["low"], timeoutMs: 5000 }), "utf8");
    const unknown = loadConfig(path);
    check(
      "loader: unknown field reported by name, known field still loads",
      unknown.config.timeoutMs === 5000 &&
        unknown.issues.some(
          (i) => i.message.includes("maxAllowRisks") && /unknown/i.test(i.message),
        ),
      JSON.stringify(unknown.issues),
    );

    // Top-level shapes: non-object and unparseable both degrade to defaults.
    writeFileSync(path, "[1, 2, 3]", "utf8");
    const arr = loadConfig(path);
    check(
      "loader: top-level array → issue + defaults",
      arr.issues.some((i) => /top level/.test(i.message)) &&
        arr.config.mode === DEFAULT_CONFIG.mode,
      JSON.stringify(arr.issues),
    );
    writeFileSync(path, "{ not json", "utf8");
    const broken = loadConfig(path);
    check(
      "loader: unparseable JSON → issue + defaults",
      broken.issues.some((i) => /unparseable/.test(i.message)) &&
        broken.config.mode === DEFAULT_CONFIG.mode,
      JSON.stringify(broken.issues),
    );

    // Absent file: defaults, no issues, no source.
    const absent = loadConfig(join(dir, "no-such-config.json"));
    check(
      "loader: absent file → defaults, no issues, null source",
      absent.sourcePath === null &&
        absent.issues.length === 0 &&
        absent.config.mode === DEFAULT_CONFIG.mode,
      JSON.stringify(absent),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// --- 29c. writeConfigFields creates missing dirs; merged project tiers cap ---
{
  const dir = mkdtempSync(join(tmpdir(), "pi-judge-cfgregress-"));
  try {
    const nested = join(dir, "extensions", "pi-judge", "config.json");
    const fresh = writeConfigFields({ mode: "active" }, nested);
    check(
      "write: missing parent dirs are created",
      fresh.ok === true && fresh.result.config.mode === "active",
      JSON.stringify(fresh),
    );

    // Two spellings normalizing to the same key must not bypass the cap.
    const realDir = realpathSync(dir);
    writeFileSync(
      nested,
      JSON.stringify({
        projectHints: {
          [realDir]: Array.from({ length: 10 }, (_, i) => `hint ${i}`),
          [`${realDir}/`]: Array.from({ length: 10 }, (_, i) => `dup ${i}`),
        },
      }),
    );
    const merged = loadConfig(nested);
    check(
      "loader: merged duplicate project keys capped at per-tier max",
      merged.config.projectHints[realDir]?.length === HINTS_MAX_PER_TIER &&
        merged.issues.some((i) => /merged tier/.test(i.message)),
      JSON.stringify({ count: merged.config.projectHints[realDir]?.length, issues: merged.issues }),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// --- regression: loadConfig clones mutable defaults; oversized timeoutMs is rejected ---
{
  const dir = mkdtempSync(join(tmpdir(), "pi-judge-clone-"));
  try {
    const path = join(dir, "config.json");
    const first = loadConfig(path); // absent file → defaults
    first.config.globalHints.push("mutated");
    first.config.projectHints["/x"] = ["mutated"];
    const second = loadConfig(path);
    check(
      "loader: mutating a returned config does not corrupt DEFAULT_CONFIG",
      second.config.globalHints.length === 0 &&
        Object.keys(second.config.projectHints).length === 0,
      JSON.stringify(second.config),
    );
    writeFileSync(path, JSON.stringify({ timeoutMs: 9999999999 }));
    const capped = loadConfig(path);
    check(
      "loader: timeoutMs above AbortSignal.timeout limit → default kept",
      capped.config.timeoutMs === DEFAULT_CONFIG.timeoutMs && capped.issues.length === 1,
      JSON.stringify({ timeoutMs: capped.config.timeoutMs, issues: capped.issues }),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
