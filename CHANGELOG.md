# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html). Which kind of change earns
which version part is defined in [Versioning](README.md#versioning).

Each entry states what changed, in one line. The condition that changed earns a clause; the
mechanism, the measurement and the reasoning behind it do not — those belong to `docs/design.md` and
to the commit message that made the change. A changelog is scanned, not read.

## [Unreleased]

### Added

- [docs/index.md](docs/index.md): an index of the documentation directory.
- `test/docs.test.ts`: documentation checked as a build artefact (links, anchors, index coverage,
  detector coverage, release version).

### Fixed

- Content rules read the streaming event (`message.part.delta`), not only the snapshots at a part's
  start and end, so `repetition` fires during a step instead of after it.
- A user prompt is no longer counted in the answer channel, where it read as the model repeating.
- Step-level notes reach the agent's request instead of the title generator's.

### Changed

- Documentation split by purpose: `README.md` for usage, `docs/design.md` for reasoning.

## [0.2.0] - 2026-12-06

### Added

- `answer-loop`: repeated answers with no tool call and no workspace change (warn at 2, abort at 5).

### Fixed

- A step-level `abortAt` now aborts the session instead of only being recorded.

### Changed

- `StepAccumulator` measures reasoning and the visible answer the same way.
- Step-level notes carry the measurement and the limit.

## [0.1.0] - 2026-12-06

### Added

- Loop guard for OpenCode V1 plugins, fail-open, with one place that decides all three severities.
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
