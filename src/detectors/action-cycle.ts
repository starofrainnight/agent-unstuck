import { trailingRun, verdict, type Detector } from "../detect"
import { scanCycle } from "../state"

/**
 * Same loop, different shape: `edit, build, edit, build, ...`.
 *
 * No single action repeats back to back, so the identical-call detector never
 * sees it. The cycle length is not knowable in advance — two actions here,
 * three elsewhere — so every period is searched (see `scanCycle`).
 *
 * Actions are compared by identity *including content hashes*, which is what
 * keeps this honest: an `edit, build` cycle where the edit changes the file on
 * every round is progress, and is left alone.
 */
export const actionCycle: Detector = {
  id: "action-cycle",
  evaluate(ctx) {
    const { pending, state } = ctx

    // Only actions from the current workspace generation: a fresh edit breaks
    // the cycle by definition.
    const current = trailingRun(state.history, (record) => record.epoch === pending.epoch)
    const records = [...current, pending]
    if (records.length < 4) return null

    const scan = scanCycle(records.map((record) => record.key), 8)
    if (!scan) return null

    const segment = records.slice(-(scan.period * scan.rounds))
    const distinct = new Set(segment.map((record) => record.key))
    // A period of 1 is an identical-call run, which that detector owns.
    if (distinct.size < 2) return null

    const members = [...distinct].map((key) => {
      const match = segment.find((record) => record.key === key)
      return `\`${match?.label ?? key}\``
    })

    return verdict(ctx.config, {
      detector: "action-cycle",
      observed: scan.rounds,
      summary: `action sequence of length ${scan.period} repeated ${scan.rounds}× with identical inputs`,
      evidence: [
        `period ${scan.period}, ${scan.rounds} complete rounds, ${segment.length} actions`,
        `members: ${members.join(" → ")}`,
        `workspace generation unchanged across the whole cycle (epoch ${pending.epoch})`,
        `the next action in the cycle is \`${pending.label}\``,
      ],
      actions: [
        `Break the cycle at its weakest link: stop re-running \`${pending.label}\`.`,
        "Each round ends in the same state, so the next round cannot end differently.",
        "Change what the failing step consumes — the source, the input data, or the build flags.",
        "If two steps are fighting each other (an edit undone by a formatter, for example), say so and pick one owner for the file.",
      ],
    })
  },
}
