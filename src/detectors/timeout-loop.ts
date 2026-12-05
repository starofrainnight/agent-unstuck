import { trailingRun, verdict, type Detector } from "../detect"

/**
 * A command that times out once may be slow. A command that times out twice in
 * a row with the same input is a hang: the third run will time out again.
 *
 * This is separated from identical-call because the *reason* matters for the
 * advice: the agent should look at the code path, not at its command syntax.
 */
export const timeoutLoop: Detector = {
  id: "timeout-loop",
  evaluate(ctx) {
    const { pending, state } = ctx
    if (pending.intent === "setup") return null

    const run = trailingRun(
      state.history,
      (record) => record.timedOut && record.key === pending.key && record.epoch === pending.epoch,
    )
    const observed = run.length + 1
    if (observed < 2) return null

    return verdict(ctx.config, {
      detector: "timeout-loop",
      observed,
      summary: `same command has timed out ${run.length}× consecutively`,
      evidence: [
        `${run.length} prior run(s) of \`${pending.label}\` exceeded the timeout`,
        "the input has not changed, so the run time will not change",
        "a repeated timeout usually means a hang, an unbounded loop, or a blocking read",
      ],
      actions: [
        "Do not re-run it with the same timeout.",
        "Find the blocking point: add a bounded iteration count, a read deadline, or a smaller input.",
        "If the work is legitimately long, run a smaller slice first and report the measured cost.",
      ],
    })
  },
}
