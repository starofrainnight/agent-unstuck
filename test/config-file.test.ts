import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve as resolvePath } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

import { DEFAULT_DETECTORS, DETECTOR_IDS, resolveConfig } from "../src/config"
import { parseJsonc } from "../src/jsonc"

const ROOT = resolvePath(dirname(fileURLToPath(import.meta.url)), "..")

/**
 * The configuration file is a public interface: its name, its format and its
 * precedence are what an operator edits. These tests pin the file itself rather
 * than the detector semantics, which `config.test.ts` covers through the
 * harness.
 */

interface Resolution {
  sessionPasses: number
  warnings: string[]
}

/** Resolve a project with the given files under `.opencode/`. */
function resolve(files: Record<string, string>): Resolution {
  const directory = mkdtempSync(join(tmpdir(), "unstuck-config-"))
  mkdirSync(join(directory, ".opencode"), { recursive: true })
  for (const [name, body] of Object.entries(files)) {
    writeFileSync(join(directory, ".opencode", name), body)
  }

  const warnings: string[] = []
  // `XDG_CONFIG_HOME` is redirected at the temp directory so the machine's own
  // global config cannot decide the result of a test about a project file.
  const config = resolveConfig({
    directory,
    env: { XDG_CONFIG_HOME: directory },
    warn: (message) => warnings.push(message),
  })
  return { sessionPasses: config.sessionPasses, warnings }
}

test("the current file name is read, comments and all", () => {
  const { sessionPasses, warnings } = resolve({
    "agent-unstuck.jsonc": '{\n  // one free pass while tuning\n  "sessionPasses": 2,\n}\n',
  })

  assert.equal(sessionPasses, 2)
  assert.deepEqual(warnings, [], "a config that parses must not warn")
})

test("the previous name is still read, and the warning names the rename", () => {
  const { sessionPasses, warnings } = resolve({ "unstuck.json": '{ "sessionPasses": 3 }' })

  assert.equal(sessionPasses, 3, "an existing install keeps its tuning")
  assert.ok(
    warnings.some((message) => message.includes("unstuck.json") && message.includes("agent-unstuck.jsonc")),
    "the operator is told which file to rename, not left to discover it",
  )
})

test("the current name wins when both files exist", () => {
  const { sessionPasses, warnings } = resolve({
    "agent-unstuck.jsonc": '{ "sessionPasses": 1 }',
    "unstuck.json": '{ "sessionPasses": 9 }',
  })

  assert.equal(sessionPasses, 1)
  assert.deepEqual(warnings, [], "the deprecated file is not even read, so it is not complained about")
})

test("a file holding only comments changes nothing", () => {
  const { sessionPasses, warnings } = resolve({
    "agent-unstuck.jsonc": '// every threshold is still the default\n',
  })

  assert.equal(sessionPasses, 0)
  assert.deepEqual(warnings, [])
})

test("the shipped example is the default configuration, with comments", () => {
  // An example that has drifted from the defaults teaches a new user the wrong
  // numbers, and a comment is not enough of a test.
  const parsed = parseJsonc(readFileSync(join(ROOT, "examples", "agent-unstuck.jsonc"), "utf8")) as {
    detectors: Record<string, { adviseAt: number; blockAt: number; abortAt?: number }>
  }

  const drifted = DETECTOR_IDS.filter((id) => {
    const example = parsed.detectors[id]
    const actual = DEFAULT_DETECTORS[id]
    return (
      example === undefined ||
      example.adviseAt !== actual.adviseAt ||
      example.blockAt !== actual.blockAt ||
      (example.abortAt ?? 0) !== (actual.abortAt ?? 0)
    )
  })

  assert.deepEqual(drifted, [], "the example must ship the numbers the code ships")
})
