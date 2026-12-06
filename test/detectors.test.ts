import assert from "node:assert/strict"
import { test } from "node:test"
import { evaluate } from "../src/detect"
import { actionCycle } from "../src/detectors/action-cycle"
import { failureStreak } from "../src/detectors/failure-streak"
import { readStagnation } from "../src/detectors/read-stagnation"
import { repeatTest } from "../src/detectors/repeat-test"
import { sameOutput } from "../src/detectors/same-output"
import { timeoutLoop } from "../src/detectors/timeout-loop"
import { context, rec } from "./fixtures"

test("action-cycle finds a period no fixed-length check would guess", () => {
  const members = ["write", "build", "lint", "run"]
  const rounds = (count: number) =>
    Array.from({ length: count }, () =>
      members.map((member) => rec({ key: `bash\u0000${member}`, label: `${member} step` })),
    ).flat()

  // Five complete rounds: advisory, because the block threshold is six.
  const advisory = actionCycle.evaluate(
    context(rounds(5).slice(0, -1), rec({ key: "bash\u0000run", label: "run step" })),
  )
  assert.equal(advisory?.severity, "advisory")
  assert.equal(advisory?.observed, 5)

  // Six rounds done and a seventh starting: stop it.
  const blocked = actionCycle.evaluate(
    context(rounds(6), rec({ key: "bash\u0000write", label: "write step" })),
  )
  assert.equal(blocked?.severity, "block")
  assert.equal(blocked?.observed, 6)
  assert.match(blocked?.summary ?? "", /length 4 repeated 6×/)
})

test("action-cycle ignores a period of one, which identical-call owns", () => {
  const history = Array.from({ length: 8 }, () => rec({ key: "bash\u0000same" }))
  const detection = actionCycle.evaluate(context(history, rec({ key: "bash\u0000same" })))
  assert.equal(detection, null)
})

test("action-cycle treats a content change as progress", () => {
  const history = [
    rec({ key: "bash\u0000write", epoch: 0 }),
    rec({ key: "bash\u0000build", epoch: 0 }),
    rec({ key: "bash\u0000write", epoch: 1 }),
    rec({ key: "bash\u0000build", epoch: 1 }),
    rec({ key: "bash\u0000write", epoch: 2 }),
    rec({ key: "bash\u0000build", epoch: 2 }),
  ]
  const detection = actionCycle.evaluate(
    context(history, rec({ key: "bash\u0000write", epoch: 3 })),
  )
  assert.equal(detection, null)
})

test("same-output catches varying wrappers around one unchanged answer", () => {
  const outputHash = "deadbeefcafe"
  const history = Array.from({ length: 5 }, (_, index) =>
    rec({
      key: `bash\u0000probe${index}`,
      subject: `python3 check_${index}.py`,
      outputHash,
    }),
  )
  const detection = sameOutput.evaluate(context(history, rec({ key: "bash\u0000next" })))
  assert.equal(detection?.severity, "block")
  assert.equal(detection?.observed, 5)
  assert.match(detection?.evidence[1] ?? "", /check_0\.py/)
})

test("same-output defers to identical-call when the command never varies", () => {
  const outputHash = "deadbeefcafe"
  const history = Array.from({ length: 6 }, () =>
    rec({ key: "bash\u0000same", subject: "git status", outputHash }),
  )
  assert.equal(sameOutput.evaluate(context(history, rec({ key: "bash\u0000same" }))), null)
})

test("same-output does not hand a bash verdict to another tool", () => {
  const outputHash = "deadbeefcafe"
  const history = Array.from({ length: 5 }, (_, index) =>
    rec({ key: `bash\u0000probe${index}`, subject: `python3 check_${index}.py`, outputHash }),
  )

  const reading = rec({ tool: "read", intent: "investigate", subject: "README.md" })
  assert.equal(sameOutput.evaluate(context(history, reading)), null)
})

