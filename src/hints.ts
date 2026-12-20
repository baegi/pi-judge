/**
 * Hint semantics, shared by the loader, the judge link, and `/judge`.
 * Hints are operator-authored prose injected as operator policy. Provenance
 * is the safety property: they reach the judge only from `config.json`
 * (operator-owned, outside the project tree) or the session store (written
 * only through `/judge`). Nothing here polices hint content — only caps,
 * normalization, and project-key matching. Project matching is segment-aware
 * prefix: a root-keyed hint also applies in subdirectories.
 */

import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute } from "node:path";

/** Per-hint cap (prose, not essays): keeps the policy section small and
 *  cache-friendly. Over the cap is rejected, never silently truncated. */
export const HINT_MAX_CHARS = 300;

/** Per-tier cap: a tier this long is hint sprawl, not policy. */
export const HINTS_MAX_PER_TIER = 10;

/** Trim + collapse whitespace; `null` when empty or over the per-hint cap. */
export function normalizeHint(text: unknown): string | null {
  if (typeof text !== "string") return null;
  const flat = text.replace(/\s+/g, " ").trim();
  if (!flat || flat.length > HINT_MAX_CHARS) return null;
  return flat;
}

/** Best-effort realpath; the input itself on any failure (symlinks, perms). */
function safeRealpath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

/**
 * Normalize a project-hint key to an absolute path: expand a leading `~/`,
 * reject relative keys (ambiguous against what?), best-effort realpath
 * (symlinked dev dirs), strip trailing slashes (except the root). `null`
 * when the key cannot be made absolute — the caller reports an issue rather
 * than guessing a location.
 */
export function normalizeProjectKey(key: unknown): string | null {
  if (typeof key !== "string" || !key.trim()) return null;
  let p = key.trim();
  if (p === "~") p = homedir();
  else if (p.startsWith("~/")) p = homedir() + p.slice(1);
  if (!isAbsolute(p)) return null;
  p = safeRealpath(p);
  while (p.length > 1 && p.endsWith("/")) p = p.slice(0, -1);
  return p;
}

/**
 * Segment-aware prefix: `/a/b` matches `/a/b` and `/a/b/c`, never `/a/bc`.
 * The root key `/` matches everything (an explicit operator choice).
 */
export function isPathPrefix(key: string, cwd: string): boolean {
  if (key === "/") return true;
  return cwd === key || cwd.startsWith(`${key}/`);
}

/**
 * Every project entry whose key is a path-prefix of `cwd` (segment-aware),
 * in config order, deduplicated. The cwd is also matched through its
 * realpath, so a session inside a symlinked directory still picks up hints
 * keyed on the resolved project root. A miss here is fail-safe: a hint that
 * does not match simply does not apply.
 */
export function projectHintsFor(projects: Record<string, string[]>, cwd: string): string[] {
  const variants = new Set<string>([cwd]);
  const resolved = safeRealpath(cwd);
  if (resolved !== cwd) variants.add(resolved);
  const out: string[] = [];
  for (const [key, hints] of Object.entries(projects)) {
    let matched = false;
    for (const variant of variants) {
      if (isPathPrefix(key, variant)) {
        matched = true;
        break;
      }
    }
    if (!matched) continue;
    for (const h of hints) if (!out.includes(h)) out.push(h);
  }
  return out;
}
