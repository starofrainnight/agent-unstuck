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
  output: string
}

const EXIT_TEXT = /\b(?:exit(?:ed)?(?:\s+with)?\s+code|command failed with exit code|exit status)\s*[:=]?\s*(-?\d+)/i
const TIMEOUT_TEXT = /\b(?:timed out|timeout exceeded|operation timed out|etimedout|killed by timeout)\b/i

function firstNumber(...values: unknown[]): number | null {
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value)) return value
  }
  return null
}

export function readOutcome(output: { output?: unknown; metadata?: unknown }): Outcome {
  const text = typeof output.output === "string" ? output.output : ""
  const meta = (output.metadata ?? {}) as Record<string, unknown>
  const nested = (meta.metadata ?? {}) as Record<string, unknown>

  const exitMatch = EXIT_TEXT.exec(text)
  const exitCode =
    firstNumber(meta.exit, meta.exitCode, meta.code, nested.exit, nested.exitCode) ??
    (exitMatch && exitMatch[1] !== undefined ? Number(exitMatch[1]) : null)

  const timedOut =
    meta.timedOut === true ||
    meta.timeout === true ||
    nested.timedOut === true ||
    TIMEOUT_TEXT.test(text)

  return {
    ok: exitCode === null ? true : exitCode === 0,
    exitCode,
    timedOut,
    output: text,
  }
}