test("same-output never stops a write", () => {
  const outputHash = "deadbeefcafe"
  const history = Array.from({ length: 5 }, (_, index) =>
    rec({ key: `bash\u0000probe${index}`, subject: `python3 check_${index}.py`, outputHash }),
  )

  // The evidence said "stop writing new probe scripts"; the action that follows
  // must not itself be stopped when it is the fix.
  const editing = rec({ tool: "bash", intent: "write", subject: "sed -i s/a/b/ solution.c" })
  assert.equal(sameOutput.evaluate(context(history, editing)), null)
})

test("repeat-test warns on the rerun and blocks the third run", () => {
  const first = rec({ intent: "test", key: "bash\u0000test", epoch: 3 })
  const second = rec({ intent: "test", key: "bash\u0000test", epoch: 3 })
  const third = rec({ intent: "test", key: "bash\u0000test", epoch: 3 })

  const advisory = repeatTest.evaluate(context([first], second))
  assert.equal(advisory?.severity, "advisory")
  assert.equal(advisory?.observed, 2)

  const blocked = repeatTest.evaluate(context([first, second], third))
  assert.equal(blocked?.severity, "block")
  assert.equal(blocked?.observed, 3)
})

test("repeat-test allows a rerun after the code changed", () => {
  const history = [rec({ intent: "test", key: "bash\u0000test", epoch: 3 })]
  const pending = rec({ intent: "test", key: "bash\u0000test", epoch: 4 })
  assert.equal(repeatTest.evaluate(context(history, pending)), null)
})

test("failure-streak reports thrash, not repetition", () => {
  const history = ["gcc a.c", "cc a.c", "clang a.c", "make"].map((subject, index) =>
    rec({ key: `bash\u0000f${index}`, subject, ok: false }),
  )
  const detection = failureStreak.evaluate(
    context(history, rec({ key: "bash\u0000f9", subject: "tcc a.c" })),
  )
  assert.equal(detection?.severity, "block")
  assert.equal(detection?.observed, 5)
  assert.match(detection?.evidence[1] ?? "", /4 distinct input/)
})

test("timeout-loop needs the same command timing out repeatedly", () => {
  const history = [0, 1].map(() => rec({ key: "bash\u0000slow", timedOut: true }))
  const detection = timeoutLoop.evaluate(context(history, rec({ key: "bash\u0000slow" })))
  assert.ok(detection)
  assert.equal(detection?.severity, "block")
})

test("read-stagnation blocks only at twice the advisory limit", () => {
  const reads = Array.from({ length: 7 }, (_, index) =>
    rec({ intent: "investigate", key: `read\u0000${index}` }),
  )
  const advisory = readStagnation.evaluate(
    context(reads, rec({ intent: "investigate", key: "read\u0000next" })),
  )
  assert.equal(advisory?.severity, "advisory")
  assert.equal(advisory?.observed, 8)

  const many = Array.from({ length: 23 }, (_, index) =>
    rec({ intent: "investigate", key: `read\u0000${index}` }),
  )
  const blocked = readStagnation.evaluate(
    context(many, rec({ intent: "investigate", key: "read\u0000next" })),
  )
  assert.equal(blocked?.severity, "block")
  assert.equal(blocked?.observed, 24)
})

test("read-stagnation is silent once the phase is verification", () => {
  const many = Array.from({ length: 40 }, (_, index) =>
    rec({ intent: "investigate", key: `read\u0000${index}` }),
  )
  const ctx = context(many, rec({ intent: "investigate", key: "read\u0000next" }))
  ctx.phase = "verify"
  assert.deepEqual(evaluate(ctx, [readStagnation]), [])
})

test("a write resets the read-only streak", () => {
  const history = Array.from({ length: 30 }, (_, index) =>
    rec({ intent: index === 29 ? "write" : "investigate", key: `k${index}` }),
  )
  assert.equal(readStagnation.evaluate(context(history, rec({ intent: "investigate" }))), null)
})
