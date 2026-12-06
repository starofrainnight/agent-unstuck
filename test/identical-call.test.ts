import assert from "node:assert/strict"
import { test } from "node:test"
import { failed, createHarness } from "./harness"

const COMMAND = "cd /repo && rtk grep -nE '^(Final|Union)' src/main.c"

/**
 * The reported incident: 488 tool calls, 381 of them byte-identical, one tool
 * call per assistant message, no file ever changed.
 *
 * OpenCode's built-in check looks for three identical calls inside a single
 * assistant message. With one call per message it never sees them. This test
 * reproduces that shape and asserts the guard does not depend on message
 * boundaries at all — it counts at the tool boundary.
 */
test("identical shell calls are stopped even when every call is its own message", async () => {
  const h = await createHarness()

  let blocked = 0
  let executed = 0
  let firstError = ""

  for (let attempt = 0; attempt < 381; attempt++) {
    const result = await h.call(
      "bash",
      // The description changes every time, as it did in the incident.
      { command: COMMAND, description: `attempt ${attempt}: search for the marker` },
      { output: "src/main.c:412:  // Final pass, union layout\nsame 41 lines" },
    )
    if (result.blocked) {
      blocked += 1
      if (!firstError) firstError = result.error
    } else {
      executed += 1
    }
  }

  assert.equal(executed, 2, "two runs are allowed: the first, and the advisory run")
  assert.equal(blocked, 379, "every later attempt is refused")

  assert.match(firstError, /agent-unstuck stopped this call/)
  assert.match(firstError, /identical `bash` call repeated 3×/)
  assert.match(firstError, /Do this instead/)
})

test("the second identical call warns without stopping", async () => {
  const h = await createHarness()

  const first = await h.call("bash", { command: COMMAND }, { output: "same" })
  assert.equal(first.blocked, false)
  assert.doesNotMatch(first.output, /\[agent-unstuck\]/)

  const second = await h.call("bash", { command: COMMAND }, { output: "same" })
  assert.equal(second.blocked, false, "advisory, not a block")
  assert.match(second.output, /\[agent-unstuck\] identical `bash` call repeated 2×/)
  assert.match(second.output, /next:/)
})

test("a real edit resets the counter", async () => {
  const h = await createHarness()

  await h.call("bash", { command: "python3 run.py" }, failed())
  await h.call("bash", { command: "python3 run.py" }, failed())

  const write = await h.call("write", {
    filePath: `${h.directory}/run.py`,
    content: "print('changed')",
  })
  assert.equal(write.blocked, false)

  const after = await h.call("bash", { command: "python3 run.py" }, { output: "ok" })
  assert.equal(after.blocked, false, "the retest after a real change is legitimate")
})

test("rewriting a file with identical bytes is not progress", async () => {
  const h = await createHarness()
  const filePath = `${h.directory}/run.py`
  const content = "print('same')"

  await h.call("write", { filePath, content })
  await h.call("write", { filePath, content })

  await h.call("bash", { command: "python3 run.py" }, failed())
  await h.call("bash", { command: "python3 run.py" }, failed())
  // A no-op rewrite must not launder the repetition.
  await h.call("write", { filePath, content })

  const third = await h.call("bash", { command: "python3 run.py" }, failed())
  assert.equal(third.blocked, true)
})

test("a new user turn clears the accusation", async () => {
  const h = await createHarness()

  await h.call("bash", { command: "git status" }, { output: "clean" })
  await h.call("bash", { command: "git status" }, { output: "clean" })
  await h.turn()
  const after = await h.call("bash", { command: "git status" }, { output: "clean" })
  assert.equal(after.blocked, false)
})

test("setup retries are exempt while their output is not", async () => {
  const h = await createHarness()

  for (let attempt = 0; attempt < 6; attempt++) {
    const result = await h.call(
      "bash",
      { command: "npm install left-pad" },
      attempt < 5 ? failed({ output: `network error ${attempt}` }) : { output: "added 1 package" },
    )
    assert.equal(result.blocked, false, "a flaky install may be retried")
  }
})

test("renaming the probe script does not escape detection of the same command", async () => {
  const h = await createHarness()

  for (let index = 1; index <= 5; index++) {
    await h.call("bash", { command: `python3 probe_${index}.py` }, failed())
  }
  // probe_1..probe_5 normalize to the same identity, so this is one action
  // repeated five times, not five actions.
  const result = await h.call("bash", { command: "python3 probe_6.py" }, failed())
  assert.equal(result.blocked, true)
})
