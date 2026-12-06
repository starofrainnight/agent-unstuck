import { trailingRun, verdict, type Detector } from "../detect"

/**
 * The duplicated object is the *test target*, not the command.
 *
 * A test suite can be invoked a dozen ways (`npm test`, `npx jest`, `jest -w 2`)
 * and still be the same test of the same bytes. Counting commands would miss it;
 * counting runs against an unchanged workspace generation catches it.
 *
 * Workspace generation stands in for hashing every tracked file: it only
 * advances when content verifiably changed, so "same generation" is exactly
 * "same code under test".
 */
export const repeatTest: Detector = {
  id: "repeat-test",
  evaluate(ctx) {
    const { pending, state } = ctx
    if (pending.intent !== "test") return null

    const run = trailingRun(
      state.history,
      (record) => record.intent === "test" && record.epoch === pending.epoch,
    )
    const observed = run.length + 1

    return verdict(ctx.config, {
      detector: "repeat-test",
      observed,
      summary: `test target unchanged since ${run.length} previous run(s)`,
      evidence: [
        `${run.length} test run(s) already happened at workspace generation ${pending.epoch}`,
        `no file change was observed since ${run.length > 0 ? `\`${run[0]?.label}\`` : "the session started"}`,
        `re-running \`${pending.label}\` cannot change the verdict`,
      ],
      actions: [
        "The code under test is unchanged, so the result is already known.",
        "Fix the cause of the failure first, then run the suite once.",
        "If the last run was truncated or timed out, say which part you still need and run only that part.",
      ],
    })
  },
}
