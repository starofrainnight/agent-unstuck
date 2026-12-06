import type { Hooks, Plugin } from "@opencode-ai/plugin"
import { isAllowed, resolveConfig } from "./config"
import type { ContentTrack } from "./content"
import { evaluate, strongest } from "./detect"
import { BEFORE_DETECTORS } from "./detectors"
import { isProductive } from "./intent"
import { hashAnswer } from "./normalize"
import { readOutcome } from "./outcome"
import { BLOCK_PREFIX } from "./paths"
import { applyMutation, buildRecord, createMutationTracker } from "./record"
import { renderAbort, renderAdvisory, renderBlock, renderSteering } from "./response"
import { SessionStore, type SessionState } from "./state"
import { evaluateContent, evaluateStep } from "./step"
import { createTrace } from "./trace"
import type { Detection, TriggerSource } from "./types"

/**
 * agent-unstuck — stops agents that are busy going nowhere.
 *
 * The guard sits on two clocks:
 *
 *   tool.execute.before  -> decide (every rule that can refuse a call runs here)
 *   tool.execute.after   -> account (outcome, output hash, progress anchor)
 *   message.part.updated -> judge a step while and after it is generated
 *
 * The split is deliberate. Decisions are made only with information that is
 * already final, and accounting happens only after the action really ran, so a
 * failed write can never be mistaken for progress.
 *
 * Two failures have no call to refuse: a step that repeats its own content, and
 * an agent that answers a block by calling again. A third has no call at all:
 * an agent that keeps answering while acting on nothing. All three are answered
 * with a session abort, which is recorded like any other verdict.
 *
 * Everything else is fail-open: an internal error passes the call through and is
 * logged. Blocking a healthy agent costs more than missing one loop.
 */

/** After this many internal errors the guard disables itself for the session. */
const SELF_FUSE_AFTER = 3

