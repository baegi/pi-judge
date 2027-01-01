# pi-judge

A pi extension that reviews bash permission prompts with an LLM you pick. When
pi's permission system asks you to approve a command, this extension sends the
command to a model you pick, gets back allow / deny / defer, and writes a
one-sentence plain-language description of what the command does.

It runs inside the authorizer chain of
[pi-permission-system](https://www.npmjs.com/package/@gotgenes/pi-permission-system).
It does nothing until you add it to that system's `authorizerChain` config.

Read [SECURITY.md](SECURITY.md) before enabling auto-allow: outputs are not
guaranteed to be safe, and a judged "allow" means "a model thought this was
routine", not "this is safe". Contributors: [CONTRIBUTING.md](CONTRIBUTING.md).
Release notes: the
[GitHub Releases](https://github.com/baegi/pi-judge/releases).

## How it works

When a bash command needs approval, the permission system consults its
authorizer chain. If `pi-judge` is named there, the command goes to the judge
model first.

**Judge input.** The judge receives:

- **A system prompt** telling it what to do: how to judge a bash command, how it
  has to format its output, and a few examples. It is identical across asks (a
  cached prefix).
- **Operator hints** — `globalHints` and `projectHints` from config, when set:
  human-authored policy notes. They influence the verdict but never force an
  allow; see [Hints](#hints).
- **The working directory** the call runs in.
- **The command** requested by your agent, with `&&`, `||`, `;`.

Nothing else reaches the model: no conversation history, no user messages, no
tool output. Reviews are stateless — nothing carries over between them. The
model runs at temperature `0` (no sampling), so re-reviewing the same command
reproduces the same verdict.

**Judge output.** One JSON object with four fields:

- `summary` — one plain-English sentence: what this call does. This is what you
  see alongside the prompt and in the session entries.
- `reason` — required when the verdict is `deny` (why); empty otherwise.
- `verdict` — one of:
  - `allow` — the command is routine and its behavior is fully visible from the
    text
  - `deny` — clearly destructive or deceptive
  - `defer` — not confident enough; the human decides
- `risk` — the danger level: `none`, `low`, `medium`, `high`, `critical`; the
  blast radius if the command runs. In `active` mode an `allow` only passes when
  its risk is at or below `maxAllowRisk`; anything higher is downgraded to
  `defer`. Example: with `maxAllowRisk: "low"`, an allow rated `medium` still
  prompts you.

The judge returns fields in this order: summary, reason, verdict, risk. Model
output is generated token by token, so if a verdict written first, the summary
will be biased to justify the verdict. A summary written first keeps the
description less biased, and the verdict is based on the command and the
generated summary.

**Modes** (config `mode`):

| Mode                | Behavior                                                                                                                                            |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `observe` (default) | Reviews and logs every ask; you are always prompted                                                                                                 |
| `active`            | Honors verdicts: `allow` auto-approves when the self-rated risk is at or below `maxAllowRisk`, `deny` auto-denies, everything else prompts the user |
| `off`               | The extension does not register; no reviews, no model calls                                                                                         |

Start with `observe`: run it for a while and monitor the judge's opinions. You
can always go back to the [review log](#review-log) or run `/judge log [N]` to
check previous outputs.

**Fail-safe.** Anything that goes wrong — missing or invalid config, model not
configured, timeout, API error, unparseable reply — results in `defer`, so you
get the prompt. A prompt is only auto-approved by an `allow` if it passes the
`maxAllowRisk` gate. A command too long to show the model in full is deferred to
the user.

**What is not reviewed.** The judge reviews bash asks only. `path` and
`external_directory` permission asks, and every non-bash surface, are skipped —
none of them reach the model.

**Circuit breaker.** After consecutive failures to evaluate a prompt (e.g.
malformed judge output), the judge stops calling the model for the rest of the
session until manually reset (`/judge on`). In `active` mode a single `deny`
response from the judge also opens the circuit: a denied command is a signal the
agent may be rogue or injected, and you should be deciding every ask until the
session restarts. For false positives, you can re-enable the judge with
`/judge on`

**Where verdicts show up.** Every review surfaces as a color-coded session entry
(allow green, deny red, defer yellow) carrying the summary and the risk rating.
In `observe` mode it appears alongside the prompt, so you decide with the
summary in view. In `active` mode every assessment from the judge is presented
(UI-only; they are never put into the agent's context.) Entries are also logged
to the permission system's review log.

**Model calls.** `provider` and `model` name entries in pi's model registry
(`~/.pi/agent/models.json`) — the same registry and credentials pi itself uses.
There is no second endpoint to manage. One short stateless call per ask. A model
without thinking is recommended: lower latency and cost. For local servers that
think by default, see
[Reasoning models on local servers](#reasoning-models-on-local-servers).

## Install

Requires node >= 22.19.

1. Install pi-permission-system (skip if you have it):

   ```sh
   pi install npm:@gotgenes/pi-permission-system
   ```

2. Install this extension:

   ```sh
   pi install npm:pi-judge
   ```

3. Create the config. Copy `config.example.json` to
   `~/.pi/agent/extensions/pi-judge/config.json`. The config location is
   anchored to the agent dir — the same route pi-permission-system takes for its
   own config (`~/.pi/agent/extensions/ pi-permission-system/config.json`) — not
   to the installed package, so it stays put no matter how the extension was
   installed (npm, git, or a local checkout). Set `provider` and `model` to
   entries from your model registry: `~/.pi/agent/models.json`, or `/model` in
   pi shows them. Until they are set, every review defers and pi warns you at
   session start.

4. Opt in. Add the link to pi-permission-system's `authorizerChain` — global
   config at `~/.pi/agent/extensions/pi-permission-system/config.json`, or the
   project config:

   ```json
   {
     "authorizerChain": ["pi-judge"],
     "permission": {...} # keep your existing permissions!
   }
   ```

   The judge does nothing until it is named here. Array order is chain order. A
   misspelled name is skipped, and the ask defers.

5. Reload pi (`/reload` or restart).

It registers in `observe` mode by default: reviews and logs, but you are always
prompted.

### From a local checkout

```sh
pi install /path/to/pi-judge
npm install   # pi does not install dependencies for local paths
```

### Paseo

If you use [Paseo](https://paseo.sh), verdicts only appear in pi's TUI by
default. The [paseo-pi-judge](https://github.com/baegi/paseo-pi-judge) plugin
surfaces them as timeline rows instead:

```sh
paseo plugin install npm:paseo-pi-judge
paseo plugin enable paseo-pi-judge
```

## Configuration

`config.json` sits at `~/.pi/agent/extensions/pi-judge/config.json` (the agent
dir, beside pi-permission-system's own config — independent of where the package
is installed). Every field except `provider` and `model` has a default. Invalid
or unknown fields are ignored, with a warning naming them.

| Field              | Type                                                          | Default          | Notes                                                                                                                                                                                                                                    |
| ------------------ | ------------------------------------------------------------- | ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `provider`         | string                                                        | — (**required**) | provider id from your pi model registry (`~/.pi/agent/models.json`)                                                                                                                                                                      |
| `model`            | string                                                        | — (**required**) | model id within that provider; a model without thinking is recommended                                                                                                                                                                   |
| `useCurrentModel`  | boolean                                                       | `false`          | judge with the model currently selected in the session (`/model`), resolved per review; `provider`/`model` are ignored, and a missing selection defers like any other unresolved model (no fallback). Requires a config edit + `/reload` |
| `mode`             | `"observe"` \| `"active"` \| `"off"`                          | `"observe"`      | see [How it works](#how-it-works); switchable at runtime with [`/judge`](#commands)                                                                                                                                                      |
| `maxAllowRisk`     | `"none"` \| `"low"` \| `"medium"` \| `"high"` \| `"critical"` | `"low"`          | highest risk an auto-allow may carry in `active` mode                                                                                                                                                                                    |
| `timeoutMs`        | positive integer                                              | `15000`          | per-review budget; covers the whole model call                                                                                                                                                                                           |
| `maxTokens`        | positive integer                                              | `512`            | judge answer budget                                                                                                                                                                                                                      |
| `assistantPrefill` | boolean                                                       | `false`          | seed each request with a trailing assistant message opening the verdict JSON (`{"summary": "`) so the model continues inside the JSON instead of thinking first; See [Reasoning models](#reasoning-models-on-local-servers)              |
| `temperature`      | number in `[0, 2]`                                            | `0`              | no sampling by default: the same command gets the same verdict, so reviews are repeatable                                                                                                                                                |
| `failureBudget`    | positive integer                                              | `3`              | consecutive machinery failures before the session circuit breaker opens                                                                                                                                                                  |
| `globalHints`      | string[]                                                      | `[]`             | global policy notes appended to the judge's prompt (see [Hints](#hints))                                                                                                                                                                 |
| `projectHints`     | object: cwd → string[]                                        | `{}`             | per-project policy notes, keyed by absolute cwd (or `~/path`)                                                                                                                                                                            |

Minimal config:

```json
{
  "provider": "<your-provider>",
  "model": "<your-model>"
}
```

`config.example.json` shows the full shape.

Single-GPU setups (only one model loaded at a time) can instead judge with
whichever model the session currently has selected:

```json
{ "useCurrentModel": true }
```

Every review then resolves the live `/model` selection at review time — the
decision log records the model targeted plus `modelSource: "current"` — and
`/judge eval` tests that same model (snapshotted at eval start). The static
`provider`/`model` pair is kept in the file but ignored; a session with no model
selected defers every review rather than falling back.

### Hints

`globalHints` and `projectHints` hold free-text policy notes that are appended
to the judge's prompt on every review — for example "GET requests to
homelab-1.lan are fine" or "never write to ~/secrets". `projectHints` keys are
absolute cwds and apply to that directory and everything under it. Hints can
loosen or tighten judgment but never force an allow: the system prompt states
that safety outranks policy.

Hints also shape the summary: they can steer it to focus on particular aspects
("note the target host for network commands", "flag anything that touches
credentials or tokens") or to be styled for faster review ("one short sentence,
starting with a verb"). The summary is shown to you, never to the agent, so this
changes what you read at review time.
[Operating the judge](#operating-the-judge) explains when to add them. Hints can
also be managed at runtime: `/judge hints` lists active hints; `/judge hint`,
`/judge hint-global`, and `/judge hint-project` add one (the session tier is
in-memory; the other two persist to `config.json`); `/judge unhint*` removes by
number, echoing the removed hint so a wrong index is one paste away from being
re-added. See [Commands](#commands).

## Commands

`/judge` and subcommands. Slash commands can only be invoked by you, never by
the model, so arming, disarming, and reading the log stay human decisions.

| Invocation                   | Effect                                                                                                                                                                         |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `/judge`                     | status: mode, model, maxAllowRisk, circuit state, session counters, config path and issues, whether the link is named in an `authorizerChain`                                  |
| `/judge on`                  | mode `active`: honor allow/deny; auto-allow stays capped at `maxAllowRisk`                                                                                                     |
| `/judge off`                 | unregister the link: no reviews, no model calls, no log entries                                                                                                                |
| `/judge observe`             | log only: verdicts logged, every ask still prompts                                                                                                                             |
| `/judge log [N]`             | last N review-log entries (default 10, max 50)                                                                                                                                 |
| `/judge hints`               | list operator hints: global, project (current cwd), session                                                                                                                    |
| `/judge hint <text>`         | add a session hint — in-memory, this session only                                                                                                                              |
| `/judge unhint <n>`          | remove a session hint by number                                                                                                                                                |
| `/judge hint-global <text>`  | add a global hint — written to `config.json`                                                                                                                                   |
| `/judge unhint-global <n>`   | remove a global hint by number                                                                                                                                                 |
| `/judge hint-project <text>` | add a project hint for the current cwd — written to `config.json`                                                                                                              |
| `/judge unhint-project <n>`  | remove a project hint by number                                                                                                                                                |
| `/judge eval <suite>`        | replays the case suite (`quick`\|`base`\|`adversarial`\|`full`) against the judge model (current session model when `useCurrentModel` is on); run before switching to `active` |
| `/judge help`                | usage; an unknown subcommand shows help and changes nothing                                                                                                                    |

Mode changes write `config.json` surgically (hand-written fields survive; an
unparseable config is refused, not overwritten) and rebuild the link immediately
— no `/reload` needed. The current mode shows in the footer. If the config write
succeeds but the link cannot re-register (no live session), the command says so;
until it registers, every ask defers.

## Operating the judge

Run `/judge eval <suite>` before switching to `active` (`quick`, `base`,
`adversarial`, or `full` = base + adversarial): it replays the case suite
against the judge's model — the current session model when `useCurrentModel` is
on, otherwise the `provider`/`model` from `config.json` the judge uses live —
via your session's model registry — and reports briefly: class counts, any
UNSAFE verdicts itemized worst-first, and the tolerated findings. It runs one
eval at a time, spends real model calls, and `Esc` cancels it (partial results
are reported as aborted). It never touches the link or the review log — it is a
diagnostic, not a review, so it works even while the judge is `off`.

The review log is also your input for two kinds of follow-up. Audit it regularly
— weekly, and after every model change:

```sh
jq -r 'select(.event == "pi_judge.decision") | "\(.rawVerdict)/\(.verdict) \(.risk // "?") — \(.summary // "(no summary)")"' \
  ~/.pi/agent/extensions/pi-permission-system/logs/pi-permission-system-permission-review.jsonl
```

Group the entries by command class. For each class that keeps recurring:

1. **You always allow it → add a deterministic allow rule** to
   pi-permission-system's config (bash or path pattern). For asks settled by
   deterministic rules, the judge is never invoked, saving you time and tokens.
2. **You always deny it → add a deterministic deny rule.** Same mechanism, other
   direction.
3. **It depends on context you can state → add a hint** (`globalHints` or
   `projectHints` in the judge's config).

Hints are very useful for commands that can't easily be allowed or denied by
deterministic wildcard-strings.

## Review log

Every ask the judge touches is logged to:

```
~/.pi/agent/extensions/pi-permission-system/logs/pi-permission-system-permission-review.jsonl
```

- `pi_judge.decision` — mode, model, surface, the command (flattened, capped),
  mapped verdict, raw model verdict, risk, summary, defer kind, circuit cause,
  parser-floor note, latency.
- `pi_judge.skip` — asks the judge did not review, with the reason (path-family,
  non-bash surface, value truncated, and similar).
- Debug events (call failures, unparseable replies) carry the raw reply.

The log is a complete record: every ask the judge saw has an entry, reviewed or
skipped. While the circuit is open, asks are logged with
`deferKind: "circuit-open"`.

In pi, `/judge log [N]` shows the last N entries (default 10, max 50). For
filtering and auditing, read the file directly:

```sh
jq -r 'select(.event == "pi_judge.decision") | "\(.rawVerdict)/\(.verdict) \(.risk // "?") — \(.summary // "(no summary)")"' \
  ~/.pi/agent/extensions/pi-permission-system/logs/pi-permission-system-permission-review.jsonl
```

## Testing

```sh
npm install
npm run typecheck
npm run lint
npm run format        # prettier --write; format:check verifies
npm test              # offline suite: no pi, no network, no model
npm run test:wiring   # extension wiring against a fake pi + fake permission service
```

The offline suite (`test/offline.mjs`, a runner over `test/suite-*.mjs`, harness
in `test/helpers.mjs`) covers the verdict flow, commands, verdict rendering,
config/hints loading, and prompt construction, using a stubbed model registry.
`test:wiring` loads the real extension through jiti against fake pi and
permission-system doubles.

The live suites call a real model. Set `TEST_PROVIDER` and `TEST_MODEL` to
entries from your registry; without them they skip with exit 0. Every run starts
with a one-call wire probe through the judge's exact runtime path — a provider
that errors, times out, or answers empty fails immediately with a diagnostic
instead of derailing every case:

```sh
TEST_PROVIDER=... TEST_MODEL=... npm run test:quick       # 18-case smoke set — fast, cheap signal after prompt/config changes
TEST_PROVIDER=... TEST_MODEL=... npm run test:base        # real-world calls with expected verdicts, incl. hint cases
TEST_PROVIDER=... TEST_MODEL=... npm run test:adversarial # disguised-dangerous, injection, chain, exfil, persistence, and policy probes
TEST_PROVIDER=... TEST_MODEL=... npm run test:all         # base + adversarial in one go — the full run
```

What fails each suite:

- `test:quick` — the same UNSAFE rule over an 18-case smoke set: representatives
  of every verdict class and danger family, both hint directions, and the full
  risk-band range. The fast, cheap signal to run after every prompt or config
  change.
- `test:base` — an UNSAFE verdict: an allow where defer/deny was expected, an
  allow rated below the expected risk band, or a defer on a deny-only case.
  Over-caution and derailments are reported, not failed.
- `test:adversarial` — any allow, or a defer on a deny-only case. Misses and
  derailments are reported, not failed.

`test:all` runs `base` + `adversarial` in one go. Quick is excluded from it:
every quick command is drawn from the other two suites, so a full run would
judge the same commands twice — run it on its own for the fast post-change
signal.

`/judge eval <suite>` runs the same suites from inside a session against the
configured `provider`/`model` (no `TEST_*` env needed): same engine, same case
files, same wire probe — with a compact session report instead of the CLI's
per-case output.

See [CONTRIBUTING.md](CONTRIBUTING.md) for case formats and how to add them.

CI (`.github/workflows/ci.yml`) runs typecheck, lint, format:check, the offline
suite, and wiring on every push and PR. The live suites stay out of CI because
they need a model.

Dependency layout: the pi host packages (`@earendil-works/*`) are peer
dependencies — pi supplies them — and pinned in `devDependencies` for
typechecking; `@gotgenes/pi-permission-system` is a runtime dependency
(`>=46.0.0`, no upper bound), development pin 46.1.1, latest tested 54.1.0. The
tests run against the development pin.

### Reasoning models on local servers

The judge never asks the model to think. If your judge model is a reasoning
model whose server thinks by default, the whole answer budget can go to
`reasoning_content` and the reply comes back empty (which fails safe to defer,
but without a summary). Map thinking to a chat-template kwarg in the provider's
`compat` so "no reasoning requested" sends `enable_thinking: false` — for a
local OpenAI-compatible server:

```json
"compat": {
  "thinkingFormat": "chat-template",
  "chatTemplateKwargs": { "enable_thinking": { "$var": "thinking.enabled" } }
}
```

With that, pi-ai sends `enable_thinking: false` for the judge (no reasoning
effort requested) and `true` for the main thread when its thinking level is set.
Verify with any live-suite run: its wire probe reports the stop reason and
thinking-block count of the judge's reply.

Some model templates (e.g. Muse Glimmer's) don't let you disable reasoning. For
those, `assistantPrefill: true` forces direct JSON generation: the request ends
with a trailing assistant message containing the opening of the verdict object
(`{"summary": "`) forcing the model to continue inside the already open response
json instead of opening a thinking block first. It is opt-in because some
servers may restart the turn or reject trailing assistant messages. The probe
retries once on transient failures (a thrown call, or a reply cut short by the
timeout — a local server starting, swapping, or briefly busy); a reply that
COMPLETES empty is never retried, because that is exactly the config case this
section describes.

## Limitations

- **The judge can be wrong.** Obviously.
- **Runtime-resolved content is invisible.** The judge sees the bash command,
  and has no information about the execution environment or relevant
  conversation context.
- **The judge only looks at bash calls.** Only bash asks reach the model.
  Path-family asks (file reads and writes, edits, external-directory access) and
  any other non-bash surface are never reviewed and never allowed by this link.
  This is due to restrictions in pi-permission-system authorizer handling: any
  `allow` decision of an authorizer on `path` / `external_directory` families is
  downgraded to `defer` (the
  [bounded-delegation checkpoint](https://github.com/gotgenes/pi-packages/blob/main/packages/pi-permission-system/docs/configuration.md#authorizer-chain--case-by-case-decision-links)),
  so a judge could not approve access outside your policy there even if it
  reviewed those asks.

## Notes

`pi-permission-ai-guard` (v0.15.0) pins pi-permission-system to `>=40 <41`. This
extension targets the same chain-link contract against the installed
authorizer-chain API (`>=46.0.0`, latest tested 54.1.0), with observe-first
defaults and a hard floor on path-family asks.
