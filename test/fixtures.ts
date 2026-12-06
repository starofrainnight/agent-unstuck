import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { resolveConfig, type ResolvedConfig } from "../src/config"
import type { DetectionContext } from "../src/detect"
import { SessionState } from "../src/state"
import type { ActionRecord, Intent } from "../src/types"

/**
 * Detectors are pure functions of the action log, so they can be tested without
 * the plugin. That keeps these tests deterministic and lets each verdict be
 * pinned to exact evidence, which the wiring tests cannot do.
 */

const isolatedConfigHome = mkdtempSync(join(tmpdir(), "agent-unstuck-config-"))

export function testConfig(overrides?: Record<string, unknown>): ResolvedConfig {
  return resolveConfig({
    directory: join(isolatedConfigHome, "project"),
    env: { XDG_CONFIG_HOME: isolatedConfigHome, XDG_STATE_HOME: isolatedConfigHome },
    options: overrides,
  })
}

let seq = 0

export interface RecordOptions {
  key?: string
  intent?: Intent
  epoch?: number
  ok?: boolean
  outputHash?: string
  timedOut?: boolean
  label?: string
  subject?: string
  tool?: string
}

export function rec(options: RecordOptions = {}): ActionRecord {
  seq += 1
  const tool = options.tool ?? "bash"
  return {
    seq,
    callID: `call_${seq}`,
    tool,
    intent: options.intent ?? "investigate",
    key: options.key ?? `${tool}\u0000key${seq}`,
    label: options.label ?? `${tool} ${seq}`,
    subject: options.subject ?? `subject-${seq}`,
    epoch: options.epoch ?? 0,
    at: Date.now(),
    ok: options.ok ?? true,
    blocked: false,
    mutated: false,
    outputHash: options.outputHash ?? "",
    exitCode: options.ok === false ? 1 : 0,
    timedOut: options.timedOut ?? false,
  }
}

export function context(
  history: ActionRecord[],
  pending: ActionRecord,
  overrides?: Record<string, unknown>,
): DetectionContext {
  const state = new SessionState("ses_unit")
  state.history = history
  state.epoch = pending.epoch
  return { state, config: testConfig(overrides), phase: "main", pending }
}
