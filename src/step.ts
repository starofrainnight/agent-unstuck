import type { ResolvedConfig } from "./config"
import type { SessionState } from "./state"
import type { Detection } from "./types"

/**
 * Step-level detectors.
 *
 * These run when a step finishes, when no tool is in flight. Nothing can be
 * blocked at that moment, so they are advisory only: their job is to put one
 * sentence in front of the model on its next request, not to raise a wall.
 */

export interface StepReport {
  partID: string
  /** Provider finish reason for the step, e.g. `stop`, `length`, `tool-calls`. */
  reason: string
  tokens: { reasoning: number; output: number }
}

/** Output longer than this without a tool call is treated as an exhausted budget. */
const OVERSIZED_OUTPUT = 16_000

export function evaluateStep(
  state: SessionState,
  config: ResolvedConfig,
  step: StepReport,
): Detection[] {
  // The same part can be emitted more than once as it streams; count it once.
  if (step.partID && step.partID === state.lastStepPart) return []
  state.lastStepPart = step.partID

  const detections: Detection[] = []
  const reasoned = step.tokens.reasoning > 0

  if (reasoned) {
    state.reasoningReported = true
    state.zeroReasoningStreak = 0
  } else {
    state.zeroReasoningStreak += 1
  }

  /**
   * Reasoning is only judged once the provider has proven it reports it.
   *
   * Models configured with thinking disabled return `reasoning: 0` on every
   * step forever. Judging that would fire on every step of every session and
   * destroy the guard's credibility. "Unobservable" is not "zero".
   */
  const zeroLimit = config.detectors["zero-reasoning"]
  if (
    zeroLimit.enabled &&
    state.reasoningReported &&
    state.zeroReasoningStreak >= zeroLimit.adviseAt
  ) {
    detections.push({
      detector: "zero-reasoning",
      severity: "advisory",
      observed: state.zeroReasoningStreak,
      threshold: zeroLimit.adviseAt,
      summary: `${state.zeroReasoningStreak} consecutive steps with no reasoning tokens`,
      evidence: [
        "this provider has reported reasoning tokens earlier in the session, so the count is meaningful",
        "consecutive steps with zero reasoning and no new information indicate the loop is running on autopilot",
      ],
      actions: [
        "Stop and state, in one sentence, what you believe is blocking progress.",
        "Then take one deliberate action that tests that belief.",
      ],
    })
  }

  const truncationLimit = config.detectors.truncation
  if (
    truncationLimit.enabled &&
    (step.reason === "length" || step.tokens.output > OVERSIZED_OUTPUT)
  ) {
    detections.push({
      detector: "truncation",
      severity: "advisory",
      observed: 1,
      threshold: truncationLimit.adviseAt,
      summary:
        step.reason === "length"
          ? "step ended on the output length limit"
          : `step produced ${step.tokens.output} output tokens without concluding`,
      evidence: [
        `finish reason: \`${step.reason || "unknown"}\``,
        `output tokens: ${step.tokens.output}`,
        "the budget ran out before the step produced a tool call or a conclusion",
      ],
      actions: [
        "Do not restate the whole plan; it will be truncated again.",
        "Write one short paragraph of conclusion, then take a single concrete action.",
      ],
    })
  }

  return detections
}
