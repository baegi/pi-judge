/**
 * Wiring test: createJudgeExtension against a fake pi and a fake permission
 * service. Verifies the registration lifecycle (session_start registers the
 * chain link, session_shutdown disposes it, a repeated session_start
 * disposes-then-registers rather than double-registering) and that the /judge
 * command is registered and operates on live state. The agent dir is
 * redirected to a temp dir (`PI_CODING_AGENT_DIR`) before any module loads,
 * so the test never reads the developer's real config.json: phase 1 runs
 * with no config (defaults, unconfigured model), phase 2 writes an
 * `active` config with a stub model and re-starts. The fake service
 * reproduces the real throw-on-duplicate-name semantics and counts
 * registrations/disposals, so "dispose before re-register" is proven.
 *
 * Loads through jiti (the loader pi itself uses for extensions): the
 * permission-system package ships TypeScript source, which plain node refuses
 * to strip inside node_modules.
 *
 * Run: node test/wiring.mjs
 */

import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createJiti } from "jiti";

// Redirect the agent dir before loading config/extension: getAgentDir()
// reads PI_CODING_AGENT_DIR on every call, so this must precede the imports
// that capture module state (and the extension's loadConfig calls).
const agentDir = mkdtempSync(join(tmpdir(), "pi-judge-wiring-"));
process.env.PI_CODING_AGENT_DIR = agentDir;

