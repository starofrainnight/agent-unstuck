# Design notes

This document maps the guard's design principles to code, so a future change can be checked against
intent rather than against the current shape of the implementation. Everything claimed here is
implemented; what is not implemented is listed at the end.

README is the usage surface: install, defaults, configuration, limits. This file is the reasoning
behind those defaults, and where the two overlap this one is canonical — README links here instead of
restating a rationale it would later contradict.

## The shapes of zero-information repetition

The original design named four shapes: the same action, a different action with the same result, a
sequence in place, and no deliverable at all. Measurement added the rest, because a guard with one
granularity always has an escape hatch.

| Shape | Example | Detector |
|---|---|---|
| Same action, same thing | `python run.py` × 3, no edits | `identical-call` |
| Same action, same output after edits | command repeats, output byte-identical | `identical-call` (output evidence) |
| Different action, same thing | `check1.py`, `check2.py`, `check3.py`, one error | `same-output` |
| Sequence in place | `edit → build` × 6, same failure | `action-cycle` |
| Same test, unchanged code | `npm test` × 3 with no edit in between | `repeat-test` |
| Same command, same timeout | a hanging build retried until the clock runs out | `timeout-loop` |
| Different commands, same failure | three fixes, three failures, no new information | `failure-streak` |
| No deliverable | 20 reads, nothing written | `read-stagnation` |
| No reasoning | steps with zero reasoning tokens | `zero-reasoning` |
| Budget burned | `reason: length`, 40K output tokens | `truncation` |
| Same content, inside one step | 4000 characters of one sentence, repeating | `repetition` |
| Same conclusion, reworded | three steps that re-derive the same finding | `restated` |
| Same answer, no action | a child session re-answering after each re-prompt | `answer-loop` |

The last three are not predicates over the action log — there is no action to predicate over. A
step that repeats itself may not call a tool at all, and may never end. They are judged from the
part stream instead, which is why they live in `src/step.ts` and `src/content.ts` on a second
contract (see "Two clocks, two contracts").

Each action row is a different predicate over the same log, which is why they share one contract
rather than one big detector with branches.

## The four-stage method

Every detector is the same pipeline:

```
collect  ->  normalize  ->  anchor  ->  threshold
```

**Collect** — `src/index.ts` records an `ActionRecord` per tool call. Two hooks and two part events,
split by role:

- `tool.execute.before` — decides. All detectors that can block run here, on data that is final.
- `tool.execute.after` — accounts. Outcome, output hash, exit code, and the progress anchor.
- `message.part.delta` — the streaming channel in opencode 1.19.6: one event per chunk. The content
  rules read it as the stream (`repetition`) instead of waiting for a part to settle.
- `message.part.updated` — a snapshot at a part's start and end, and the `step-finish` part that
  settles a step (`zero-reasoning`, `truncation`, `restated`, `answer-loop`). Read to resync, and to
  reset a part that was rewritten from the start.

Why both part events are needed is in "What a live host taught the wiring".

Blocking is a thrown error from the `before` hook; OpenCode surfaces it to the model as a tool
error. Advisory text is appended to the tool result in `after`, which is the only channel that
reaches the model at the moment the mistake is visible.

**Normalize** — `src/normalize.ts`. Command identity collapses copy-paste counters, hashes heredoc
bodies, drops temp paths. Output identity strips line numbers, gutters, timings and addresses.
Model prose (`description`) never contributes to identity.

An answer's identity is not just its text. `hashAnswer` folds in the exit code and the truncation
flag, both of which arrive in metadata: a failure that printed the same words is not the pass it is
compared against, and a cut capture is a prefix of unknown length that must not equal the full
output. The text itself is read from the tool's `metadata.output` when the payload has the shell
shape, because the display channel renders an oversized capture as `...output truncated... Full
output saved to: <path>` and that path is unique per call — hashing the rendering made every
oversized answer look new. Silence is the one thing with no structured signal: the host collapses
`""` and `undefined` into one literal before any plugin runs, so that literal is mapped to an empty
answer, but only for the shell shape that produces it.

**Anchor** — `src/state.ts` and `src/record.ts`. The workspace generation (`epoch`) is the single
progress anchor; it advances only on verified content change, so "same epoch" means "same bytes
under test". Every counter either filters on the epoch or resets with it.

"Verified" has three sources, and they are not interchangeable. A `write` is hashed from its payload;
an `edit` is progress only when the replacement differs. A shell command writes inside itself, so the
paths it names are re-read from disk afterwards — redirects, `tee`, `cp`/`mv`, `sed -i`, `rm` — and
anything unreadable counts as changed. `file.edited` is accepted when the host emits it, which it does
for the `edit` tool and not for shell writes; treating it as the only witness is what let a session
that created files with `cat > f <<'EOF'` record "no file changed" through a run of real changes.

