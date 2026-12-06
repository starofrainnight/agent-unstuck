/**
 * Shared vocabulary for the plugin.
 *
 * Design note: actions are the only source of truth. Detectors read the action
 * log and return a structured verdict; they never mutate state and never throw.
 * Rendering and enforcement live in a single response layer, so "advisory
 * versus block" is decided in exactly one place.
 */

/**
 * How loudly the guard answers.
 *
 * `abort` exists because two failures cannot be answered by refusing a call:
 * a step whose *content* is looping has no call to refuse, and a session that
 * has been blocked repeatedly will simply try the same thing again. Both need
 * the session stopped, which is a different lever from a tool error.
 */
export type Severity = "ok" | "advisory" | "block" | "abort"

/**
 * What an action is *for*. Repetition is judged per intent: retrying
 * `npm install` is reasonable, retrying a probe script is not.
 */
export type Intent =
  | "setup"
  | "build"
  | "run"
  | "test"
  | "write"
  | "transform"
  | "delegate"
  | "investigate"

/**
 * Task phase. Verification work is read-heavy by nature, so the same
 * thresholds that are correct during implementation would misfire there.
 */
export type Phase = "main" | "verify" | "fix"

export type DetectorId =
  | "identical-call"
  | "action-cycle"
  | "same-output"
  | "repeat-test"
  | "timeout-loop"
  | "failure-streak"
  | "read-stagnation"
  | "zero-reasoning"
  | "truncation"
  | "repetition"
  | "restated"
  | "answer-loop"

/**
 * What can end a session.
 *
 * `block-fuse` is not a detector and has no opinion about information: it is the
 * response layer's last resort, firing after the guard has blocked the same
 * action over and over and the agent has kept trying it. It is named here so
 * that every abort appears in the trigger log under its real cause.
 */
export type TriggerSource = DetectorId | "block-fuse"

/** One executed (or attempted) tool call. The unit all detectors operate on. */
export interface ActionRecord {
  /** Monotonic per session, so evidence can cite an ordering. */
  seq: number
  callID: string
  tool: string
  intent: Intent
  /**
   * Normalized identity of the action: tool plus normalized arguments.
   * Deliberately excludes model-authored prose such as `description`, so that
   * re-describing the same action does not launder it into a new one.
   */
  key: string
  /** Human-readable rendering of the action, for evidence lines. */
  label: string
  /** What the action targets: the command, the file path, or the label. */
  subject: string
  /** Workspace generation at the time of the call. */
  epoch: number
  at: number
  /** False when the call failed or was blocked. Unknown outcomes count as ok. */
  ok: boolean
  blocked: boolean
  /** True only when the action verifiably changed workspace content. */
  mutated: boolean
  outputHash: string
  exitCode: number | null
  timedOut: boolean
}

/** A detector's structured conclusion about one action. */
export interface Detection {
  detector: DetectorId
  severity: "advisory" | "block" | "abort"
  /** Measured quantity, e.g. "3 consecutive identical calls". */
  observed: number
  /** The configured limit that `observed` was compared against. */
  threshold: number
  /** One sentence describing what was seen, used as the headline. */
  summary: string
  /** Machine-checkable reasons the verdict fired. */
  evidence: string[]
  /** What the agent should do instead. Ordered, imperative. */
  actions: string[]
}

/** Recorded when a detector fires, kept for export and for `agent-unstuck report`. */
export interface TriggerRecord {
  at: number
  seq: number
  detector: TriggerSource
  severity: "advisory" | "block" | "abort"
  observed: number
  threshold: number
  summary: string
  label: string
}
