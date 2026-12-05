import { trailingRun, verdict, type Detector } from "../detect"

/**
 * Exploration creep: many reads, no writes.
 *
 * Crucially, `read` counts. A guard that only watches shell commands leaves
 * `read` as a free escape hatch — the agent can spend the whole budget reading
 * files and never be told that it is not producing anything.
 *
 * The threshold depends on whether code has been produced yet: surveying a
 * codebase before the first edit is normal, and the same number of reads after
 * an edit is usually avoidance.
 */
export const readStagnation: Detector = {
  id: "read-stagnation",
  exemptInVerify: true,
  evaluate(ctx) {
    const { pending, state } = ctx
    if (pending.intent !== "investigate") return null

    const run = trailingRun(state.history, (record) => record.intent === "investigate")
    const observed = run.length + 1

    const targets = [...new Set(run.map((record) => record.label))].slice(0, 3)

    return verdict(ctx.config, {
      detector: "read-stagnation",
      observed,
      variant: state.everWrote ? "afterWrite" : undefined,
      summary: `${observed} consecutive read-only actions without producing anything`,
      evidence: [
        `${observed} inspections in a row, no file written in between`,
        targets.length > 0 ? `most recent: ${targets.join(", ")}` : "no targets recorded",
        state.everWrote
          ? "code has already been written this session, so exploring further is not orientation"
          : "nothing has been written yet in this session",
      ],
      actions: [
        "Stop inspecting. You have enough context to make a first change.",
        "Write the smallest correct edit now, or produce a runnable artifact that answers the question.",
        "If a missing fact genuinely blocks the work, say which fact and why reading alone cannot supply it.",
      ],
    })
  },
}
