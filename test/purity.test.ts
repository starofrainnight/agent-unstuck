import assert from "node:assert/strict"
import { existsSync, readFileSync, readdirSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { test } from "node:test"
import { BEFORE_DETECTORS } from "../src/detectors"
import { context, rec } from "./fixtures"

/**
 * The detector layer must stay reusable outside the plugin.
 *
 * Two properties make that true, and both are invisible at runtime until
 * something depends on them:
 *
 *  1. **Purity.** A detector only reads. That is what lets a recorded session be
 *     replayed through the same rules to calibrate a threshold, and what makes
 *     "the guard would have fired here" a trustworthy statement.
 *  2. **No host imports.** The runtime graph must not reach `node:*` or the
 *     OpenCode SDK, so a plain script can import the rules without the plugin
 *     shell, the filesystem or a running server.
 *
 * Neither can be caught by behavior tests: a write to frozen state throws only
 * if something freezes it, and an import added one hop away breaks a consumer
 * that the test suite does not have.
 */

const ROOT = resolve(dirname(new URL(import.meta.url).pathname), "..")

/** Freeze a whole object graph so any write throws in strict mode. */
function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== "object") return value
  if (Object.isFrozen(value)) return value
  Object.freeze(value)
  for (const key of Object.getOwnPropertyNames(value)) {
    deepFreeze((value as Record<string, unknown>)[key])
  }
  return value
}

test("detectors only read: a frozen context is judged without a single write", () => {
  const key = "bash\u0000npm test"
  const history = [
    rec({ key, intent: "test", epoch: 1, outputHash: "same", label: "npm test" }),
    rec({ key, intent: "test", epoch: 1, outputHash: "same", label: "npm test" }),
    rec({ key: "read\u0000src/a.ts", intent: "investigate", label: "read src/a.ts" }),
  ]
  const pending = rec({ key, intent: "test", epoch: 1, outputHash: "same", label: "npm test" })
  const ctx = deepFreeze(context(history, pending))

  for (const detector of BEFORE_DETECTORS) {
    // Called directly, not through `evaluate`: that helper catches throws to
    // fail open, which would hide exactly the bug this test is for.
    assert.doesNotThrow(
      () => detector.evaluate(ctx),
      `${detector.id} must not write to the state it judges`,
    )
  }
})

test("the detector runtime graph imports no host module", () => {
  const seen = new Set<string>()
  const offenders: string[] = []
  const queue = [join(ROOT, "src", "detect.ts"), join(ROOT, "src", "detectors", "index.ts")]

  while (queue.length > 0) {
    const file = queue.pop()
    if (file === undefined || seen.has(file)) continue
    seen.add(file)

    for (const spec of valueImports(file)) {
      if (spec.startsWith("node:") || spec.startsWith("@opencode-ai/")) {
        offenders.push(`${file.replace(ROOT, ".")} imports ${spec}`)
        continue
      }
      if (!spec.startsWith(".")) continue
      const local = resolveLocal(file, spec)
      if (local !== undefined) queue.push(local)
    }
  }

  assert.deepEqual(offenders, [], `the rules must replay without the host:\n  ${offenders.join("\n  ")}`)
  assert.ok(seen.size >= 8, "the walk must have visited the detector graph")
})

test("the content primitives stay independent of the host", () => {
  // A library is welcome here: the policy is "do not hand-write what npm already
  // maintains" (`AGENTS.md`), and a pure function package does not make the
  // primitives less replayable. What would is `node:*` or the OpenCode SDK.
  const host = valueImports(join(ROOT, "src", "content.ts")).filter(
    (spec) => spec.startsWith("node:") || spec.startsWith("@opencode-ai/"),
  )

  assert.deepEqual(host, [], "the content primitives must run without a host")
})

test("no detector throws: a verdict is a return value, not an exception", () => {
  const files = [
    ...readdirSync(join(ROOT, "src", "detectors")).map((name) => join(ROOT, "src", "detectors", name)),
    join(ROOT, "src", "detect.ts"),
  ]
  for (const file of files) {
    if (!file.endsWith(".ts")) continue
    const source = readFileSync(file, "utf8")
    assert.ok(
      !/^\s*throw\b/m.test(source),
      `${file.replace(ROOT, ".")} must signal with a verdict, not an exception`,
    )
  }
})

/** Bare specifiers of the file's value imports (`import type` is erased). */
function valueImports(file: string): string[] {
  const source = readFileSync(file, "utf8")
  const out: string[] = []
  const pattern = /^\s*(?:import|export)\s+(?!type\b)[^'"]*?from\s+["']([^"']+)["']|^\s*import\s+["']([^"']+)["']/gm
  let match: RegExpExecArray | null
  while ((match = pattern.exec(source)) !== null) out.push(match[1] ?? match[2] ?? "")
  return out
}

/** Resolve a relative specifier the way the bundler and tsx do. */
function resolveLocal(from: string, spec: string): string | undefined {
  const base = resolve(dirname(from), spec)
  for (const candidate of [base, `${base}.ts`, join(base, "index.ts")]) {
    if (existsSync(candidate) && candidate.endsWith(".ts")) return candidate
  }
  return undefined
}