**Threshold** — `src/config.ts`. Three levels per detector: `advise-at` warns, `block-at` refuses the
call, `abort-at` stops the session. `0` at either of the last two means "never". All limits are
configurable, and `enabled: false` switches a detector off cleanly rather than faking it with an
unreachable number.

`abort` is a severity, not a separate mechanism, because the question is the same one — "can this
still produce information?" — and only the available lever differs: a call can be refused, a stream
cannot.

## Two clocks, two contracts

`Detector.evaluate(ctx)` takes a `pending` action: it is asked before execution, when the call has
not run. The content rules cannot use that contract — they are asked repeatedly while text is being
generated, and the answer goes to the response layer rather than to a `throw`.

Rather than widen `Detector` into an optional-field bag, the step layer has its own shape
(`StepRule` in `src/step.ts`) and its own entry points (`evaluateStep`, `evaluateContent`). The split
is the same one `dsh-loop-guard` makes between its per-call `LoopDetector` and its mid-stream
breakers: the two are judged on different inputs at different times, and pretending otherwise would
be a type that lies.

What the layers do share is the part that matters: `Detection` is the single output type, `verdict()`
is the single place thresholds are compared, and the response layer is the single place a severity
becomes text. Applying it stays in the wiring (`src/index.ts`), because only it knows which lever the
current event can pull: a throw from `before`, or `session.abort`.

### The third clock: the answer itself

Two clocks are not enough either, because a loop can be made of nothing but answers. A child session
is re-prompted, answers the same thing, is re-prompted again, answers it again — and never calls a
tool. On the action clock that is silence; on the part clock every message is clean. So the *answer*
is a subject in its own right: `answer-loop` compares the visible text of consecutive steps with the
same `containment` measure `restated` uses, on the other channel.

What makes it a rule rather than a complaint is the two gates it carries, and both exist to make the
verdict falsifiable in the same way `epoch` does for the action detectors:

- **Quiet steps.** `state.stepCalls` counts executed calls per step (incremented in
  `tool.execute.after`, consumed at `step-finish`). If either of the two answers followed an action,
  the later one reports on something new and the streak ends.
- **A stable epoch.** The workspace generation at the first answer of the streak is the anchor. A
  verified content change re-anchors it, so the same answer *after real work* is not repetition.

One asymmetry is deliberate and load-bearing: `beginTurn` clears the reasoning channel but keeps the
answer channel. A parent agent re-prompting a child opens a new turn every time, so a per-turn reset
would make `answer-loop` blind to its own target — while re-deriving a conclusion after a genuinely
new instruction is not repetition and must stay clearable.

### Why a step-level verdict ends in an abort

A tool block cannot answer a step that is already streaming: there is no call to refuse. An advisory
cannot either, because it travels on a request the bleeding step will never make. Only `session.abort`
reaches this failure, so `repetition` escalates to one at 4 096 repeated characters and `answer-loop`
at the fifth identical answer.

The same lever covers the case where a refusal makes the loop worse: an agent that answers a block by
calling again. After `abort-after-blocks` consecutive blocks of the same action (6 by default) the
session is aborted instead of refused once more — each refusal costs a model turn, and at that point
the guard is the loop.

An abort is written to the trace before the client is called: cause, measurement, evidence. An
unexplained abort is indistinguishable from a crash, and an abort is the one verdict nobody can
reconstruct from the conversation afterwards.

## What a live host taught the wiring

Three assumptions were wrong, and only a real session exposed them — the plugin loaded, the tool
detectors worked, and every content rule stayed silent:

1. **The snapshot is not the stream.** `message.part.updated` fires at a part's start and end;
   mid-stream text arrives as `message.part.delta`. Judging snapshots alone means judging a bleed
   after it has already ended.
2. **A user's prompt is a text part too.** It carries no role of its own; the role lives on
   `message.updated`. Without filtering, the prompt enters the answer channel and a repeated request
   reads as the model repeating itself.
3. **`system.transform` is called for more than the agent.** The title generator is a request
   against the same session, and consuming a note there loses it. Notes are therefore delivered on
   every request and cleared at the next `step-start`, and they are not cleared by `chat.message` —
   the loops these rules catch end the turn, so the next request is always the start of a new one.

`test/host-contract.test.ts` pins all three. The general lesson is in `AGENTS.md`: a hook signature
is not a contract; a logged session is.

## The config file, and the parser it borrows

The file is `agent-unstuck.jsonc`. Two constraints decide its shape:

