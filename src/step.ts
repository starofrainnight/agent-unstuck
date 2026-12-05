import { tunable, type ResolvedConfig } from "./config"
import { verdict } from "./detect"
import type { SessionState } from "./state"
import type { ContentObservation } from "./content"
import type { Detection, DetectorId } from "./types"

/**
 * Step-level rules: the ones that judge a *model step* rather than a tool call.
 *
 * They are separate from `BEFORE_DETECTORS` for two structural reasons, not for
 * tidiness:
 *
 *  - **Different clock.** A step is observed while it is being generated and
 *    when it ends; a tool call is observed immediately before execution. Content
 *    repetition can only be seen on the former, and no post-call rule can reach
 *    a call that never ends.
 *  - **Different lever.** Nothing can be refused here — there is no call to
 *    reject — so these rules are advisory, with escalation to a session abort
 *    when the failure has no other exit.
 *
 * The accounting that feeds them (reasoning streaks, step vocabulary) is state,
 * and lives in `SessionState` and `ContentState`. The rules themselves only
 * read: a rule that mutated state could not be replayed over a recorded session,
 * which is how thresholds get calibrated in the first place.
 */

export interface StepReport {
  partID: string
  /** Provider finish reason for the step, e.g. `stop`, `length`, `tool-calls`. */
  reason: string
  tokens: { reasoning: number; output: number }
}

interface StepRule {
  id: DetectorId
  /**
   * This rule is wrong during acceptance work, where re-reading and
   * re-describing the same deliverable is the job.
   */
  exemptInVerify?: boolean
  evaluate(state: SessionState, config: ResolvedConfig, step: StepReport): Detection | null
}

/** Output longer than this without a tool call is treated as an exhausted budget. */
const OVERSIZED_OUTPUT = 16_000

/**
 * Consecutive steps with zero reasoning tokens.
 *
 * Reasoning is only judged once the provider has proven it reports it. Models
 * configured with thinking disabled return `reasoning: 0` on every step
 * forever; judging that would fire on every step of every session and destroy
 * the guard's credibility. "Unobservable" is not "zero".
 */
const zeroReasoning: StepRule = {
  id: "zero-reasoning",
  evaluate(state, config) {
    if (!state.reasoningReported) return null
    return verdict(config, {
      detector: "zero-reasoning",
      observed: state.zeroReasoningStreak,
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
  },
}

/** A step that spent its whole budget without concluding anything. */
const truncation: StepRule = {
  id: "truncation",
  evaluate(_state, config, step) {
    const hitLimit = step.reason === "length" || step.tokens.output > OVERSIZED_OUTPUT
    if (!hitLimit) return null
    return verdict(config, {
      detector: "truncation",
      observed: 1,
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
  },
}

/**
 * Consecutive steps that restate their predecessor's reasoning.
 *
 * The failure this catches is the one a step can hide behind text: a model that
 * re-derives the same stalled conclusion in slightly different words every step
 * looks productive to every counter, because it emits reasoning and sometimes
 * text. Comparing the *vocabulary* of consecutive steps is what makes that
 * visible. Measured on a real session, this rule fired on none of the 152 calls
 * that produced output, so it is a signal about the loop, not about length.
 */
const restated: StepRule = {
  id: "restated",
  exemptInVerify: true,
  evaluate(state, config) {
    const streak = state.content.restatedStreak
    const last = state.content.last
    if (streak === 0 || !last) return null
    return verdict(config, {
      detector: "restated",
      observed: streak,
      summary: `${streak} consecutive steps restated the previous step's reasoning`,
      evidence: [
        `this step's reasoning shares ${Math.round(last.similarity * 100)}% of its distinct 4-grams with the step before`,
        `${last.chars} characters of reasoning in this step, none of it new`,
        "restating a conclusion is not progress: nothing was tested, and nothing was changed",
      ],
      actions: [
        "Name, in one sentence, the single fact you still lack.",
        "Take one action that could falsify your conclusion: run one command or read one file you have not read.",
        "If the conclusion already holds, write the change now instead of restating it.",
      ],
    })
  },
}

const STEP_RULES: readonly StepRule[] = [zeroReasoning, truncation, restated]

/**
 * Judge a finished step.
 *
 * Accounting runs before the rules, and runs whether or not the rules are
 * enabled: a streak is cheaper to maintain than to reconstruct, and switching a
 * detector on mid-session should not leave it blind for three more steps.
 */
export function evaluateStep(
  state: SessionState,
  config: ResolvedConfig,
  step: StepReport,
  onError?: (detector: DetectorId, error: Error) => void,
): Detection[] {
  // The same part can be emitted more than once as it settles; count it once.
  if (step.partID && step.partID === state.lastStepPart) return []
  state.lastStepPart = step.partID

  if (step.tokens.reasoning > 0) {
    state.reasoningReported = true
    state.zeroReasoningStreak = 0
  } else {
    state.zeroReasoningStreak += 1
  }

  state.content.finishStep(
    tunable(config, "restated", "minChars", 2048),
    tunable(config, "restated", "similarity", 0.8),
  )

  const detections: Detection[] = []
  for (const rule of STEP_RULES) {
    if (!config.detectors[rule.id].enabled) continue
    if (rule.exemptInVerify && config.phase === "verify") continue
    try {
      const detection = rule.evaluate(state, config, step)
      if (detection) detections.push(detection)
    } catch (error) {
      // Fail open, per rule: one broken rule must not silence the others.
      onError?.(rule.id, error as Error)
    }
  }
  return detections
}

/**
 * Judge a part's content as it streams.
 *
 * `observed` is a character count, so the configured thresholds are characters
 * too — `adviseAt: 2048, abortAt: 4096` reads as "two kilobytes of repetition is
 * a warning, four is a stop". The two rules behind it (an exact trailing cycle
 * and a reshuffled phrase pool) both report the quantity they measured, so the
 * threshold means the same thing whichever one fired.
 */
export function evaluateContent(
  config: ResolvedConfig,
  observation: ContentObservation,
): Detection | null {
  if (observation.repeated <= 0) return null

  const what = observation.kind === "reasoning" ? "reasoning" : "output"
  const summary =
    observation.rule === "cycle"
      ? `this step's ${what} has repeated a ${observation.period}-character cycle for at least ${observation.repeated} characters`
      : `this step's ${what} is recombining the same phrases (${observation.repeated} characters repeated)`

  const evidence = [
    observation.rule === "cycle"
      ? `the tail of the step is a verbatim repetition of one ${observation.period}-character unit`
      : "the repeated mass sits in lines this step has already emitted",
    `${observation.repeated} of ${observation.chars} characters emitted in this step are repetition`,
    "a step that repeats itself cannot produce information it does not already have",
  ]

  const detection = verdict(config, {
    detector: "repetition",
    observed: observation.repeated,
    summary,
    evidence,
    actions: [
      "Stop generating: the next characters can only repeat text this step already contains.",
      "Continue with the next concrete action, or state the conclusion in one sentence.",
      "If the repeated block is an artefact of the format (a divider, a repeated table row), stop the step.",
    ],
  })

  // Advisory is delivered on the next request; a step that is bleeding never
  // makes one. The state flag is set by the caller, which owns the abort.
  return detection
}
