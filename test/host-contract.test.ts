import assert from "node:assert/strict"
import { test } from "node:test"
import { createHarness } from "./harness"

/**
 * The host contract, as measured against opencode 1.19.6.
 *
 * These are regression tests for a live-only failure: on a real server the
 * plugin loaded, the tool detectors worked, and every content rule stayed
 * silent — because text did not arrive the way the harness assumed.
 *
 * What the host actually does, confirmed by logging a live session:
 *
 *  - streaming is `message.part.delta` with `{ sessionID, messageID, partID,
 *    field, delta }`, one event per chunk;
 *  - `message.part.updated` carries a snapshot only at a part's start and end;
 *  - a user's prompt part is the same `message.part.updated` event with no role
 *    on the part — the role appears only on `message.updated`.
 *
 * The shapes above are not in the V1 event union the plugin is typed against,
 * which is why `src/index.ts` converts rather than narrows, and why this file
 * pins them.
 */

test("a stream that arrives only as deltas is measured", async () => {
  const h = await createHarness()

  // 1100 chunks of 4 characters: 4400 characters of one bleeding sentence.
  // No snapshot is ever published, so a snapshot-only listener sees nothing.
  for (let i = 0; i < 1100; i++) await h.delta("text", "Go. ", "prt_bleed")

  assert.equal(h.aborts.length, 1, "the bleed must be stopped before the stream ends")
  assert.match(await h.systemPrompt(), /this step's output has repeated/)
})

test("the user's own prompt is not model output", async () => {
  const h = await createHarness()
  const prompt =
    "Refactor the tokenizer so it records the delimiter position on every scan, " +
    "then re-run the parser suite and report the two failing assertions with their " +
    "line numbers. Do not change the public API."

  for (let turn = 1; turn <= 5; turn++) {
    await h.message("user", `msg_user_${turn}`)
    await h.part("text", prompt, `prt_prompt_${turn}`)
    await h.message("assistant", `msg_assistant_${turn}`)
    await h.step("stop", { reasoning: 0, output: 20 })
  }

  // Five identical prompts with no assistant text at all: if the prompt were
  // counted, the answer channel would say the model repeated itself.
  assert.equal(await h.systemPrompt(), "")
})

test("a delta on a field the guard does not judge is ignored", async () => {
  const h = await createHarness()

  for (let i = 0; i < 900; i++) {
    await h.event({
      type: "message.part.delta",
      properties: {
        sessionID: h.sessionID,
        messageID: "msg_1",
        partID: "prt_time",
        field: "time",
        delta: "Go. ",
      },
    })
  }

  assert.deepEqual(h.aborts, [])
  assert.equal(await h.systemPrompt(), "")
})

test("a request that is not the agent's own does not eat the note", async () => {
  const h = await createHarness()
  const answer =
    "The failure is in `scan()`: it advances past the delimiter without recording the " +
    "position, so every later column on the same line is off by one. The parser itself " +
    "is correct and needs no change; the fix is two lines in the scanner."

  await h.part("text", answer, "prt_a1")
  await h.step("stop", { reasoning: 0, output: 40 })
  await h.part("text", answer, "prt_a2")
  await h.step("stop", { reasoning: 0, output: 40 })

  // The host makes more than one request per turn, and one of them is the title
  // generator (observed on opencode 1.19.6: `system.transform` fired for "You
  // are a title generator" before the agent's own request). Consuming the note
  // on the first request handed it to a model that could not act on it.
  assert.match(await h.systemPrompt(), /consecutive answers/, "first request")
  assert.match(await h.systemPrompt(), /consecutive answers/, "the agent's request")
})

test("a snapshot after the deltas does not count the same text twice", async () => {
  const h = await createHarness()
  const units = 600
  const text = "Go. ".repeat(units)

  for (let i = 0; i < units; i++) await h.delta("text", "Go. ", "prt_mixed")
  // The host closes the part with a snapshot of everything it streamed. If the
  // snapshot were appended again the total would be 4800 and the abort at 4096
  // would fire; the real total is 2400, one advisory, no abort.
  await h.part("text", text, "prt_mixed")

  assert.deepEqual(h.aborts, [])
  assert.match(await h.systemPrompt(), /this step's output has repeated/)
  assert.match(await h.systemPrompt(), /repeated/, "one note per repetition, not one per chunk")
  await h.beginStep()
  assert.equal(await h.systemPrompt(), "", "and it stops at the next step")
})
