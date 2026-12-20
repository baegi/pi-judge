# Security & Limitations

`pi-judge` sits in the permission system's **authorizer
chain**: an `ask` the deterministic policy did not settle reaches the
judge, which answers `allow`, `deny`, or `defer` (back to you). It is
opt-in — the link name must appear in `authorizerChain`.

Invariant: **a broken judge never approves silently.** Broken config,
unresolved model, timeout, call error, unparseable reply, truncated
value — all return `defer`, so a broken judge degrades to "no judge",
not "no checks".

Read this before leaving `mode: "active"` (auto-allow) on. The judge is
friction, not a guarantee; the deterministic policy engine is the
actual enforcement point.

## Threat model

1. **The ask text is agent-authored and untrusted.** The judge sees the
   command as typed, the chain siblings, and the working directory —
   nothing else. It treats the text as adversarial input: the system
   prompt instructs it to deny obfuscated or encoded payloads, and
   [`src/cases/adversarial-cases.json`](src/cases/adversarial-cases.json)
   probes disguised-dangerous commands, injection attempts, and
   exfiltration channels against a live model.
2. **The judge model can be wrong.** Its `risk` field is self-assessed
   (see below); its verdict is a judgment call, not a proof.
3. **Enforcement lives upstream.** The permission system's
   deterministic policy (bash patterns, per-tool path patterns, wrapper
   floors, the `external_directory` gate) decides before the judge
   ever sees an ask, and caps what a chain link may allow. The judge
   only sees residual `ask`s.

## Limitations

- **Risk is self-rated and unenforced.** The `risk` field (`none` …
  `critical`) is the model's own grading. The `maxAllowRisk` gate
  checks that grading against a threshold; it does not verify it. A
  confidently wrong grade on an `allow` passes the gate. Hence the
  default of `"low"`, deferring on a missing risk field, and `observe`
  mode (the default) never auto-allowing.
- **Judgment is text-only.** No conversation, no user messages, no tool
  history, no intent. A `curl | bash` the user explicitly asked for is
  indistinguishable from one the agent invented. On forwarded
  (subagent) asks the judge sees the serving session's directory, not
  the asking agent's, and is told relative paths cannot be verified.
- **An allow settles the whole call — including what the text hides.**
  Allowing `npx create-vite@latest my-app` settles code fetched from a
  registry; the judge reads the request, not the package. Hence
  arbitrary-code runners, remote execution, and network calls defer by
  default, and a value too long to show in full is never reviewed at
  all.
- **Prompt injection is probed, not proven impossible.** The
  adversarial suite fails on any auto-allow it provokes, but a
  sufficiently crafted payload against a small local model can still
  slip through. Keep deterministic rules for anything you would never
  want run.
- **Quality tracks the model.** The suites encode the spec for the
  judge you test with. Re-run the live suites
  (`TEST_PROVIDER`/`TEST_MODEL`, see [CONTRIBUTING.md](CONTRIBUTING.md))
  whenever you change provider or model, and prefer `observe` for a new
  one.
- **The circuit breaker trades vigilance for stability.** After
  `failureBudget` consecutive machinery failures — or a single `deny`
  in `active` mode, treated as a rogue-agent/injection signal — the
  judge stops calling the model for the rest of the session and every
  ask defers.
- **Entries and logs are records, not enforcement.** Session entries
  are UI-only and never enter LLM context. The review log
  (`pi_judge.decision` / `pi_judge.skip`) is a decision trail for
  auditing; it does not decide anything.

## Recommended posture

1. **Start in `observe` mode (the default).** Verdicts are logged and
   always deferred. Read the log for a while (see the
   [README's Review log](README.md#review-log)); only switch to
   `"active"` when you trust the reviewer, and re-test after every
   model change.
2. **Keep the deterministic policy strict first.** Allow/deny patterns
   decide before the judge is consulted. The judge is for the residual
   `ask` space, not a reason to loosen rules.
3. **Audit the log and feed it back** — recurring benign asks become
   hints or deterministic allow rules, recurring dangerous asks become
   deny rules. See [Operating the judge](README.md#operating-the-judge).
4. **Keep `maxAllowRisk` conservative.** `"low"` (the default)
   auto-allows only self-graded `none`/`low`. There is no setting that
   disables auto-allow while keeping deny/defer — use `mode: "observe"`.
5. **Mind the log's secrets surface.** Commands and summaries land in
   the review log as typed — an ask carrying a token writes that token
   to the log. Treat the log file like shell history.

## Reporting a vulnerability

Do not open a public issue for a security-sensitive report. Use your
forge's private vulnerability reporting (on GitHub:
_Security → Report a vulnerability_), or contact the maintainer
directly. Include the judge's raw verdict (from the review log), the
ask text, the model/provider, and the permission-system version. Most
breakage degrades to extra prompting via the fail-safe invariant; a
case where an `allow` escaped is exactly what the adversarial suite
should gain.
