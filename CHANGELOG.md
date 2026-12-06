# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html). Which kind of change earns
which version part is defined in [Versioning](README.md#versioning).

An entry records a change someone outside the code can observe: a configuration key, a default, a
detector id, an environment variable, a CLI command, a trace field, a message the model or the
operator reads, or the severity a repeat now produces. One line each. Refactors, tests and
documentation edits are not entries — they are commits, and `git log` is where they belong. The
reasoning behind an observable change stays in [docs/design.md](docs/design.md).

## [0.4.2] - 2026-12-06

### Fixed

- `same-output` reads an answer from the tool's `metadata.output` payload instead of the rendered
  display string, so outputs past the capture limit are compared; the rendering holds only a
  truncation note and a per-call path, which made every oversized answer look new.
- An answer's identity includes the exit code and the truncation flag, so a failure that prints the
  same words as a pass, and a cut capture, are not counted as the same answer.

## [0.4.1] - 2026-12-06

### Fixed

- `same-output` no longer treats the host's `(no output)` placeholder as an answer, so unrelated
  commands that print nothing are not reported as "the same output" repeated.

## [0.4.0] - 2026-12-06

### Removed

- `fix` is no longer a phase: `AGENT_UNSTUCK_PHASE` accepts `main` and `verify`, and `fix` / `fix-2`
  resolve to `main` like any other name the guard does not know. No exemption ever tested for it, so
  a session that set it behaves exactly as before.

## [0.3.2] - 2026-12-06

### Fixed

- `same-output` judges only a call made by the tool that produced the answer it compares, and never
  refuses a write, so one verdict can no longer stop every later call of any kind and hold until the
  session aborts.
- A tool acknowledgement (`Edit applied successfully.`, `Wrote file successfully.`) is no longer an
  output identity; a write is measured by the bytes it changed.
- A file written through `bash` — a redirect, a heredoc, `tee`, `cp`/`mv`, `sed -i`, `rm` — advances
  the workspace generation, so `repeat-test` no longer calls a rerun pointless when the bytes under
  test really changed.
- `repeat-test` says "no file change was observed", which is what it can know, instead of asserting
  that no file changed.

## [0.3.1] - 2026-12-06

### Changed

- The published package carries `THIRD-PARTY-NOTICES.md`, which reproduces the MIT notice of
  `dsh-loop-guard` for the content primitives ported into `src/content.ts`, and `LICENSE` names its
  copyright holder.

## [0.3.0] - 2026-12-06

### Changed

- The configuration file is `agent-unstuck.jsonc`; `unstuck.json` is no longer read.
- Every name in the configuration file is kebab-case — keys (`trace-dir`), detector ids
  (`read-stagnation`) and phase values (`verify-1`) — instead of camelCase.
- The phase value is written `verify-1` / `fix-2`, and is matched exactly against that vocabulary;
  the pre-rename `verify_1` is no longer recognised and resolves to `main`.
- Configuration files accept comments and trailing commas.
- JSONC is parsed by `jsonc-parser`; a checkout needs `npm install`.
- Environment variables are prefixed `AGENT_UNSTUCK_`, the phase variable included: `AGENT_PHASE`
  is no longer read.
- The report CLI is `agent-unstuck`, not `unstuck`.
- The trace directory defaults to `opencode-agent-unstuck`.
- Warnings, advisories and block messages name `agent-unstuck` instead of `unstuck`.

### Removed

- The `repetition` detector's `tuning` keys (`max-period`, `min-span-text`, `min-span-reasoning`,
  `min-repeat`, `min-coverage`, `min-concentration`) are gone: they were documented but never read.
  Its shape limits are internal constants; `advise-at` / `abort-at` are the dial, in characters.

### Fixed

- Content rules judge a step while it streams rather than only after it settles, so `repetition` can
  interrupt a bleed that never ends.
- A user's own prompt is no longer counted as an answer, where two identical requests read as the
  model repeating itself.
- Step-level notes now reach the agent; before, another request consumed them first.

## [0.2.0] - 2026-12-06

### Added

- `answer-loop`: repeated answers with no tool call and no workspace change (warn at 2, abort at 5).

### Fixed

- A step-level `abortAt` now aborts the session instead of only being recorded.

### Changed

- Step-level notes carry the measurement and the limit.

## [0.1.0] - 2026-12-06

### Added

- Loop guard for OpenCode V1 plugins: advisory, block and abort severities, fail-open.
- Action detectors: `identical-call`, `action-cycle`, `same-output`, `repeat-test`, `timeout-loop`,
  `failure-streak`, `read-stagnation`.
- Step rules: `zero-reasoning`, `truncation`.
- Normalization of commands and output, so a cosmetic change cannot hide a repeat.
- Workspace epoch: only a verified content change resets the counters.
- Intent classification and phase awareness.
- Thresholds configurable at global, project, plugin-option and environment level.
- Per-session JSONL trace and the `unstuck` CLI.
- Content layer from [dsh-loop-guard](https://github.com/MrWeiCodes/dsh-loop-guard) (MIT):
  `repetition` and `restated`.
- Repeated-block fuse: `abortAfterBlocks` aborts a session that answers a block by calling again.
