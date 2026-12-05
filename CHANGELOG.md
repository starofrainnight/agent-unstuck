# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html). Which kind of change earns
which version part is defined in [Versioning](README.md#versioning); the reasoning behind a rule is
in [docs/design.md](docs/design.md).

## [Unreleased]

### Added

- [docs/index.md](docs/index.md) indexes the documentation directory and the documents outside it.
- `test/docs.test.ts` checks the documentation as a build artefact: every relative link resolves,
  every `#anchor` names a real heading, every document in `docs/` is listed in the index, every
  detector id appears in `README.md` and `docs/design.md`, and the newest changelog release matches
  `package.json`.

### Fixed

- Content rules now listen to the event stream a live OpenCode 1.19.6 host actually emits. Text
  streams as `message.part.delta`; `message.part.updated` carries a snapshot only at a part's start
  and end. Judging snapshots alone made `repetition` late by a whole step and blind to a bleed that
  never ends.
- A user's prompt is no longer folded into the answer channel. Both roles travel as
  `message.part.updated` and the role lives on `message.updated`, so two identical requests used to
  read as the model repeating itself.
- Step-level advisories now reach the model. `system.transform` also fires for the title generator,
  and the note was spliced on first use and cleared by `chat.message`, so it was either consumed by
  a small model or dropped before the agent's request. Notes are now delivered on every request of
  the following step and cleared at its `step-start`.

### Changed

- Documentation split by purpose: `README.md` is the usage surface, `docs/design.md` owns the
  reasoning, and [docs/index.md](docs/index.md) indexes the directory. Section anchors referenced by
  README moved with it.

## [0.2.0] - 2026-12-06

### Added

- `answer-loop`: consecutive answers that repeat without a tool call and without a workspace change.
  Advisory at the second identical answer, abort at the fifth. Both gates are required — an executed
  call in either step, or a verified epoch change since the streak began, ends the count.

### Fixed

- A step-level rule configured with `abortAt` was recorded and then ignored; the severity now
  reaches `session.abort`.

### Changed

- `StepAccumulator` replaces the inline per-step vocabulary, so reasoning and the visible answer are
  measured the same way.
- A step-level note now states the measured quantity and the limit, as a block does, instead of only
  the summary.

## [0.1.0] - 2026-12-06

### Added

- Loop guard for OpenCode V1 plugins: `tool.execute.before` / `after` for decisions and accounting,
  the event stream for step and content rules, fail-open on any internal error.
- Action detectors: `identical-call`, `action-cycle`, `same-output`, `repeat-test`, `timeout-loop`,
  `failure-streak`, `read-stagnation`.
- Step rules: `zero-reasoning`, `truncation`.
- Normalization of commands and output (numeric suffixes, heredocs, timing, temporary paths,
  addresses), so a cosmetic change cannot hide a repeat.
- Workspace epoch: only a verified content change resets the counters.
- Intent classification, with `setup` exempt from repeat counting; phase awareness through
  `AGENT_PHASE`.
- Three severities (`advisory`, `block`, `abort`) decided in one place, with per-detector thresholds
  configurable at global, project, plugin-option and environment level.
- Per-session JSONL trace and the `unstuck` CLI (`unstuck`, `unstuck report <session>`, `--json`).
- Content layer adapted from [dsh-loop-guard](https://github.com/MrWeiCodes/dsh-loop-guard) (MIT):
  `repetition` (exact trailing periodicity and a phrase pool, escalating to an abort because a
  streaming step has no call to refuse) and `restated` (cross-step n-gram containment, advisory
  only).
- Repeated-block fuse: after `abortAfterBlocks` consecutive blocks of the same action, the session is
  aborted instead of refused again.
