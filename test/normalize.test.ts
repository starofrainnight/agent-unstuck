import assert from "node:assert/strict"
import { test } from "node:test"
import { hashAnswer, normalizeCall, normalizeCommand, normalizeOutput } from "../src/normalize"

/**
 * Normalization is the difference between a guard and a guard-shaped decoration:
 * without it, one renamed file resets every counter. These tests pin both
 * directions — noise must collapse, real differences must survive.
 */

test("same heredoc body normalizes to the same command", () => {
  const a = "cat > check.py <<'PY'\nprint('hello')\nPY"
  const b = "cat > check.py <<'PY'\nprint('hello')\nPY"
  assert.equal(normalizeCommand(a), normalizeCommand(b))
})

test("different heredoc body normalizes differently", () => {
  const a = "cat > check.py <<'PY'\nprint('hello')\nPY"
  const b = "cat > check.py <<'PY'\nprint('goodbye')\nPY"
  assert.notEqual(normalizeCommand(a), normalizeCommand(b))
})

test("copy-paste counters in file names collapse", () => {
  assert.equal(
    normalizeCommand("gcc check_forward12.c -o check_forward12"),
    normalizeCommand("gcc check_forward13.c -o check_forward13"),
  )
  assert.equal(normalizeCommand("python3 run_7.py"), normalizeCommand("python3 run_8.py"))
})

test("meaningful numbers are preserved", () => {
  assert.notEqual(normalizeCommand("python3 x.py"), normalizeCommand("python2 x.py"))
  assert.equal(normalizeCommand("sha256sum a.txt").includes("sha256"), true)
  // A bare argument number is not a copy-paste counter.
  assert.notEqual(normalizeCommand("tail -3 log.txt"), normalizeCommand("tail -5 log.txt"))
})

test("whitespace and trailing separators do not change identity", () => {
  assert.equal(normalizeCommand("  ls   -la ;  "), normalizeCommand("ls -la"))
})

test("model prose never contributes to the action identity", () => {
  const a = normalizeCall("bash", { command: "npm test", description: "Run the suite" })
  const b = normalizeCall("bash", { command: "npm test", description: "Verify nothing broke" })
  assert.equal(a.key, b.key)
})

test("behavioral argument changes do change identity", () => {
  const a = normalizeCall("bash", { command: "npm test", timeout: 1000 })
  const b = normalizeCall("bash", { command: "npm test", timeout: 60000 })
  assert.notEqual(a.key, b.key)
})

test("argument order does not change the identity of an unknown tool", () => {
  // The generic path serializes the filtered arguments with sorted keys: an MCP
  // tool called with `{query, limit}` and then `{limit, query}` is the same call.
  const a = normalizeCall("mcp_search", { query: "x", limit: 10 })
  const b = normalizeCall("mcp_search", { limit: 10, query: "x" })
  assert.equal(a.key, b.key)
})

test("write identity includes content, not just the path", () => {
  const a = normalizeCall("write", { filePath: "/tmp/a.c", content: "int a;" })
  const b = normalizeCall("write", { filePath: "/tmp/a.c", content: "int b;" })
  assert.notEqual(a.key, b.key)
})

test("output normalization strips line numbers but keeps the message", () => {
  const a = normalizeOutput("a.c:170:3: error: expected ';' before '}'")
  const b = normalizeOutput("a.c:12:9: error: expected ';' before '}'")
  assert.equal(a, b)
})

test("output normalization strips timings, temp paths and addresses", () => {
  const a = normalizeOutput("done in 1.23s (/tmp/abc123) at 0xdeadbeef")
  const b = normalizeOutput("done in 45ms (/tmp/xyz987) at 0x12345678")
  assert.equal(a, b)
})

test("output normalization keeps genuinely different errors apart", () => {
  const a = normalizeOutput("a.c:1:1: error: undefined symbol 'foo'")
  const b = normalizeOutput("a.c:1:1: error: syntax error at end of input")
  assert.notEqual(a, b)
})

test("compiler source gutters are stripped", () => {
  assert.equal(
    normalizeOutput("  172 |   return x;\n      |          ^"),
    normalizeOutput("   4 |   return x;\n      |          ^"),
  )
})

test("an answer's identity carries the facts the text cannot", () => {
  const text = "FAIL: TestHeader (0.12s)"
  const pass = hashAnswer({ output: text, exitCode: 0, truncated: false })
  const fail = hashAnswer({ output: text, exitCode: 1, truncated: false })

  // Same words, different verdict: a passing run is not the failed one repeated.
  assert.notEqual(pass, fail)
  assert.equal(pass, hashAnswer({ output: text, exitCode: 0, truncated: false }))
})

test("a cut capture is not the full output it was cut from", () => {
  const text = "building package"
  assert.notEqual(
    hashAnswer({ output: text, exitCode: 0, truncated: true }),
    hashAnswer({ output: text, exitCode: 0, truncated: false }),
  )
})

test("an empty answer has no identity at all", () => {
  // `same-output` reads this as "nothing was returned" and stays quiet; a hash of
  // the empty string would turn silence back into an answer to compare.
  assert.equal(hashAnswer({ output: "", exitCode: 0, truncated: false }), "")
})
