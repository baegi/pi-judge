/**
 * The model call: resolve the judge model and run a `streamSimple` round
 * trip, retried once on a transient timeout or call failure. `streamSimple`
 * (not `complete`) keeps the simple-layer options. Every failure resolves
 * to a classified error result — nothing throws past this module, and
 * nothing here can produce an allow.
 */

import { contentText, type Api, type Model } from "@earendil-works/pi-ai";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";

import { DEFAULT_MAX_TOKENS, DEFAULT_TIMEOUT_MS } from "./config.ts";

/** Minimal structural projection of Pi's ModelRegistry this extension needs. */
export type RegistryLike = Pick<ModelRegistry, "find" | "getApiKeyAndHeaders" | "streamSimple">;

type RequestAuth = Awaited<ReturnType<RegistryLike["getApiKeyAndHeaders"]>>;

/** Options for one shared `streamSimple` round trip. */
interface StreamCallOptions {
  registry: RegistryLike;
  model: Model<Api>;
  systemPrompt: string;
  userPrompt: string;
  apiKey?: string;
  headers?: Record<string, string | null>;
  timeoutMs?: number;
  maxTokens?: number;
  temperature?: number;
  /** Trailing-assistant prefill (e.g. JUDGE_ASSISTANT_PREFILL): the model continues from inside this text instead of reasoning first. The returned `text` is only the continuation; rejoin with the assistant prefill before parsing. */
  assistantPrefill?: string;
  /** Composed with the per-call timeout; aborting it fails the call. */
  signal?: AbortSignal;
}

type StreamCallResult =
  | { ok: true; text: string; stop: string; thinking: number; ms: number }
  | { ok: false; error: string; timedOut: boolean; ms: number };

/**
 * One `streamSimple` round trip — the call shape shared by the runtime link
 * (`callModel` below), the wire probe, and the case runner: the same context,
 * auth pass-through, per-call timeout composed with any caller signal, and
 * `maxRetries: 0` (callers own retries and classification). Never throws: a
 * failed call resolves to `{ ok: false, timedOut }`, so every caller reads it
 * the same way — `timedOut` says whether the per-call timeout fired, which is
 * the runtime link's `timeout` vs `call-failed` distinction.
 */
export async function streamCall({
  registry,
  model,
  systemPrompt,
  userPrompt,
  apiKey,
  headers,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxTokens = DEFAULT_MAX_TOKENS,
  temperature = 0,
  assistantPrefill,
  signal,
}: StreamCallOptions): Promise<StreamCallResult> {
  const t0 = Date.now();
  // Inside the try: AbortSignal.timeout throws for out-of-range values
  // (e.g. > 2^31 - 1 from a direct caller), and nothing throws past here.
  let timeoutSignal: AbortSignal | undefined;
  try {
    timeoutSignal = AbortSignal.timeout(timeoutMs);
    const messages: Parameters<RegistryLike["streamSimple"]>[1]["messages"] = [
      { role: "user", content: userPrompt, timestamp: t0 },
    ];
    if (assistantPrefill) {
      // Zeroed stub: the converters send only the text blocks of an
      // assistant turn (plus provider-specific bookkeeping); the rest
      // satisfies the message type.
      messages.push({
        role: "assistant",
        content: [{ type: "text", text: assistantPrefill }],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "stop",
        timestamp: t0,
      });
    }
    // No `reasoning` requested: judge calls never need reasoning, and
    // omission is what sends no reasoning effort on the wire (pi-ai maps
    // an explicit "off" to the same omission).
    const reply = await registry
      .streamSimple(
        model,
        { systemPrompt, messages },
        {
          apiKey,
          headers,
          maxTokens,
          maxRetries: 0,
          temperature,
          signal: signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal,
        },
      )
      .result();
    // `result()` resolves (never rejects) on pi-ai error events: a dead
    // server, a timeout abort, and provider errors all arrive as a normal
    // reply with stopReason "error"/"aborted" and an errorMessage. Treat
    // those as failed calls here — otherwise callers see ok:true with
    // empty/partial text and misclassify the failure as unparseable.
    if (reply.stopReason === "error" || reply.stopReason === "aborted") {
      return {
        ok: false,
        error: reply.errorMessage ?? `stream ended with stopReason "${reply.stopReason}"`,
        timedOut: reply.stopReason === "aborted" || (timeoutSignal?.aborted ?? false),
        ms: Date.now() - t0,
      };
    }
    return {
      ok: true,
      text: contentText(reply.content, ""),
      stop: reply.stopReason ?? "?",
      thinking: (reply.content ?? []).filter((b) => {
        const type = (b as { type?: string }).type;
        return type === "thinking" || type === "reasoning";
      }).length,
      ms: Date.now() - t0,
    };
  } catch (err) {
    return {
      ok: false,
      error: String(err),
      timedOut: timeoutSignal?.aborted ?? false,
      ms: Date.now() - t0,
    };
  }
}

