/**
 * A JSONC reader: JSON plus line comments, block comments and trailing commas.
 *
 * The configuration file is edited by hand, so it should accept the format the
 * rest of the OpenCode ecosystem uses. Node ships no JSONC parser and this
 * plugin has no runtime dependencies, so the narrowing happens here and
 * `JSON.parse` still does the parsing.
 *
 * Comments and trailing commas are blanked rather than deleted, newlines
 * included. `JSON.parse` reports a character position, and a stripper that
 * shifts the text makes that position point at the wrong line — the position is
 * the only diagnostic an operator gets from a typo.
 */

const QUOTE = 0x22
const BACKSLASH = 0x5c
const SLASH = 0x2f
const STAR = 0x2a
const NEWLINE = 0x0a
const COMMA = 0x2c
const SPACE = 0x20
const TAB = 0x09
const CARRIAGE_RETURN = 0x0d
const CLOSE_BRACE = 0x7d
const CLOSE_BRACKET = 0x5d

/**
 * Parse JSONC. A file that holds nothing but comments is `{}` — an empty
 * configuration, not a syntax error.
 */
export function parseJsonc(text: string): unknown {
  const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
  const json = blankTrailingCommas(blankComments(source))

  if (json.trim() === "") return {}
  return JSON.parse(json)
}

/** Replace every comment with spaces, keeping the file's line structure. */
function blankComments(source: string): string {
  const chars = source.split("")
  const length = chars.length
  let index = 0

  while (index < length) {
    const code = source.charCodeAt(index)

    if (code === QUOTE) {
      index = skipString(source, index)
      continue
    }

    if (code === SLASH && source.charCodeAt(index + 1) === SLASH) {
      while (index < length && source.charCodeAt(index) !== NEWLINE) {
        chars[index] = " "
        index += 1
      }
      continue
    }

    if (code === SLASH && source.charCodeAt(index + 1) === STAR) {
      const start = index
      chars[index] = " "
      chars[index + 1] = " "
      index += 2
      while (
        index < length &&
        !(source.charCodeAt(index) === STAR && source.charCodeAt(index + 1) === SLASH)
      ) {
        if (source.charCodeAt(index) !== NEWLINE) chars[index] = " "
        index += 1
      }
      if (index >= length) {
        throw new SyntaxError(`unterminated /* comment at position ${start}`)
      }
      chars[index] = " "
      chars[index + 1] = " "
      index += 2
      continue
    }

    index += 1
  }

  return chars.join("")
}

/** Replace a comma that is followed only by whitespace and `}` or `]`. */
function blankTrailingCommas(text: string): string {
  const chars = text.split("")
  let index = 0

  while (index < chars.length) {
    const code = text.charCodeAt(index)

    if (code === QUOTE) {
      index = skipString(text, index)
      continue
    }

    if (code === COMMA) {
      let next = index + 1
      while (next < chars.length && isSpace(text.charCodeAt(next))) next += 1
      const after = text.charCodeAt(next)
      if (after === CLOSE_BRACE || after === CLOSE_BRACKET) chars[index] = " "
    }

    index += 1
  }

  return chars.join("")
}

/**
 * Index just past the closing quote of the string that starts at `start`.
 *
 * An unterminated string stops at the end of input, because `JSON.parse` is the
 * authority on that error and has the better message.
 */
function skipString(source: string, start: number): number {
  let index = start + 1
  while (index < source.length) {
    const code = source.charCodeAt(index)
    if (code === BACKSLASH) {
      index += 2
      continue
    }
    if (code === QUOTE) return index + 1
    index += 1
  }
  return source.length
}

function isSpace(code: number): boolean {
  return code === SPACE || code === TAB || code === NEWLINE || code === CARRIAGE_RETURN
}
