import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { parseJsonc } from "./jsonc"
import { CONFIG_FILE, LEGACY_CONFIG_FILE } from "./paths"
import type { DetectorId, Phase } from "./types"

/**
 * Every detector is on the same two-threshold model:
 *
 *   observed >= adviseAt  -> warn, do not stop
 *   observed >= blockAt   -> stop the call and explain what to do instead
 *
 * `blockAt: 0` means "advisory only". Thresholds are configurable, and setting
 * `enabled: false` switches a detector off cleanly, which is preferable to
 * faking a disable by setting an unreachable threshold.
 */
export interface DetectorConfig {
  enabled: boolean
  adviseAt: number
  blockAt: number
  /**
   * Severity `abort` at this observed count; `0` means never.
   *
   * Only meaningful for failures a refusal cannot answer: a looping step has no
   * call to refuse, and an agent that has been blocked repeatedly will retry.
   */
  abortAt?: number
  /**
   * Some detectors need a second, looser threshold for a different situation.
   * Only `read-stagnation` uses it today: exploration after the first write is
   * far more suspicious than exploration before it.
   */
  afterWrite?: { adviseAt: number; blockAt: number }
  /**
   * Detector-specific knobs, in the detector's own units. Each detector
   * documents what it reads; unknown keys are ignored so a renamed knob cannot
   * silently alter behavior.
   */
  tuning?: Record<string, number>
}

export const DETECTOR_IDS: readonly DetectorId[] = [
  "identical-call",
  "action-cycle",
  "same-output",
  "repeat-test",
  "timeout-loop",
  "failure-streak",
  "read-stagnation",
  "zero-reasoning",
  "truncation",
  "repetition",
  "restated",
  "answer-loop",
]

/**
 * Defaults, calibrated from the documented failure modes.
 *
 * Where blocking early would punish normal work, the advisory threshold is the
 * documented number and the block threshold is deliberately higher; those
 * deviations are listed in README under "Deviations from the reference design".
 */
export const DEFAULT_DETECTORS: Record<DetectorId, DetectorConfig> = {
  "identical-call": { enabled: true, adviseAt: 2, blockAt: 3 },
  "action-cycle": { enabled: true, adviseAt: 5, blockAt: 6 },
  "same-output": { enabled: true, adviseAt: 3, blockAt: 5 },
  "repeat-test": { enabled: true, adviseAt: 2, blockAt: 3 },
  "timeout-loop": { enabled: true, adviseAt: 2, blockAt: 3 },
  "failure-streak": { enabled: true, adviseAt: 3, blockAt: 4 },
  "read-stagnation": {
    enabled: true,
    adviseAt: 8,
    blockAt: 24,
    afterWrite: { adviseAt: 20, blockAt: 56 },
  },
  "zero-reasoning": { enabled: true, adviseAt: 3, blockAt: 0 },
  truncation: { enabled: true, adviseAt: 1, blockAt: 0 },
  /**
   * Content repetition inside one step. `observed` is *characters* of
   * repetition, not a count of actions, so the thresholds are in characters.
   *
   * `abortAt` is on by default because the threshold only becomes reachable
   * after a verbatim run of 4096 characters, and because the advisory has no
   * delivery path for the failure this exists to catch: a step that bleeds
   * never reaches the next request, where a steering note would be read. Set it
   * to `0` to keep the detector observational.
   */
  repetition: {
    enabled: true,
    adviseAt: 2048,
    blockAt: 0,
    abortAt: 4096,
    tuning: {
      maxPeriod: 512,
      minSpanText: 256,
      minSpanReasoning: 512,
      minRepeat: 2048,
      minCoverage: 0.6,
      minConcentration: 4,
    },
  },
  /** Cross-step restatement of reasoning: the same conclusion, reworded. */
  restated: {
    enabled: true,
    adviseAt: 3,
    blockAt: 0,
    abortAt: 0,
    tuning: { minChars: 2048, similarity: 0.8 },
  },
  /**
   * Cross-step repetition of the visible answer: the model says the same thing
   * again without acting. `observed` counts consecutive identical answers, so
   * "advise at 2, abort at 5" means the second identical answer draws a note
   * and the fifth stops the session.
   *
   * Four repeats is deliberately late: nothing has been refused at that point,
   * so an abort is the only lever and it costs the turn. `minChars` keeps
   * "Done." and "OK" out of the count; a short answer carries too little
   * material for containment to mean anything.
   */
  "answer-loop": {
    enabled: true,
    adviseAt: 2,
    blockAt: 0,
    abortAt: 5,
    tuning: { minChars: 160, similarity: 0.85 },
  },
}

