import assert from "node:assert/strict"
import { test } from "node:test"
import { evaluateStep } from "../src/step"
import { SessionState } from "../src/state"
import { createHarness, type Harness } from "./harness"
import { testConfig } from "./fixtures"

/**
 * The model clock: an answer that comes back unchanged.
 *
 * This is the failure no tool counter can see. The agent attempts nothing (so
 * `identical-call` has no call to compare), nothing bleeds inside a part (so
 * `repetition` stays quiet), and each message is well-formed on its own. What
 * repeats is the *answer*, delivered again and again to a parent that keeps
 * asking for it.
 */

/** A plausible sub-agent answer, long enough to clear the 160-character minimum. */
const ANSWER =
  "The failing test is `parser rejects unclosed strings`. The assertion is correct: " +
  "`scan()` advances past the delimiter without recording its position, so every later " +
  "column in the same line is off by one. The fix is two lines in `scan()`; the parser " +
  "itself needs no change."

async function answerStep(h: Harness, text: string, index: number): Promise<void> {
  await h.part("text", text, `prt_answer_${index}`)
  await h.step("stop", { reasoning: 0, output: 60 })
}

test("an answer that comes back unchanged draws one note, once", async () => {
  const h = await createHarness()
  assert.ok(ANSWER.length >= 160)

  await answerStep(h, ANSWER, 1)
  assert.equal(await h.systemPrompt(), "", "a single answer is not a loop")

  await answerStep(h, ANSWER, 2)
  const note = await h.systemPrompt()
  assert.match(note, /\[agent-unstuck\] 2 consecutive answers repeated the previous answer without acting/)
  assert.match(note, /answer-loop 2 of 2/)
  assert.match(note, /Do not send this answer again/)

  // One note, not one per request: it reaches every request of the next step
  // and stops at that step's boundary.
  assert.match(await h.systemPrompt(), /consecutive answers/)
  await h.beginStep()
  assert.equal(await h.systemPrompt(), "")
})

test("a tool call between the answers ends the streak", async () => {
  const h = await createHarness()

  await answerStep(h, ANSWER, 1)
  await h.call("bash", { command: "rg scan --type ts" }, { output: "src/scan.ts:44" })
  await answerStep(h, ANSWER, 2)
  await answerStep(h, ANSWER, 3)

  // The second answer followed an action, and the third followed the second —
  // so both are inside a step pair that acted, and neither is a repetition.
  assert.equal(await h.systemPrompt(), "")
})

test("a workspace change between the answers ends the streak", async () => {
  const h = await createHarness()

  await answerStep(h, ANSWER, 1)
  // Filesystem truth without a tool call: the epoch moves, so the next answer
  // describes a world the first one did not.
  await h.event({ type: "file.edited", properties: { file: "/repo/src/scan.ts" } })
  await answerStep(h, ANSWER, 2)

  assert.equal(await h.systemPrompt(), "")
})

test("a reworded answer is still the same answer", async () => {
  const h = await createHarness()

  await answerStep(h, ANSWER, 1)
  await answerStep(h, `${ANSWER} No further change is needed.`, 2)

  const note = await h.systemPrompt()
  assert.match(note, /2 consecutive answers/)
})

test("different answers never accumulate", async () => {
  const h = await createHarness()

  const answers = [
    ANSWER,
    "The failure is in the fixture loader: it reads the golden file with the platform " +
      "line ending, so every comparison on Windows differs by one carriage return. " +
      "Normalise the fixture when loading it; the parser is not involved.",
    "The build is missing `@types/node` for the new script, which is why `process.env` is " +
      "untyped. Add it to devDependencies rather than switching the script to `any`; " +
      "the compiler stays strict everywhere else.",
  ]
  for (const [index, text] of answers.entries()) await answerStep(h, text, index + 1)

  assert.equal(await h.systemPrompt(), "")
})

test("short answers are not judged: there is no material to compare", async () => {
  const h = await createHarness()

  for (let step = 1; step <= 5; step++) await answerStep(h, "Done. Everything passes.", step)
  assert.equal(await h.systemPrompt(), "")
})

test("four repeats abort the session, and the abort is recorded once", async () => {
  const h = await createHarness()

  for (let step = 1; step <= 5; step++) await answerStep(h, ANSWER, step)

  assert.deepEqual(h.aborts, [h.sessionID])

  // Nothing is said after the abort: a stopped session cannot be helped by
  // another verdict, and a second abort request is noise. What is still queued
  // is the note from before the abort, which explains what led to it.
  await answerStep(h, ANSWER, 6)
  assert.equal(h.aborts.length, 1)
  assert.doesNotMatch(await h.systemPrompt(), /5 consecutive answers/)
})

test("a new turn does not forget the last answer", async () => {
  const h = await createHarness()

  await answerStep(h, ANSWER, 1)
  // A parent agent re-prompting a child opens a new turn every time; the child
  // answering the same thing again is the loop, not a fresh task.
  await h.turn()
  await answerStep(h, ANSWER, 2)

  assert.match(await h.systemPrompt(), /2 consecutive answers/)
})

test("the note reaches the request that starts the next turn", async () => {
  const h = await createHarness()

  await answerStep(h, ANSWER, 1)
  await h.turn()
  await answerStep(h, ANSWER, 2)

  // A loop made of answers ends the turn, so the note can only be read on a
  // request that a new user message starts. Clearing it on `chat.message` is
  // how this rule would fire into the void.
  await h.turn()
  assert.match(await h.systemPrompt(), /consecutive answers/)
})

test("acceptance work is exempt: re-describing the deliverable is the job", async () => {
  const h = await createHarness({ env: { AGENT_UNSTUCK_PHASE: "verify-1" } })

  for (let step = 1; step <= 5; step++) await answerStep(h, ANSWER, step)

  assert.equal(await h.systemPrompt(), "")
  assert.deepEqual(h.aborts, [])
})

test("the rule can be switched off without touching the others", async () => {
  const h = await createHarness({ config: { detectors: { "answer-loop": false } } })

  for (let step = 1; step <= 5; step++) await answerStep(h, ANSWER, step)

  assert.equal(await h.systemPrompt(), "")
  assert.deepEqual(h.aborts, [])
})

test("the verdict carries the measurement, not just the conclusion", () => {
  const state = new SessionState("ses_unit")
  const config = testConfig()

  let last: ReturnType<typeof evaluateStep> = []
  for (let step = 1; step <= 2; step++) {
    state.content.pushText(ANSWER)
    last = evaluateStep(state, config, {
      partID: `prt_${step}`,
      reason: "stop",
      tokens: { reasoning: 0, output: 60 },
    })
  }

  const detection = last.find((entry) => entry.detector === "answer-loop")
  assert.ok(detection, "the repetition must have produced a verdict")
  assert.equal(detection.observed, 2)
  assert.equal(detection.threshold, 2)
  assert.match(detection.evidence[0], /shares \d+% of its distinct 4-grams/)
  assert.match(detection.evidence[2], /no tool call was made/)
  assert.equal(state.answerLoopStreak, 1, "one repeat beyond the first answer")
})
