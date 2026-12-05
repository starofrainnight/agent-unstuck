/**
 * Shared vocabulary for the plugin.
 *
 * Design note: actions are the only source of truth. Detectors read the action
 * log and return a structured verdict; they never mutate state and never throw.
 * Rendering and enforcement live in a single response layer, so "advisory
 * versus block" is decided in exactly one place.
 */

/** Whether an agent action can produce information it does not already have. */
export type Severity = "ok" | "advisory" | "block"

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
  severity: "advisory" | "block"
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

/** Recorded when a detector fires, kept for export and for `unstuck report`. */
export interface TriggerRecord {
  at: number
  seq: number
  detector: DetectorId
  severity: "advisory" | "block"
  observed: number
  threshold: number
  summary: string
  label: string
}