export const UnstuckPlugin: Plugin = async (ctx, options = {}) => {
  const warn = (message: string): void => {
    console.warn(`[agent-unstuck] ${message}`)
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
  const userMessages = new Set<string>()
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
    state: SessionState,
    detection: Detection,
    label: string,
  ): void => {
    state.recordTrigger(detection, label)
    trace.record(state.id, detection.severity, {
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

  /**
   * Stop the session.
   *
   * The only lever that reaches a step which is still generating, or an agent
   * that keeps retrying a refused call. The request is deliberately not awaited:
   * it is an HTTP round-trip back into the server that is currently running the
   * step being judged, and awaiting it would stall the handler on a response
   * only that server can produce. Failures are logged, never thrown — a guard
   * must not be the reason a session dies.
   */
  const abortSession = (
    state: SessionState,
    source: TriggerSource,
    detection: Detection | null,
    summary: string,
  ): void => {
    if (state.aborted) return
    state.noteAbort(source, summary, detection?.observed ?? 0, detection?.threshold ?? 0)
    trace.record(state.id, "abort", {
      source,
      summary,
      observed: detection?.observed ?? 0,
      threshold: detection?.threshold ?? 0,
      evidence: detection?.evidence ?? [],
    })
    warn(detection ? renderAbort(detection) : `aborting session ${state.id}: ${summary}`)

    const client = ctx.client as
      | { session?: { abort?: (input: { path: { id: string } }) => unknown } }
      | undefined
    const abort = client?.session?.abort
    if (typeof abort !== "function") {
      warn("no client available; the session was not stopped")
      return
    }
    try {
      Promise.resolve(abort.call(client?.session, { path: { id: state.id } })).catch((error) =>
        fail("abort", error),
      )
    } catch (error) {
      fail("abort", error)
    }
  }

  /**
   * Remember that a message is the user's, so its parts are never counted.
   *
   * A bound is required rather than optional: the set lives for the process,
   * and a long session creates one entry per request. The cap is well above the
   * number of messages whose parts can still be arriving.
   */
  const noteUserMessage = (id: string): void => {
    userMessages.add(id)
    if (userMessages.size <= 64) return
    const oldest = userMessages.values().next()
    if (!oldest.done) userMessages.delete(oldest.value)
  }

  /** Fold a chunk into the step's vocabulary, on the channel it belongs to. */
  const feed = (state: SessionState, kind: "text" | "reasoning", text: string): void => {
    if (kind === "reasoning") state.content.pushReasoning(text)
    else state.content.pushText(text)
  }

  /**
   * Judge a part that has just grown.
   *
   * Shared by the two ways a part grows — a streamed delta and a snapshot — so
   * the advisory, the abort and the once-per-repetition latch cannot diverge
   * between them.
   */
  const judgePart = (state: SessionState, track: ContentTrack, label: string): void => {
    const detection = evaluateContent(config, track.observation())
    if (!detection) return
    if (detection.severity === "abort") {
      abortSession(state, detection.detector, detection, detection.summary)
      return
    }
    // Advisory: queued for the next request, which is the only place a note can
    // be read. Once per repetition — the rule stays tripped until it escalates,
    // and a thousand identical notes would train the model to ignore the
    // channel.
    if (track.noted) return
    track.noted = true
    state.steering.push(renderSteering([detection]))
    publish(state, detection, label)
  }

  const hooks: Hooks = {
    "tool.execute.before": async (hook, args) => {
      if (broken()) return
      try {
        const state = store.get(hook.sessionID, config.sessionPasses)
        // No early return for an aborted session: if the abort took effect, no
        // call arrives; if it did not, blocking is the only lever left.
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
          publish(state, decision, record.label)

          // The fuse: a block is a tool error, and an agent answers a tool error
          // by calling again. Past this point the guard is the loop.
          if (config.abortAfterBlocks > 0 && state.blockStreak >= config.abortAfterBlocks) {
            abortSession(
              state,
              "block-fuse",
              null,
              `blocked ${state.blockStreak}× in a row on \`${record.subject.slice(0, 80)}\``,
            )
          }

          throw new Error(renderBlock(decision, config))
        }

        // Advisory, or a block downgraded by a session pass. The call runs and
        // the warning is attached to its result; a downgraded block is recorded
        // as an advisory so the trace matches what actually happened.
        const delivered: Detection =
          decision.severity === "block" ? { ...decision, severity: "advisory" } : decision
        state.pending = record
        state.pendingAdvisory = { callID: record.callID, detection: delivered }
        publish(state, delivered, record.label)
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
        record.mutated =
          outcome.ok && applyMutation(tracker, hook.tool, hook.args, ctx.directory)
        /*
         * A write answers with an acknowledgement, not with information:
         * OpenCode's `edit` returns "Edit applied successfully." and `write`
         * returns "Wrote file successfully." whatever the path or the diff.
         * Hashing that string makes every edit of a multi-file session look like
         * one answer repeated — on a documentation sync it produced 39 of 41
         * blocks and then aborted the session, with reads and greps stopped by a
         * verdict about an edit's ack. The identity of a write is the bytes it
         * changed, which `applyMutation` measures above; its ack says nothing.
         */
        /*
         * The identity is an answer, not a string: the exit code and the
         * truncation flag are part of it, because a failure that printed the
         * same words is not the same answer and a cut capture is a prefix of
         * an unknown length. Both come from metadata, so nothing is inferred
         * from the text here beyond the text itself.
         */
        record.outputHash = record.intent === "write" ? "" : hashAnswer(outcome)

        if (record.mutated) state.bumpEpoch()
        if (record.ok && isProductive(record.intent)) state.everWrote = true

        state.calls += 1
        // Counted per step: a step that ends with this at zero is one in which
        // the model said something and changed nothing.
        state.stepCalls += 1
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
        if (event.type === "message.updated") {
          // The only place a message's role is visible. It is needed because a
          // user's text part travels as the same `message.part.updated` event as
          // an assistant's, with no role on the part itself.
          const info = event.properties.info as { id?: string; role?: string } | undefined
          if (info?.id && info.role === "user") noteUserMessage(info.id)
          return
        }

        const deltaEvent = asPartDelta(event)
        if (deltaEvent) {
          const { sessionID, messageID, partID, field, delta } = deltaEvent.properties
          if (field !== "text" && field !== "reasoning") return
          if (typeof delta !== "string" || delta.length === 0) return
          if (userMessages.has(messageID)) return

          const state = store.get(sessionID, config.sessionPasses)
          if (state.aborted) return

          // OpenCode's real streaming channel: one event per chunk, no snapshot.
          const track = state.content.track(partID, field)
          track.append(delta)
          feed(state, field, delta)
          judgePart(state, track, `part ${partID}`)
          return
        }

        if (event.type === "message.part.updated") {
          const part = event.properties.part

          if (part.type === "text" || part.type === "reasoning") {
            // The user's prompt is not model output. Counting it would let a
            // repeated request read as the model repeating itself.
            if (userMessages.has(part.messageID)) return

            const state = store.get(part.sessionID, config.sessionPasses)
            if (state.aborted) return

            // A snapshot is authoritative and sparse — start and end of a part,
            // and nothing in between when the deltas are flowing. It resyncs,
            // including a part rewritten from the start (a retried attempt).
            const track = state.content.track(part.id, part.type)
            const grown = track.sync(part.text, event.properties.delta)
            if (!grown) return
            feed(state, part.type, grown)
            judgePart(state, track, `part ${part.id}`)
            return
          }

          if (part.type === "step-start") {
            // The step the notes were meant for has begun. Its request already
            // carried them (the hook runs before the request, this event after
            // it), so anything still queued is stale.
            const state = store.peek(part.sessionID)
            if (state) state.steering = []
            return
          }

          if (part.type !== "step-finish") return

          const state = store.get(part.sessionID, config.sessionPasses)
          if (state.aborted) return
          const detections = evaluateStep(
            state,
            config,
            {
              partID: part.id,
              reason: part.reason,
              tokens: { reasoning: part.tokens.reasoning, output: part.tokens.output },
            },
            (id, error) => fail(`step rule ${id}`, error),
          )
          if (detections.length === 0) return

          // An abort is a different lever, so it is reported once, by the
          // abort path, rather than twice. Everything else is a note for the
          // next request.
          const aborting = detections.find((detection) => detection.severity === "abort")
          for (const detection of detections) {
            if (detection.severity !== "abort") publish(state, detection, `step ${part.id}`)
          }
          if (aborting) {
            abortSession(state, aborting.detector, aborting, aborting.summary)
            return
          }

          state.steering = [renderSteering(detections)]
          trace.record(state.id, "steering", { notes: state.steering })
          return
        }

        if (event.type === "file.edited") {
          /*
           * Filesystem truth for a tool edit, which `applyMutation` also sees;
           * keeping both is deliberate, since this one is authoritative and the
           * other one covers the shell. The event carries no session id, so
           * every live session gets the new generation — fail-open, which is the
           * right side to err on.
           */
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
            aborts: state.aborts,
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

        // Delivered, not consumed. The host calls this hook for every request
        // it makes, and one of them is the title generator — a small model with
        // its own system prompt, which would otherwise eat the note for the
        // request that matters. The note is cleared at the next step boundary
        // (`step-start`) instead, so it reaches the main request and stops
        // there: repeating a warning for a whole turn is what trains a model to
        // ignore the channel.
        output.system.push(state.steering.join("\n"))
        trace.record(state.id, "steering-delivered", { notes: state.steering.length })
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
    abortAfterBlocks: config.abortAfterBlocks,
  })

  return hooks
}

/**
 * Thrown blocks must reach OpenCode as tool errors. Any other throw is an
 * internal bug and must be swallowed so the call proceeds.
 */
function isBlockError(error: unknown): boolean {
  return error instanceof Error && error.message.startsWith(BLOCK_PREFIX)
}

/**
 * The streamed-chunk event, which the host emits but the V1 event surface this
 * plugin is typed against does not declare.
 *
 * Verified against opencode 1.19.6 by logging a live session: `text` streamed as
 * `message.part.delta` with `{ sessionID, messageID, partID, field, delta }`,
 * and `message.part.updated` arrived only at a part's start and end. Reading
 * snapshots alone made every content rule late to the bleed and blind to it
 * mid-stream, so this event has to be handled even though it is out of type.
 * The shape is pinned by `test/host-contract.test.ts`.
 */
interface PartDeltaEvent {
  type: "message.part.delta"
  properties: {
    sessionID: string
    messageID: string
    partID: string
    field: string
    delta: string
  }
}

function isPartDelta(event: unknown): event is PartDeltaEvent {
  return (event as { type?: string } | null)?.type === "message.part.delta"
}

/**
 * Narrow to the delta event without intersecting it with the V1 union.
 *
 * A type predicate would narrow the declared event union to `never` — the
 * variant does not exist there — so the check is a plain converter instead.
 */
function asPartDelta(event: unknown): PartDeltaEvent | null {
  return isPartDelta(event) ? event : null
}

export default UnstuckPlugin
