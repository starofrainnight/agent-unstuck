import type { Intent } from "./types"

/**
 * Intent classification decides how much repetition is tolerable.
 *
 * Repetition is not uniform in meaning: a retried `npm install` is a reasonable
 * response to a flaky network, while a retried diagnostic script is an agent
 * avoiding the fix. Counting without classifying produces exactly the wrong
 * verdicts, so this runs before every detector.
 *
 * The heuristic that matters most is that "writing a diagnostic script" is not
 * "writing code". If the two are conflated, an agent can reset every stagnation
 * counter forever just by generating `check_1.py`, `check_2.py`, ...
 */

const SETUP_PATTERN =
  /(?:^|[\s;&|(])(?:pip3?|pipx|uv|poetry|conda|npm|pnpm|yarn|bun|apt|apt-get|dnf|yum|apk|brew|cargo|gem|composer|go)\s+(?:install|add|get|i|fetch|sync|mod|download)\b/

const SETUP_URL_PATTERN = /\b(?:curl|wget)\b[^|;]*\b(?:install|setup|\.sh)\b/

const TEST_PATTERN = new RegExp(
  [
    String.raw`\b(?:npm|pnpm|yarn|bun|deno)\s+(?:run\s+)?test\b`,
    String.raw`\b(?:pytest|py\.test|tox|nox|jest|vitest|mocha|ava|ctest|phpunit|rspec)\b`,
    String.raw`\bgo\s+test\b`,
    String.raw`\bcargo\s+(?:test|nextest)\b`,
    String.raw`\b(?:make|just)\s+(?:test|check)\b`,
    String.raw`\b(?:mvn|gradlew?|dotnet)\s+\S*test\S*`,
    String.raw`(?:^|[\s;&|])\.\/[\w./-]*test[\w./-]*\.(?:sh|py|rb|js|ts)\b`,
  ].join("|"),
)

const BUILD_PATTERN = new RegExp(
  [
    String.raw`\b(?:gcc|g\+\+|clang|clang\+\+|cc|c99|javac|rustc)\b`,
    String.raw`\b(?:make|cmake|ninja|meson|bazel)\b`,
    String.raw`\bcargo\s+build\b`,
    String.raw`\bgo\s+build\b`,
    String.raw`\btsc\b`,
    String.raw`\b(?:mvn|gradlew?)\s+\S*(?:compile|package|build)\S*`,
    String.raw`\b(?:webpack|vite|esbuild|rollup)\s+build\b`,
  ].join("|"),
)

const TRANSFORM_PATTERN =
  /(?:^|[\s/_.-])(?:mini(?:fy|fier)|compress|format|strip|uglify|reduce|optimize|optimise|obfuscate)(?:[_.\-/]|$)/i

const RUN_PATTERN = new RegExp(
  [
    String.raw`(?:^|[\s;&|(])\.\/\S+`,
    String.raw`(?:^|\s)(?:time|env)\s+\.\/\S+`,
    String.raw`(?:^|\s)timeout\s+\d+\s+\S+`,
    String.raw`\b(?:node|bun|deno|python3?|ruby|perl|php|java|dotnet)\s+\S+\.\w+`,
    String.raw`\bgo\s+run\b`,
    String.raw`\bcargo\s+run\b`,
    String.raw`\b(?:mvn|gradlew?)\s+\S*(?:run|exec)\S*`,
  ].join("|"),
)

/** Names that mark a file as a probe rather than a deliverable. */
const DIAGNOSTIC_NAME =
  /(?:^|[\s/_.-])(?:test|tests|check|checks|checker|debug|tmp|temp|probe|explore|inspect|scan|verify|validate|diagnose|scratch|try|sandbox)(?:[\s/_.-]|$|\d)/i

const SOURCE_EXT = /\.(?:c|h|cc|cpp|hpp|cxx|rs|go|java|kt|py|ts|tsx|js|jsx|mjs|rb|php|cs|swift|sh|lua|zig|ml|hs|scala|sql|css|scss|html|vue|svelte|md|json|yaml|yml|toml)$/i

export function isDiagnosticName(name: string): boolean {
  return DIAGNOSTIC_NAME.test(name)
}

/**
 * Paths a shell command intends to write. Used to tell "creating the
 * deliverable" from "creating another probe".
 */
export function writeTargets(command: string): string[] {
  const targets: string[] = []
  const redirect = /(?:^|[\s(])(?:>>?|-o|--output[= ]|tee\s+(?:-a\s+)?)\s*([^\s;&|<>()]+)/g
  let match: RegExpExecArray | null
  while ((match = redirect.exec(command)) !== null) {
    if (match[1]) targets.push(match[1].replace(/^['"]|['"]$/g, ""))
  }
  const copy = /\b(?:cp|mv|install)\s+(?:-\S+\s+)*\S+\s+(\S+)/g
  while ((match = copy.exec(command)) !== null) {
    if (match[1]) targets.push(match[1])
  }
  // Heredoc tags are delimiters, not file names; drop any that leaked in.
  return targets.filter((target) => !(target.length > 0 && command.includes(`<<${target}`)))
}

const WRITE_TOOLS = new Set(["write", "edit", "patch", "multiedit", "apply_patch", "create"])
const READ_TOOLS = new Set([
  "read",
  "list",
  "glob",
  "grep",
  "webfetch",
  "websearch",
  "codesearch",
  "ls",
  "search",
])

export function classifyIntent(tool: string, command: string): Intent {
  const t = tool.toLowerCase()

  if (WRITE_TOOLS.has(t)) return "write"
  if (t === "task") return "delegate"
  if (READ_TOOLS.has(t)) return "investigate"
  if (t !== "bash" && t !== "shell") return "investigate"

  if (SETUP_PATTERN.test(command) || SETUP_URL_PATTERN.test(command)) return "setup"
  if (TEST_PATTERN.test(command)) return "test"
  if (BUILD_PATTERN.test(command)) return "build"
  if (TRANSFORM_PATTERN.test(command)) return "transform"

  const targets = writeTargets(command)
  if (targets.length > 0) {
    const deliverable = targets.find((target) => SOURCE_EXT.test(target) && !isDiagnosticName(target))
    // `cat > check_3.py <<'PY'` writes a file, but it is a probe, not progress.
    return deliverable ? "write" : "investigate"
  }

  if (/\bsed\s+-i\b/.test(command) || /\btee\b/.test(command) || /\b(?:rm|mv|truncate)\b/.test(command)) {
    return "write"
  }

  if (RUN_PATTERN.test(command)) {
    // `python check_forward.py` runs a probe: it cannot advance the deliverable.
    return isDiagnosticName(command) ? "investigate" : "run"
  }

  return "investigate"
}

/**
 * Actions that count as progress anchors for stagnation detectors. A
 * diagnostic script deliberately does not qualify.
 */
export function isProductive(intent: Intent): boolean {
  return intent === "write" || intent === "transform"
}
