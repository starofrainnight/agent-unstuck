import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { createHarness } from "./harness"

/**
 * End-to-end checks that the guard is auditable and honest about what it did.
 * A guard that fires invisibly cannot be trusted or tuned.
 */

test("the incident leaves an auditable trace and a readable report", async () => {
  const traceDir = mkdtempSync(join(tmpdir(), "agent-unstuck-trace-"))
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
