# 0.4.2 — an answer's identity is not its rendering

- **Version**: 0.4.2 (`5a956b9`, tag `v0.4.2`)
- **Date**: 2026-12-06
- **Scope**: the judgement inside the `same-output` detector. No configuration key, environment
  variable, CLI or trace field changes.
- **What to do**: restart OpenCode. No configuration change is needed.

## In one sentence

`same-output` used to compare the line the host rendered, not the answer the tool returned. An answer
is now identified by its **payload, exit code and truncation flag** — which closes a long-standing
miss and retires one class of false positive on the way.

## Background: how the gap appeared

0.3.2 fixed **false blocks**. `edit` always returns `Edit applied successfully.`, the plugin hashed
that acknowledgement as an answer, and six edits to six different files became "the same answer
repeated" — a documentation-sync session was blocked 41 times and then aborted. Since 0.3.2,
`same-output` no longer treats a write's acknowledgement as an answer.

This release fixes the opposite failure — a **miss**. When an output is long enough for the host to
truncate, the detector stopped working at all.

## The three changes

### 1. The answer is read from the payload, not from the rendering

The host hands a tool result over in two channels:

| Channel | Content |
|---|---|
| `output.output` | the **rendering**: the string the model reads |
| `metadata.output` | the **payload**: the captured bytes the command actually wrote (about 30 000 characters in a live session) |

Past the capture limit, the rendering holds nothing but a truncation note and a path:

```
...output truncated...

Full output saved to: /home/sorn/.local/share/opencode/tool-output/tool_24b6b863d001QGfUvvZqiVt2sS
```

That path carries an id unique to the call. Two byte-identical oversized outputs therefore hash
differently, and a command with a long output could never be seen being re-run. The gap predates
0.4.1; the louder `(no output)` bug hid it.

Now, when a result is shell-shaped (`metadata.exit` is a number), the answer is `metadata.output`. The
shape check is what keeps a same-named field from another tool from being mistaken for it.

### 2. Identity is no longer just text

`hashAnswer()` folds two structured facts into the normalized text:

- **Exit code** — the same lines once passing and once failing are not the same answer. After this
  change, two runs with identical text and different exit codes stop counting against each other.
- **Truncation flag** — a cut capture is a prefix, and a prefix cannot be equal to the whole output
  it came from.

Both come from `metadata`. Neither is guessed from the string.

### 3. "Silence" is recognised only for the tool that produces it

The host has no structured field for an empty output: before any plugin runs, it folds `""` and
`undefined` into the literal `(no output)` and drops the length with them. Even a command that
genuinely prints `(no output)` cannot be told apart from one that printed nothing. That is the host's
design, and a plugin cannot get around it.

What this release can do is narrow where the text check applies. The placeholder mapping now holds
only for shell-shaped results, so a different tool that returns `(no output)` as its own content keeps
its identity.

## What the team needs to know

**The one observable behaviour change**: a command whose output exceeds the capture limit and repeats
its content now advises at 3 and blocks at 5, within a 12-call window. Before this release, the case
was silent.

In other words, a task that was already re-running one long, unchanging command will now be advised
by `same-output`. That is the protection that should have been there, not a new restriction. If it
genuinely needs to pass, disable `same-output` or raise its thresholds in the project's
`.opencode/agent-unstuck.jsonc`, the same way as for any other detector.

## Verification

- **Unit and scenario tests**: 154 green (148 before the change), typecheck clean. Six are new, and
  the end-to-end one has a negative control — it fails when the fix is reverted.
- **Live session** (real OpenCode, this plugin installed by symlink):

| Scenario | Result |
|---|---|
| Four byte-identical 200 000-character outputs, written four different ways | `same-output 3 / 3` advisories — zero decisions before the change |
| The same text, one run ending in `exit 1` | zero decisions (a different exit code is a different answer) |
| An ordinary four-round loop printing the same output | still `same-output 3 / 3`, unchanged |

## Known boundaries, kept on purpose

1. **Silence is still judged from text**, only within the shell shape. The host offers no structured
   signal, so this is the only workable option.
2. **An oversized answer's identity is its first ~30 000 characters.** Two different outputs that
   share those characters are counted as the same answer — which is what the model saw at the time,
   so the direction is acceptable, and the case is very rare in practice.
3. **The advisory may not be the most relevant one.** A call delivers one decision: the higher
   severity first (abort > block > advisory), and on a tie the higher `observed / threshold`. So
   `truncation` (threshold 1) or `failure-streak` can outrank `same-output`. Read the `detector` field
   in the trace, not only the first line of text.

## What changed

| File | Change |
|---|---|
| `src/outcome.ts` | adds `truncated`; the answer prefers `metadata.output` (shell-shaped results only); the placeholder mapping is limited to the shell shape |
| `src/normalize.ts` | adds `hashAnswer()`: text, exit code and truncation flag |
| `src/index.ts` | identity goes through `hashAnswer()` |
| `test/outcome.test.ts` | payload precedence, the truncation flag, placeholders kept for non-shell tools |
| `test/normalize.test.ts` | exit code and truncation flag enter identity; an empty answer has none |
| `test/scenario.test.ts` | oversized identical output end to end; the silence scenarios now carry the host's real `metadata` |
| `docs/design.md` | the Normalize section states the three layers behind "identity is not text" |
| `README.md` | the comparison table gains a `same-output` identity row |
| `CHANGELOG.md` | `## [0.4.2]`, two `### Fixed` entries |

## Related commits

- `5a956b9` — fix: an answer's identity is not its rendering (this release)
- `be6c32f` — fix: silence is not an answer (0.4.1, the placeholder stops being an answer)
- `1c4f2df` — 0.3.2, a write's acknowledgement stops being an answer (the direct fix for the live
  false blocks)
