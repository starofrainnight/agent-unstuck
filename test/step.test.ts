import assert from "node:assert/strict"
import { test } from "node:test"
import { resolveConfig } from "../src/config"
import { evaluateStep } from "../src/step"
import { SessionState } from "../src/state"
import { createHarness } from "./harness"
import { testConfig } from "./fixtures"

test("zero-reasoning stays silent when the provider never reports reasoning", async () => {
  const h = await createHarness()

  // Six steps, all with thinking disabled: the count is unobservable, not zero.
  for (let step = 0; step < 6; step++) {
    await h.step("stop", { reasoning: 0, output: 120 })
  }
  assert.equal(await h.systemPrompt(), "")
})

test("zero-reasoning speaks once the count is proven observable", async () => {
  const h = await createHarness()

  await h.step("stop", { reasoning: 512, output: 80 })
  for (let step = 0; step < 3; step++) {
    await h.step("stop", { reasoning: 0, output: 40 })
  }

  const note = await h.systemPrompt()
  assert.match(note, /\[agent-unstuck\] 3 consecutive steps with no reasoning tokens/)
  assert.match(note, /say|state/i)

  // It survives the title generator's request and stops at the next step: a
  // note repeated for a whole turn trains the model to ignore the channel.
  assert.match(await h.systemPrompt(), /no reasoning tokens/)
  await h.beginStep()
  assert.equal(await h.systemPrompt(), "")
})

test("a step with reasoning resets the zero-reasoning streak", async () => {
  const h = await createHarness()

  await h.step("stop", { reasoning: 100, output: 40 })
  await h.step("stop", { reasoning: 0, output: 40 })
  await h.step("stop", { reasoning: 0, output: 40 })
  await h.step("stop", { reasoning: 80, output: 40 })
  await h.step("stop", { reasoning: 0, output: 40 })
  assert.equal(await h.systemPrompt(), "")
})

test("an output-length step is reported as exhausted budget", async () => {
  const h = await createHarness()
  await h.step("length", { reasoning: 100, output: 40000 })

  const note = await h.systemPrompt()
  assert.match(note, /output length limit/)
})

test("a repeated step part is counted once", () => {
  const state = new SessionState("ses_dedupe")
  const config = testConfig()
  const step = { partID: "prt_1", reason: "stop", tokens: { reasoning: 0, output: 10 } }

  state.reasoningReported = true
  for (let repeat = 0; repeat < 5; repeat++) evaluateStep(state, config, step)

  assert.equal(state.zeroReasoningStreak, 1)
})

test("step detections respect the configured threshold and on/off switch", () => {
  const config = resolveConfig({
    directory: "/nonexistent",
    env: { XDG_CONFIG_HOME: "/nonexistent", XDG_STATE_HOME: "/nonexistent" },
    options: { detectors: { "zero-reasoning": { enabled: false } } },
  })
  const state = new SessionState("ses_off")
  state.reasoningReported = true

  const step = { partID: "prt", reason: "stop", tokens: { reasoning: 0, output: 10 } }
  for (let index = 0; index < 5; index++) {
    const detections = evaluateStep(state, config, { ...step, partID: `prt_${index}` })
    assert.deepEqual(detections, [])
  }
})