1. **An operator edits it by hand**, so it accepts comments and trailing commas, as the rest of the
   OpenCode configuration does. A threshold that cannot say why it was changed gets changed back.
   Every name in it is kebab-case — keys, detector ids, phase values — so `adviseAt` is
   `advise-at` on disk. OpenCode's own config is not the model for that (its keys are snake_case,
   with a few camelCase stragglers); the model is one spelling inside one file, which is also a
   spelling the TypeScript fields cannot be mistaken for.
2. **Node parses no JSONC**, and a configuration format is not worth a scanner of our own.
   `jsonc-parser` parses it — the parser VS Code runs on its own settings, MIT, no dependencies of
   its own. A hand-written scanner was the earlier answer: 136 lines, three of them for the
   byte-order mark, escaped quotes and comment markers inside strings, each one a bug we would have
   kept fixing. Dependencies are taken wherever a library is better maintained than the code it
   replaces (`AGENTS.md`); this was the first case, and the cost is one `npm install`.
   The same reasoning replaced three hand-written "evict the oldest key" maps with `lru-cache` and
   the nine-line key-sorted serializer with `safe-stable-stringify` — general problems with
   maintained answers. The `allow` matcher stays hand-written on purpose; see `src/config.ts` for
   the measured reason `picomatch` does not match how `allow` entries are read.

`src/jsonc.ts` keeps the decisions that are the plugin's rather than the format's: trailing commas
allowed, a file of comments alone is `{}`, and a failure is reported as a line and a column. The
name lives in `src/paths.ts` because the advice a blocked agent receives quotes it, and the
detector layer may not import the loader.

The file has exactly one name. An earlier release also read `unstuck.json`, and that fallback was
dropped: two paths give two answers to "which file is it using?", and the fallback bought nothing
but a saved `mv` at upgrade time.

## The content layer, and why its numbers are what they are

`src/content.ts` holds the primitives; `src/step.ts` turns their measurements into verdicts.

| Primitive | What it answers | Why it is shaped that way |
|---|---|---|
| `trailingCycle` | is the tail a verbatim repetition of one period? | exactness separates a bleed (0.92–0.99 coverage) from a markdown table (0.72) or a JSON dump (0.84) without relying on a 0.06 margin |
| `periodicTailSpan` | how much actually repeated? | the decision rule stops at `minSpan` and would report 512 for a 20 000-character bleed |
| `PhrasePool` | is the text recombining a small vocabulary? | a reshuffled pool has no period at any cap; coverage alone cannot tell it from a code block quoted twice, hence `min-concentration` |
| `grams` / `containment` | does this step say anything the last step did not? | containment, not Jaccard: a stuck model appends to the previous material, and a union denominator would read that as progress |

Two implementation details are load-bearing and easy to "simplify" away:

- **The period cap is 512.** Measured bleeds reached a 409-character period. A cap below the real
  period returns zero, silently — the failure mode is "the guard never fires", not "the guard is
  wrong". `test/content.test.ts` pins both directions: a 600-character period is invisible at 512
  and found at 1024.
- **The trailing-run guard in front of the period loop.** Written as `new Set(template).size < 2`,
  the "one repeated character is a divider, not a cycle" check is O(period²) per scan; measured at
  17.6 s of CPU on a 183 760-character reasoning call, against 0.2 s for the equivalent
  trailing-run comparison.

## Principles, and where they live

1. **Judge information gain, not action count.** `identical-call` compares normalized input *and*
   checks whether the output can differ. `same-output` exists precisely because count-based logic
   misses the interesting case.
2. **Normalization before counting.** `normalize.ts`; tested in `test/normalize.test.ts` in both
   directions (noise collapses, real differences survive).
3. **Multiple granularities in parallel.** `src/detectors/`, one per row of the table above.
4. **Progress anchors interrupt every counter.** `SessionState.bumpEpoch`, `MutationTracker`.
5. **Decide before, account after.** `src/index.ts` hook split; `state.pending` is consumed by
   callID so a stale record cannot misattribute an outcome.
6. **Fail open, but bounded.** Every hook body is wrapped; detector errors are dropped for that
   action; after three internal errors the guard disables itself (`SELF_FUSE_AFTER`).
7. **The error message is the intervention.** `src/response.ts` renders evidence plus an ordered
   list of alternatives, and names the allowlist entry that would unblock the action.
8. **Three levels, all configurable.** `verdict()` in `src/detect.ts`; `abort` is reserved for the
   failures a refusal cannot reach, and is recorded like any other verdict (`state.noteAbort`).
9. **Phase awareness.** `exemptInVerify` on `read-stagnation`; `AGENT_UNSTUCK_PHASE` parsed in
   `config.ts` against a closed vocabulary — `main`, `verify`, `fix`, kebab suffix optional
   (`verify-1`). The variable describes the task rather than the guard, but it is a name this
   plugin exports, so it carries the prefix like every other one (`src/paths.ts`).