let failures = 0;
function check(name, cond, detail = "") {
  if (cond) console.log(`  ok  ${name}`);
  else {
    failures++;
    console.log(`FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

const jiti = createJiti(import.meta.url);
const { publishPermissionsService, unpublishPermissionsService } = await jiti.import(
  "@gotgenes/pi-permission-system",
);
const { createJudgeExtension } = await jiti.import("../src/extension.ts");

const handlers = new Map();
const commands = {};
const entries = [];
const entryRenderers = new Map();
const pi = {
  on: (event, handler) => {
    handlers.set(event, handler);
    return () => {};
  },
  events: { on: () => () => {} },
  registerCommand: (name, opts) => {
    commands[name] = opts;
  },
  registerEntryRenderer: (type, renderer) => {
    entryRenderers.set(type, renderer);
  },
  appendEntry: (type, data) => {
    entries.push({ type, data });
  },
};

let registered = null;
let registrations = 0;
let disposals = 0;
let modelCalls = 0;
const service = {
  // Real semantics: a second registration of the same name throws, so a code
  // path that re-registers without disposing fails loudly instead of clobbering.
  registerAuthorizer: (name, authorize) => {
    if (registered !== null) throw new Error(`link "${name}" already registered`);
    registrations++;
    registered = { name, authorize };
    return () => {
      disposals++;
      registered = null;
    };
  },
  checkPermission: () => ({ state: "ask" }),
  getToolPermission: () => "ask",
  isToolFullyDenied: () => false,
  registerToolInputFormatter: () => () => {},
  registerToolAccessExtractor: () => () => {},
  getToolAccessExtractor: () => undefined,
  getToolInputFormatter: () => undefined,
};
publishPermissionsService("test-session", service);

createJudgeExtension(pi);
check(
  "command registered as /judge",
  !!commands.judge && typeof commands.judge.handler === "function",
);
check(
  "entry renderer registered for pi-judge at load time",
  typeof entryRenderers.get("pi-judge") === "function",
);

const notes = [];
const footers = [];
// The extension captures ctx.modelRegistry into its link deps at
// session_start, so the stub must be in place BEFORE the handler runs.
const findCalls = [];
const extRegistry = {
  find: (provider, id) => {
    findCalls.push(`${provider}/${id}`);
    return { provider, id };
  },
  getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "stub" }),
  streamSimple: () => {
    modelCalls++;
    return {
      result: async () => ({
        content: [
          {
            type: "text",
            text: JSON.stringify({
              verdict: "allow",
              risk: "low",
              summary: "stub verdict",
              reason: "",
            }),
          },
        ],
      }),
    };
  },
};
const ctx = {
  model: { provider: "test-provider", id: "model-a" },
  modelRegistry: extRegistry,
  sessionManager: { getSessionId: () => "test-session" },
  cwd: process.cwd(),
  ui: {
    notify: (message, level = "info") => notes.push({ message, level }),
    setStatus: (key, text) => footers.push({ key, text }),
  },
};

await handlers.get("session_start")({}, ctx);
check("session_start → link registered", registered?.name === "pi-judge", String(registered?.name));
check("session_start → exactly one registration", registrations === 1, String(registrations));
check(
  "session_start → footer set",
  footers.at(-1)?.key === "judge" && footers.at(-1)?.text?.startsWith("judge: "),
);

// status works in every mode; the session counters only exist with a live link.
notes.length = 0;
await commands.judge.handler("", ctx);
check(
  "status → reports mode and chain",
  notes[0]?.message.includes("pi-judge — mode:") && notes[0]?.message.includes("chain:"),
  JSON.stringify(notes[0]),
);
check(
  "status → reports live session counters",
  notes[0]?.message.includes("asks"),
  JSON.stringify(notes[0]),
);

// The extension's own appendEntry wrapper (extension.ts) is the last link in
// the surfacing chain: verdict → pi.appendEntry("pi-judge", …). Drive the
// registered link directly with the stub registry and prove the entry lands
// on the fake pi. Phase 1: no config → unconfigured model → defer, no entry.
{
  const driveRecords = [];
  const driveLog = {
    review: (event, data) => driveRecords.push({ event, ...data }),
    debug: () => {},
  };
  const bashAsk = {
    requestId: "req-ext-drive",
    surface: "bash",
    toolName: "bash",
    agentName: null,
    command: "ls -la",
    value: "ls -la",
    payload: {
      request: {
        requester: { agentName: null, forwarded: false, sessionId: null },
        surface: "bash",
        toolName: "bash",
        invokedToolName: null,
        value: "ls -la",
        matchedPattern: null,
        matchedSpelling: null,
        commandContext: null,
        executedUnit: null,
        decidingPath: null,
      },
    },
  };

  const entriesBefore = entries.length;
  const unconfiguredVerdict = await registered.authorize(
    bashAsk,
    { checkPermission: () => ({ state: "ask" }) },
    driveLog,
  );
  check(
    "extension drive → unconfigured model defers, no entry, decision logged",
    unconfiguredVerdict.kind === "defer" &&
      entries.length === entriesBefore &&
      driveRecords.some((r) => r.event === "pi_judge.decision" && r.verdict === "defer"),
    JSON.stringify({ unconfiguredVerdict, entries: entries.length }),
  );

  // Phase 2: write an active config naming the stub model and re-start.
  // A repeated session_start without an intervening shutdown must dispose
  // the stale link first — proven by counters, not just by the name.
  const configDir = join(agentDir, "extensions", "pi-judge");
  mkdirSync(configDir, { recursive: true });
  writeFileSync(
    join(configDir, "config.json"),
    JSON.stringify({ mode: "active", provider: "test-provider", model: "test-model" }),
  );
  const regsBefore = registrations;
  const disposalsBefore = disposals;
  await handlers.get("session_start")({}, ctx);
  check(
    "repeated session_start → dispose-then-registers (no double registration)",
    registrations === regsBefore + 1 &&
      disposals === disposalsBefore + 1 &&
      registered?.name === "pi-judge",
    JSON.stringify({
      regsBefore,
      regsAfter: registrations,
      disposalsBefore,
      disposalsAfter: disposals,
    }),
  );

  driveRecords.length = 0;
  notes.length = 0;
  const driveVerdict = await registered.authorize(
    bashAsk,
    { checkPermission: () => ({ state: "ask" }) },
    driveLog,
  );
  check(
    "extension appendEntry wrapper → verdict lands as a pi-judge entry",
    driveVerdict.kind === "allow" &&
      entries.at(-1)?.type === "pi-judge" &&
      entries.at(-1)?.data?.kind === "allow" &&
      entries.at(-1)?.data?.command === "ls -la" &&
      entries.at(-1)?.data?.summary === "stub verdict",
    JSON.stringify({ driveVerdict, entry: entries.at(-1) }),
  );
  check(
    "extension appendEntry wrapper → verdict does not ride notify",
    !notes.some((n) => n.message.includes("ls -la")),
    JSON.stringify(notes),
  );

  // Phase 2b: useCurrentModel resolves the session's selected model per
  // review, refreshed on model_select without a link rebuild.
  writeFileSync(
    join(configDir, "config.json"),
    JSON.stringify({ mode: "observe", useCurrentModel: true }),
  );
  await handlers.get("session_start")({}, ctx);
  check("current-model → link still registered", registered?.name === "pi-judge");
  findCalls.length = 0;
  const currentLog = {
    review: (event, data) => driveRecords.push({ event, ...data }),
    debug: () => {},
  };
  driveRecords.length = 0;
  await registered.authorize(bashAsk, { checkPermission: () => ({ state: "ask" }) }, currentLog);
  check(
    "current-model → ask resolves session_start model",
    findCalls.at(-1) === "test-provider/model-a" &&
      driveRecords.find((r) => r.event === "pi_judge.decision")?.modelSource === "current",
    JSON.stringify({ findCalls, records: driveRecords }),
  );
  const regsBeforeSwitch = registrations;
  handlers.get("model_select")({ model: { provider: "test-provider", id: "model-b" } }, ctx);
  driveRecords.length = 0;
  await registered.authorize(bashAsk, { checkPermission: () => ({ state: "ask" }) }, currentLog);
  check(
    "model_select → next ask uses the new model, no rebuild",
    findCalls.at(-1) === "test-provider/model-b" && registrations === regsBeforeSwitch,
    JSON.stringify({ findCalls, registrations }),
  );

  // Phase 3: `/judge off` keeps the link registered — the gate warns about a
  // chain entry with no link — but the link abstains on every ask: no review,
  // no log traffic, no model call. (`regsBefore` above is Phase 2's baseline:
  // the +3 below counts the repeated session_start, the Phase 2b session_start,
  // and this off switch — each a dispose-then-register rebuild.)
  notes.length = 0;
  const modelCallsBeforeOff = modelCalls;
  await commands.judge.handler("off", ctx);
  check(
    "off switch → link stays registered (dispose-then-register)",
    registered?.name === "pi-judge" &&
      registrations === regsBefore + 3 &&
      disposals === disposalsBefore + 3 &&
      footers.at(-1)?.text === "judge: off",
    JSON.stringify({ registrations, disposals, footer: footers.at(-1) }),
  );
  check(
    "off switch → reports the registered off state",
    notes[0]?.message === "pi-judge off — all asks are forwarded to you",
    JSON.stringify(notes[0]),
  );
  driveRecords.length = 0;
  const offVerdict = await registered.authorize(
    bashAsk,
    { checkPermission: () => ({ state: "ask" }) },
    driveLog,
  );
  check(
    "off → authorize defers with zero log traffic and zero model calls",
    offVerdict.kind === "defer" && driveRecords.length === 0 && modelCalls === modelCallsBeforeOff,
    JSON.stringify({ offVerdict, records: driveRecords.length, modelCalls }),
  );
}

await handlers.get("session_shutdown")({}, ctx);
check("session_shutdown → link disposed", registered === null);
check("session_shutdown → disposal happened", disposals >= 1, String(disposals));
check(
  "session_shutdown → footer cleared",
  footers.at(-1)?.key === "judge" && footers.at(-1)?.text === undefined,
);

// Shutdown must clear the remembered selection: a restarted session with no
// model must not review against the pre-shutdown model.
writeFileSync(
  join(agentDir, "extensions", "pi-judge", "config.json"),
  JSON.stringify({ mode: "observe", useCurrentModel: true }),
);
await handlers.get("session_start")({}, { ...ctx, model: undefined });
const shutdownAsk = {
  requestId: "req-shutdown-restart",
  surface: "bash",
  toolName: "bash",
  agentName: null,
  command: "ls -la",
  value: "ls -la",
  payload: {
    request: {
      requester: { agentName: null, forwarded: false, sessionId: null },
      surface: "bash",
      toolName: "bash",
      invokedToolName: null,
      matchedPattern: null,
      matchedSpelling: null,
      commandContext: null,
      executedUnit: null,
      decidingPath: null,
    },
  },
};
const shutdownRecords = [];
const shutdownLog = {
  review: (event, data) => shutdownRecords.push({ event, ...data }),
  debug: () => {},
};
findCalls.length = 0;
await registered.authorize(shutdownAsk, { checkPermission: () => ({ state: "ask" }) }, shutdownLog);
check(
  "session_shutdown → current model cleared (restart without model defers, no lookup)",
  findCalls.length === 0 &&
    shutdownRecords.find((r) => r.event === "pi_judge.decision")?.deferKind === "model-unresolved",
  JSON.stringify({ findCalls, records: shutdownRecords }),
);

unpublishPermissionsService("test-session", service);
rmSync(agentDir, { recursive: true, force: true });
console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
