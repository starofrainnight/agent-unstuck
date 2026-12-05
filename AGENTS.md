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
4. **Detectors are pure.** They read the action log and return a `Detection`; they never mutate
   state, never throw, never render text.
5. **One response layer.** Advisory-versus-block is decided in `src/detect.ts` (`verdict`), rendered
   in `src/response.ts`. Do not throw from a detector.
6. **Documentation matches code.** Do not describe a detector that does not exist, and do not add a
   detector without a row in `README.md` and `docs/design.md`.

## Adding a detector

1. Create `src/detectors/<id>.ts` exporting a `Detector`.
2. Add the id to `DetectorId` in `src/types.ts`, to `DETECTOR_IDS` and `DEFAULT_DETECTORS` in
   `src/config.ts`, and to `BEFORE_DETECTORS` in `src/detectors/index.ts`.
3. Return `verdict(ctx, { ... })`; include the measurement, the limit it was compared against, at
   least two evidence lines, and actions phrased as what to do next.
4. Add a unit test with a fixed history (`test/fixtures.ts`) and, if the detector can block, an
   integration test through the harness.
5. Update the detector table in `README.md` and the mapping in `docs/design.md`.

## Testing

```bash
npm run check   # typecheck + tests, must be green before a change is considered done
```

Tests must encode *why* a behavior matters, not only what it does. A test that would still pass if
the detector inverted its logic is not a test.

Prefer the harness (`test/harness.ts`) for anything involving hook wiring, `test/fixtures.ts` for
detector logic.

## Style

- TypeScript, ES modules, no runtime dependencies (Node built-ins only).
- Comments explain the reason for a decision, not a restatement of the code.
- Keep `src/` free of `any` unless a hook signature forces it.