10. **Intent before counting.** `src/intent.ts`. `setup` is exempt from repetition counting;
    writing a diagnostic script is classified as investigation, not as progress.
11. **State resets.** `SessionState.beginTurn` on `chat.message`; nothing persists across sessions.
    The last answer is the single exception, anchored to the epoch — see "The third clock".
12. **Observable.** `src/trace.ts` plus `bin/agent-unstuck.mjs`. Every verdict is logged with the measured
    quantity, the limit and the evidence; a block or abort shows all three to the model as well.
13. **The model is judged on its own output.** `answer-loop` in `src/step.ts`, fed by the text
    channel of `ContentState`; a loop made only of answers has no call for any other layer to see.

## Gaps closed relative to the reference implementation

| Gap | Implementation | Verified by |
|---|---|---|
| Zero-reasoning detection missing | `src/step.ts`, guarded on "provider has reported reasoning at least once" | `test/step.test.ts` |
| Fail-open without recovery or record | `fail()` logs, counts, and self-fuses; trace records every internal error | `test/scenario.test.ts` |
| Read-only exploration uncapped | `read-stagnation` counts `read`/`grep`/`glob` as investigation | `test/detectors.test.ts` |
| No allowlist / one-shot pass | `allow` globs, `session-passes`, `AGENT_UNSTUCK_ALLOW` | `test/config.test.ts` |
| State only in memory, so no audit trail | per-session JSONL verdict log + `agent-unstuck report`; the state itself stays memory-resident on purpose | `test/scenario.test.ts` |
| Detectors not individually switchable | `detectors.<id>.enabled` | `test/config.test.ts` |
| No summary of what happened | `session.idle` summary record and CLI listing | `test/scenario.test.ts` |

## Anti-patterns, explicitly avoided

- **Compacting or rewriting context on every block.** Not implemented, and not planned: the guard
  only ever adds text.
- **Injecting a preferred workflow** (forced TDD, forced skills). The step-level text is one sentence
  of measured evidence; it is re-sent on each request of a step and cleared at the next `step-start`.
  That is delivery, not a workflow.
- **Claiming actions it did not take.** No rollback language anywhere; the guard has no write path
  into the workspace.
- **"No allowlist" as a selling point.** An unconfigurable guard is a deadlock waiting for its
  first false positive.
- **Documentation ahead of implementation.** The detectors listed in README are the detectors in
  `src/detectors/`; the deferred ones are named below.
- **Read-only tools excluded from stagnation.** `read` counts.
- **Silent retries or model switching.** Neither exists.
- **An abort with no record.** `abortSession` writes the cause, the measurement and the evidence to
  the trace before it calls the client; an unexplained abort is indistinguishable from a crash.
- **A guard that keeps refusing a loop.** The block fuse ends the session instead, because one model
  turn per refusal is the loop with the guard paying for it.
- **Rules that only run inside the plugin.** `test/purity.test.ts` freezes the context and walks the
  import graph, so the rules stay replayable by a plain script.

## Threshold convention

`observed` includes the call being decided. So:

- `advise-at: 2, block-at: 3` — the second identical call runs with a warning, the third is refused.
- `block-at: 4` on `failure-streak` — four failures in a row means the fifth attempt is refused.

This convention is the reason the numbers look one higher than "the third repeat".

## Not implemented

Named so the documentation cannot drift from the code:

- **Semantic grouping of probe scripts** (grouping by described intent rather than signature).
  Without an embedding model this needs fragile keyword heuristics; signature-based cycles and
  output hashing cover the same failures with less false-positive risk.
- **Sub-agent prompt novelty scoring** (<30% new words). Repeated identical dispatch is caught by
  `identical-call` (the prompt is part of the task identity), and a child that answers the same thing
  after each re-prompt is caught by `answer-loop`, but near-identical *prompts* are not distinguished.
- **Group-level file-exploration caps** (a 2× global cap per target set). `read-stagnation` caps the
  session-level streak; per-group caps would need a stable grouping key that has not proven
  necessary in practice.
- **Offline replay of a recorded session.** `dsh-loop-guard` ships an analyzer that pushes a session
  file through the same detector, which is how its thresholds were calibrated. Here the trace records
  verdicts, not the action stream, so replaying "what would the guard have done at `block-at: 4`?" is
  not yet possible. The work is bounded — record each `ActionRecord` under an opt-in trace level, then
  feed the log through `evaluate` — and it is the next thing to build, because every threshold above
  is otherwise tuned by argument rather than by measurement.
