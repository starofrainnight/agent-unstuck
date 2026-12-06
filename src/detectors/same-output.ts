import { verdict, type Detector } from "../detect"

/**
 * "Different command, same answer."
 *
 * The evasion this closes: an agent that cannot fix a bug starts generating
 * `check1.py`, `check2.py`, `check3.py` and running them. Each command is new,
 * each output is identical. Command-level counting sees unrelated actions; the
 * output hash sees one problem being avoided.
 *
 * Counting is frequency-based within a window, not consecutive, because the
 * loop interleaves probe creation with probe execution: the writes land between
 * the identical outputs and would break a strict adjacency test.
 *
 * Note the deliberate absence of an epoch gate. Writing yet another probe script
 * *is* a file change, but if the output never changes, those writes were
 * irrelevant — which is exactly the signal worth reporting.
 */
export const sameOutput: Detector = {
  id: "same-output",
  evaluate(ctx) {
    const { state, pending } = ctx
    const window = state.history.slice(-12)
    const last = window[window.length - 1]
    if (!last || !last.outputHash) return null

    /*
     * The verdict is about an answer, so it may only be handed to an action that
     * can produce one. Two cases make this a guard rather than a nicety:
     *
     *  - A write changes the workspace; whatever it returns, the next answer is
     *    allowed to differ. Blocking it is the guard stopping the fix it just
     *    asked for.
     *  - An answer belongs to the tool that produced it. A `bash` verdict
     *    inheriting onto `read` or `edit` was observed in a real session: once
     *    tripped, every following call of any kind was stopped, and because a
     *    blocked call never enters the history, the verdict could not clear —
     *    six blocks later the session was aborted.
     */
    if (pending.intent === "write") return null
    if (pending.tool !== last.tool) return null

    const matching = window.filter((record) => record.outputHash === last.outputHash)
    if (matching.length < 2) return null

    // Distinctness is measured on the *surface* form of the action, not the
    // normalized key. `probe1.py` and `probe2.py` deliberately normalize to the
    // same key (renaming is not a new action), but for this detector the point
    // is precisely that the agent keeps varying the wrapper and getting the
    // same answer. A single command repeating is identical-call's verdict.
    const subjects = new Set(matching.map((record) => record.subject))
    if (subjects.size < 2) return null

    const creators = [...subjects]
      .slice(0, 3)
      .map((subject) => `\`${subject.slice(0, 60)}\``)

    return verdict(ctx.config, {
      detector: "same-output",
      observed: matching.length,
      summary: `${matching.length} different actions returned the same output (hash ${last.outputHash})`,
      evidence: [
        `identical output across ${subjects.size} distinct actions in the last ${window.length}`,
        `produced by: ${creators.join(", ")}`,
        `most recent producer: \`${last.label}\``,
      ],
      actions: [
        "You already know what this output says; producing it again teaches you nothing.",
        "The variation is in the wrapper, not the cause: stop writing new probe scripts for the same problem.",
        "Fix the failing path directly, or state the specific unknown you still need answered and probe that instead.",
      ],
    })
  },
}
