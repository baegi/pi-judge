/**
 * Text hygiene shared by the review log, the command surfaces, the eval
 * report, and the entry renderer: collapse whitespace (single-line records)
 * and cap the length (bounded UI lines). One implementation so the caps and
 * the flattening cannot drift apart between the log writer and the display.
 */

/** Cap applied to a judge summary wherever it is clamped — review log,
 *  `/judge log`, and the eval report — so the same verdict never reads at
 *  three different lengths. (The 300-char summary *spec* in eval-engine is
 *  a validity bound on model output, not a display cap.) */
export const SUMMARY_MAX_CHARS = 90;

/** Flatten whitespace and cap: over `max` chars, truncate with an ellipsis. */
export function clampText(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}
