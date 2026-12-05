import type { Detector } from "../detect"
import { actionCycle } from "./action-cycle"
import { failureStreak } from "./failure-streak"
import { identicalCall } from "./identical-call"
import { readStagnation } from "./read-stagnation"
import { repeatTest } from "./repeat-test"
import { sameOutput } from "./same-output"
import { timeoutLoop } from "./timeout-loop"

/**
 * Detectors that run before a tool executes, i.e. the ones that can block.
 *
 * Each covers a different granularity of repetition. Missing one granularity
 * leaves an escape hatch: `identical-call` alone is defeated by renaming the
 * script, `same-output` alone is defeated by changing nothing but the
 * description, `action-cycle` alone is defeated by a one-shot duplicate.
 */
export const BEFORE_DETECTORS: readonly Detector[] = [
  identicalCall,
  actionCycle,
  sameOutput,
  repeatTest,
  timeoutLoop,
  failureStreak,
  readStagnation,
]
