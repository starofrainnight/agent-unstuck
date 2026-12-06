/**
 * A JSONC reader: JSON plus line comments, block comments and trailing commas.
 *
 * The parsing itself is `jsonc-parser`, the parser VS Code uses for its own
 * settings files: MIT, no transitive dependencies, and old enough to have met
 * every awkward file an editor can produce. JSONC is a format, not a puzzle
 * worth re-solving by hand.
 *
 * What this module owns is the three decisions that are this plugin's, not the
 * format's:
 *
 *   1. Trailing commas are allowed, matching the rest of the OpenCode config.
 *   2. A file that holds nothing but comments is `{}` — an empty configuration,
 *      not a syntax error.
 *   3. A failure is reported as a line and a column. That position is the only
 *      diagnostic an operator gets from a typo.
 */
import { parse, printParseErrorCode, type ParseError } from "jsonc-parser"

export function parseJsonc(text: string): unknown {
  // The parser reports a byte-order mark as `InvalidSymbol`. An editor that
  // writes one has not made the file wrong, so it is removed, not complained
  // about.
  const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
  const errors: ParseError[] = []
  const value: unknown = parse(source, errors, {
    allowTrailingComma: true,
    allowEmptyContent: true,
  })

  const [first] = errors
  if (first) throw new SyntaxError(describe(source, first))
  return value === undefined ? {} : value
}

function describe(source: string, error: ParseError): string {
  const { line, column } = positionOf(source, error.offset)
  return `${printParseErrorCode(error.error)} at line ${line}, column ${column}`
}

/** Convert a UTF-16 offset into the 1-based line and column an editor shows. */
function positionOf(source: string, offset: number): { line: number; column: number } {
  let line = 1
  let lineStart = 0
  const limit = Math.min(offset, source.length)

  for (let index = 0; index < limit; index++) {
    if (source.charCodeAt(index) === 0x0a) {
      line += 1
      lineStart = index + 1
    }
  }
  return { line, column: limit - lineStart + 1 }
}
