/**
 * Extension wiring. Registration is attempted from both `session_start` and
 * the `permissions:ready` broadcast (order not guaranteed); the first wins,
 * the `dispose` guard makes later attempts no-ops. A repeated `session_start`
 * disposes the stale registration first. `mode: "off"` still registers — a
 * link that defers every ask — so the chain entry never dangles and the gate
 * stays quiet about it.
 *
 * Session hints live here, not on the link, so they survive link rebuilds
 * and are cleared at shutdown. `/judge` patches rebuild the link in place,
 * which also resets the session circuit.
 */

import type { ExtensionAPI, ModelRegistry } from "@earendil-works/pi-coding-agent";
import { PERMISSIONS_READY_CHANNEL, getPermissionsService } from "@gotgenes/pi-permission-system";

import { registerJudgeCommand } from "./commands.ts";
import {
  LINK_NAME,
  configPath,
  loadConfig,
  modelLabelFor,
  writeConfigFields,
  type JudgeConfig,
  type LoadResult,
} from "./config.ts";
import { HINTS_MAX_PER_TIER, HINT_MAX_CHARS, normalizeHint } from "./hints.ts";
import { createJudgeLink, type JudgeLink } from "./judge.ts";
import { readRecentJudgeEntries } from "./log.ts";
import { runJudgeEval, type EvalOutcome, type EvalProgress } from "./eval.ts";
import { judgeEntryRenderer } from "./render.ts";
import { JUDGE_ENTRY_TYPE } from "./entry-schema.ts";
import { safeUi, type SafeUi } from "./ui.ts";

/** Only the session id is read from the manager (registration fallback);
 *  the judge itself is context-free and never touches session state. */
interface SessionIdReader {
  getSessionId(): string;
}

interface SessionRefs {
  registry: ModelRegistry;
  sessionManager: SessionIdReader;
  cwd: string;
}

type NotifyFn = (message: string, level?: "info" | "warning" | "error") => void;

function safeSessionId(sessionManager: SessionIdReader): string | null {
  try {
    const id = sessionManager.getSessionId();
    return typeof id === "string" && id ? id : null;
  } catch {
    return null;
  }
}

function setJudgeFooter(ui: SafeUi, mode: string | undefined): void {
  ui.setStatus("judge", mode === undefined ? undefined : `judge: ${mode}`);
}

