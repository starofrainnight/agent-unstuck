# Third-party notices

This project is MIT-licensed ([LICENSE](LICENSE)). The sections below reproduce the copyright and
permission notices that MIT requires to travel with the code this project borrows.

## dsh-loop-guard

- Source: <https://github.com/MrWeiCodes/dsh-loop-guard>
- Reference revision: `261dcda`, 2026-11-27
- License: MIT

`src/content.ts` is a port of that project's content-level repetition primitives. Ported code, and
what changed in the port:

| This repository | Upstream | Change |
|---|---|---|
| `trailingRunLength` | `trailingRunLength` | none beyond identifier names |
| `trailingCycle` | `trailingCycle` | returns `{ span, period }` instead of the span alone, and rejects text shorter than two characters |
| `periodicTailSpan` | `periodicTailSpan` | none beyond identifier names |
| `PhrasePool` | `PhrasePool` | same accounting; adds a fast path for deltas that carry no newline, and truncates an unterminated line at 2 × `MAX_LINE_CHARS` |
| `grams`, `containment` | `grams`, `containment` | none |
| `TEXT_LIMITS`, `REASONING_LIMITS`, `GRAM_SIZE`, `CYCLE_STRIDE`, `LINE_MIN_CHARS` | the same constants | values carried over with the measurements that calibrated them |

Everything else in this repository is original to it: the OpenCode integration (`ContentTrack`'s
judgement of the part stream), the request-level detectors, the severity mapping, the
configuration, the CLI and the trace.

### MIT License

```text
MIT License

Copyright (c) 2026 argszero, MrWeiCodes and contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

This notice has to stay in every copy of the derived code. Remove it only together with the code it
covers.
