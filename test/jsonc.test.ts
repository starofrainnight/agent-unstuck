import assert from "node:assert/strict"
import { test } from "node:test"

import { parseJsonc } from "../src/jsonc"

test("comments and trailing commas are part of the format", () => {
  const text = `{
    // the detector the incident pointed at
    "identical-call": { "blockAt": 3 }, /* tuned against the 381-call repro */
    "allow": [
      "bash:*git status*", // read-only, always safe
    ],
  }`

  assert.deepEqual(parseJsonc(text), {
    "identical-call": { blockAt: 3 },
    allow: ["bash:*git status*"],
  })
})

test("a comment marker inside a string is content, not a comment", () => {
  const text = `{ "traceDir": "http://localhost:4096/trace", "note": "/* keep me */" }`

  assert.deepEqual(parseJsonc(text), {
    traceDir: "http://localhost:4096/trace",
    note: "/* keep me */",
  })
})

test("an escaped quote does not end the string early", () => {
  // The quote before `//` is escaped, so the comment marker is still inside the
  // value; a scanner that stops at the first `"` would blank the rest of the line.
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

test("an unterminated block comment is refused with a usable message", () => {
  assert.throws(() => parseJsonc('{\n  "trace": true\n  /* no end'), /unterminated/)
})

test("invalid JSON is still invalid", () => {
  assert.throws(() => parseJsonc('{ "enabled": true "trace": false }'), SyntaxError)
})
