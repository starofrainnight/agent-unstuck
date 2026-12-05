import assert from "node:assert/strict"
import { test } from "node:test"
import {
  ContentState,
  ContentTrack,
  PhrasePool,
  TEXT_LIMITS,
  containment,
  grams,
  periodicTailSpan,
  trailingCycle,
} from "../src/content"

/**
 * The content rules decide whether to cut a model call mid-stream, so a false
 * positive is expensive. These tests are mostly about the negative cases: the
 * outputs that *look* repetitive and must not be flagged.
 */

/** A markdown table whose rows all have the same shape and differ in content. */
function markdownTable(rows: number): string {
  const lines = ["| id | metric | value | delta |", "|---|---|---|---|"]
  for (let i = 0; i < rows; i++) {
    lines.push(`| ${i} | latency_p${i} | ${(i * 7.13).toFixed(2)} | ${i % 3 === 0 ? "-" : "+"}0.${i}% |`)
  }
  return lines.join("\n")
}

/** A JSON dump: every object repeats its key names, none repeats a value pair. */
function jsonDump(count: number): string {
  return JSON.stringify(
    Array.from({ length: count }, (_, i) => ({
      id: `item_${i}`,
      name: `record number ${i}`,
      enabled: i % 4 === 0,
      weight: i / 3,
    })),
    null,
    2,
  )
}

/** Generated CSS rows. */
function cssRows(count: number): string {
  return Array.from(
    { length: count },
    (_, i) => `.m-${i} { margin: ${i}px ${i + 1}px; padding: 0 ${i % 5}px; }`,
  ).join("\n")
}

/** A log listing. */
function logListing(count: number): string {
  return Array.from(
    { length: count },
    (_, i) => `2026-12-06T00:${String(i % 60).padStart(2, "0")}:17Z INFO worker ${i} handled job ${i * 31}`,
  ).join("\n")
}

test("a verbatim cycle is found at any period, without being told the period", () => {
  const text = "line\n".repeat(200)
  const match = trailingCycle(text, 512, 256)
  assert.ok(match)
  assert.equal(match.period, 5)
  assert.ok(match.span >= 256)

  const cycle = "好。发。好。".repeat(80)
  const cjk = trailingCycle(cycle, 512, 256)
  assert.ok(cjk, "CJK loops have no whitespace and must still qualify")
  assert.equal(cjk.period, 6)
})

test("a run of one repeated character is a divider, not a cycle", () => {
  // A generated document may contain a 600-character rule; it is not a loop.
  assert.equal(trailingCycle("=".repeat(600), 512, 256), null)
  assert.equal(trailingCycle("-".repeat(900), 512, 256), null)
  assert.equal(periodicTailSpan("=".repeat(600), 512, 256), 0)
})

test("legitimately repetitive output scores zero at every period cap", () => {
  for (const sample of [markdownTable(80), jsonDump(120), cssRows(80), logListing(60)]) {
    assert.ok(sample.length > 3000, "the sample must be long enough to matter")
    for (const cap of [64, 128, 256, 512, 4096]) {
      assert.equal(
        trailingCycle(sample, cap, 256),
        null,
        `cap ${cap} must not flag a legitimate document`,
      )
    }
  }
})

test("the reported span is a lower bound while the full span is the real extent", () => {
  const text = "abc".repeat(2000)
  const match = trailingCycle(text, 512, 256)
  assert.ok(match)
  // The decision rule stops once the minimum is met...
  assert.equal(match.span, 256)
  // ...while the reporting rule walks the whole tail.
  assert.ok(periodicTailSpan(text, 512, 256) > 5000)
})

test("a period longer than the cap is not found, which is why the cap must sit above real periods", () => {
  // A 600-character period: invisible at the shipped 512 cap.
  const text = "x".repeat(599) + "y"
  const repeated = text.repeat(4)
  assert.equal(trailingCycle(repeated, 512, 256), null)
  assert.ok(trailingCycle(repeated, 1024, 256), "a cap above the period does see it")
})

test("a reshuffled phrase pool trips, a code block quoted twice does not", () => {
  const pool = new PhrasePool()
  const phrases = ["Let me read the section.", "Executing.", "Go.", "OK.", "Now."]
  for (let round = 0; round < 60; round++) {
    for (const phrase of phrases) pool.push(`${phrase}\n`)
  }
  assert.ok(pool.tripped(2048, 0.6, 4), "a pool recombined 60 times is a bleed")

  // A planning step that quotes the same 58-line block before and after an edit:
  // every line is seen exactly twice, so coverage is 1.0 and concentration 2.
  const quoted = new PhrasePool()
  const block = Array.from({ length: 58 }, (_, i) => `const value${i} = compute(${i}) // line ${i}`)
  for (const line of [...block, ...block]) quoted.push(`${line}\n`)
  assert.ok(
    !quoted.tripped(2048, 0.6, 4),
    "quoting one block twice is planning, not a phrase pool",
  )
})

