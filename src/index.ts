import type { Hooks, Plugin } from "@opencode-ai/plugin"
import { isAllowed, resolveConfig } from "./config"
import { evaluate, strongest } from "./detect"
import { BEFORE_DETECTORS } from "./detectors"
import { isProductive } from "./intent"
import { hashOutput } from "./normalize"
import { readOutcome } from "./outcome"
import { applyMutation, buildRecord, createMutationTracker } from "./record"
import { renderAdvisory, renderBlock, renderSteering } from "./response"
import { SessionStore } from "./state"
import { evaluateStep } from "./step"
import { createTrace } from "./trace"

/**
 * agent-unstuck — stops agents that are busy going nowhere.
 *
 * The guard sits on the tool lifecycle:
 *
 *   tool.execute.before  -> decide (all detectors that can block run here)
 *   tool.execute.after   -> account (outcome, output hash, progress anchor)
 *   message.part.updated -> judge the step (stagnation, truncation)
 *
 * The split is deliberate. Decisions are made only with information that is
 * already final, and accounting happens only after the action really ran, so a
 * failed write can never be mistaken for progress.
 *
 * Everything is fail-open: an internal error passes the call through and is
 * logged. Blocking a healthy agent costs more than missing one loop.
 */

/** After this many internal errors the guard disables itself for the session. */
const SELF_FUSE_AFTER = 3

