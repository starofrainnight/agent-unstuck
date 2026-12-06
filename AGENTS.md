# Repository rules

These apply to every change in this repository.

## Language

All code, comments, documentation, commit messages, and test names must be written in **English**.
This is not negotiable and applies to this file as well.

## What this project is

A loop guard for OpenCode. It judges whether an agent action can produce new information and
intervenes before budget is wasted. Correctness bar: it must never block a healthy agent that is
making real progress, and it must never let a repeat through because of a cosmetic change
(different description, renamed file, reworded prompt).

## Invariants

1. **Fail open.** Any internal error passes the call through and is logged. Nothing in this plugin
   may throw except a deliberate block.
2. **Decide before, account after.** Blocking decisions may only use already-final data. Records are
   written after execution.
3. **Progress means new bytes.** Only a verified content change advances the workspace generation.
4. **Rules are pure.** Both the action detectors and the step rules read state and return a
   `Detection`; they never mutate state, never throw, never render text. Accounting (streaks,
   accumulators) happens in the wiring, not in a rule.
5. **One response layer.** Advisory, block and abort are decided in `src/detect.ts` (`verdict`) and
   rendered in `src/response.ts`. Do not throw from a rule.
6. **Every abort is recorded.** `abortSession` writes cause, measurement and evidence to the trace
   before it calls the client. An abort without a record is indistinguishable from a crash.
7. **The rules stay replayable.** The detector runtime graph imports no `node:*` module and no
   `@opencode-ai` package. `test/purity.test.ts` enforces it; do not "just import" the filesystem or
   the SDK into `src/detect.ts`, `src/detectors/`, `src/state.ts` or `src/content.ts`.
8. **Documentation matches code.** Do not describe a detector that does not exist, and do not add a
   detector without a row in `README.md` and `docs/design.md`.
9. **One home per claim.** `README.md` is the usage surface — install, defaults, configuration,
   limits. `docs/design.md` owns the reasoning: why a threshold is that number, why a rule escalates
   to an abort, what a live host taught the wiring. When a rationale changes, change it there and let
   README link to the section; a second copy in README is a copy that will disagree within a month.
10. **Documents move together.** A claim lives in more than one place by design — a default threshold
   is in `README.md`, in `examples/agent-unstuck.jsonc` and in the argument inside `docs/design.md`; a
   behaviour change belongs in `CHANGELOG.md` too. Changing one and not the others is an incomplete
   change, not a smaller one. The table under [Documentation](#documentation) says which surface each
   kind of change reaches.

## Adding a detector

For a rule judged before a tool call (the common case):

1. Create `src/detectors/<id>.ts` exporting a `Detector`.
2. Add the id to `DetectorId` in `src/types.ts`, to `DETECTOR_IDS` and `DEFAULT_DETECTORS` in
   `src/config.ts`, and to `BEFORE_DETECTORS` in `src/detectors/index.ts`.
3. Return `verdict(ctx.config, { ... })`; include the measurement, the limit it was compared
   against, at least two evidence lines, and actions phrased as what to do next.
4. Add a unit test with a fixed history (`test/fixtures.ts`) and, if the detector can block, an
   integration test through the harness.
5. Update the detector table in `README.md` and the mapping in `docs/design.md`.

For a rule judged from the step stream, the contract is deliberately different, because there is no
call to refuse: add a `StepRule` in `src/step.ts` (see `restated` and `answer-loop`), or a content
rule through `evaluateContent` (see `repetition`), and keep the accumulators in `src/content.ts`. If
it can only speak after the fact, it must not claim otherwise in its summary text.

Step rules that count anything across steps must say what resets the count, and the reset must be
something the agent cannot fake. `answer-loop` resets on an executed tool call and on a verified
epoch change; a streak that could be reset by an agent's own claim of progress would be a rule an
agent can talk its way out of.

## Documentation

Five surfaces, one story. `README.md` says how to use it and lists the documentation, `docs/design.md`
says why it is shaped that way, `docs/index.md` says what exists in `docs/`, `CHANGELOG.md` says what
changed and when, and this file says what a change must preserve.

| When you change | Also update |
|---|---|
| a default threshold | the detector table in `README.md`, `examples/agent-unstuck.jsonc` if the key appears there, and the argument in `docs/design.md` if the reasoning behind the number moved |
| a detector or a step rule | `README.md` table, `docs/design.md` mapping, `CHANGELOG.md`, and the checklist above |
| a configuration key or an environment variable | `README.md` configuration section and variable table, `examples/agent-unstuck.jsonc`, the doc comment in `src/paths.ts` |
| anything an operator can observe | `CHANGELOG.md` under `[Unreleased]`, plus a version bump per [`README.md#versioning`](README.md#versioning) |
| a document: add, rename, split, remove | `docs/index.md`, and the `Documentation` table in `README.md` if the document is one of the surfaces listed there |
| a heading that another document links to | the link, in the same edit — anchors break silently |

`test/docs.test.ts` enforces the mechanical half: every local link resolves, every `#anchor` names a
real heading, every file in `docs/` is listed in the index, and every detector id appears in both
`README.md` and `docs/design.md`. The other half is not mechanisable — when you change a claim, grep
the noun you changed across `README.md docs AGENTS.md examples CHANGELOG.md` before calling the change
done.

## Testing

```bash
npm run check   # typecheck + tests, must be green before a change is considered done
```

Tests must encode *why* a behavior matters, not only what it does. A test that would still pass if
the detector inverted its logic is not a test.

Negative cases are not optional for the content rules: every rule that can cut a call needs a test
showing the legitimate look-alike it must not cut (a markdown table, a JSON dump, a quoted code
block).

Prefer the harness (`test/harness.ts`) for anything involving hook wiring, `test/fixtures.ts` for
detector logic.

The harness mimics opencode 1.19.6, and `test/host-contract.test.ts` is where that claim is checked:
delta streaming, snapshot sparsity, the user-role filter, and note delivery. A hook signature is not
a contract — a live session is. If event handling changes, log a real session before believing the
tests, then pin what you learned there.

## Style

- Config names are kebab-case — keys, detector ids, phase values; TypeScript fields stay camelCase.
- Environment variables carry `AGENT_UNSTUCK_`, except `AGENT_PHASE`: that one describes the task
  rather than the plugin, and is shared with whatever launches the agent (`src/paths.ts`).
- TypeScript, ES modules. Runtime dependencies are ordinary npm dependencies: add one whenever a
  maintained, widely used library does the job better than the code we would own. The feature is
  the work, not the parser, the glob matcher or the diff.
- Write a piece by hand only when no library fits, or when its performance cannot be fixed
  upstream — and say which in a comment, so the next reader does not "fix" it back into a
  dependency.
- A new dependency must be maintained and permissively licensed (MIT, ISC, Apache-2.0), and must
  not drag in a tree of its own for one function.
- Comments explain the reason for a decision, not a restatement of the code.
- Keep `src/` free of `any` unless a hook signature forces it.
