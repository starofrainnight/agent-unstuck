import assert from "node:assert/strict"
import { test } from "node:test"
import { readOutcome } from "../src/outcome"

/**
 * Every detector downstream of failure and timeout needs this to be right, and
 * the fail-open direction is a deliberate choice: an unknown outcome must count
 * as success, otherwise a metadata change would start blocking healthy agents.
 */

test("an exit code in metadata is believed", () => {
  assert.equal(readOutcome({ output: "boom", metadata: { exit: 1 } }).ok, false)
  assert.equal(readOutcome({ output: "fine", metadata: { exit: 0 } }).ok, true)
  assert.equal(readOutcome({ output: "boom", metadata: { exitCode: 127 } }).exitCode, 127)
})

test("nested metadata is read too", () => {
  assert.equal(readOutcome({ output: "", metadata: { metadata: { exit: 2 } } }).ok, false)
})

test("an exit code in the text is used when metadata is silent", () => {
  const outcome = readOutcome({ output: "Command failed with exit code 1" })
  assert.equal(outcome.ok, false)
  assert.equal(outcome.exitCode, 1)
})

test("an unknown outcome counts as success", () => {
  assert.equal(readOutcome({ output: "all good" }).ok, true)
  assert.equal(readOutcome({}).exitCode, null)
})

test("timeouts are recognized from metadata and from text", () => {
  assert.equal(readOutcome({ output: "", metadata: { timedOut: true } }).timedOut, true)
  assert.equal(readOutcome({ output: "Operation timed out after 30s" }).timedOut, true)
  assert.equal(readOutcome({ output: "finished" }).timedOut, false)
})

test("the host's placeholder for silence is silence, not an answer", () => {
  // Measured on the live host: a bash call that prints nothing arrives as this
  // exact string. Hashing it made three unrelated silent commands look like one
  // answer repeated, so it is emptied here and keeps the empty-output guard in
  // `same-output` working.
  assert.equal(readOutcome({ output: "(no output)" }).output, "")
  assert.equal(readOutcome({ output: "" }).output, "")
  assert.equal(readOutcome({ output: "read it" }).output, "read it")
})
