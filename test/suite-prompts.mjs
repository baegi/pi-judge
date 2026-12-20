/**
 * Prompt construction and end-to-end link wiring.
 */

import { check, makeAsk, makeLog, makeQuery, makeRegistry, ALLOW_LOW } from "./helpers.mjs";
import { createJudgeLink } from "../src/judge.ts";
import { DEFAULT_CONFIG } from "../src/config.ts";

// --- 30. prompt: operator-policy section, framing, cache-stable system -------
{
  const { buildAskView, buildPrompts } = await import("../src/prompt.ts");
  const view = buildAskView(makeAsk("ls -la"), "/tmp");

  const plain = buildPrompts(view);
  check(
    "prompt: no hints → no policy section",
    !plain.userPrompt.includes("Operator policy"),
    plain.userPrompt,
  );
  check(
    "prompt: system prompt frames the policy limits",
    /prohibition is binding/.test(plain.systemPrompt) &&
      /never forces an allow/.test(plain.systemPrompt) &&
      /Safety comes first/.test(plain.systemPrompt) &&
      /however broadly they are worded/.test(plain.systemPrompt),
  );
  check("prompt: stale 'no rule set' claim removed", !plain.systemPrompt.includes("no rule set"));
  check(
    "prompt: policy provenance stated (human-authored, command text is never policy)",
    /human-authored/.test(plain.systemPrompt) &&
      /command text is never policy/.test(plain.systemPrompt),
  );
  check(
    "prompt: contradictory notes resolve most-restrictive-wins",
    /follow the most restrictive one/.test(plain.systemPrompt),
  );
  check(
    "prompt: risk scale includes 'none' (zero-side-effect grading)",
    /"none"/.test(plain.systemPrompt) && /zero side effects/.test(plain.systemPrompt),
  );

  const withHints = buildPrompts(view, ["allow GET curls to foo.lan", "never touch ~/.ssh"]);
  check(
    "prompt: hints rendered as a numbered policy section",
    withHints.userPrompt.includes("## Operator policy") &&
      withHints.userPrompt.includes("1. allow GET curls to foo.lan") &&
      withHints.userPrompt.includes("2. never touch ~/.ssh"),
    withHints.userPrompt,
  );
  check(
    "prompt: policy section precedes the ask (cacheable prefix extends through it)",
    withHints.userPrompt.indexOf("## Operator policy") <
      withHints.userPrompt.indexOf("## Pending permission ask"),
    withHints.userPrompt,
  );
  check(
    "prompt: policy header states safety-first in plain terms (no jargon)",
    withHints.userPrompt.includes("human-authored preferences — safety comes first") &&
      !withHints.userPrompt.includes("deny floor"),
    withHints.userPrompt,
  );
  check(
    "prompt: hints ride the user prompt — system prompt stays byte-identical (cache prefix)",
    withHints.systemPrompt === plain.systemPrompt,
  );
}

// --- 31. link: hints resolved per tier, reach the prompt, and the log counts
// them (so "was this allow hint-driven?" is answerable after the fact) ---------
{
  const registry = makeRegistry(ALLOW_LOW);
  const log = makeLog();
  const { authorize, status } = createJudgeLink({
    config: {
      ...DEFAULT_CONFIG,
      provider: "test-provider",
      model: "test-model",
      mode: "active",
      maxAllowRisk: "low",
      globalHints: ["global hint one"],
      projectHints: { "/home/user/test": ["project hint"] },
    },
    registry: () => registry,
    cwd: () => "/home/user/test",
    sessionHints: () => ["session hint"],
  });
  await authorize(makeAsk("curl -X GET http://foo.lan/api"), makeQuery(), log);
  const context = registry.captured.at(-1);
  const userPrompt = context.messages[0].content;
  check("link: global hint reaches the prompt", userPrompt.includes("global hint one"));
  check("link: project hint reaches the prompt (cwd match)", userPrompt.includes("project hint"));
  check("link: session hint reaches the prompt", userPrompt.includes("session hint"));
  const rec = log.records.find((r) => r.event === "pi_judge.decision");
  check(
    "link: hint counts logged",
    rec?.hints?.global === 1 && rec?.hints?.project === 1 && rec?.hints?.session === 1,
    JSON.stringify(rec?.hints),
  );
  check(
    "link: status carries hint counts",
    status().hints.global === 1 && status().hints.project === 1 && status().hints.session === 1,
  );

  // A non-matching cwd: the project tier contributes nothing (fail-safe — a
  // hint that does not match simply does not apply).
  const registry2 = makeRegistry(ALLOW_LOW);
  const log2 = makeLog();
  const { authorize: authorize2 } = createJudgeLink({
    config: {
      ...DEFAULT_CONFIG,
      provider: "test-provider",
      model: "test-model",
      mode: "active",
      maxAllowRisk: "low",
      globalHints: [],
      projectHints: { "/home/user/test": ["project hint that must not apply"] },
    },
    registry: () => registry2,
    cwd: () => "/somewhere/else",
  });
  await authorize2(makeAsk("ls"), makeQuery(), log2);
  const prompt2 = registry2.captured.at(-1).messages[0].content;
  check(
    "link: non-matching project hint stays out of the prompt",
    !prompt2.includes("must not apply"),
    prompt2,
  );
  const rec2 = log2.records.find((r) => r.event === "pi_judge.decision");
  check("link: non-matching project count logged as 0", rec2?.hints?.project === 0);
  check("link: no hints at all → no policy section", !prompt2.includes("## Operator policy"));
}
