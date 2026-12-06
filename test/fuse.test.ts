import assert from "node:assert/strict"
import { test } from "node:test"
import { createHarness } from "./harness"

/**
 * The block fuse.
 *
 * A block is a tool error, and an agent answers a tool error by calling again.
 * Left alone, a guard in front of a determined loop spends one model turn per
 * refusal — the same loop, with the guard paying the bill. The fuse stops the
 * session once the agent has clearly decided to keep retrying.
 */

const FAILING = { output: "1 failing", metadata: { exit: 1 } }

async function retry(h: Awaited<ReturnType<typeof createHarness>>, times: number, command: string) {
  const blocked: boolean[] = []
  for (let i = 0; i < times; i++) {
    blocked.push((await h.call("bash", { command }, FAILING)).blocked)
  }
  return blocked
}

test("a session that keeps retrying a blocked call is aborted, not scolded forever", async () => {
  const h = await createHarness()

  const blocked = await retry(h, 8, "npm test")

  // First two run; from the third on, each attempt is refused.
  assert.deepEqual(blocked.slice(0, 3), [false, false, true])
  assert.equal(h.aborts.length, 1, "one abort, not one per block")
  assert.equal(h.aborts[0], h.sessionID)
})

test("the fuse threshold is configurable, and 0 disables it", async () => {
  const off = await createHarness({ config: { "abort-after-blocks": 0 } })
  await retry(off, 12, "npm test")
  assert.equal(off.aborts.length, 0)

  const late = await createHarness({ config: { "abort-after-blocks": 10 } })
  await retry(late, 8, "npm test")
  assert.equal(late.aborts.length, 0, "eight blocks is still under ten")

  await retry(late, 4, "npm test")
  assert.equal(late.aborts.length, 1)
})

test("blocking a different action restarts the count", async () => {
  const h = await createHarness()

  // Alternating failures: each command's block streak is its own, so neither
  // reaches the fuse even though the total number of blocks is high.
  for (let round = 0; round < 5; round++) {
    await h.call("bash", { command: "npm test" }, FAILING)
    await h.call("bash", { command: "npm run build" }, FAILING)
  }

  assert.equal(h.aborts.length, 0)
})

test("an abort is recorded with its cause, and the block still reaches the agent", async () => {
  const h = await createHarness()
  const results = []
  for (let i = 0; i < 8; i++) results.push(await h.call("bash", { command: "npm test" }, FAILING))

  assert.match(results[7]?.error ?? "", /^agent-unstuck stopped this call/)
  assert.equal(h.aborts.length, 1)
})
