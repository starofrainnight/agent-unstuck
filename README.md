# agent-unstuck

**Stops agents that are busy going nowhere.**

A loop guard for [OpenCode](https://opencode.ai). It watches the tool-call stream and intervenes
when an agent keeps acting without learning anything new: the same command again, a new probe
script with the same output, the twentieth read with nothing written, the `edit → build → edit`
cycle that ends in the same failure every round.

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

Requires OpenCode 1.x (the `@opencode-ai/plugin` hook API). No runtime dependencies.

**From a local checkout** — point the plugin array at the entry file:

```jsonc
// ~/.config/opencode/opencode.jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugin": ["/absolute/path/to/agent-unstuck/src/index.ts"]
}
```

**From GitHub** — install it next to your config, then reference it by name:

```bash
cd ~/.config/opencode && npm install github:starofrainnight/agent-unstuck
```

```jsonc
{ "plugin": ["agent-unstuck"] }
```

**Per project** — put the same entry in `./opencode.jsonc`, so only that repository is guarded.

Restart OpenCode. The guard is on by default; you will see `[unstuck]` in a tool result the first
time it has something to say.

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

Counts include the call being decided, so "warn at 2, stop at 3" means: the second run is allowed
with a warning, the third is refused. `repetition` counts *characters of repetition*, not actions —
it is judged on a different clock, and its third level is an abort rather than a block.

Sub-agents are separate sessions and are guarded independently, which matters for the case above:
the run that repeated 381 times was a `Sisyphus-Junior` child session, not the top-level one.

---

## When the loop is inside a step

Everything above compares *actions*: two calls, two outputs, two tests. There is a failure class with
nothing to compare, because the repetition happens inside one model step and the step may never end.
A model that bleeds its reasoning emits no tool call at all, so no tool-level rule can see it, and no
step boundary arrives to judge afterwards.

Two rules close that hole, ported from [dsh-loop-guard](https://github.com/MrWeiCodes/dsh-loop-guard)
(MIT), which calibrated them against real reproductions:

- **`repetition`** watches a text or reasoning part as it streams and measures how many characters at
  its tail are repetition. Two ways to qualify: an exact cycle of at most 512 characters, or a
  reshuffled phrase pool (≥2048 repeated characters, ≥60% coverage, ≥4 sightings per distinct line).
- **`restated`** compares the vocabulary of consecutive steps. A model that re-derives the same
  stalled conclusion in different words emits reasoning every step and looks productive to every
  counter; containment of the previous step's distinct 4-grams in this step's makes it visible.

Three measurements decided their shape, and they are why the rules are not "repetition ratio above
some threshold":

| Sample | Coverage ratio | Exact periodicity |
|---|---|---|
| 40-row markdown table | 0.72 | none |
| log listing | 0.76 | none |
| generated CSS rows | 0.82 | none |
| JSON dump | 0.84 | none |
| real bleed | 0.92–0.99 | 12–409 characters |

A rule that separates those populations by 0.06 would cut legitimate output. Verbatim periodicity is
zero for every legitimate sample. The period cap is 512 rather than 64 because measured bleeds
reached a 409-character period, and a cap below the real period fails *silently*: the rule returns
nothing, the guard stays quiet, and the turn runs until somebody aborts it by hand.

### Why this one ends in an abort

A tool block cannot answer a step that is already streaming — there is no call to refuse. An advisory
cannot either: it is delivered on the next request, and a bleeding step never makes one. The only
lever that reaches this failure is `session.abort`, which is why `repetition` escalates to one at
4096 repeated characters. The same lever stops an agent that answers a block by calling again: after
6 consecutive blocks of the same action (`abortAfterBlocks`), the session is aborted instead of
refused once more. Every abort is logged with its evidence, because an unexplained abort is
indistinguishable from a crash.

---

## How it decides

**Normalize before counting.** `check_forward12.c` and `check_forward13.c` are the same action;
so are `probe_1.py` and `probe_2.py`. Copy-paste counters in file names collapse, heredoc bodies
become a content hash, and compiler line numbers, timings and `/tmp` paths are stripped from
output before hashing. Without this layer, one rename resets every counter.

**Model prose is not identity.** Shell calls hash on the command only. `description` is generated
text; including it would let an agent defeat detection by re-describing the same command.

**Progress must be real.** Workspace generation (`epoch`) advances only when content verifiably
changes. Rewriting a file with identical bytes is not progress, a failed write is not progress, and
a `sed -i` that matches nothing is not progress. Editing through the shell is caught by the
`file.edited` event, which is filesystem truth rather than a guess.

**Before decides, after accounts.** Every blocking decision is made from already-final data. A
call is recorded only after it ran, so a failure cannot be mistaken for progress.

**Fail open, with a fuse.** If a detector throws, the call proceeds and the error is logged. After
three internal errors the guard disables itself rather than risk blocking healthy work.

**Phase awareness.** With `AGENT_PHASE=verify_*`, read-heavy acceptance work stops counting
against stagnation. Verification *is* mostly reading; judging it with implementation thresholds
would misfire on every session.

**A step is content, not only calls.** A call can be refused; a stream cannot. So the step-level
rules return a verdict and are escalated by the response layer, and the content accumulators are fed
the part's published text rather than its deltas — a shape that keeps working whether a provider
publishes every token or only every few.

---

## Configuration

All thresholds are configurable and every detector can be switched off. Files are merged lowest
to highest precedence:

1. `~/.config/opencode/unstuck.json` (global)
2. `<project>/.opencode/unstuck.json` (project)
3. plugin options, as `[["agent-unstuck", { ... }]]`
4. environment variables

```jsonc
{
  "enabled": true,
  "allow": ["bash:*git status*", "bash:npm run build", "read:*docs/*"],
  "trace": true,
  "traceDir": "~/.local/state/opencode-unstuck",
  "sessionPasses": 1,
  "abortAfterBlocks": 6,
  "phase": "main",
  "detectors": {
    "identical-call": { "adviseAt": 2, "blockAt": 4 },
    "read-stagnation": { "adviseAt": 12, "blockAt": 40 },
    "repetition": { "adviseAt": 4096, "abortAt": 0 },
    "restated": { "tuning": { "similarity": 0.9 } },
    "same-output": false
  }
}
```

| Variable | Effect |
|---|---|
| `AGENT_PHASE` | `main`, `verify_1`, `fix_2` — `verify*` relaxes stagnation detectors |
| `UNSTUCK_DISABLE` | `1` turns the guard off for this process |
| `UNSTUCK_ALLOW` | comma-separated `tool:glob` entries, appended to `allow` |
| `UNSTUCK_SESSION_PASSES` | free passes per session, each downgrading one block to a warning |
| `UNSTUCK_ABORT_AFTER_BLOCKS` | consecutive blocks before the session is aborted (`0` disables) |
| `UNSTUCK_TRACE` / `UNSTUCK_TRACE_DIR` | enable/disable the trigger log, or move it |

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
npx unstuck                      # sessions, with block, advisory and abort counts
npx unstuck report ses_db9839d85 # why, with evidence, for one session
npx unstuck --json               # same data, machine-readable
```

A block is never a bare judgement. The agent receives the measured quantity, the configured limit,
the evidence that produced it, and what to do instead:

```
unstuck stopped this call: identical `bash` call repeated 3× with no workspace change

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
     `allow: ["bash:<prefix>*"]` in `.opencode/unstuck.json`.

To allow this action: add a `tool:glob` entry to `allow` in .opencode/unstuck.json. One free pass
per session: UNSTUCK_SESSION_PASSES=1. Disable the guard: UNSTUCK_DISABLE=1.
```

---

## What it deliberately does not do

These are design constraints, not missing features:

- **No context compaction or rewriting.** Destroying context to break a loop costs more than the
  loop, and hides what happened.
- **No prompt injection with a preferred workflow.** The guard has no opinion about TDD, skills or
  methodology. Its only message is "this action cannot teach you anything".
- **No model switching, no silent retries.** Re-feeding a degenerate model is worse than the loop.
- **No claims about things it did not do.** It never says a file was restored, because it never
  restores one.
- **No read-only blind spot.** `read` counts toward stagnation. A guard that only watches shell
  commands leaves the most-used tool as an escape hatch.
- **No hidden state.** State is per session, cleared on a new user turn, and never persisted across
  sessions, so a stale counter cannot accuse a fresh task.

## Deviations from the reference design

Decisions worth flagging, with the reason:

| Topic | Reference design | Here | Why |
|---|---|---|---|
| `identical-call` counting | strictly consecutive runs | occurrences in the last 12 actions | inserting a no-op write between identical calls is itself the evasion |
| `same-output` counting | 5 consecutive identical outputs | 5 identical outputs in a window, from ≥2 distinct commands | real loops interleave probe creation with probe execution |
| `read-stagnation` | warn at 8 / 20 | warn at 8 / 20, stop at 24 / 56 | reading 8 files before the first edit is normal orientation; blocking there would be a false positive |
| `failure-streak` scope | all commands | `setup` exempt | a flaky registry retry is not thrash; output and timeout detectors still apply |
| `zero-reasoning` | 3 steps | 3 steps, only after the provider has reported reasoning once | models with thinking disabled report `0` forever; judging that would fire on every step |
| `action-cycle` | all periods | periods 2–8 | bounds cost per action; longer cycles are also caught by `identical-call` |
| mid-stream repetition | `steer` by default, `cancel` optional | advisory, escalating to `abort` at 4096 characters | OpenCode exposes no stream cut, so abort is the only mechanism that reaches a bleeding step; advisory alone would be a promise the plugin cannot keep |
| repeated-block fuse | — (no equivalent) | `abortAfterBlocks: 6` | a block is a tool error, and a blocked agent answers it by calling again; without a fuse the guard pays one model turn per refusal |
| restated reasoning | `maxThinkingSteps: 3`, any call | 3 steps, `verify*` exempt | acceptance work legitimately reasons about the same deliverable repeatedly |
| phrase-pool thresholds | 2048 / 0.6 / 4 | same numbers, exposed as `tuning` | the calibration was done on real bleeds; guessing different numbers here would be worse than reusing theirs |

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
  Set `repetition.abortAt: 0` to keep the detector observational.
- Mid-stream detection is only as timely as the host's part updates. If a provider publishes a
  part's text once at the end of the step rather than while streaming, `repetition` still fires — it
  just fires late, when the advisory has nowhere to go.
- Per-session state is memory-resident and bounded (32 sessions × 400 actions, 16 content parts).
  Nothing survives a restart, on purpose.

## Development

```bash
npm install
npm run check      # typecheck + 88 tests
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

## Credits

The content-level rules — exact trailing periodicity with its period cap, the phrase-pool measure
and its concentration guard, and cross-step n-gram containment — are adapted from
[dsh-loop-guard](https://github.com/MrWeiCodes/dsh-loop-guard) by MrWeiCodes (MIT). The failure
shapes and the thresholds come from that project's measurements on real reproductions; the
adaptation to OpenCode's part stream and the abort escalation are this project's.

## License

MIT
