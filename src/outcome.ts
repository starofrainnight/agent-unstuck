/**
 * Reading the outcome is deliberately defensive.
 *
 * Tool metadata shapes differ between tools and OpenCode versions, so every
 * field is optional and an unknown outcome is treated as success. "Unknown
 * means failure" would let a metadata change block healthy agents; "unknown
 * means success" only misses a loop.
 */

export interface Outcome {
  ok: boolean
  exitCode: number | null
  timedOut: boolean
  /** The host cut the capture; `output` is a prefix of what the command printed. */
  truncated: boolean
  output: string
}

const EXIT_TEXT = /\b(?:exit(?:ed)?(?:\s+with)?\s+code|command failed with exit code|exit status)\s*[:=]?\s*(-?\d+)/i
const TIMEOUT_TEXT = /\b(?:timed out|timeout exceeded|operation timed out|etimedout|killed by timeout)\b/i

/**
 * What OpenCode passes as a tool's output when the tool produced none.
 *
 * It is a rendering of silence, not an answer, and it must not become an
 * identity: three unrelated commands that print nothing share this string, so
 * hashing it made `same-output` report "3 different actions returned the same
 * output" for `printf > f`, `sed -i` and a probe script.
 *
 * There is no structured alternative. Measured on the live host, both the
 * display channel (`output.output`) and the payload (`metadata.output`) carry
 * this substituted string — the host collapses `""` and `undefined` into it
 * with `output?.toString("utf8") || "(no output)"` before any plugin runs, so
 * the length is gone too. A command that literally prints this text is
 * therefore indistinguishable from one that printed nothing; the host decided
 * that for us.
 *
 * What can be checked structurally is *who produces it*: only the shell tool
 * builds this placeholder, and a shell result always carries a numeric `exit`.
 * A payload shaped differently that happens to read `(no output)` is a tool's
 * own answer, and is left alone.
 */
const NO_OUTPUT = "(no output)"

function firstNumber(...values: unknown[]): number | null {
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value)) return value
  }
  return null
}

export function readOutcome(output: { output?: unknown; metadata?: unknown }): Outcome {
  const display = typeof output.output === "string" ? output.output : ""
  const meta = (output.metadata ?? {}) as Record<string, unknown>
  const nested = (meta.metadata ?? {}) as Record<string, unknown>

  const shellShaped = typeof meta.exit === "number"
  /*
   * For the shell tool `metadata.output` is the capture itself, while the
   * display channel is a rendering of it: when the capture is cut, the display
   * string keeps only `...output truncated... Full output saved to: <path>`, and
   * that path carries a per-call id. Hashing the display string therefore made
   * two identical oversized outputs look like two different answers — the
   * detector went blind exactly where the output was too long to compare. The
   * payload is preferred, and only for the shell shape: another tool's
   * `metadata.output`, if it has one, may mean something else entirely.
   */
  const payload = shellShaped && typeof meta.output === "string" ? meta.output : display

  const exitMatch = EXIT_TEXT.exec(display)
  const exitCode =
    firstNumber(meta.exit, meta.exitCode, meta.code, nested.exit, nested.exitCode) ??
    (exitMatch && exitMatch[1] !== undefined ? Number(exitMatch[1]) : null)

  const timedOut =
    meta.timedOut === true ||
    meta.timeout === true ||
    nested.timedOut === true ||
    TIMEOUT_TEXT.test(display)

  const silent = payload === NO_OUTPUT && shellShaped

  return {
    ok: exitCode === null ? true : exitCode === 0,
    exitCode,
    timedOut,
    truncated: meta.truncated === true || nested.truncated === true,
    output: silent ? "" : payload,
  }
}
