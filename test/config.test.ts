import assert from "node:assert/strict"
import { test } from "node:test"
import { parsePhase } from "../src/config"
import { createHarness } from "./harness"

const COMMAND = "npm run build"

test("an allowlisted action is never judged", async () => {
  const h = await createHarness({ config: { allow: ["bash:npm run build*"] } })

  for (let attempt = 0; attempt < 8; attempt++) {
    const result = await h.call("bash", { command: COMMAND }, { output: "same" })
    assert.equal(result.blocked, false)
    assert.doesNotMatch(result.output, /\[agent-unstuck\]/)
  }
})

test("a detector can be switched off instead of punished with a huge threshold", async () => {
  const h = await createHarness({ config: { detectors: { "identical-call": false } } })

  for (let attempt = 0; attempt < 6; attempt++) {
    const result = await h.call("bash", { command: COMMAND }, { output: "same" })
    assert.equal(result.blocked, false)
  }
})

test("thresholds are configurable per detector", async () => {
  const h = await createHarness({
    config: { detectors: { "identical-call": { "advise-at": 4, "block-at": 5 } } },
  })

  const results = []
  for (let attempt = 0; attempt < 5; attempt++) {
    results.push(await h.call("bash", { command: COMMAND }, { output: "same" }))
  }

  assert.equal(results[2]?.blocked, false, "the third call is below the configured limit")
  assert.equal(results[3]?.blocked, false, "the fourth call only warns")
  assert.match(results[3]?.output ?? "", /\[agent-unstuck\]/)
  assert.equal(results[4]?.blocked, true)
})

test("one session pass downgrades the first block to a warning", async () => {
  const h = await createHarness({ config: { "session-passes": 1 } })

  const first = await h.call("bash", { command: COMMAND }, { output: "same" })
  const second = await h.call("bash", { command: COMMAND }, { output: "same" })
  const third = await h.call("bash", { command: COMMAND }, { output: "same" })
  const fourth = await h.call("bash", { command: COMMAND }, { output: "same" })

  assert.equal(first.blocked, false)
  assert.equal(second.blocked, false)
  assert.equal(third.blocked, false, "the pass is spent here")
  assert.match(third.output, /\[agent-unstuck\]/)
  assert.equal(fourth.blocked, true, "the pass is gone")
})

test("AGENT_UNSTUCK_DISABLE switches the guard off entirely", async () => {
  const h = await createHarness({ env: { AGENT_UNSTUCK_DISABLE: "1" } })
  for (let attempt = 0; attempt < 6; attempt++) {
    const result = await h.call("bash", { command: COMMAND }, { output: "same" })
    assert.equal(result.blocked, false)
  }
})

test("verification phase tolerates read-heavy work", async () => {
  const h = await createHarness({ config: { phase: "verify" } })

  for (let index = 0; index < 30; index++) {
    const result = await h.call(
      "read",
      { filePath: `/repo/file_${index}.ts` },
      { output: `contents ${index}` },
    )
    assert.equal(result.blocked, false)
  }
})

test("AGENT_PHASE is honored without any config file", async () => {
  const h = await createHarness({ env: { AGENT_PHASE: "verify-2" } })
  for (let index = 0; index < 30; index++) {
    const result = await h.call("read", { filePath: `/repo/x_${index}.ts` }, { output: `c${index}` })
    assert.equal(result.blocked, false)
  }
})

test("the phase is matched by prefix, so the old spelling still parses", () => {
  // The file and the docs write `verify-1`; an orchestrator that was written
  // against the earlier `verify_1` keeps working, because nothing downstream
  // reads the suffix.
  assert.equal(parsePhase("verify-1"), "verify")
  assert.equal(parsePhase("verify_1"), "verify")
  assert.equal(parsePhase("fix-2"), "fix")
  assert.equal(parsePhase("main"), "main")
})

test("a phase the guard does not know falls back to the strictest one", () => {
  // `AGENT_PHASE` is a name other harnesses use too (`dev_harness` writes
  // `mutate` / `autorepair`, LLM-Forge `phase2`). Reading one of those as
  // acceptance work would loosen the guard for a phase it knows nothing about,
  // so the fallback may only ever be `main`.
  assert.equal(parsePhase("mutate"), "main")
  assert.equal(parsePhase("autorepair"), "main")
  assert.equal(parsePhase("phase2"), "main")
  assert.equal(parsePhase(""), "main")
  assert.equal(parsePhase(undefined), "main")
  assert.equal(parsePhase(42), "main")

  // Case and the suffix are not signals either: the harness owns both.
  assert.equal(parsePhase("VERIFY"), "verify")
  assert.equal(parsePhase("FIX-2"), "fix")
})

test("the phase variable is not namespaced, and grows no second spelling", async () => {
  // `AGENT_PHASE` describes the task, not this plugin (`src/paths.ts`), so the
  // guard must not quietly accept a prefixed variant that nothing documents.
  const h = await createHarness({ env: { AGENT_UNSTUCK_PHASE: "verify-1" } })

  let blocked = 0
  for (let index = 0; index < 30; index++) {
    const path = `/repo/z_${index}.ts`
    const result = await h.call("read", { filePath: path }, { output: `c${index}` })
    if (result.blocked) blocked += 1
  }

  assert.ok(blocked > 0, "a prefixed spelling must not relax the stagnation rule")
})

test("a malformed config file falls back to defaults and says so", async () => {
  const warnings: string[] = []
  const original = console.warn
  console.warn = (message: string) => warnings.push(String(message))
  try {
    const h = await createHarness({ rawConfig: "{ not json" })
    const third = await h.call("bash", { command: COMMAND }, { output: "same" })
    await h.call("bash", { command: COMMAND }, { output: "same" })
    const blocked = await h.call("bash", { command: COMMAND }, { output: "same" })
    assert.equal(third.blocked, false)
    assert.equal(blocked.blocked, true, "defaults still guard")
    assert.ok(
      warnings.some((message) => message.includes("ignoring")),
      "the operator is told the file was ignored",
    )
  } finally {
    console.warn = original
  }
})

test("allowlist patterns are anchored globs", async () => {
  const h = await createHarness({ config: { allow: ["bash:*git status*"] } })
  for (let attempt = 0; attempt < 6; attempt++) {
    const result = await h.call("bash", { command: "cd /repo && git status --short" }, {
      output: "clean",
    })
    assert.equal(result.blocked, false)
  }
})

test("an anchored pattern does not silently match compound commands", async () => {
  const h = await createHarness({ config: { allow: ["bash:git status*"] } })
  const results = []
  for (let attempt = 0; attempt < 4; attempt++) {
    results.push(await h.call("bash", { command: "cd /repo && git status" }, { output: "clean" }))
  }
  assert.equal(results[0]?.blocked, false)
  assert.equal(results[2]?.blocked, true)
})