export function createJudgeExtension(pi: ExtensionAPI): void {
  // Verdict surfacing via custom session entries (colored in render.ts);
  // entries never enter LLM context.
  pi.registerEntryRenderer(JUDGE_ENTRY_TYPE, judgeEntryRenderer);

  let load: LoadResult | undefined;
  let refs: SessionRefs | undefined;
  let dispose: (() => void) | undefined;
  let notifier: NotifyFn | undefined;
  let link: JudgeLink | undefined;
  /** The session's selected model (provider/id), captured at `session_start`
   *  and refreshed on `model_select`. `authorize()` gets no context, so the
   *  link reads it through a thunk instead of a snapshot. */
  let currentModel: { provider: string; id: string } | undefined;
  /** Session hints: `/judge`-only, in-memory, survive link rebuilds. */
  let sessionHints: string[] = [];

  /** One `/judge eval` at a time. */
  let evalRunning = false;

  async function runEval(
    names: string[],
    options: { signal?: AbortSignal; onProgress?: (progress: EvalProgress) => void },
  ): Promise<EvalOutcome> {
    if (evalRunning) {
      return {
        ok: false,
        error: "an eval is already running — one at a time (wait for it, or interrupt it with Esc)",
      };
    }
    // Fresh read, like getLoad: a hand edit since session_start must count.
    const config = loadConfig().config;
    const registry = refs?.registry;
    if (!registry) {
      return { ok: false, error: "no live model registry — start a pi session first" };
    }
    evalRunning = true;
    try {
      return await runJudgeEval({
        names,
        config,
        registry,
        currentModel: () => currentModel,
        signal: options.signal,
        onProgress: options.onProgress,
      });
    } finally {
      evalRunning = false;
    }
  }

  /** Validate and store a session hint; error string on rejection. Caps are
   *  enforced here, at the state owner, not just in the command. */
  function addSessionHint(text: string): string | null {
    const hint = normalizeHint(text);
    if (hint === null) {
      return `expected a non-empty string under ${HINT_MAX_CHARS} characters`;
    }
    if (sessionHints.length >= HINTS_MAX_PER_TIER) {
      return `the session hint tier is full (${HINTS_MAX_PER_TIER})`;
    }
    sessionHints.push(hint);
    return null;
  }

  /** Remove a session hint by 1-based number; error string on out-of-range. */
  function removeSessionHint(index: number): string | null {
    if (index < 1 || index > sessionHints.length) {
      return `no session hint ${index} (${sessionHints.length} exist)`;
    }
    sessionHints.splice(index - 1, 1);
    return null;
  }

  /** Attempt registration; `true` if a link is registered afterwards. */
  function tryRegister(explicitSessionId?: string): boolean {
    if (dispose) return true;
    if (!refs || !load) return false;
    const sessionId = explicitSessionId ?? safeSessionId(refs.sessionManager);
    if (!sessionId) return false;
    const service = getPermissionsService(sessionId);
    if (!service) return false;

    const next = createJudgeLink({
      config: load.config, // fixed: a mode switch rebuilds the link
      registry: () => refs?.registry,
      cwd: () => refs?.cwd ?? process.cwd(),
      currentModel: () => currentModel,
      sessionHints: () => sessionHints, // extension-owned: survives rebuilds
      notify: (message, level) => notifier?.(message, level),
      appendEntry: (data) => {
        try {
          pi.appendEntry(JUDGE_ENTRY_TYPE, data);
        } catch {
          // Session ended between verdict and append — the review log still
          // carries the decision; a lost UI line must never break the chain.
        }
      },
    });

    try {
      dispose = service.registerAuthorizer(LINK_NAME, next.authorize);
      link = next;
      console.log(
        `[pi-judge] registered chain link "${LINK_NAME}" (mode: ${load.config.mode}, model: ${modelLabelFor(load.config, currentModel)})`,
      );
      return true;
    } catch (err) {
      // A stale registration (e.g. a dispose that didn't take) means an old
      // pipeline still governs asks — warn, never fatal.
      console.warn(`[pi-judge] registration failed: ${String(err)}`);
      return false;
    }
  }

  /** Dispose the current link and rebuild from current config. A throwing
   *  stale disposer is ignored. */
  function rebuild(): boolean {
    try {
      dispose?.();
    } catch {
      // stale disposer — the registration is gone or unreachable anyway
    }
    dispose = undefined;
    link = undefined;
    return tryRegister();
  }

  /** Persist a config patch and rebuild; error string on failure (file and
   *  old link untouched), `null` on success. */
  function applyPatch(patch: Partial<JudgeConfig>): string | null {
    const write = writeConfigFields(patch);
    if (!write.ok) return write.error;
    load = write.result;
    rebuild();
    return null;
  }

  pi.on("session_start", (_event, ctx) => {
    const ui = safeUi(ctx, "warning"); // captured: authorize gets no context
    notifier = ui.notify;
    // Always a fresh read: a `/judge` command may have written the config since
    // the last load, and hand edits must not be missed by this session.
    load = loadConfig();
    for (const issue of load.issues) {
      const message = `config issue at ${issue.path}: ${issue.message}`;
      console.warn(`[pi-judge] ${message}`);
      ui.notify(`[pi-judge] ${message}`, "error");
    }
    // First-run guidance: no config or no provider/model means every
    // review defers — say so at session start, not ask by ask.
    if (load.sourcePath === null) {
      const message = `no config.json found at ${configPath()} — copy config.example.json there and set provider/model (until then every review defers)`;
      console.warn(`[pi-judge] ${message}`);
      ui.notify(`[pi-judge] ${message}`, "warning");
    } else if (load.config.useCurrentModel && !ctx.model) {
      const message =
        "useCurrentModel is on but no model is selected — the judge defers every review until a model is chosen with /model";
      console.warn(`[pi-judge] ${message}`);
      ui.notify(`[pi-judge] ${message}`, "warning");
    } else if (!load.config.useCurrentModel && (!load.config.provider || !load.config.model)) {
      const message =
        "provider/model not set in config.json — the judge defers every review until both name a model from your Pi registry";
      console.warn(`[pi-judge] ${message}`);
      ui.notify(`[pi-judge] ${message}`, "warning");
    }
    currentModel = ctx.model ? { provider: ctx.model.provider, id: ctx.model.id } : undefined;
    refs = { registry: ctx.modelRegistry, sessionManager: ctx.sessionManager, cwd: ctx.cwd };
    rebuild();
    setJudgeFooter(ui, load.config.mode);
    // The gate extension may load after this one in the same dispatch, and
    // its ready re-announce can land on before_agent_start — so the service
    // check is deferred one tick, by which time every session_start handler
    // has run. Still no service? The judge is inert and nobody has said so.
    const judgeSessionId = safeSessionId(ctx.sessionManager);
    setTimeout(() => {
      if (dispose || !load || load.config.mode === "off") return;
      if (judgeSessionId && getPermissionsService(judgeSessionId)) return;
      const message =
        'no pi-permission-system service in this session. Ensure pi-permission-system is installed and "pi-judge" is named in its authorizerChain';
      console.warn(`[pi-judge] ${message}`);
      notifier?.(`[pi-judge] ${message}`, "warning");
    }, 0);
  });

  // Ready may repeat; its payload carries the session id for the service
  // locator. `adjudicatesLocally` is ignored — registration needs no branch on it.
  pi.events.on(PERMISSIONS_READY_CHANNEL, (payload: unknown) => {
    if (typeof payload !== "object" || payload === null) return;
    const sessionId = (payload as { sessionId?: unknown }).sessionId;
    if (typeof sessionId === "string" && sessionId) {
      tryRegister(sessionId);
    }
  });

  // The selected model can change mid-session (`/model`, cycling, restore);
  // track it here — the link reads it through a thunk, so no rebuild.
  pi.on("model_select", (event) => {
    currentModel = { provider: event.model.provider, id: event.model.id };
  });

  pi.on("session_shutdown", (_event, ctx) => {
    try {
      dispose?.();
    } catch {
      // A throwing disposer must not skip the cleanup below — a leaked
      // notifier/link would carry the ended session into the next one.
    }
    dispose = undefined;
    link = undefined;
    refs = undefined;
    currentModel = undefined; // no cross-session leakage
    load = undefined; // no cross-session leakage
    notifier = undefined; // the captured UI belongs to the ended session
    sessionHints = []; // per-session means per-session
    setJudgeFooter(safeUi(ctx), undefined);
  });

  // Registered at load time, not per session. `getLoad` reads disk fresh on
  // every invocation so hint patches never clobber concurrent hand edits.
  registerJudgeCommand(pi, {
    getLoad: () => loadConfig(),
    apply: (patch) => applyPatch(patch),
    getLinkStatus: () => link?.status() ?? null,
    isRegistered: () => !!dispose,
    readLog: (max) => readRecentJudgeEntries(max),
    cwd: () => refs?.cwd ?? process.cwd(),
    getSessionHints: () => sessionHints,
    addSessionHint,
    removeSessionHint,
    getCurrentModel: () => currentModel,
    runEval,
  });
}
