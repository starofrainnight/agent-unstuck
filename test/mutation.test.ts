import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { applyMutation, createMutationTracker } from "../src/record"

/**
 * A shell command writes inside itself, so the only way to know whether the
 * workspace moved is to re-read what it named. These check what the tracker
 * recognises as a target and what it deliberately ignores.
 */

const workspace = (): string => mkdtempSync(join(tmpdir(), "agent-unstuck-mutation-"))

test("a redirect is a mutation, and identical bytes are not", () => {
  const dir = workspace()
  const tracker = createMutationTracker()
  writeFileSync(join(dir, "solution.c"), "int main() { return 1; }")

  const write = (command: string): boolean =>
    applyMutation(tracker, "bash", { command }, dir)

  assert.equal(write("printf 'x' > solution.c"), true, "the first sighting is a change")
  assert.equal(write("printf 'x' > solution.c"), false, "the same bytes are not progress")

  writeFileSync(join(dir, "solution.c"), "int main() { return 2; }")
  assert.equal(write("printf 'x' > solution.c"), true, "different bytes are progress")
})

test("a heredoc target is a mutation, its terminator is not", () => {
  const dir = workspace()
  const tracker = createMutationTracker()
  writeFileSync(join(dir, "hdbg_test.go"), "package backend")

  const command = "cd /tmp && cat > hdbg_test.go <<'EOF'\npackage backend\nEOF"
  assert.equal(applyMutation(tracker, "bash", { command }, dir), true)
  assert.equal(applyMutation(tracker, "bash", { command }, dir), false)
})

test("sed only writes when it is in place", () => {
  const dir = workspace()
  const tracker = createMutationTracker()
  writeFileSync(join(dir, "a.c"), "int a;")
  writeFileSync(join(dir, "b.c"), "int b;")

  assert.equal(
    applyMutation(tracker, "bash", { command: "sed 's/a/b/' b.c" }, dir),
    false,
    "without -i sed prints what it would write",
  )
  assert.equal(
    applyMutation(tracker, "bash", { command: "sed -i 's/a/b/' a.c" }, dir),
    true,
    "the operand is re-read",
  )
})

test("removal counts, and a command that writes nothing does not", () => {
  const dir = workspace()
  const tracker = createMutationTracker()
  mkdirSync(join(dir, "src"))
  writeFileSync(join(dir, "src", "gone.c"), "int gone;")

  assert.equal(applyMutation(tracker, "bash", { command: "grep -rn gone ." }, dir), false)
  assert.equal(applyMutation(tracker, "bash", { command: "rm -f src/gone.c" }, dir), true)
})

test("a relative tool path resolves against the session directory", () => {
  const dir = workspace()
  const tracker = createMutationTracker()

  const write = (content: string): boolean =>
    applyMutation(tracker, "write", { filePath: "notes/draft.md", content }, dir)

  mkdirSync(join(dir, "notes"))
  writeFileSync(join(dir, "notes", "draft.md"), "first")
  assert.equal(write("first"), true)
  assert.equal(write("first"), false, "rewriting the same draft is not progress")
  assert.equal(write("second"), true)
})
