# Documentation

The usage surface is [README.md](../README.md). This directory holds the documents that explain why
the guard is shaped the way it is, and what a change has to preserve.

| Document | What it is |
|---|---|
| [design.md](design.md) | The design document: the failure classes the guard separates, the four-stage method that decides before it accounts, the two contracts for actions and steps, the calibration behind the content thresholds, the principles mapped to the code that implements them, and what is deliberately not implemented. |
| [index.md](index.md) | This page — the contents of this directory, and the documents outside it that a change usually touches. |

## Documents outside this directory

| Document | What it is |
|---|---|
| [README.md](../README.md) | Install, the detector table with defaults, configuration and environment variables, how to read a block, the limits, and the versioning policy. |
| [AGENTS.md](../AGENTS.md) | The invariants every change must keep, the checklist for adding a detector, the testing bar, and the rule that documents are updated together. |
| [CHANGELOG.md](../CHANGELOG.md) | Every notable change, grouped under the version that introduced it, in Keep a Changelog form. |
| [examples/unstuck.json](../examples/unstuck.json) | A complete configuration file, with the keys a tuning user is most likely to want. |
| [examples/opencode.jsonc](../examples/opencode.jsonc) | The three ways to reference the plugin from an OpenCode config. |

## Keeping this index true

A document that is not listed here does not exist for a reader. When a document in this directory is
added, renamed, split or removed, update the first table in the same commit — the test in
`test/docs.test.ts` fails otherwise, and it also fails on a link or an anchor that no longer resolves.
