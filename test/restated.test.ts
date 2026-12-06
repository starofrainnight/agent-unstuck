import assert from "node:assert/strict"
import { test } from "node:test"
import { SessionState } from "../src/state"
import { evaluateStep } from "../src/step"
import { createHarness, type Harness } from "./harness"
import { testConfig } from "./fixtures"

/**
 * Cross-step restatement of reasoning.
 *
 * The shape is the one every counter misses: each step emits reasoning, often
 * some text, and sometimes a call, so nothing looks repeated — but the same
 * conclusion is re-derived in slightly different words. Judging the vocabulary
 * of consecutive steps is what makes it visible.
 */

/** A step's reasoning, long enough to clear the 2048-character minimum. */
const BASE = Array.from(
  { length: 30 },
  (_, i) =>
    `consideration ${i}: the tokenizer rejects an unterminated quote at line ${i * 7} ` +
    "because the scanner advances past the delimiter without recording its position",
).join(". ")

async function reasoningStep(h: Harness, text: string, index: number): Promise<void> {
  await h.part("reasoning", text, `prt_r${index}`)
  await h.step("stop", { reasoning: text.length, output: 12 })
}

test("three steps that restate the same reasoning draw a note", async () => {
  const h = await createHarness()
  assert.ok(BASE.length >= 2048)

  await reasoningStep(h, BASE, 1)
  await reasoningStep(h, BASE, 2)
  await reasoningStep(h, BASE, 3)
  assert.equal(await h.systemPrompt(), "", "two steps is not yet a pattern")

  await reasoningStep(h, BASE, 4)
  const note = await h.systemPrompt()
  assert.match(note, /\[agent-unstuck\] 3 consecutive steps restated the previous step's reasoning/)
  assert.match(note, /the single fact you still lack/)
})

test("rewording counts as restatement; new material does not", async () => {
  const h = await createHarness()

  await reasoningStep(h, BASE, 1)
  await reasoningStep(h, `${BASE} The conclusion stands.`, 2)
  await reasoningStep(h, `${BASE} The conclusion stands, again.`, 3)
  await reasoningStep(h, `${BASE} The conclusion stands, once more.`, 4)

  const note = await h.systemPrompt()
  assert.match(note, /restated the previous step's reasoning/)
})

test("the verdict carries the measurement, not just the conclusion", () => {
  const state = new SessionState("ses_unit")
  const config = testConfig()

  let last: ReturnType<typeof evaluateStep> = []
  for (let step = 1; step <= 4; step++) {
    state.content.pushReasoning(BASE)
    last = evaluateStep(state, config, {
      partID: `prt_${step}`,
      reason: "stop",
      tokens: { reasoning: BASE.length, output: 10 },
    })
  }

  const restated = last.find((detection) => detection.detector === "restated")
  assert.ok(restated, "the streak must have produced a verdict")
  assert.equal(restated.observed, 3)
  assert.match(restated.evidence[0], /shares \d+% of its distinct 4-grams/)
  assert.match(restated.evidence[1], /characters of reasoning/)
})

test("genuinely different reasoning never accumulates a streak", async () => {
  const h = await createHarness()

  const topics = [
    "database connection pooling exhausts file descriptors under burst load",
    "the release pipeline caches artifacts by checksum rather than by branch name",
    "unicode normalisation changes string comparison in the quota accounting path",
    "the scheduler double counts overlapping windows when the clock jumps backwards",
    "binary search over the index assumes sorted keys but the writer appends out of order",
  ]
  for (const [index, topic] of topics.entries()) {
    const text = `${topic}. `.repeat(40)
    await reasoningStep(h, text, index + 1)
  }

  assert.equal(await h.systemPrompt(), "")
})

test("short reasoning is not judged: there is not enough material to compare", async () => {
  const h = await createHarness()
  const short = "Same short thought about the parser. ".repeat(20) // ~800 chars

  for (let step = 1; step <= 5; step++) await reasoningStep(h, short, step)
  assert.equal(await h.systemPrompt(), "")
})

test("acceptance work is exempt: re-reading the same deliverable is the job", async () => {
  const h = await createHarness({ env: { AGENT_UNSTUCK_PHASE: "verify-1" } })

  for (let step = 1; step <= 5; step++) await reasoningStep(h, BASE, step)
  assert.equal(await h.systemPrompt(), "")
})

test("the rule can be switched off without touching the others", async () => {
  const h = await createHarness({ config: { detectors: { restated: false } } })

  for (let step = 1; step <= 5; step++) await reasoningStep(h, BASE, step)
  assert.equal(await h.systemPrompt(), "")
})
