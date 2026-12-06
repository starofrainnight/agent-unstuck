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

/** The shape every key in the file must have: `trace-dir`, not `traceDir`. */
const KEBAB = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/

interface Resolution {
  sessionPasses: number
  warnings: string[]
}

/** Resolve a project with the given files under `.opencode/`. */
function resolve(files: Record<string, string>): Resolution {
  const directory = mkdtempSync(join(tmpdir(), "agent-unstuck-config-"))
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
    "agent-unstuck.jsonc": '{\n  // one free pass while tuning\n  "session-passes": 2,\n}\n',
  })

  assert.equal(sessionPasses, 2)
  assert.deepEqual(warnings, [], "a config that parses must not warn")
})

test("the old name is not read: one file, one name", () => {
  const { sessionPasses, warnings } = resolve({ "unstuck.json": '{ "session-passes": 3 }' })

  assert.equal(
    sessionPasses,
    0,
    "a guard that honours two file names has two answers to `which file is it using?`",
  )
  assert.deepEqual(
    warnings,
    [],
    "the old file is not the config, so there is nothing to warn about",
  )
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
    detectors: Record<string, { "advise-at": number; "block-at": number; "abort-at"?: number }>
  }

  const drifted = DETECTOR_IDS.filter((id) => {
    const example = parsed.detectors[id]
    const actual = DEFAULT_DETECTORS[id]
    return (
      example === undefined ||
      example["advise-at"] !== actual.adviseAt ||
      example["block-at"] !== actual.blockAt ||
      (example["abort-at"] ?? 0) !== (actual.abortAt ?? 0)
    )
  })

  assert.deepEqual(drifted, [], "the example must ship the numbers the code ships")
})

test("the example names everything the way the file format does", () => {
  // A camelCase key in the shipped example teaches a key the loader ignores:
  // `mergeDetector` drops what it does not know, so the mistake is silent.
  const example = readFileSync(join(ROOT, "examples", "agent-unstuck.jsonc"), "utf8")
  const parsed = parseJsonc(example) as { phase?: unknown }
  const notKebab = [...keysOf(parsed)].filter((key) => !KEBAB.test(key))

  assert.deepEqual(notKebab, [], "keys and detector ids are kebab-case, one spelling for both")
  assert.ok(
    typeof parsed.phase === "string" && KEBAB.test(parsed.phase),
    `the phase value is a name too, and \`${String(parsed.phase)}\` is not kebab-case`,
  )
})

test("every detector id is a kebab-case name", () => {
  // Ids travel further than the file: they are the keys an operator writes and
  // the labels the trigger log and `agent-unstuck report` print. One id that is
  // not kebab-case splits the vocabulary in three places at once.
  const notKebab = DETECTOR_IDS.filter((id) => !KEBAB.test(id))

  assert.deepEqual(notKebab, [])
})

/** Every object key in a parsed document, at any depth. */
function keysOf(value: unknown, into = new Set<string>()): Set<string> {
  if (Array.isArray(value)) {
    for (const item of value) keysOf(item, into)
    return into
  }
  if (value && typeof value === "object") {
    for (const [key, entry] of Object.entries(value)) {
      into.add(key)
      keysOf(entry, into)
    }
  }
  return into
}
