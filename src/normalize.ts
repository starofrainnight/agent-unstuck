import { createHash } from "node:crypto"
import stringify from "safe-stable-stringify"

/**
 * Normalization is the first line of defense against evasion.
 *
 * An agent that renames `check_forward12.c` to `check_forward13.c`, or that
 * re-describes the same command, is still doing the same thing. Hashing raw
 * arguments would let that rename reset every counter, which is the exact
 * failure this plugin exists to close.
 *
 * The rule is "eat the noise, keep the semantics". Normalize too little and a
 * rename escapes; normalize too much and two genuinely different actions
 * collapse into one, which produces false positives. Every transform below is
 * therefore narrow and covered by a test.
 */

export function shortHash(input: string): string {
  return createHash("sha256").update(input).digest("hex").slice(0, 12)
}

/**
 * Tokens whose trailing digits are meaningful rather than a copy-paste
 * counter. Collapsing these would merge real differences: `python3` and
 * `python2` are not the same interpreter.
 */
const MEANINGFUL_NUMERIC_TOKENS = new Set([
  "python2",
  "python3",
  "sha1",
  "sha256",
  "sha512",
  "md5",
  "base64",
  "base32",
  "http2",
  "ipv4",
  "ipv6",
  "utf8",
  "utf16",
  "gzip",
  "bzip2",
  "x86",
  "x64",
  "c99",
  "c11",
  "c17",
  "es6",
  "mp3",
  "mp4",
  "o1",
  "o2",
  "o3",
])

/**
 * Replace heredoc bodies with a hash of their content.
 *
 * This keeps the two distinctions that matter: a different body produces a
 * different key (real change), and an identical body produces the same key
 * (a rewrite that changes nothing). Leaving the body in place would make every
 * body look unique purely because of a changing line number.
 */
export function collapseHeredocs(command: string): string {
  const lines = command.split("\n")
  const out: string[] = []

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? ""
    out.push(line)

    const opener = /<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1\s*$/.exec(line)
    if (!opener) continue

    const tag = opener[2] ?? ""
    const body: string[] = []
    let j = i + 1
    while (j < lines.length && (lines[j] ?? "").trim() !== tag) {
      body.push(lines[j] ?? "")
      j++
    }
    // Unterminated heredoc: leave the text untouched rather than guessing.
    if (j >= lines.length) continue

    out.push(`[HEREDOC:${shortHash(body.join("\n"))}]`)
    out.push(lines[j] ?? "")
    i = j
  }

  return out.join("\n")
}

/**
 * Collapse copy-paste counters in file names: `check_forward12.c` and
 * `check_forward13.c` both become `check_forward#.c`.
 *
 * Only digit runs attached to a letter and either before an extension or after
 * `_`/`-` are collapsed. Bare numbers (`tail -3`), flags (`-n5`) and the
 * meaningful tokens above are left alone.
 */
export function collapseNumericSuffixes(text: string): string {
  return text.replace(/[A-Za-z0-9_./-]+/g, (token) => {
    if (!/[A-Za-z]/.test(token)) return token
    const basename = token.split("/").pop() ?? token
    const lower = basename.toLowerCase()
    if (MEANINGFUL_NUMERIC_TOKENS.has(lower)) return token
    if (MEANINGFUL_NUMERIC_TOKENS.has(lower.replace(/\.[a-z0-9]+$/, ""))) return token

    const normalized = token.replace(/([A-Za-z_])(\d{1,5})(\.[A-Za-z0-9]+)$/, "$1#$3")
    // Flags and assignments carry meaning in their digits (`-n5`, `--depth=2`);
    // only bare path-like tokens get the copy-paste counter treatment.
    if (token.startsWith("-") || token.includes("=")) return normalized
    return normalized.replace(/([A-Za-z_])(\d{1,5})\b/g, "$1#")
  })
}

/**
 * Remove the parts of a command that vary between runs without changing what
 * the command does: whitespace, temp paths, and copy-paste counters.
 */
export function normalizeCommand(command: string): string {
  let out = command.trim()
  out = collapseHeredocs(out)
  out = out.replace(/\/tmp\/[A-Za-z0-9._-]+/g, "/tmp/<tmp>")
  out = collapseNumericSuffixes(out)
  out = out.replace(/[ \t]+/g, " ")
  out = out.replace(/\s*\n\s*/g, "\n")
  out = out.replace(/[;&|\s]+$/, "")
  return out
}

/**
 * Normalize tool *output* so that "substantively the same result" hashes the
 * same. Without this, a compiler that reports a different line number or an
 * elapsed time on every run would look like new information.
 */