export interface ResolvedConfig {
  enabled: boolean
  /** `tool:glob` entries that bypass every detector. */
  allow: string[]
  trace: boolean
  traceDir: string
  phase: Phase
  /** Free passes per session, spendable on a single blocked call. */
  sessionPasses: number
  /**
   * Consecutive blocks of the same action before the session is aborted; `0`
   * disables the fuse.
   *
   * A block is a tool error, and a determined agent answers a tool error by
   * calling again. Without a fuse the guard can spend hundreds of model turns
   * saying no — which is the loop with extra steps.
   */
  abortAfterBlocks: number
  detectors: Record<DetectorId, DetectorConfig>
}

export type Env = Record<string, string | undefined>

interface RawConfig {
  enabled?: unknown
  allow?: unknown
  trace?: unknown
  traceDir?: unknown
  phase?: unknown
  sessionPasses?: unknown
  abortAfterBlocks?: unknown
  detectors?: unknown
}

export function defaultTraceDir(env: Env): string {
  const stateHome = env.XDG_STATE_HOME || join(homedir(), ".local", "state")
  return join(stateHome, "opencode-unstuck")
}

export function parsePhase(value: unknown): Phase {
  if (typeof value !== "string") return "main"
  if (/^verify/i.test(value)) return "verify"
  if (/^fix/i.test(value)) return "fix"
  return "main"
}

function toNumber(value: unknown, fallback: number): number {
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN
  return Number.isFinite(n) && n >= 0 ? n : fallback
}

function toBoolean(value: unknown, fallback: boolean): boolean {
  if (typeof value === "boolean") return value
  if (typeof value === "string") {
    if (/^(?:1|true|yes|on)$/i.test(value)) return true
    if (/^(?:0|false|no|off)$/i.test(value)) return false
  }
  return fallback
}

function mergeDetector(raw: unknown, base: DetectorConfig): DetectorConfig {
  if (raw === false) return { ...base, enabled: false }
  if (raw === true || raw === undefined || raw === null) return base
  if (typeof raw !== "object") return base

  const value = raw as Record<string, unknown>
  const afterWriteRaw = value.afterWrite as Record<string, unknown> | undefined
  const merged: DetectorConfig = {
    enabled: toBoolean(value.enabled, base.enabled),
    adviseAt: toNumber(value.adviseAt, base.adviseAt),
    blockAt: toNumber(value.blockAt, base.blockAt),
    abortAt: toNumber(value.abortAt, base.abortAt ?? 0),
  }
  const afterWriteBase = base.afterWrite
  if (afterWriteRaw && afterWriteBase) {
    merged.afterWrite = {
      adviseAt: toNumber(afterWriteRaw.adviseAt, afterWriteBase.adviseAt),
      blockAt: toNumber(afterWriteRaw.blockAt, afterWriteBase.blockAt),
    }
  } else if (afterWriteBase) {
    merged.afterWrite = { ...afterWriteBase }
  }
  if (base.tuning) {
    const tuning: Record<string, number> = { ...base.tuning }
    const rawTuning = value.tuning as Record<string, unknown> | undefined
    if (rawTuning && typeof rawTuning === "object") {
      for (const key of Object.keys(tuning)) {
        const entry = rawTuning[key]
        if (entry !== undefined) tuning[key] = toNumber(entry, tuning[key])
      }
    }
    merged.tuning = tuning
  }
  return merged
}

/**
 * Read one tuning knob with the default as the fallback.
 *
 * Deliberately explicit rather than a generic lookup: a detector that reads a
 * key nobody documents should be a visible line, not an inferred one.
 */
export function tunable(config: ResolvedConfig, id: DetectorId, key: string, fallback: number): number {
  const value = config.detectors[id].tuning?.[key]
  return typeof value === "number" && Number.isFinite(value) ? value : fallback
}

function readConfigFile(path: string, warn: (message: string) => void): RawConfig {
  try {
    if (!existsSync(path)) return {}
    const parsed: unknown = parseJsonc(readFileSync(path, "utf8"))
    if (!parsed || typeof parsed !== "object") {
      warn(`ignoring ${path}: expected a JSON object`)
      return {}
    }
    return parsed as RawConfig
  } catch (error) {
    // A malformed config must never disable the guard silently; fall back to
    // defaults and say so.
    warn(`ignoring ${path}: ${(error as Error).message}`)
    return {}
  }
}

/**
 * Read one scope's tuning file, preferring the current name.
 *
 * The previous name is still read: an operator who installed 0.2 already has
 * the file on disk, and a guard that quietly stops reading its own config is
 * worse than one that reads a deprecated path for a release. The warning names
 * the rename instead of making the file's disappearance a mystery.
 */
function readConfigLayer(directory: string, warn: (message: string) => void): RawConfig {
  const current = join(directory, CONFIG_FILE)
  if (existsSync(current)) return readConfigFile(current, warn)

  const legacy = join(directory, LEGACY_CONFIG_FILE)
  if (existsSync(legacy)) {
    warn(`${legacy} is deprecated: rename it to ${CONFIG_FILE}`)
    return readConfigFile(legacy, warn)
  }
  return {}
}

