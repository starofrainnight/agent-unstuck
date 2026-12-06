import assert from "node:assert/strict"
import { mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { createHarness } from "./harness"

/**
 * Content repetition, end to end through the plugin.
 *
 * These cover the failure the tool-call detectors cannot see: a step that keeps
 * generating after it has stopped saying anything new. The bar for acting is a
 * verbatim run, so every test here is paired with a negative case — a long but
 * legitimate document must produce nothing at all.
 */

/** Feed a growing text part in `chunk`-sized steps until the guard stops it. */
async function streamText(
  h: Awaited<ReturnType<typeof createHarness>>,
  unit: string,
  times: number,
  kind: "text" | "reasoning" = "text",
  chunk = 8,
): Promise<number> {
  let shown = ""
  let sent = 0
  for (let i = 0; i < times; i++) {
    if (h.aborts.length > 0) break
    shown += unit
    // Providers publish the accumulated text; the guard must not care how often.
    while (sent + chunk < shown.length) {
      sent += chunk
      await h.part(kind, shown.slice(0, sent), `prt_${kind}`)
      if (h.aborts.length > 0) return shown.length
    }
  }
  await h.part(kind, shown, `prt_${kind}`)
  return shown.length
}

test("a step that repeats one sentence is warned, then aborted", async () => {
  const h = await createHarness()

  const written = await streamText(h, "Go. ", 4000)

  assert.ok(written > 4096, "the abort must land before the stream ends on its own")
  assert.equal(h.aborts.length, 1, "exactly one abort request")
  assert.equal(h.aborts[0], h.sessionID)

  // The advisory fired first: the step had already crossed the warn threshold.
  const note = await h.systemPrompt()
  assert.match(note, /\[agent-unstuck\] this step's output has repeated a 4-character cycle/)
  assert.match(note, /Stop generating/)
})

test("a long legitimate document produces no verdict at all", async () => {
  const h = await createHarness()

  const sections = Array.from(
    { length: 40 },
    (_, i) =>
      `## Section ${i}\n\n` +
      `The worker pool configures ${i + 1} shards and drains them in order. ` +
      `Backpressure is measured per shard, and the retry budget is ${(i * 17) % 23} attempts.\n`,
  )
  let shown = ""
  for (const section of sections) {
    shown += section
    await h.part("text", shown)
  }

  assert.ok(shown.length > 4000)
  assert.equal(h.aborts.length, 0)
  assert.equal(await h.systemPrompt(), "")
})

test("reasoning must repeat twice as long as visible output before it counts", async () => {
  // Lower the reaction floor so the span requirement is what decides.
  const short = { detectors: { repetition: { "advise-at": 64, "abort-at": 0 } } }

  const text = await createHarness({ config: short })
  await streamText(text, "abcdefghij", 40)
  assert.match(await text.systemPrompt(), /repeated a 10-character cycle/)

  const reasoning = await createHarness({ config: short })
  await streamText(reasoning, "abcdefghij", 40, "reasoning")
  assert.equal(
    await reasoning.systemPrompt(),
    "",
    "400 characters of reasoning is private scratch space, not a bleed",
  )
})

test("a part rewritten from the start does not inherit its predecessor's repetition", async () => {
  const h = await createHarness()
  await h.part("text", "Go. ".repeat(400), "prt_text") // 1600 chars, under the warn floor

  // A retried attempt restarts the part; the accumulator must reset with it.
  await h.part("text", "Go.", "prt_text")
  await h.part("text", "A fresh paragraph about the retry budget and its arithmetic.".repeat(40))

  assert.equal(h.aborts.length, 0)
  assert.equal(await h.systemPrompt(), "")
})

test("the advisory is issued once per repetition, not on every update", async () => {
  // Observation only, so the stream keeps growing past the abort threshold.
  const h = await createHarness({ config: { detectors: { repetition: { "abort-at": 0 } } } })
  await streamText(h, "Go. ", 2000)

  const note = await h.systemPrompt()
  assert.equal(note.split("\n").length, 1, "one note, not one per 4-character update")
  assert.match(note, /repeated a 4-character cycle/)
})

test("repetition can be switched off without switching off the other rules", async () => {
  const h = await createHarness({ config: { detectors: { repetition: false } } })
  await streamText(h, "Go. ", 4000)

  assert.equal(h.aborts.length, 0)
  assert.equal(await h.systemPrompt(), "")
})

test("the abort is recorded with its evidence, not just announced", async () => {
  const traceDir = mkdtempSync(join(tmpdir(), "agent-unstuck-trace-"))
  const h = await createHarness({ config: { trace: true, "trace-dir": traceDir } })

  await streamText(h, "Go. ", 4000)

  const lines = readFileSync(join(traceDir, `${h.sessionID}.jsonl`), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
  const abort = lines.find((record) => record.kind === "abort")

  assert.ok(abort, "an abort without a record is indistinguishable from a crash")
  assert.equal(abort.source, "repetition")
  assert.ok(abort.observed >= 4096)
  assert.ok(Array.isArray(abort.evidence) && abort.evidence.length > 0)
})
