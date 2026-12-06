import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { createHarness } from "./harness"
import { tempDir } from "./temp"

/**
 * End-to-end checks that the guard is auditable and honest about what it did.
 * A guard that fires invisibly cannot be trusted or tuned.
 */

test("the incident leaves an auditable trace and a readable report", async () => {
  const traceDir = tempDir("agent-unstuck-trace-")
  const h = await createHarness({ config: { trace: true, "trace-dir": traceDir } })

  for (let attempt = 0; attempt < 12; attempt++) {
    await h.call("bash", { command: "git status" }, { output: "clean" })
  }
  await h.event({ type: "session.idle", properties: { sessionID: h.sessionID } })

  const file = join(traceDir, `${h.sessionID}.jsonl`)
  assert.ok(existsSync(file), "a trace file exists")

  const lines = readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line))
  const blocks = lines.filter((line) => line.kind === "block")
  assert.equal(blocks.length, 10)
  assert.equal(blocks[0].detector, "identical-call")
  assert.ok(blocks[0].evidence.length >= 3, "evidence is recorded, not just a verdict")
  assert.ok(blocks[0].actions.length >= 3, "the suggested fix is recorded too")

  const json = execFileSync(
    process.execPath,
    [join(process.cwd(), "bin", "agent-unstuck.mjs"), "--dir", traceDir, "--json"],
    { encoding: "utf8" },
  )
  const sessions = JSON.parse(json)
  assert.equal(sessions.length, 1)
  assert.equal(sessions[0].blocks, 10)
  // Ten blocks plus the advisory that preceded the third attempt.
  assert.equal(sessions[0].byDetector["identical-call"], 11)
})

test("a shell-driven edit counts as progress, a no-op touch does not", async () => {
  const h = await createHarness()
  const filePath = join(h.directory, "solution.c")
  writeFileSync(filePath, "int main() { return 1; }")

  await h.call("bash", { command: "make" }, { output: "error: return type" })
  await h.call("bash", { command: "make" }, { output: "error: return type" })

  // The edit happened through the shell, so only the file event can see it.
  await h.event({ type: "file.edited", properties: { file: filePath } })
  const afterEdit = await h.call("bash", { command: "make" }, { output: "error: return type" })
  assert.equal(afterEdit.blocked, false, "the retest after a real change is allowed")

  // Rewriting identical bytes and touching the file again is not progress.
  writeFileSync(filePath, "int main() { return 1; }")
  await h.event({ type: "file.edited", properties: { file: filePath } })

  const warn = await h.call("bash", { command: "make" }, { output: "error: return type" })
  const stop = await h.call("bash", { command: "make" }, { output: "error: return type" })
  assert.equal(warn.blocked, false)
  assert.match(warn.output, /\[agent-unstuck\] identical `bash` call repeated 2×/)
  assert.equal(stop.blocked, true)
})

test("an internal error never blocks the agent", async () => {
  const h = await createHarness()
  const warnings: string[] = []
  const original = console.warn
  console.warn = (message: string) => warnings.push(String(message))
  try {
    // A tool call with no arguments at all exercises the defensive paths.
    const result = await h.call("bash", {} as Record<string, unknown>, { output: "" })
    assert.equal(result.blocked, false)
  } finally {
    console.warn = original
  }
})

test("a multi-file edit session is not one repeated answer", async () => {
  const h = await createHarness()
  const files = [
    "README.md",
    "docs/architecture.md",
    "docs/index.md",
    "internal/backend/header.go",
    "cmd/suckc/main.go",
    "internal/backend/header_test.go",
  ]

  /*
   * OpenCode's `edit` answers every call with the same sentence, whatever the
   * file, so hashing that sentence made six unrelated edits read as one answer
   * repeated — the shape that blocked and finally aborted a documentation sync.
   */
  for (const name of files) {
    const result = await h.call(
      "edit",
      { filePath: join(h.directory, name), oldString: "old", newString: `new ${name}` },
      { output: "Edit applied successfully." },
    )
    assert.equal(result.blocked, false, `${name} was stopped`)
    assert.doesNotMatch(result.output, /same output/, `${name} drew a same-output note`)
  }
})

