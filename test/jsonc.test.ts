import assert from "node:assert/strict"
import { test } from "node:test"

import { parseJsonc } from "../src/jsonc"

/**
 * `src/jsonc.ts` is a thin layer over `jsonc-parser`: these tests pin the three
 * decisions that belong to the plugin, plus the cases a hand-written scanner
 * used to get wrong. The parser's own grammar is not retested here — it is
 * pinned by everyone who runs VS Code.
 */

test("comments and trailing commas are part of the format", () => {
  const text = `{
    // the detector the incident pointed at
    "identical-call": { "block-at": 3 }, /* tuned against the 381-call repro */
    "allow": [
      "bash:*git status*", // read-only, always safe
    ],
  }`

  assert.deepEqual(parseJsonc(text), {
    "identical-call": { "block-at": 3 },
    allow: ["bash:*git status*"],
  })
})

test("a comment marker inside a string is content, not a comment", () => {
  const text = `{ "trace-dir": "http://localhost:4096/trace", "note": "/* keep me */" }`

  assert.deepEqual(parseJsonc(text), {
    "trace-dir": "http://localhost:4096/trace",
    note: "/* keep me */",
  })
})

test("an escaped quote does not end the string early", () => {
  const text = '{ "said": "he said \\"//\\" loudly" }'

  assert.deepEqual(parseJsonc(text), { said: 'he said "//" loudly' })
})

test("a comma inside a string is not a trailing comma", () => {
  const text = '{ "allow": ["a,b",], }'

  assert.deepEqual(parseJsonc(text), { allow: ["a,b"] })
})

test("a file of comments only is an empty configuration, not an error", () => {
  assert.deepEqual(parseJsonc('// nothing tuned yet\n/* still nothing */\n'), {})
})

test("a byte-order mark is tolerated, because saving a file is not a mistake", () => {
  assert.deepEqual(parseJsonc('\uFEFF{ "trace": false }'), { trace: false })
})

test("a syntax error names the line and column an editor would show", () => {
  assert.throws(
    () => parseJsonc('{\n  "enabled": true\n  "trace": false\n}'),
    /^SyntaxError: CommaExpected at line 3, column 3$/,
  )
})

test("an unterminated block comment is refused with a usable message", () => {
  assert.throws(
    () => parseJsonc('{\n  "trace": true\n  /* no end'),
    /UnexpectedEndOfComment at line 3, column 3/,
  )
})

test("invalid JSON is still invalid", () => {
  assert.throws(() => parseJsonc('{ "enabled": true "trace": false }'), SyntaxError)
})

test("a scalar is returned as written, for the loader to reject", () => {
  // `config.ts` is the layer that insists on an object; the reader does not
  // pretend a number is a configuration.
  assert.equal(parseJsonc("123"), 123)
  assert.equal(parseJsonc("null"), null)
})