/** A resolved model plus its credentials. */
interface ResolvedModel {
  model: Model<Api>;
  auth: Extract<RequestAuth, { ok: true }>;
}

/** Why resolution failed, by stage — callers phrase the failure their own way
 *  (the live call path classes it as a machinery failure; the eval runner
 *  reports it as a diagnostic). */
type ResolveFailure = {
  /** `find`: registry.find threw; `lookup`: the model is not in the registry;
   *  `auth`: getApiKeyAndHeaders threw or denied. */
  stage: "find" | "lookup" | "auth";
  detail: string;
};

/** Resolve the judge model and its credentials from the registry: find →
 *  auth, with every failure classified, nothing thrown. Shared by the live
 *  call path (`callModel`) and the eval runner. */
export async function resolveModel(
  registry: RegistryLike,
  provider: string,
  modelId: string,
): Promise<{ ok: true; resolved: ResolvedModel } | { ok: false; failure: ResolveFailure }> {
  let model: Model<Api> | undefined;
  try {
    model = registry.find(provider, modelId);
  } catch (err) {
    return { ok: false, failure: { stage: "find", detail: String(err) } };
  }
  if (!model) {
    return {
      ok: false,
      failure: {
        stage: "lookup",
        detail: `${provider}/${modelId} not found in the model registry`,
      },
    };
  }
  let auth: RequestAuth;
  try {
    auth = await registry.getApiKeyAndHeaders(model);
  } catch (err) {
    return { ok: false, failure: { stage: "auth", detail: String(err) } };
  }
  if (!auth.ok) {
    return { ok: false, failure: { stage: "auth", detail: auth.error } };
  }
  return { ok: true, resolved: { model, auth } };
}

interface CallBudget {
  timeoutMs: number;
  maxTokens: number;
  temperature: number;
  /** Trailing-assistant prefill, forwarded to streamCall. */
  assistantPrefill?: string;
}

type CallResult =
  | { ok: true; text: string; latencyMs: number }
  | {
      ok: false;
      kind: "model-unresolved" | "timeout" | "call-failed";
      detail?: string;
      latencyMs: number;
    };

export async function callModel(
  registry: RegistryLike | undefined,
  provider: string,
  modelId: string,
  systemPrompt: string,
  userPrompt: string,
  budget: CallBudget,
): Promise<CallResult> {
  const started = Date.now();

  // provider/model are required config with no shipped default; an unset pair
  // is a config miss, not a transient machinery failure — reported as
  // unresolved (never retried) so the message tells the operator what to do.
  if (!provider || !modelId) {
    return {
      ok: false,
      kind: "model-unresolved",
      detail: "provider/model not configured — set them in config.json",
      latencyMs: 0,
    };
  }

  if (!registry) {
    return { ok: false, kind: "model-unresolved", detail: "no model registry", latencyMs: 0 };
  }

  const resolved = await resolveModel(registry, provider, modelId);
  if (!resolved.ok) {
    const { stage, detail } = resolved.failure;
    return {
      ok: false,
      kind: stage === "auth" ? "call-failed" : "model-unresolved",
      detail: stage === "auth" ? `auth: ${detail}` : detail,
      // A `find` throw is synchronous — no elapsed time to report.
      latencyMs: stage === "find" ? 0 : Date.now() - started,
    };
  }
  const { model, auth } = resolved.resolved;

  // The Authorizer callback receives no ExtensionContext, so the per-call
  // timeout inside streamCall is the only abort source; it spans the attempt.
  const attempt = async (): Promise<CallResult> => {
    const call = await streamCall({
      registry,
      model,
      systemPrompt,
      userPrompt,
      apiKey: auth.apiKey,
      headers: auth.headers,
      timeoutMs: budget.timeoutMs,
      maxTokens: budget.maxTokens,
      temperature: budget.temperature,
      assistantPrefill: budget.assistantPrefill,
    });
    if (call.ok) return { ok: true, text: call.text, latencyMs: Date.now() - started };
    return {
      ok: false,
      kind: call.timedOut ? "timeout" : "call-failed",
      detail: call.error,
      latencyMs: Date.now() - started,
    };
  };

  let result = await attempt();
  // One retry on transient machinery failures before the caller counts them
  // against the session circuit: a single server blip should not spend a third
  // of the failure budget. `model-unresolved` is a config error and is never
  // retried. `latencyMs` measures from the first attempt, so a retried result
  // reports the total wait, not just the last attempt's.
  if (!result.ok && (result.kind === "timeout" || result.kind === "call-failed")) {
    result = await attempt();
  }
  return result;
}
