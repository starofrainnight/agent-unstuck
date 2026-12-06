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
 *
 * The step's two channels are judged separately: reasoning (`restated`) and
 * visible text (`answer-loop`). Reasoning may restate a plan in private and
 * stay healthy; an answer that comes back unchanged is the loop itself.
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

/**
 * Consecutive answers that repeat the previous answer with nothing in between.
 *
 * The failure this catches is the model itself, not its calls: a session — most
 * often a sub-agent its parent keeps asking again — answers the same question
 * in the same words, takes no tool call, and changes nothing. Every counter
 * above stays quiet, because nothing was attempted twice and no single part
 * bleeds: each step is a short, well-formed, individually plausible message.
 *
 * Two conditions make it specific instead of a "you already said that" detector:
 *
 *  - **No action in either step.** A tool call between the two answers means
 *    the later one reports on new information, and the streak ends.
 *  - **The workspace is untouched since the streak began.** `answerEpoch` is
 *    anchored at the first answer; a verified content change re-anchors it, so
 *    answering the same thing again after real work is not a loop.
 *
 * The visible-text channel carries this, not the reasoning channel: reasoning
 * is private and restating it is normal, while a repeated *answer* is the loop.
 *
 * There is no call to refuse here, so the escalation is an abort: `abort-at: 5`
 * means the fifth identical answer stops the session. A sixth would be the
 * fifth one again, at the cost of another model turn.
 */
const answerLoop: StepRule = {
  id: "answer-loop",
  exemptInVerify: true,
  evaluate(state, config) {
    const streak = state.answerLoopStreak
    const last = state.content.lastText
    if (streak === 0 || !last) return null
    return verdict(config, {
      detector: "answer-loop",
      observed: streak + 1,
      summary: `${streak + 1} consecutive answers repeated the previous answer without acting`,
      evidence: [
        `this answer shares ${Math.round(last.similarity * 100)}% of its distinct 4-grams with the answer before it`,
        `${last.chars} characters of answer, none of it new`,
        "no tool call was made in this step or the one before it",
        `the workspace has not changed since the first answer of this streak (epoch ${state.answerEpoch})`,
      ],
      actions: [
        "Do not send this answer again: the caller already has it, and repeating it cannot change its result.",
        "If you are blocked, name what you need from the caller in one sentence, then stop.",
        "If work is still pending, make one tool call that changes something instead of answering.",
      ],
    })
  },
}

const STEP_RULES: readonly StepRule[] = [zeroReasoning, truncation, restated, answerLoop]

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

  // Did this step act? The count is consumed here, because the answer loop is
  // judged on "this step and the one before it changed nothing".
  const calls = state.stepCalls
  state.stepCalls = 0
  state.quietSteps = calls === 0 ? state.quietSteps + 1 : 0

  if (step.tokens.reasoning > 0) {
    state.reasoningReported = true
    state.zeroReasoningStreak = 0
  } else {
    state.zeroReasoningStreak += 1
  }

  state.content.finishStep({
    reasoning: {
      minChars: tunable(config, "restated", "min-chars", 2048),
      similarity: tunable(config, "restated", "similarity", 0.8),
    },
    text: {
      minChars: tunable(config, "answer-loop", "min-chars", 160),
      similarity: tunable(config, "answer-loop", "similarity", 0.85),
    },
  })

  // The answer streak is accounting, not a rule: it is maintained whether or
  // not the detector is enabled, and it resets on anything that makes the
  // repetition meaningful — an action, or a change to the workspace.
  const answer = state.content.lastText
  const echoed =
    answer !== undefined &&
    answer.repeated &&
    state.quietSteps >= 2 &&
    state.epoch === state.answerEpoch
  state.answerLoopStreak = echoed ? state.answerLoopStreak + 1 : 0
  if (!echoed) state.answerEpoch = state.epoch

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
 * too — `advise-at: 2048, abort-at: 4096` reads as "two kilobytes of repetition is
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
