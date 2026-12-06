import { keyHint, verdict, type Detector } from "../detect"
import { CONFIG_FILE } from "../paths"

/**
 * The highest-value detector, and the one the reference incident made necessary.
 *
 * OpenCode's built-in doom-loop check compares the last three parts of a
 * *single* assistant message. A model that emits one tool call per assistant
 * message therefore never trips it, no matter how many hundreds of times it
 * repeats itself. Counting at the tool boundary instead of the message
 * boundary is the whole point: repetition is a property of the action stream,
 * not of message packing.
 *
 * Two deliberate choices:
 *
 * 1. The count is windowed, not strictly adjacent. A no-op write or a stray
 *    read between two identical calls must not launder the repetition — that
 *    interleaving is itself the evasion. The window keeps the count "recent"
 *    without requiring adjacency.
 * 2. The count only sees actions from the current workspace generation. A run
 *    of the same command separated by a real content change is a retest, which
 *    is exactly what a working agent should do.
 */
const WINDOW = 12

export const identicalCall: Detector = {
  id: "identical-call",
  evaluate(ctx) {
    const { pending, state } = ctx
    // Installing a dependency twice after a network failure is reasonable.
    // A retried install is still subject to the output and timeout detectors.
    if (pending.intent === "setup") return null

    const window = state.history.slice(-WINDOW)
    const matches = window.filter(
      (record) => record.key === pending.key && record.epoch === pending.epoch,
    )
    const observed = matches.length + 1

    let adjacent = 0
    for (let i = state.history.length - 1; i >= 0; i--) {
      const record = state.history[i]
      if (!record || record.key !== pending.key || record.epoch !== pending.epoch) break
      adjacent += 1
    }

    const outputs = new Set(matches.map((record) => record.outputHash).filter(Boolean))

    const evidence = [
      `${matches.length} prior occurrence(s) of this exact input in the last ${window.length} actions`,
      `${adjacent} of them were immediately consecutive`,
      `workspace generation has not advanced (epoch ${pending.epoch})`,
      `action identity: ${keyHint(pending.key)}`,
    ]
    if (matches.length > 1 && outputs.size === 1) {
      evidence.push(`every prior occurrence returned byte-identical output (hash ${[...outputs][0]})`)
    }
    if (state.blockStreak > 0 && state.lastBlockedKey === pending.key) {
      evidence.push(`${state.blockStreak} earlier attempt(s) of this exact input were already blocked`)
    }

    return verdict(ctx.config, {
      detector: "identical-call",
      observed,
      summary: `identical \`${pending.tool}\` call repeated ${observed}× with no workspace change`,
      evidence,
      actions: [
        "Do not run this again: the result cannot change while the inputs are unchanged.",
        "Read the last error or output and change the code or its inputs, not the command.",
        "If you need different information, change the arguments so the output can actually differ.",
        `If the repeat is genuinely required (flaky network, timing poll), allowlist it with \`allow: ["bash:<prefix>*"]\` in \`.opencode/${CONFIG_FILE}\`.`,
      ],
    })
  },
}
