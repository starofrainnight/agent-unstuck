import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

import { DEFAULT_DETECTORS } from "../src/config"

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return sources(path)
    return entry.name.endsWith(".ts") ? [path] : []
  })
}

/**
 * `tunable(config, "<detector>", "<key>", fallback)` call sites.
 *
 * The definition itself does not match: its parameters are identifiers, not
 * string literals.
 */
function tunedKeys(): Set<string> {
  const keys = new Set<string>()
  for (const file of sources(join(ROOT, "src"))) {
    for (const match of readFileSync(file, "utf8").matchAll(
      /tunable\(\s*config\s*,\s*"([^"]+)"\s*,\s*"([^"]+)"/g,
    )) {
      keys.add(`${match[1]}:${match[2]}`)
    }
  }
  return keys
}

/**
 * A `tuning` key is a promise: the defaults enumerate it, the example file
 * writes it out, and an operator who changes it expects a different verdict.
 * `mergeDetector` copies any key the defaults list, so an unread key is
 * silently accepted and silently ignored — the worst of both worlds. Both
 * directions are checked: no dead default, and no read of a key the defaults do
 * not carry, which would let `tunable`'s fallback mask a typo.
 */
test("every tuning key in the defaults is read, and every read key is in the defaults", () => {
  const declared = new Set<string>()
  for (const [id, detector] of Object.entries(DEFAULT_DETECTORS)) {
    for (const key of Object.keys(detector.tuning ?? {})) declared.add(`${id}:${key}`)
  }

  const read = tunedKeys()
  const unread = [...declared].filter((key) => !read.has(key)).sort()
  const undeclared = [...read].filter((key) => !declared.has(key)).sort()

  assert.deepEqual(unread, [], "these tuning keys are documented but nothing reads them")
  assert.deepEqual(undeclared, [], "these keys are read but absent from the defaults")
})
