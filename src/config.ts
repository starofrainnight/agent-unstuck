import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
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
   * Some detectors need a second, looser threshold for a different situation.
   * Only `read-stagnation` uses it today: exploration after the first write is
   * far more suspicious than exploration before it.
   */
  afterWrite?: { adviseAt: number; blockAt: number }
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
  return merged
}

function readJsonFile(path: string, warn: (message: string) => void): RawConfig {
  try {
    if (!existsSync(path)) return {}
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"))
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
    detectors: JSON.parse(JSON.stringify(DEFAULT_DETECTORS)) as Record<DetectorId, DetectorConfig>,
  }

  // Lowest to highest precedence: global file, project file, plugin options,
  // then environment variables which are the operator's last word.
  applyLayer(config, readJsonFile(join(configHome, "opencode", "unstuck.json"), warn))
  applyLayer(config, readJsonFile(join(input.directory, ".opencode", "unstuck.json"), warn))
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
