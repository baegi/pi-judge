/**
 * The tolerant UI surface: every `ctx.ui` call is wrapped in try/catch —
 * the runner may be disposed between an event and its handler, and a lost
 * notification is cosmetic while a throw would strand the ask.
 */

export type NotifyLevel = "info" | "warning" | "error";

export interface SafeUi {
  // `this: void`: implementations are closures, so the methods are safe to
  // pass around unbound (e.g. `const notify = ui.notify`).
  notify(this: void, message: string, level?: NotifyLevel): void;
  setStatus(this: void, key: string, text: string | undefined): void;
}

interface UiLike {
  ui?: {
    notify?: (message: string, level?: NotifyLevel) => void;
    setStatus?: (key: string, text: string | undefined) => void;
  };
}

/** Wrap a context's UI surface; `defaultLevel` is the level used when the
 *  caller omits one (the extension defaults to `warning`, commands to `info`). */
export function safeUi(ctx: UiLike, defaultLevel: NotifyLevel = "info"): SafeUi {
  return {
    notify: (message, level = defaultLevel) => {
      try {
        ctx.ui?.notify?.(message, level);
      } catch {
        // disposed runner (session ended between event and handler) — ignore
      }
    },
    setStatus: (key, text) => {
      try {
        ctx.ui?.setStatus?.(key, text);
      } catch {
        // disposed runner / interactive-only surface — ignore
      }
    },
  };
}
