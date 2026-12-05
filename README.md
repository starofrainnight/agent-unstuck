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

Counts include the call being decided, so "warn at 2, stop at 3" means: the second run is allowed
with a warning, the third is refused.

Sub-agents are separate sessions and are guarded independently, which matters for the case above:
the run that repeated 381 times was a `Sisyphus-Junior` child session, not the top-level one.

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
  "phase": "main",
  "detectors": {
    "identical-call": { "adviseAt": 2, "blockAt": 4 },
    "read-stagnation": { "adviseAt": 12, "blockAt": 40 },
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
npx unstuck                      # sessions, with block and advisory counts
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

## Limits

- The guard judges *actions*, not intent. An agent that genuinely needs to poll a slow service is
  blocked at the third poll unless the command is allowlisted — that is what `allow` is for.
- `<16K` output-token truncation and zero-reasoning detection depend on provider-reported numbers;
  when a provider does not report them, the detectors stay silent by design.
- A blocked call stays blocked while its inputs stay identical. That is intentional — the agent
  must change course, be allowlisted, or ask — but it means a guard with no allowlist and no
  patience for polling reads as an obstacle rather than a guard.
- Per-session state is memory-resident and bounded (32 sessions × 400 actions). Nothing survives a
  restart, on purpose.

## Development

```bash
npm install
npm run check      # typecheck + 55 tests
npm test
```

Layout: `src/index.ts` wires hooks; `src/detect.ts` defines the detector contract; `src/detectors/`
holds one file per granularity; `src/normalize.ts` and `src/state.ts` are the shared substrate.
`docs/design.md` maps every design principle to the code that implements it.

## License

MIT
