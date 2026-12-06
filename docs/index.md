# Documentation

This directory explains why the guard is shaped the way it is, and what a change has to preserve. The
usage surface is [README.md](../README.md), which also lists the rest of the documentation —
[here](../README.md#documentation). This page is only the index of this directory.

| Document | What it is |
|---|---|
| [design.md](design.md) | The design document: the failure classes the guard separates, the four-stage method that decides before it accounts, the two contracts for actions and steps, the calibration behind the content thresholds, the principles mapped to the code that implements them, and what is deliberately not implemented. |
| [index.md](index.md) | This page — the contents of this directory. |
| [release-0.4.2.md](release-0.4.2.md) | The 0.4.2 release note in full: why `same-output` reads the payload rather than the rendering, the three changes, the one behaviour an operator now sees, and the boundaries that stay. |

## Keeping this index true

A document that is not listed here does not exist for a reader. When a document in this directory is
added, renamed, split or removed, update the table in the same commit — the test in
`test/docs.test.ts` fails otherwise, and it also fails on a link or an anchor that no longer resolves.
