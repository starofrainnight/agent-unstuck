# Design notes

This document maps the guard's design principles to code, so a future change can be checked against
intent rather than against the current shape of the implementation. Everything claimed here is
implemented; what is not implemented is listed at the end.

## The four shapes of zero-information repetition

Repetition is not one phenomenon, and a guard with one granularity always has an escape hatch.

| Shape | Example | Detector |
|---|---|---|
| Same action, same thing | `python run.py` × 3, no edits | `identical-call` |
| Same action, same output after edits | command repeats, output byte-identical | `identical-call` (output evidence) |
| Different action, same thing | `check1.py`, `check2.py`, `check3.py`, one error | `same-output` |
| Sequence in place | `edit → build` × 6, same failure | `action-cycle` |
| No deliverable | 20 reads, nothing written | `read-stagnation` |
| No reasoning | steps with zero reasoning tokens | `zero-reasoning` |
| Budget burned | `reason: length`, 40K output tokens | `truncation` |

Each row is a different predicate over the same action log, which is why they share one contract
rather than one big detector with branches.

## The four-stage method

Every detector is the same pipeline:

```
collect  ->  normalize  ->  anchor  ->  threshold
```

**Collect** — `src/index.ts` records an `ActionRecord` per tool call. Two hooks, split by role:

- `tool.execute.before` — decides. All detectors that can block run here, on data that is final.
- `tool.execute.after` — accounts. Outcome, output hash, exit code, and the progress anchor.
- `message.part.updated` (step-finish) — judges the step, where no tool is in flight.

Blocking is a thrown error from the `before` hook; OpenCode surfaces it to the model as a tool
error. Advisory text is appended to the tool result in `after`, which is the only channel that
reaches the model at the moment the mistake is visible.

**Normalize** — `src/normalize.ts`. Command identity collapses copy-paste counters, hashes heredoc
bodies, drops temp paths. Output identity strips line numbers, gutters, timings and addresses.
Model prose (`description`) never contributes to identity.

**Anchor** — `src/state.ts` and `src/record.ts`. The workspace generation (`epoch`) is the single
progress anchor; it advances only on verified content change, so "same epoch" means "same bytes
under test". Every counter either filters on the epoch or resets with it.

**Threshold** — `src/config.ts`. Two limits per detector: `adviseAt` warns, `blockAt` stops.
`blockAt: 0` means advisory only. All limits are configurable, and `enabled: false` switches a
detector off cleanly rather than faking it with an unreachable number.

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
8. **Two thresholds, all configurable.** `verdict()` in `src/detect.ts`.
9. **Phase awareness.** `exemptInVerify` on `read-stagnation`; `AGENT_PHASE` parsed in `config.ts`.
10. **Intent before counting.** `src/intent.ts`. `setup` is exempt from repetition counting;
    writing a diagnostic script is classified as investigation, not as progress.
11. **State resets.** `SessionState.beginTurn` on `chat.message`; nothing persists across sessions.
12. **Observable.** `src/trace.ts` plus `bin/unstuck.mjs`; every verdict carries the measured
    quantity, the limit, and the evidence.

## Gaps closed relative to the reference implementation

| Gap | Implementation | Verified by |
|---|---|---|
| Zero-reasoning detection missing | `src/step.ts`, guarded on "provider has reported reasoning at least once" | `test/step.test.ts` |
| Fail-open without recovery or record | `fail()` logs, counts, and self-fuses; trace records every internal error | `test/scenario.test.ts` |
| Read-only exploration uncapped | `read-stagnation` counts `read`/`grep`/`glob` as investigation | `test/detectors.test.ts` |
| No allowlist / one-shot pass | `allow` globs, `sessionPasses`, `UNSTUCK_ALLOW` | `test/config.test.ts` |
| State only in memory | per-session JSONL trigger log + `unstuck report` | `test/scenario.test.ts` |
| Detectors not individually switchable | `detectors.<id>.enabled` | `test/config.test.ts` |
| No summary of what happened | `session.idle` summary record and CLI listing | `test/scenario.test.ts` |

## Anti-patterns, explicitly avoided

- **Compacting or rewriting context on every block.** Not implemented, and not planned: the guard
  only ever adds text.
- **Injecting a preferred workflow** (forced TDD, forced skills). The only step-level text is one
  sentence of stagnation evidence, consumed after a single request.
- **Claiming actions it did not take.** No rollback language anywhere; the guard has no write path
  into the workspace.
- **"No allowlist" as a selling point.** An unconfigurable guard is a deadlock waiting for its
  first false positive.
- **Documentation ahead of implementation.** The detectors listed in README are the detectors in
  `src/detectors/`; the deferred ones are named below.
- **Read-only tools excluded from stagnation.** `read` counts.
- **Silent retries or model switching.** Neither exists.

## Threshold convention

`observed` includes the call being decided. So:

- `adviseAt: 2, blockAt: 3` — the second identical call runs with a warning, the third is refused.
- `blockAt: 4` on `failure-streak` — four failures in a row means the fifth attempt is refused.

This convention is the reason the numbers look one higher than "the third repeat".

## Not implemented

Named so the documentation cannot drift from the code:

- **Semantic grouping of probe scripts** (grouping by described intent rather than signature).
  Without an embedding model this needs fragile keyword heuristics; signature-based cycles and
  output hashing cover the same failures with less false-positive risk.
- **Sub-agent prompt novelty scoring** (<30% new words). Repeated identical dispatch is caught by
  `identical-call` (the prompt is part of the task identity), but near-identical prompts are not
  distinguished.
- **Group-level file-exploration caps** (a 2× global cap per target set). `read-stagnation` caps the
  session-level streak; per-group caps would need a stable grouping key that has not proven
  necessary in practice.