test("lines shorter than two characters never enter the pool", () => {
  const braces = new PhrasePool()
  for (let i = 0; i < 5000; i++) braces.push("}\n")
  assert.equal(braces.repeatedChars, 0)
})

test("containment reports restatement that Jaccard would dilute", () => {
  const previous = grams("the failing assertion is in the parser for unclosed strings")
  const restated = grams(
    "the failing assertion is in the parser for unclosed strings, so the tokenizer must be fixed",
  )
  assert.equal(containment(previous, restated), 1)

  const unrelated = grams("the build is missing a dependency for the database driver")
  assert.ok(containment(previous, unrelated) < 0.2)
  assert.equal(containment(new Set(), restated), 0)
})

test("a track accumulates text the way a stream publishes it", () => {
  const track = new ContentTrack("text", TEXT_LIMITS)
  const text = "step "

  // Grow the way `message.part.updated` does: the part's full text each time.
  let shown = ""
  for (let i = 0; i < 10; i++) {
    shown += text
    assert.equal(track.sync(shown), text)
    assert.equal(track.sync(shown), "", "re-sending the same text yields no delta")
  }
  assert.equal(track.chars, shown.length)
  assert.equal(track.observation().repeated, 0)
})

test("a part rewritten from the start resets instead of double counting", () => {
  const track = new ContentTrack("text", TEXT_LIMITS)
  track.sync("abc".repeat(100))
  assert.equal(track.chars, 300)

  // A retried attempt publishes a shorter text: start over, do not accumulate.
  const retry = track.sync("abc")
  assert.equal(retry, "abc")
  assert.equal(track.chars, 3)
})

/** The step limits the plugin uses by default, so the unit tests judge the same numbers. */
const LIMITS = {
  reasoning: { minChars: 2048, similarity: 0.8 },
  text: { minChars: 160, similarity: 0.85 },
}

test("the step comparison needs material on both sides before it judges", () => {
  const content = new ContentState()
  content.pushReasoning("a short burst of reasoning")

  // Under the minimum: neither counted as restatement nor as progress.
  content.finishStep(LIMITS)
  assert.equal(content.last?.repeated, false)
  assert.equal(content.restatedStreak, 0)

  // Same text again, now long enough on both sides.
  const long = "the parser rejects unclosed strings at tokeniser boundaries ".repeat(40)
  content.pushReasoning(long)
  content.finishStep(LIMITS)
  content.pushReasoning(long)
  content.finishStep(LIMITS)
  assert.equal(content.last?.repeated, true)
  assert.equal(content.restatedStreak, 1)
})

test("the answer channel is compared on its own minimum, not the reasoning one", () => {
  const content = new ContentState()
  // 300 characters: too short for the reasoning channel, long enough to be an answer.
  const answer =
    "The failure is in the tokeniser: it advances past the delimiter without recording " +
    "the position, so every unclosed string shifts the column count for the rest of the file. " +
    "Fixing the scanner is a two-line change in `scan()`; the parser itself is correct."

  content.pushText(answer)
  content.finishStep(LIMITS)
  content.pushText(answer)
  content.finishStep(LIMITS)

  assert.equal(content.last?.repeated, false, "no reasoning was compared, so no restatement")
  assert.equal(content.lastText?.repeated, true)
  assert.ok((content.lastText?.similarity ?? 0) >= 0.85)
})

test("the answer memory survives a new turn; the reasoning memory does not", () => {
  const content = new ContentState()
  const answer = "the build fails because the lockfile pins an older typescript than the source needs ".repeat(3)

  content.pushText(answer)
  content.finishStep(LIMITS)

  // A parent agent re-prompting a child is a new "user" message: the last
  // answer is exactly what the next one must be compared against.
  content.beginTurn()
  content.pushText(answer)
  content.finishStep(LIMITS)
  assert.equal(content.lastText?.repeated, true)

  content.reset()
  content.pushText(answer)
  content.finishStep(LIMITS)
  assert.equal(content.lastText?.repeated, false, "a full reset forgets the comparison partner")
})