export const UnstuckPlugin: Plugin = async (ctx, options = {}) => {
  const warn = (message: string): void => {
    console.warn(`[unstuck] ${message}`)
  }

  const config = resolveConfig({ directory: ctx.directory, options, warn })
  if (!config.enabled) {
    warn("disabled by configuration")
    return {}
  }

  const store = new SessionStore()
  const tracker = createMutationTracker()
  const trace = createTrace(config.trace ? config.traceDir : null, warn)
  const phase = config.phase
  let failures = 0

  const broken = (): boolean => failures >= SELF_FUSE_AFTER

  const fail = (where: string, error: unknown): void => {
    failures += 1
    const message = error instanceof Error ? error.message : String(error)
    warn(`${where} failed, passing the call through: ${message}`)
    trace.record("plugin", "internal-error", { where, message, failures })
    if (failures === SELF_FUSE_AFTER) {
      warn("too many internal errors, guard disabled until restart")
    }
  }

  const publish = (
    state: ReturnType<SessionStore["get"]>,
    detection: NonNullable<ReturnType<typeof strongest>>,
    label: string,
    seq: number,
  ): void => {
    state.recordTrigger(detection, label, seq)
    trace.record(state.id, detection.severity === "block" ? "block" : "advisory", {
      severity: detection.severity,
      detector: detection.detector,
      observed: detection.observed,
      threshold: detection.threshold,
      summary: detection.summary,
      evidence: detection.evidence,
      actions: detection.actions,
      label,
    })
  }

  const hooks: Hooks = {
    "tool.execute.before": async (hook, args) => {
      if (broken()) return
      try {
        const state = store.get(hook.sessionID, config.sessionPasses)
        const record = buildRecord(state, hook.tool, hook.callID, args?.args)

        // An advisory that never reached a result would otherwise be delivered
        // with an unrelated call.
        if (state.pendingAdvisory && state.pendingAdvisory.callID !== record.callID) {
          state.pendingAdvisory = null
        }

        if (isAllowed(config, record.tool, record.subject)) {
          state.pending = record
          return
        }

        const decision = strongest(
          evaluate({ state, config, phase, pending: record }, BEFORE_DETECTORS, (id, error) =>
            fail(`detector ${id}`, error),
          ),
        )
        if (!decision) {
          state.pending = record
          return
        }

        if (decision.severity === "block" && !state.consumeAllowOnce()) {
          state.pending = null
          state.noteBlock(record)
          publish(state, decision, record.label, record.seq)
          throw new Error(renderBlock(decision, config))
        }

        // Advisory, or a block downgraded by a session pass. The call runs and
        // the warning is attached to its result; a downgraded block is recorded
        // as an advisory so the trace matches what actually happened.
        const delivered: typeof decision =
          decision.severity === "block" ? { ...decision, severity: "advisory" } : decision
        state.pending = record
        state.pendingAdvisory = { callID: record.callID, detection: delivered }
        publish(state, delivered, record.label, record.seq)
      } catch (error) {
        // A thrown block is expected control flow; anything else is a bug.
        if (isBlockError(error)) throw error
        fail("tool.execute.before", error)
      }
    },

    "tool.execute.after": async (hook, result) => {
      if (broken()) return
      try {
        const state = store.peek(hook.sessionID)
        if (!state) return

        const record =
          state.takePending(hook.callID) ??
          buildRecord(state, hook.tool, hook.callID, hook.args)
        const outcome = readOutcome(result)

        record.ok = outcome.ok
        record.exitCode = outcome.exitCode
        record.timedOut = outcome.timedOut
        record.outputHash = hashOutput(outcome.output)
        record.mutated = outcome.ok && applyMutation(tracker, hook.tool, hook.args)

        if (record.mutated) state.bumpEpoch()
        if (record.ok && isProductive(record.intent)) state.everWrote = true

        state.calls += 1
        state.push(record)

        const advisory = state.pendingAdvisory
        if (advisory && advisory.callID === hook.callID) {
          state.pendingAdvisory = null
          result.output = `${result.output ?? ""}\n${renderAdvisory(advisory.detection)}`
        }
      } catch (error) {
        fail("tool.execute.after", error)
      }
    },

    event: async ({ event }) => {
      if (broken()) return
      try {
        if (event.type === "message.part.updated") {
          const part = event.properties.part
          if (part.type !== "step-finish") return

          const state = store.get(part.sessionID, config.sessionPasses)
          const detections = evaluateStep(state, config, {
            partID: part.id,
            reason: part.reason,
            tokens: { reasoning: part.tokens.reasoning, output: part.tokens.output },
          })
          if (detections.length === 0) return

          for (const detection of detections) {
            publish(state, detection, `step ${part.id}`, 0)
          }
          state.steering = [renderSteering(detections)]
          trace.record(state.id, "steering", { notes: state.steering })
          return
        }

        if (event.type === "file.edited") {
          // Filesystem truth: covers edits made through the shell, which the
          // write/edit tools never see. The event carries no session id, so
          // every live session gets the new generation; that direction is
          // fail-open, which is the right side to err on.
          if (!tracker.noteFile(event.properties.file)) return
          for (const state of store.all()) state.bumpEpoch()
          return
        }

        if (event.type === "session.idle") {
          const state = store.peek(event.properties.sessionID)
          if (!state) return
          trace.record(state.id, "summary", {
            calls: state.calls,
            blocks: state.blocks,
            advisories: state.advisories,
            blockedAttempts: state.blockedAttempts,
            epoch: state.epoch,
            detectors: state.triggers.reduce<Record<string, number>>((counts, trigger) => {
              counts[trigger.detector] = (counts[trigger.detector] ?? 0) + 1
              return counts
            }, {}),
          })
        }
      } catch (error) {
        fail("event", error)
      }
    },

    "chat.message": async (hook) => {
      if (broken()) return
      try {
        // A new human turn is a new intent; stale stagnation would be a false
        // accusation about work the user just asked for.
        store.get(hook.sessionID, config.sessionPasses).beginTurn()
      } catch (error) {
        fail("chat.message", error)
      }
    },

    "experimental.chat.system.transform": async (hook, output) => {
      if (broken()) return
      try {
        if (!hook.sessionID) return
        const state = store.peek(hook.sessionID)
        if (!state || state.steering.length === 0) return

        // Consume the notes: a stale warning repeated on every request trains
        // the model to ignore the channel.
        const notes = state.steering.splice(0, state.steering.length)
        output.system.push(notes.join("\n"))
      } catch (error) {
        fail("experimental.chat.system.transform", error)
      }
    },
  }

  trace.record("plugin", "loaded", {
    directory: ctx.directory,
    phase,
    trace: config.trace,
    allow: config.allow,
  })

  return hooks
}

/**
 * Thrown blocks must reach OpenCode as tool errors. Any other throw is an
 * internal bug and must be swallowed so the call proceeds.
 */
function isBlockError(error: unknown): boolean {
  return error instanceof Error && error.message.startsWith("unstuck stopped this call")
}

export default UnstuckPlugin