test("a suite rerun after a new test file is a different test", async () => {
  const h = await createHarness()

  /*
   * The shape that was blocked in a real session: the agent writes its probe as
   * a heredoc through `bash`, which OpenCode does not report as `file.edited`.
   * The bytes under test moved every round, so every rerun was a new test —
   * and the evidence claiming "no file changed" was simply wrong.
   */
  for (let round = 0; round < 4; round += 1) {
    const name = `probe_${round}_test.go`
    writeFileSync(join(h.directory, name), `package backend // round ${round}`)
    const created = await h.call("bash", { command: `cat > ${name} <<'EOF'\npackage backend\nEOF` })
    assert.equal(created.blocked, false, `round ${round}: the new test file was stopped`)

    const run = await h.call("bash", { command: "go test ./internal/backend/" }, { output: "ok" })
    assert.equal(run.blocked, false, `round ${round}: the rerun was stopped`)
    assert.doesNotMatch(run.output, /test target unchanged/, `round ${round}: the rerun drew a note`)
  }
})

test("a suite rerun with nothing changed is still the same test", async () => {
  const h = await createHarness()
  // Distinct commands, so identical-call stays out of the verdict: what fires
  // here has to be repeat-test's reading of the workspace, not a command match.
  const commands = [
    "go test ./internal/backend/",
    "go test ./internal/backend/ -count=1",
    "go test ./internal/backend -run TestHeader",
  ]

  const results = []
  for (const command of commands) {
    results.push(await h.call("bash", { command }, { output: "ok" }))
  }

  assert.equal(results[2].blocked, true, "the third run of an unchanged suite is refused")
  assert.match(results[2].error, /test target unchanged/)
  assert.match(results[1].output, /test target unchanged/, "the second run warns first")
})

test("silent commands are not one repeated answer", async () => {
  const h = await createHarness()

  // OpenCode reports "no output" for a command that printed nothing. Those
  // share a string but not a result, and an advisory claiming they were "the
  // same output" teaches the model to ignore the channel. Four calls, so the
  // fourth sees three silent records and would clear the `advise-at: 3` bar.
  for (const command of [
    "printf 'echo run' > probe0_test.sh",
    "printf 'echo run' > probe1_test.sh",
    "printf 'echo run' > probe2_test.sh",
    "printf 'echo run' > probe3_test.sh",
  ]) {
    const result = await h.call("bash", { command }, {
      output: "(no output)",
      metadata: { output: "(no output)", exit: 0, truncated: false },
    })
    assert.equal(result.blocked, false, `${command} was stopped`)
    assert.doesNotMatch(result.output, /same output/, `${command} drew a same-output note`)
  }
})

test("two identical oversized outputs are one answer", async () => {
  /*
   * `check0.py` / `check1.py` normalize to one key, so `identical-call` would
   * answer first, and a truncated capture draws the `truncation` advisory on
   * every call, which outranks this one. Both are switched off: the question
   * here is the identity of an oversized answer, and the commands are genuinely
   * different so nothing else has a claim on the call.
   */
  const h = await createHarness({
    config: { detectors: { "identical-call": false, truncation: false } },
  })

  /*
   * Measured on the live host: past the capture limit the display string is
   * only `...output truncated... Full output saved to: <path>`, and the path
   * carries a per-call id. Hashing that rendering gave every oversized answer a
   * unique identity, so the detector was blind exactly where outputs were too
   * long to compare by eye. The payload (`metadata.output`) is what the command
   * printed, and it is the same for the same failure.
   */
  const captured = `${"building package github.com/example/project/internal/backend\n".repeat(600)}`

  // Four calls: the fourth is the first one whose window already holds three
  // identical captures, which is what `advise-at: 3` counts.
  for (let round = 0; round < 4; round += 1) {
    const result = await h.call(
      "bash",
      { command: ["go run ./cmd/probe", "python3 tools/probe.py", "./probe.sh", "make verify"][round]! },
      {
        output: `...output truncated...\n\nFull output saved to: /home/sorn/.local/share/opencode/tool-output/tool_${round}AAA\n\n`,
        metadata: { output: captured, exit: 0, truncated: true, outputPath: `/home/sorn/.local/share/opencode/tool-output/tool_${round}AAA` },
      },
    )
    assert.equal(result.blocked, false, `round ${round} was stopped at an advisory threshold`)
    if (round === 3) {
      assert.match(result.output, /same output/, "the third identical capture drew no note")
    }
  }
})
