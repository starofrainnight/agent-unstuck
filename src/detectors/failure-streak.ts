import { keyHint, trailingRun, verdict, type Detector } from "../detect"

/**
 * Consecutive failures with *different* commands mean the agent is guessing.
 *
 * Identical-call catches repetition; this catches thrash: five different
 * attempts to express the same command, each rejected by the shell or the
 * compiler. The tell is that no two attempts share an identity, so no
 * repetition counter will notice them.
 */
export const failureStreak: Detector = {
  id: "failure-streak",
  evaluate(ctx) {
    const { pending, state } = ctx
    // A flaky package registry is a retry, not thrash. Setup is exempt from
    // repetition counting here as well as in identical-call; the output and
    // timeout detectors still apply, so a genuinely broken install is caught.
    if (pending.intent === "setup") return null

    const failed = trailingRun(state.history, (record) => !record.ok)
    const observed = failed.length + 1

    const distinct = new Set(failed.map((record) => record.key))
    const evidence = [
      `${failed.length} consecutive failed action(s) before this one`,
      `${distinct.size} distinct input(s): ${[...distinct].slice(0, 3).map(keyHint).join(", ")}`,
      `the current call is \`${pending.label}\``,
    ]
    if (distinct.size > 1) {
      evidence.push("varying the command while every attempt fails is guesswork, not diagnosis")
    }

    return verdict(ctx.config, {
      detector: "failure-streak",
      observed,
      summary: `${failed.length} consecutive failures, next action is another attempt`,
      evidence,
      actions: [
        "Stop trying variations. Read the full error text from the last attempt, including the suggested fix it usually contains.",
        "State the exact error in one line, then fix that line.",
        "If the error is environmental (missing binary, permissions, network), report it instead of guessing again.",
      ],
    })
  },
}
