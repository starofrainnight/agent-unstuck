import type { ResolvedConfig } from "./config"
import { BLOCK_PREFIX, CONFIG_FILE, ENV_PREFIX } from "./paths"
import type { Detection } from "./types"

/**
 * The response layer is the only place that decides how a verdict is
 * delivered, so behavior can be changed in one spot.
 *
 * Blocking text is an intervention, not a verdict: it has to tell the agent
 * what to do instead. "Loop detected" alone leaves the agent to guess, and a
 * guessing agent repeats the call.
 */

export function renderBlock(detection: Detection, config: ResolvedConfig): string {
  const lines: string[] = []
  lines.push(`${BLOCK_PREFIX}: ${detection.summary}`)
  lines.push("")
  lines.push(
    `Evidence (${detection.detector} ${detection.observed} of ${detection.threshold}):`,
  )
  for (const item of detection.evidence) lines.push(`  - ${item}`)
  lines.push("")
  lines.push("Do this instead:")
  detection.actions.forEach((action, index) => lines.push(`  ${index + 1}. ${action}`))
  lines.push("")

  const configured =
    config.allow.length > 0
      ? `configured: ${config.allow.slice(0, 3).join(", ")}`
      : 'none configured yet, e.g. "bash:*git status*"'
  lines.push(
    `To allow this action: add a \`tool:glob\` entry to \`allow\` in .opencode/${CONFIG_FILE} (${configured}). ` +
      `One free pass per session: ${ENV_PREFIX}SESSION_PASSES=1. ` +
      `Disable the guard: ${ENV_PREFIX}DISABLE=1.`,
  )

  return lines.join("\n")
}

/** Appended to the tool result the model is about to read. */
export function renderAdvisory(detection: Detection): string {
  const next = detection.actions[0] ?? ""
  return [
    "",
    `[agent-unstuck] ${detection.summary} (${detection.detector} ${detection.observed} of ${detection.threshold})`,
    `  next: ${next}`,
  ].join("\n")
}

/**
 * Step-level notes travel in the system prompt: at that point there is no tool
 * result to append to, and the model's next request is the only channel.
 *
 * The measured quantity travels with the note, as it does in a block: a model
 * that is told "2 consecutive answers" can see how close it is to the end of
 * the guard's patience, and an operator reading the trace can see which limit
 * spoke.
 */
export function renderSteering(detections: Detection[]): string {
  return detections
    .map(
      (detection) =>
        `[agent-unstuck] ${detection.summary} (${detection.detector} ${detection.observed} of ${detection.threshold}). ` +
        `${detection.actions[0] ?? ""}`,
    )
    .join("\n")
}

/**
 * The abort notice.
 *
 * An abort ends the turn, so there is no tool result to attach text to and no
 * next request in which the model would read a note. The audience is the
 * operator: the console warning and the trace are the only places an abort can
 * be explained, and an unexplained abort is indistinguishable from a crash.
 */
export function renderAbort(detection: Detection): string {
  const lines = [
    `session aborted: ${detection.summary}`,
    `evidence (${detection.detector} ${detection.observed} of ${detection.threshold}):`,
  ]
  for (const item of detection.evidence) lines.push(`  - ${item}`)
  lines.push(`next step for the human: ${detection.actions[0] ?? ""}`)
  return lines.join("\n")
}
