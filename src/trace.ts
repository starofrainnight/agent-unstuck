import { appendFileSync, mkdirSync } from "node:fs"
import { join } from "node:path"

/**
 * Trigger log, one JSONL file per session.
 *
 * Only verdicts are written, never every action: the value is answering "why
 * was I blocked?" after the fact, and a full action log would cost far more
 * disk than it returns.
 */

export interface TraceSink {
  readonly enabled: boolean
  record(sessionID: string, kind: string, data?: Record<string, unknown>): void
}

const NOOP: TraceSink = { enabled: false, record: () => {} }

export function createTrace(
  dir: string | null,
  warn: (message: string) => void = () => {},
): TraceSink {
  if (!dir) return NOOP

  let ready = false
  // A broken trace must never break the guard, and must not retry forever.
  let broken = false

  const fileFor = (sessionID: string): string =>
    join(dir, `${sessionID.replace(/[^A-Za-z0-9_-]/g, "_")}.jsonl`)

  return {
    enabled: true,
    record(sessionID, kind, data = {}) {
      if (broken) return
      try {
        if (!ready) {
          mkdirSync(dir, { recursive: true })
          ready = true
        }
        const line = JSON.stringify({ ts: Date.now(), session: sessionID, kind, ...data })
        appendFileSync(fileFor(sessionID), `${line}\n`)
      } catch (error) {
        broken = true
        warn(`trace disabled after write failure: ${(error as Error).message}`)
      }
    },
  }
}
