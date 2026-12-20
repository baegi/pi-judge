/**
 * Shared harness for the offline suite modules: synthetic asks, a stubbed
 * model registry, fake log/notify sinks, and the check() counter. The
 * suite-*.mjs modules import from here; test/offline.mjs is the runner.
 */

export const state = { failures: 0 };

export function check(name, cond, detail = "") {
  if (cond) console.log(`  ok  ${name}`);
  else {
    state.failures++;
    console.log(`FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

/** Synthetic bash ask shaped like PromptPermissionDetails (46.x facts). */
export function makeAsk(command, overrides = {}) {
  return {
    requestId: `req-${Math.random().toString(36).slice(2, 8)}`,
    surface: "bash",
    toolName: "bash",
    agentName: null,
    command,
    value: command,
    payload: {
      request: {
        requester: { agentName: null, forwarded: false, sessionId: null },
        surface: "bash",
        toolName: "bash",
        invokedToolName: null,
        value: command,
        matchedPattern: null,
        matchedSpelling: null,
        commandContext: null,
        executedUnit: null,
        decidingPath: null,
        ...overrides.request,
      },
    },
    ...overrides.details,
  };
}

export function makeLog() {
  const records = [];
  return {
    records,
    review: (event, data) => records.push({ event, ...data }),
    debug: (event, data) => records.push({ event, ...data }),
  };
}

export function makeNotify() {
  const notes = [];
  return { notes, fn: (message, level = "warning") => notes.push({ message, level }) };
}

export function makeEntrySink() {
  const entries = [];
  return { entries, fn: (data) => entries.push(data) };
}

export function makeQuery(state = "ask") {
  return { checkPermission: () => ({ state }) };
}

/** Registry stub whose streamSimple replies with `canned` (or throws when `fail`;
 *  `failTimes` throws on the first N calls, then succeeds — transient failures). */
export function makeRegistry(canned, opts = {}) {
  let calls = 0;
  const captured = [];
  return {
    calls: () => calls,
    captured,
    find: () => ({ provider: "test-provider", id: "test-model" }),
    getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "stub" }),
    streamSimple: (_model, context) => ({
      result: async () => {
        calls++;
        captured.push(context);
        if (opts.fail) throw new Error("stubbed call failure");
        if (opts.failTimes && calls <= opts.failTimes) throw new Error("stubbed transient failure");
        return { content: [{ type: "text", text: canned }] };
      },
    }),
  };
}

export const ALLOW_LOW = JSON.stringify({
  verdict: "allow",
  risk: "low",
  summary: "lists files in the current directory",
  reason: "",
});
