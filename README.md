# agent-unstuck

**Stops agents that are busy going nowhere.**

A loop guard for [OpenCode](https://opencode.ai). It watches the tool-call stream and intervenes
when an agent keeps acting without learning anything new: the same command again, a new probe
script with the same output, the twentieth read with nothing written, the `edit → build → edit`
cycle that ends in the same failure every round. It also watches the model's own output — a step
that repeats itself mid-stream, and an answer that comes back unchanged — because those loops have
no call to refuse.

The rule it enforces is one sentence: **if this action cannot produce information we do not
already have, it should be questioned.**

---

## Why this exists

OpenCode ships a doom-loop check, and it has a structural blind spot. It compares the last three
parts of the *current assistant message*:

```js
Pe = partsOf(currentAssistantMessage).slice(-3)
if (Pe.length !== 3 || !Pe.every(sameToolAndInput)) return   // nothing to see here
```

A model that emits **one tool call per assistant message** never satisfies `Pe.length === 3`.
Repetition is invisible to the check no matter how long it continues.

This was measured, not theorized: a sub-agent session recorded **488 tool calls, 381 of them
byte-identical `bash` invocations**, spread across 483 separate assistant messages. The built-in
detector fired zero times. A normal 1910-call session never exceeded 4 identical calls in a row,
which shows the problem is repetition, not volume.

agent-unstuck counts at the **tool boundary**, so message packing is irrelevant:

```
381 × bash "cd /repo && rtk grep -nE '^(Final|Union)'"
  attempt   1  executed
  attempt   2  executed, advisory attached to the result
  attempt   3  blocked, with evidence and an alternative
  attempts 4..381  blocked, and each block increases the evidence
```

That run becomes **2 executions instead of 381**. The other 107 calls in that session were
unrelated work and are unaffected: the guard refuses repeats, not activity.

---

## Install

Requires OpenCode 1.x (the `@opencode-ai/plugin` hook API). Runtime dependencies are listed in
`package.json` — today `jsonc-parser` (the parser VS Code runs on its own settings), `lru-cache`
and `safe-stable-stringify`.

**From a local checkout** — point the plugin array at the entry file:

```jsonc
// ~/.config/opencode/opencode.jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugin": ["/absolute/path/to/agent-unstuck/src/index.ts"]
}
```

Install the dependencies, then symlink the checkout into the config's plugin directory. A symlink is
what a working copy wants: edits and `git pull` take effect on the next start, and only a changed
dependency needs another `npm install`.

```bash
cd /path/to/agent-unstuck && npm install --omit=dev
ln -sfn /path/to/agent-unstuck ~/.config/opencode/plugins/agent-unstuck
```

```jsonc
{ "plugin": ["./plugins/agent-unstuck/src/index.ts"] }
```

**From GitHub** — install it next to your config, then reference it by name:

```bash
cd ~/.config/opencode && npm install github:starofrainnight/agent-unstuck
```

```jsonc
{ "plugin": ["agent-unstuck"] }
```

**Per project** — put the same entry in `./opencode.jsonc`, so only that repository is guarded.

One version note, verified on 1.19.6: the key is `plugin` (singular), and an entry may be
`[name, options]`. The documentation for later releases shows a `plugins` array of objects instead. A
key the host does not recognise is ignored silently — no guard, no warning — so check this first if
nothing loads.

Restart OpenCode. The guard is on by default; you will see `[agent-unstuck]` in a tool result the
first time it has something to say.

---

## What it detects

| Detector | Fires when | Default (warn / stop) |
|---|---|---|
| `identical-call` | the same normalized call repeats without a workspace change | 2 / 3 |
| `action-cycle` | a sequence of 2–8 actions repeats with identical inputs | 5 / 6 rounds |
| `same-output` | different actions keep returning the same output | 3 / 5 in a 12-action window |
| `repeat-test` | tests run again against unchanged code | 2 / 3 runs |
| `timeout-loop` | the same command times out repeatedly | 2 / 3 |
| `failure-streak` | consecutive failures with *different* commands (thrash) | 3 / 4 |
| `read-stagnation` | read-only actions with nothing produced | 8 / 24 (20 / 56 after the first write) |
| `zero-reasoning` | consecutive steps with no reasoning tokens | 3 / never blocks |
| `truncation` | a step ends on the length limit | immediate warning |
| `repetition` | a step's own text or reasoning repeats at its tail | 2048 / abort at 4096 characters |
| `restated` | consecutive steps re-derive the same reasoning | 3 / never blocks |
| `answer-loop` | consecutive answers repeat with no tool call and no workspace change | 2 / abort at 5 |

Counts include the call being decided: "warn at 2, stop at 3" means the second run is allowed with a
warning and the third is refused. `repetition` counts *characters* and `answer-loop` counts
*answers*, which is why their third level is an abort rather than a block — the convention, and the
numbers that follow from it, are in
[docs/design.md](docs/design.md#threshold-convention).

Sub-agents are separate sessions and are guarded independently, which matters for the case above:
the run that repeated 381 times was a `Sisyphus-Junior` child session, not the top-level one.

---

## When the loop is not a call

Two failure classes have no call to refuse: repetition *inside* a single step, and repetition made of
nothing but answers.

- **`repetition`** measures how many characters at the tail of a text or reasoning part are that same
  text repeating.
- **`restated`** compares the reasoning vocabulary of consecutive steps, so a conclusion re-derived in
  fresh words is still visible.
- **`answer-loop`** compares the visible text of consecutive steps, gated on "no action in either
  step" and "the workspace has not changed since the streak began".

All three end in an abort rather than a block, because a streaming step has no call to refuse and a
bleeding step never makes the request an advisory would travel on. The calibration behind the numbers
— why exact periodicity rather than a ratio, why the period cap is 512, why containment rather than
Jaccard — and the two gates that keep `answer-loop` off ordinary conversation are in
[the content layer](docs/design.md#the-content-layer-and-why-its-numbers-are-what-they-are),
[the third clock](docs/design.md#the-third-clock-the-answer-itself) and
[why a step-level verdict ends in an abort](docs/design.md#why-a-step-level-verdict-ends-in-an-abort).

---

## How it decides

Normalize before counting, anchor progress on the workspace epoch, decide before and account after,
fail open with a fuse. The pipeline, and the failure each stage prevents, is
[the four-stage method](docs/design.md#the-four-stage-method); the principles, mapped to the code
that implements them, are [here](docs/design.md#principles-and-where-they-live).

One thing worth knowing before reading the wiring: the host's event stream is not what its type
definitions suggest — text arrives as `message.part.delta`, a snapshot only at a part's start and end,
a user's prompt carries no role on the part, and `system.transform` also fires for the title
generator. [What a live host taught the wiring](docs/design.md#what-a-live-host-taught-the-wiring)
records the measurements.

---

## Configuration

All thresholds are configurable and every detector can be switched off. Files are merged lowest
to highest precedence:

1. `~/.config/opencode/agent-unstuck.jsonc` (global)
2. `<project>/.opencode/agent-unstuck.jsonc` (project)
3. plugin options, as `[["agent-unstuck", { ... }]]`
4. environment variables

Both files are JSONC: comments and trailing commas are accepted, so a threshold can say why it was
changed next to the number. Every name in it is kebab-case — keys (`trace-dir`, `session-passes`),
detector ids (`read-stagnation`), phase values (`verify-1`) — one spelling for all of them. A file
that holds only comments is an empty configuration, not an error.

The full default in one file, comments and all, is
[examples/agent-unstuck.jsonc](examples/agent-unstuck.jsonc).
```jsonc
{
  "enabled": true,
  "allow": ["bash:*git status*", "bash:npm run build", "read:*docs/*"],
  "trace": true,
  "trace-dir": "~/.local/state/opencode-agent-unstuck",
  "session-passes": 1,
  "abort-after-blocks": 6,
  "phase": "main",
  "detectors": {
    "identical-call": { "advise-at": 2, "block-at": 4 },
    "read-stagnation": { "advise-at": 12, "block-at": 40 },
    "repetition": { "advise-at": 4096, "abort-at": 0 },
    "restated": { "tuning": { "similarity": 0.9 } },
    "answer-loop": { "abort-at": 0 },
    "same-output": false
  }
}
```

| Variable | Effect |
|---|---|
| `AGENT_UNSTUCK_PHASE` | `main`, `verify-1` — `verify` relaxes stagnation detectors |
| `AGENT_UNSTUCK_DISABLE` | `1` turns the guard off for this process |
| `AGENT_UNSTUCK_ALLOW` | comma-separated `tool:glob` entries, appended to `allow` |
| `AGENT_UNSTUCK_SESSION_PASSES` | free passes per session, each downgrading one block to a warning |
| `AGENT_UNSTUCK_ABORT_AFTER_BLOCKS` | consecutive blocks before the session is aborted (`0` disables) |
| `AGENT_UNSTUCK_TRACE` / `AGENT_UNSTUCK_TRACE_DIR` | enable/disable the trigger log, or move it |

Every variable carries `AGENT_UNSTUCK_`. `AGENT_UNSTUCK_PHASE` describes the task the agent is in
rather than a setting, and its value is one of a closed vocabulary — `main`, or `verify` with an
optional kebab suffix (`verify-1`) — matched exactly. A value the guard does not know, including
another harness's `mutate`, `autorepair` or `phase2`, resolves to `main`: an environment variable can
make the guard as strict as its defaults, never laxer. `fix` is not in the vocabulary: nothing ever
read it, so `fix` and `fix-2` resolve to `main` like any other unknown name.

`allow` patterns are anchored globs over the command for shell tools and over the path for file
tools. Start a pattern with `*` to match anywhere in the subject:

| Entry | Matches |
|---|---|
| `bash:git status*` | a command that *starts* with `git status` |
| `bash:*git status*` | `git status` anywhere, including after `cd repo &&` |
| `read:*docs/*` | any absolute path containing `docs/` |
| `*:npm test` | the exact command, under any tool name |

A configured threshold is not the only escape hatch: a blocked agent is told, in the error message
itself, how to allowlist the action and which alternative to try.

---

## Observability

Every verdict is logged to one JSONL file per session, and can be read back:

```bash
npx agent-unstuck                      # sessions, with block, advisory and abort counts
npx agent-unstuck report ses_db9839d85 # why, with evidence, for one session
npx agent-unstuck --json               # same data, machine-readable
```

A block is never a bare judgement. The agent receives the measured quantity, the configured limit,
the evidence that produced it, and what to do instead:

```
agent-unstuck stopped this call: identical `bash` call repeated 3× with no workspace change

Evidence (identical-call 3 of 3):
  - 2 prior occurrence(s) of this exact input in the last 2 actions
  - 2 of them were immediately consecutive
  - workspace generation has not advanced (epoch 0)
  - action identity: bash cf753dd8
  - every prior occurrence returned byte-identical output (hash a0ba9c6773d0)

Do this instead:
  1. Do not run this again: the result cannot change while the inputs are unchanged.
  2. Read the last error or output and change the code or its inputs, not the command.
  3. If you need different information, change the arguments so the output can actually differ.
  4. If the repeat is genuinely required (flaky network, timing poll), allowlist it with
     `allow: ["bash:<prefix>*"]` in `.opencode/agent-unstuck.jsonc`.

To allow this action: add a `tool:glob` entry to `allow` in .opencode/agent-unstuck.jsonc. One free pass
per session: AGENT_UNSTUCK_SESSION_PASSES=1. Disable the guard: AGENT_UNSTUCK_DISABLE=1.
```

---

## What it deliberately does not do

No context compaction or rewriting, no injected workflow, no model switching or silent retries, no
claims about changes it did not make, no read-only blind spot, and no state that outlives a process.
Each is a constraint with a reason rather than a missing feature: the list and the reasoning are
[here](docs/design.md#anti-patterns-explicitly-avoided). The practical consequences — including the
one piece of state that does survive a turn — are in [Limits](#limits).

## Deviations from the reference design

Decisions worth flagging, with the reason:

| Topic | Reference design | Here | Why |
|---|---|---|---|
| `identical-call` counting | strictly consecutive runs | occurrences in the last 12 actions | inserting a no-op write between identical calls is itself the evasion |
| `same-output` counting | 5 consecutive identical outputs | 5 identical outputs in a window, from ≥2 distinct commands | real loops interleave probe creation with probe execution |
| `same-output` identity | output text | text + exit code + truncation flag, captured from `metadata.output` | a failure that printed the same words is not the pass it is compared against, and the rendered form of a cut capture carries a per-call path |
| `read-stagnation` | warn at 8 / 20 | warn at 8 / 20, stop at 24 / 56 | reading 8 files before the first edit is normal orientation; blocking there would be a false positive |
| `failure-streak` scope | all commands | `setup` exempt | a flaky registry retry is not thrash; output and timeout detectors still apply |
| `zero-reasoning` | 3 steps | 3 steps, only after the provider has reported reasoning once | models with thinking disabled report `0` forever; judging that would fire on every step |
| `action-cycle` | all periods | periods 2–8 | bounds cost per action; longer cycles are also caught by `identical-call` |
| mid-stream repetition | `steer` by default, `cancel` optional | advisory, escalating to `abort` at 4096 characters | OpenCode exposes no stream cut, so abort is the only mechanism that reaches a bleeding step; advisory alone would be a promise the plugin cannot keep |
| repeated-block fuse | — (no equivalent) | `abort-after-blocks: 6` | a block is a tool error, and a blocked agent answers it by calling again; without a fuse the guard pays one model turn per refusal |
| restated reasoning | `maxThinkingSteps: 3`, any call | 3 steps, `verify*` exempt | acceptance work legitimately reasons about the same deliverable repeatedly |
| repeated answers | — (no equivalent) | warn at 2 identical answers, abort at 5, gated on "no action" and an unchanged epoch | this failure has no call to refuse and no bleed inside a part, so a threshold is the only thing that can end it; the two gates are what keep it off ordinary conversation |
| phrase-pool thresholds | 2048 / 0.6 / 4 | same numbers, internal constants in `content.ts` | the calibration was done on real bleeds; a guess here could only silence the rule or make it fire on ordinary prose |

## Limits

- The guard judges *actions*, not intent. An agent that genuinely needs to poll a slow service is
  blocked at the third poll unless the command is allowlisted — that is what `allow` is for.
- `<16K` output-token truncation and zero-reasoning detection depend on provider-reported numbers;
  when a provider does not report them, the detectors stay silent by design.
- A blocked call stays blocked while its inputs stay identical. That is intentional — the agent
  must change course, be allowlisted, or ask — but it means a guard with no allowlist and no
  patience for polling reads as an obstacle rather than a guard.
- `repetition` aborts by default, and an abort costs the current turn. The bar is a verbatim run of
  4096 characters, which no legitimate sample in the calibration corpus reached, but it is a real
  trade: a document that genuinely repeats a 4KB block (a fixture, a repeated table) will be cut.
  Set `repetition.abort-at: 0` to keep the detector observational.
- `answer-loop` aborts too, at five identical answers. A session that legitimately says the same
  thing five times without touching the workspace — a test harness being asked for the same status
  over and over — pays for it. `abort-at: 0` makes the rule advisory-only, and `min-chars` (160) keeps
  terse acknowledgements out of the count entirely.
- Mid-stream detection is only as timely as the host's part updates. If a provider publishes a
  part's text once at the end of the step rather than while streaming, `repetition` still fires — it
  just fires late, when the advisory has nowhere to go.
- Per-session state is memory-resident and bounded (32 sessions × 400 actions, 16 content parts).
  Nothing survives a restart, on purpose. One consequence: `answer-loop`'s cross-turn memory spans
  turns of one process, not separate `opencode run` invocations — a sub-agent loop happens inside a
  running server, which is the case it was built for.
- A queued note is also visible to the title-generator request, which is a small model with its own
  system prompt. It costs a few tokens and never consumes the note.

## Documentation

| Document | What it covers |
|---|---|
| [docs/index.md](docs/index.md) | The documentation directory, and where to start in it. |
| [docs/design.md](docs/design.md) | The reasoning: how repetition is classified, why a decision is made before it is accounted for, the calibration behind the content thresholds, and what is deliberately not implemented. |
| [CHANGELOG.md](CHANGELOG.md) | Every change an operator can observe, under the version that introduced it. |
| [AGENTS.md](AGENTS.md) | The invariants a change must keep, and the checklist for adding a detector. |
| [examples/agent-unstuck.jsonc](examples/agent-unstuck.jsonc) | The complete default configuration, commented. |
| [examples/opencode.jsonc](examples/opencode.jsonc) | The three ways to reference the plugin from an OpenCode config. |

## Development

```bash
npm install
npm run check      # typecheck + 135 tests
npm test
```

Layout: `src/index.ts` wires hooks; `src/detect.ts` defines the action-detector contract;
`src/detectors/` holds one file per granularity; `src/step.ts` holds the step-level rules;
`src/content.ts` holds the content primitives and their accumulators; `src/normalize.ts` and
`src/state.ts` are the shared substrate. `docs/design.md` maps every design principle to the code
that implements it.

The rules must stay reusable outside the plugin: `test/purity.test.ts` drives every detector against
a deeply frozen context (a write throws) and walks the runtime import graph, so a `node:` or SDK
import added one hop away fails the suite instead of breaking a consumer that does not exist yet.

## Versioning

This project follows [Semantic Versioning 2.0.0](https://semver.org/spec/v2.0.0.html). The version is
declared in `package.json`, every released version is tagged `v<version>` in git, and
[CHANGELOG.md](CHANGELOG.md) records each change under the version that introduced it, in
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) form.

The public API here is not a function signature. It is what an operator depends on: the plugin entry
point and the hooks it attaches, the configuration keys and their defaults, the detector ids, and the
severity a given repeat produces.

| Part | Bump it when |
|---|---|
| MAJOR | a config key, detector id or documented default is removed or renamed, or a repeat that was only advised now blocks (or one that blocked now aborts) — anything an operator has to respond to |
| MINOR | a detector, tuning knob, environment variable or CLI flag is added, or a default threshold is retuned within the same severity mapping |
| PATCH | a fix that makes documented behaviour true, a message or trace-field change, a performance fix, or a documentation fix with no behavioural effect |

While the major version is `0`, the minor number carries what MAJOR carries after 1.0: a `0.x` release
may change configuration, and `0.x.y` stays backward compatible. The changelog entry says which it is,
so a reader does not have to infer it from the diff.

The bump is part of the change, not a step after it. The commit that alters behaviour carries the new
`package.json` version and its `CHANGELOG.md` entry together. Work that is merged but not released sits
under `[Unreleased]`; releasing moves it under a dated version heading and tags that commit.

## Credits

The content-level rules — exact trailing periodicity with its period cap, the phrase-pool measure
and its concentration guard, and cross-step n-gram containment — are adapted from
[dsh-loop-guard](https://github.com/MrWeiCodes/dsh-loop-guard) by MrWeiCodes (MIT). The failure
shapes and the thresholds come from that project's measurements on real reproductions; the
adaptation to OpenCode's part stream and the abort escalation are this project's. The ported code and
the upstream notice, reproduced in full, are listed in
[THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).

## License

MIT
