/**
 * Read-only display views for `/judge status` and `/judge log`:
 * pi-permission-system's review log and `authorizerChain` config.
 * Best-effort only — never decision input.
 */

import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { join } from "node:path";

import { getAgentDir } from "@earendil-works/pi-coding-agent";

const PERMISSION_SYSTEM_DIR = "pi-permission-system";
const REVIEW_LOG_FILENAME = `${PERMISSION_SYSTEM_DIR}-permission-review.jsonl`;

/** Tail-read cap: the review log is append-only JSONL; the last few hundred
 *  KB are ample for `/judge log`'s bounded window. */
const TAIL_BYTES = 512 * 1024;

function reviewLogPath(): string {
  return join(getAgentDir(), "extensions", PERMISSION_SYSTEM_DIR, "logs", REVIEW_LOG_FILENAME);
}

export interface ReviewLogEntry {
  time: string | null;
  event: string;
  surface?: string;
  verdict?: string;
  rawVerdict?: string | null;
  risk?: string | null;
  summary?: string | null;
  command?: string | null;
  deferKind?: string | null;
  reason?: string | null;
}

export interface RecentEntriesResult {
  entries: ReviewLogEntry[];
  path: string;
  /** Set when the log could not be read or held no matching entries. */
  error?: string;
}

const DISPLAY_FIELDS = [
  "surface",
  "verdict",
  "rawVerdict",
  "risk",
  "summary",
  "command",
  "deferKind",
  "reason",
] as const;

/**
 * Read the tail of the review log and return the last `max` `pi_judge.*`
 * entries, oldest first. Parsing starts from the end of the file, so the log
 * size is irrelevant up to TAIL_BYTES; a partial leading line is dropped and
 * malformed lines are skipped.
 */
export function readRecentJudgeEntries(
  max: number,
  path: string = reviewLogPath(),
): RecentEntriesResult {
  if (!existsSync(path)) {
    return { entries: [], path, error: "no review log yet" };
  }
  let fd: number | undefined;
  try {
    const { size } = statSync(path);
    const start = Math.max(0, size - TAIL_BYTES);
    const buf = Buffer.alloc(size - start);
    fd = openSync(path, "r");
    // readSync may return short; loop until the tail is filled.
    let offset = 0;
    while (offset < buf.length) {
      const read = readSync(fd, buf, offset, buf.length - offset, start + offset);
      if (read === 0) break;
      offset += read;
    }
    let text = buf.subarray(0, offset).toString("utf8");
    if (start > 0) {
      // The tail read may start mid-record: drop everything up to the first
      // newline so only whole lines are parsed.
      const newline = text.indexOf("\n");
      text = newline >= 0 ? text.slice(newline + 1) : "";
    }
    const entries: ReviewLogEntry[] = [];
    for (const line of text.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let rec: unknown;
      try {
        rec = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (typeof rec !== "object" || rec === null) continue;
      const r = rec as Record<string, unknown>;
      const event = typeof r.event === "string" ? r.event : null;
      if (!event || !event.startsWith("pi_judge.")) continue;
      // The gate writes the record field as `timestamp`; `time` is accepted
      // as a fallback for any older writer.
      const rawTime = typeof r.timestamp === "string" ? r.timestamp : r.time;
      const entry: ReviewLogEntry = {
        time: typeof rawTime === "string" ? rawTime : null,
        event,
      };
      for (const field of DISPLAY_FIELDS) {
        const value = r[field];
        if (value === undefined) continue;
        (entry as unknown as Record<string, unknown>)[field] =
          typeof value === "string" || value === null ? value : (JSON.stringify(value) ?? "");
      }
      entries.push(entry);
    }
    if (entries.length === 0) {
      return { entries: [], path, error: "no pi_judge entries in the log tail" };
    }
    // `slice(-0)` is `slice(0)` — all entries — so a non-positive max
    // must be handled explicitly, not left to the slice.
    return { entries: max > 0 ? entries.slice(-max) : [], path };
  } catch (err) {
    return { entries: [], path, error: `unreadable — ${String(err)}` };
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // best-effort
      }
    }
  }
}

interface ChainScopeReport {
  /** Scopes whose config names the link (e.g. `["global"]`). */
  naming: string[];
  /** Scopes present but unreadable — the chain state there is unknown. */
  unreadable: string[];
}

/**
 * Best-effort check of which pi-permission-system config scopes name the link
 * in `authorizerChain` — global (`<agentDir>/extensions/…`) and project
 * (`<cwd>/.pi/extensions/…`), each including the machine-local
 * `config.local.json` read after `config.json`. Display-only: the chain owner
 * resolves the real chain; this just tells the operator whether the link is
 * consulted at all.
 */
export function chainScopesNaming(linkName: string, cwd: string): ChainScopeReport {
  const scopes: Array<[string, string]> = [
    ["global", join(getAgentDir(), "extensions", PERMISSION_SYSTEM_DIR)],
    ["project", join(cwd, ".pi", "extensions", PERMISSION_SYSTEM_DIR)],
  ];
  const naming: string[] = [];
  const unreadable: string[] = [];
  for (const [name, dir] of scopes) {
    let named = false;
    let failed = false;
    for (const file of ["config.json", "config.local.json"]) {
      const path = join(dir, file);
      if (!existsSync(path)) continue;
      try {
        const raw = JSON.parse(readFileSync(path, "utf8")) as { authorizerChain?: unknown };
        const chain = raw?.authorizerChain;
        if (Array.isArray(chain) && chain.some((entry) => entry === linkName)) {
          named = true;
        }
      } catch {
        failed = true;
      }
    }
    if (named) naming.push(name);
    else if (failed) unreadable.push(name);
  }
  return { naming, unreadable };
}
