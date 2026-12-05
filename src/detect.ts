import type { ResolvedConfig } from "./config"
import type { SessionState } from "./state"
import type { ActionRecord, Detection, DetectorId, Phase } from "./types"

/**
 * The uniform detector contract.
 *
 * Every detector answers one question — "can this action still produce
 * information we do not have?" — and returns a structured verdict with the
 * evidence and the limit it was compared against. Detectors never throw and
 * never mutate anything: enforcement happens once, in the response layer.
 */
export interface Detector {
  id: DetectorId
  /**
   * Detectors that are wrong during acceptance work, where reading the
   * deliverable is the job. Phase awareness is the cheapest way to avoid
   * false positives.
   */
  exemptInVerify?: boolean
  evaluate(ctx: DetectionContext): Detection | null
}

export interface DetectionContext {
  state: SessionState
  config: ResolvedConfig
  phase: Phase
  /** The call about to execute. `state.history` does not contain it yet. */
  pending: ActionRecord
}

/**
 * Collect the maximal run of consecutive records at the tail of the log that
 * satisfy `predicate`, returned in chronological order (oldest first) so that
 * callers can reason about the sequence rather than its mirror image.
 */
export function trailingRun(
  records: readonly ActionRecord[],
  predicate: (record: ActionRecord) => boolean,
): ActionRecord[] {
  const run: ActionRecord[] = []
  for (let i = records.length - 1; i >= 0; i--) {
    const record = records[i]
    if (!record || !predicate(record)) break
    run.push(record)
  }
  return run.reverse()
}

/** Short, stable rendering of an action key for evidence lines. */
export function keyHint(key: string): string {
  const parts = key.split("\u0000")
  if (parts.length > 1) return `${parts[0]} ${(parts[1] ?? "").slice(0, 8)}`
  return key.slice(0, 12)
}

export interface VerdictInput {
  detector: DetectorId
  observed: number
  summary: string
  evidence: string[]
  actions: string[]
  /** Use the looser `afterWrite` thresholds. */
  variant?: "afterWrite"
}

/**
 * Compare an observed count against the configured limits and decide whether
 * to say something, and how loudly.
 *
 * Three levels, not two: `abort` outranks `block` and exists for the failures a
 * refused call cannot fix — see {@link VerdictInput}.
 */
export function verdict(config: ResolvedConfig, input: VerdictInput): Detection | null {
  const limit = config.detectors[input.detector]
  if (!limit.enabled) return null

  const thresholds =
    input.variant === "afterWrite" && limit.afterWrite ? limit.afterWrite : limit

  if (limit.abortAt !== undefined && limit.abortAt > 0 && input.observed >= limit.abortAt) {
    return {
      detector: input.detector,
      severity: "abort",
      observed: input.observed,
      threshold: limit.abortAt,
      summary: input.summary,
      evidence: input.evidence,
      actions: input.actions,
    }
  }

  if (thresholds.blockAt > 0 && input.observed >= thresholds.blockAt) {
    return {
      detector: input.detector,
      severity: "block",
      observed: input.observed,
      threshold: thresholds.blockAt,
      summary: input.summary,
      evidence: input.evidence,
      actions: input.actions,
    }
  }

  if (input.observed >= thresholds.adviseAt) {
    return {
      detector: input.detector,
      severity: "advisory",
      observed: input.observed,
      threshold: thresholds.adviseAt,
      summary: input.summary,
      evidence: input.evidence,
      actions: input.actions,
    }
  }

  return null
}

/**
 * Run every applicable detector.
 *
 * Fail-open is explicit: a detector that throws is dropped for this action and
 * reported, never allowed to block. Blocking a healthy agent costs far more
 * than missing one loop.
 */
export function evaluate(
  ctx: DetectionContext,
  detectors: readonly Detector[],
  onError?: (detector: DetectorId, error: Error) => void,
): Detection[] {
  const results: Detection[] = []

  for (const detector of detectors) {
    if (!ctx.config.detectors[detector.id].enabled) continue
    if (detector.exemptInVerify && ctx.phase === "verify") continue

    try {
      const result = detector.evaluate(ctx)
      if (result) results.push(result)
    } catch (error) {
      onError?.(detector.id, error as Error)
    }
  }

  return results
}

/** Severity ranking: an abort is louder than a block, which is louder than a note. */
function rank(severity: Detection["severity"]): number {
  return severity === "abort" ? 3 : severity === "block" ? 2 : 1
}

/** Aborts outrank blocks, blocks outrank advisories; among equals, the strongest ratio wins. */
export function strongest(results: Detection[]): Detection | null {
  let best: Detection | null = null
  for (const result of results) {
    if (!best) {
      best = result
      continue
    }
    if (rank(result.severity) > rank(best.severity)) {
      best = result
      continue
    }
    if (result.severity === best.severity) {
      const ratio = result.threshold > 0 ? result.observed / result.threshold : 0
      const bestRatio = best.threshold > 0 ? best.observed / best.threshold : 0
      if (ratio > bestRatio) best = result
    }
  }
  return best
}