export function normalizeOutput(text: string): string {
  if (!text) return ""

  let out = text
  // `file.c:170:3:` -> `file.c:<line>:`
  out = out.replace(
    /\b[\w./-]+\.(?:c|h|cc|cpp|hpp|rs|go|java|kt|py|ts|tsx|js|jsx|mjs|sh|rb|php):\d+(?::\d+)?/g,
    (match) => match.replace(/:\d+(?::\d+)?$/, ":<line>"),
  )
  // Compiler source gutters: `  172 | int main() {`
  out = out.replace(/^\s*\d+\s*\|\s?/gm, "")
  // Elapsed times: `1.23s`, `45ms`, `2 seconds`
  out = out.replace(/\b\d+(?:\.\d+)?\s?(?:ms|us|ns|secs?|seconds?|ms)\b/gi, "<time>")
  out = out.replace(/\b\d+(?:\.\d+)?s\b/g, "<time>")
  // Volatile locations and identifiers
  out = out.replace(/\/tmp\/[A-Za-z0-9._-]+/g, "/tmp/<tmp>")
  out = out.replace(/\b0x[0-9a-f]{4,}\b/gi, "0x<addr>")
  out = out.replace(/\b(?:pid|pid_t)\s+\d+\b/gi, "pid <n>")

  out = out.replace(/\r\n/g, "\n").replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n")
  return out.trim()
}

/**
 * Above this size, normalization is skipped and the raw text is hashed.
 *
 * The regex passes are linear but not free; on a multi-megabyte result they
 * would cost more than the accuracy is worth. Hashing the raw text still
 * detects "the output did not change", it just stops stripping noise.
 */
export const OUTPUT_SCAN_LIMIT = 400_000

export function hashOutput(text: string): string {
  if (!text) return ""
  return shortHash(text.length > OUTPUT_SCAN_LIMIT ? text : normalizeOutput(text))
}

/**
 * The identity of an answer, as opposed to the identity of its text.
 *
 * Text alone is not enough to say "the same answer came back": the exit code
 * separates a pass from a failure that printed the same words, and a truncated
 * capture is a prefix — two different long outputs can share it, so a prefix
 * must never equal the full output it was cut from. Both facts are structural
 * (they arrive in metadata), which is why they are part of the hash rather than
 * something the detector guesses from the string.
 */
export function hashAnswer(answer: {
  output: string
  exitCode: number | null
  truncated: boolean
}): string {
  if (!answer.output) return ""
  const body = hashOutput(answer.output)
  return shortHash(`${answer.truncated ? "cut" : "full"}\u0000${answer.exitCode ?? "?"}\u0000${body}`)
}

/**
 * Model-authored prose. It varies freely between otherwise identical actions
 * and must never contribute to an action's identity.
 */
const PROSE_KEYS = new Set(["description", "reason", "explanation", "thinking", "why"])

export interface NormalizedCall {
  /** Identity used for counting. */
  key: string
  /** Human-readable form used in evidence lines. */
  label: string
  /** Raw command, for intent classification. Empty for non-shell tools. */
  command: string
  /** Sub-agent prompt, when the action dispatches one. */
  prompt?: string
}

function shortLabel(text: string, max = 96): string {
  const flat = text.replace(/\s+/g, " ").trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : ""
}

/**
 * Build the stable identity of a tool call.
 *
 * Shell commands hash on the normalized command only: the `description`
 * argument is model prose and including it would let the agent defeat
 * detection by re-describing the same command.
 */
export function normalizeCall(tool: string, args: unknown): NormalizedCall {
  const a = (args ?? {}) as Record<string, unknown>
  const t = tool.toLowerCase()
  const command = asString(a.command)

  if (t === "bash" || t === "shell") {
    const timeout = typeof a.timeout === "number" ? `:t${a.timeout}` : ""
    return {
      key: `${t}\u0000${shortHash(normalizeCommand(command))}${timeout}`,
      label: shortLabel(command) || `${t} (empty)`,
      command,
    }
  }

  if (t === "write") {
    const path = asString(a.filePath)
    return {
      key: `write\u0000${path}\u0000${shortHash(asString(a.content))}`,
      label: `write ${shortLabel(path, 70)}`,
      command,
    }
  }

  if (t === "edit" || t === "patch" || t === "multiedit") {
    const path = asString(a.filePath)
    const oldText = asString(a.oldString)
    const newText = asString(a.newString)
    return {
      key: `edit\u0000${path}\u0000${shortHash(oldText)}\u0000${shortHash(newText)}\u0000${a.replaceAll === true}`,
      label: `edit ${shortLabel(path, 70)}`,
      command,
    }
  }

  if (t === "read") {
    const path = asString(a.filePath)
    const window = `${a.offset ?? ""}:${a.limit ?? ""}`
    return { key: `read\u0000${path}\u0000${window}`, label: `read ${shortLabel(path, 70)}`, command }
  }

  if (t === "task") {
    const prompt = asString(a.prompt)
    const type = asString(a.subagent_type) || asString(a.agent) || "task"
    return {
      key: `task\u0000${type}\u0000${shortHash(normalizeCommand(prompt))}`,
      label: `${type}: ${shortLabel(asString(a.description) || prompt, 60)}`,
      command,
      prompt,
    }
  }

  const filtered: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(a)) {
    if (!PROSE_KEYS.has(key)) filtered[key] = value
  }
  const target =
    asString(a.filePath) || asString(a.path) || asString(a.pattern) || asString(a.query)
  return {
    // Key order must not affect the identity: `{a:1,b:2}` and `{b:2,a:1}` are
    // the same call. `safe-stable-stringify` sorts keys and drops `undefined`
    // members the way `JSON.stringify` does.
    key: `${t}\u0000${shortHash(stringify(filtered))}`,
    label: target ? `${t} ${shortLabel(target, 70)}` : t,
    command,
  }
}