function applyLayer(config: ResolvedConfig, raw: RawConfig): void {
  if (raw.enabled !== undefined) config.enabled = toBoolean(raw.enabled, config.enabled)
  if (raw.trace !== undefined) config.trace = toBoolean(raw.trace, config.trace)
  if (typeof raw.traceDir === "string" && raw.traceDir) {
    // A config file may say `~/.local/state/...`; nothing else will expand it.
    config.traceDir = raw.traceDir.replace(/^~(?=\/|$)/, homedir())
  }
  if (raw.phase !== undefined) config.phase = parsePhase(raw.phase)
  if (raw.sessionPasses !== undefined) {
    config.sessionPasses = toNumber(raw.sessionPasses, config.sessionPasses)
  }
  if (raw.abortAfterBlocks !== undefined) {
    config.abortAfterBlocks = toNumber(raw.abortAfterBlocks, config.abortAfterBlocks)
  }
  if (Array.isArray(raw.allow)) {
    for (const entry of raw.allow) {
      if (typeof entry === "string" && entry.trim()) config.allow.push(entry.trim())
    }
  }
  if (raw.detectors && typeof raw.detectors === "object") {
    for (const id of DETECTOR_IDS) {
      const value = (raw.detectors as Record<string, unknown>)[id]
      if (value === undefined) continue
      config.detectors[id] = mergeDetector(value, config.detectors[id])
    }
  }
}

export function resolveConfig(input: {
  directory: string
  options?: Record<string, unknown>
  env?: Env
  warn?: (message: string) => void
}): ResolvedConfig {
  const env = input.env ?? process.env
  const warn = input.warn ?? (() => {})
  const configHome = env.XDG_CONFIG_HOME || join(homedir(), ".config")

  const config: ResolvedConfig = {
    enabled: true,
    allow: [],
    trace: true,
    traceDir: defaultTraceDir(env),
    phase: parsePhase(env.AGENT_PHASE),
    sessionPasses: 0,
    abortAfterBlocks: 6,
    detectors: JSON.parse(JSON.stringify(DEFAULT_DETECTORS)) as Record<DetectorId, DetectorConfig>,
  }

  // Lowest to highest precedence: global file, project file, plugin options,
  // then environment variables which are the operator's last word.
  applyLayer(config, readConfigLayer(join(configHome, "opencode"), warn))
  applyLayer(config, readConfigLayer(join(input.directory, ".opencode"), warn))
  if (input.options) applyLayer(config, input.options as RawConfig)

  if (env.UNSTUCK_DISABLE && toBoolean(env.UNSTUCK_DISABLE, false)) config.enabled = false
  if (env.UNSTUCK_TRACE !== undefined) config.trace = toBoolean(env.UNSTUCK_TRACE, config.trace)
  if (env.UNSTUCK_TRACE_DIR) {
    config.traceDir = env.UNSTUCK_TRACE_DIR.replace(/^~(?=\/|$)/, homedir())
  }
  if (env.UNSTUCK_ALLOW) {
    for (const entry of env.UNSTUCK_ALLOW.split(",")) {
      if (entry.trim()) config.allow.push(entry.trim())
    }
  }
  if (env.UNSTUCK_SESSION_PASSES !== undefined) {
    config.sessionPasses = toNumber(env.UNSTUCK_SESSION_PASSES, config.sessionPasses)
  }
  if (env.UNSTUCK_ABORT_AFTER_BLOCKS !== undefined) {
    config.abortAfterBlocks = toNumber(env.UNSTUCK_ABORT_AFTER_BLOCKS, config.abortAfterBlocks)
  }
  if (env.AGENT_PHASE) config.phase = parsePhase(env.AGENT_PHASE)

  return config
}

/**
 * Translate a `tool:glob` allowlist entry into a matcher.
 *
 * Wildcards count characters, not path segments: this matches commands, not
 * file trees, so `*` spanning `/` is the useful behavior.
 */
function globToRegExp(pattern: string): RegExp {
  let source = ""
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i]
    if (char === "*") {
      // `**` collapses to the same matcher as `*` on purpose.
      if (pattern[i + 1] === "*") i++
      source += ".*"
    } else if (char === "?") {
      source += "."
    } else {
      source += char.replace(/[.+^${}()|[\]\\]/g, "\\$&")
    }
  }
  return new RegExp(`^${source}$`, "i")
}

export function isAllowed(config: ResolvedConfig, tool: string, subject: string): boolean {
  if (config.allow.length === 0) return false
  const lowerTool = tool.toLowerCase()

  for (const entry of config.allow) {
    const separator = entry.indexOf(":")
    if (separator === -1) {
      if (globToRegExp(entry).test(subject)) return true
      continue
    }
    const toolPattern = entry.slice(0, separator).trim()
    const subjectPattern = entry.slice(separator + 1).trim()
    if (!subjectPattern) continue
    if (toolPattern && toolPattern !== "*" && !globToRegExp(toolPattern).test(lowerTool)) {
      continue
    }
    if (globToRegExp(subjectPattern).test(subject)) return true
  }
  return false
}
