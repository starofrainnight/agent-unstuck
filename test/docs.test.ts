import test from "node:test"
import assert from "node:assert/strict"
import { existsSync, readFileSync, readdirSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

import { DETECTOR_IDS } from "../src/config"

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")

const read = (path: string): string => readFileSync(join(ROOT, path), "utf8")

/** Every document a reader can reach from the repository root. */
const DOCUMENTS = [
  "README.md",
  "AGENTS.md",
  "CHANGELOG.md",
  "THIRD-PARTY-NOTICES.md",
  ...readdirSync(join(ROOT, "docs"))
    .filter((name) => name.endsWith(".md"))
    .map((name) => `docs/${name}`),
]

/**
 * GitHub's heading slug, in the only form this repository uses: lowercase,
 * punctuation dropped, spaces hyphenated. Keeping the rule identical to the
 * host's is the point — a link checker that is more lenient than GitHub passes
 * links a reader cannot follow.
 */
function slug(heading: string): string {
  return heading
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .trim()
    .replace(/\s+/g, "-")
}

function anchorsOf(path: string): Set<string> {
  return new Set([...read(path).matchAll(/^#{2,4}\s+(.+)$/gm)].map((match) => slug(match[1])))
}

/** `[text](target)` pairs, minus images and anything external. */
function linksOf(path: string): { target: string; line: number }[] {
  const found: { target: string; line: number }[] = []
  for (const [index, line] of read(path).split("\n").entries()) {
    for (const match of line.matchAll(/(?<!!)\[[^\]]*\]\(([^)\s]+)\)/g)) {
      const target = match[1]
      if (/^(?:https?:|mailto:)/.test(target)) continue
      found.push({ target, line: index + 1 })
    }
  }
  return found
}

test("every relative link resolves, and every anchor names a real heading", () => {
  const anchors = new Map<string, Set<string>>()
  const failures: string[] = []

  for (const document of DOCUMENTS) {
    for (const { target, line } of linksOf(document)) {
      const [pathPart, fragment] = target.split("#")
      // A bare `#section` points at the current document.
      const destination = pathPart === "" ? document : join(dirname(document), pathPart)

      if (pathPart !== "" && !existsSync(join(ROOT, destination))) {
        failures.push(`${document}:${line} -> ${target}: file does not exist`)
        continue
      }
      if (fragment === undefined || fragment === "") continue
      if (destination.endsWith(".md") === false) continue

      if (!anchors.has(destination)) anchors.set(destination, anchorsOf(destination))
      if (!anchors.get(destination)?.has(fragment)) {
        failures.push(`${document}:${line} -> ${target}: no heading yields this anchor`)
      }
    }
  }

  assert.deepEqual(failures, [], "a broken link is a document that cannot be read")
})

test("every document in docs/ is listed in the index", () => {
  const index = read("docs/index.md")
  const listed = new Set(
    [...index.matchAll(/\[[^\]]*\]\(([^)#]+)\)/g)].map((match) => match[1].replace(/^\.\//, "")),
  )

  // `index.md` links itself; a document that is only reachable by guessing its
  // name is not documentation.
  const missing = DOCUMENTS.filter((path) => path.startsWith("docs/"))
    .map((path) => path.slice("docs/".length))
    .filter((name) => !listed.has(name))

  assert.deepEqual(missing, [], "readers start at the index, so nothing may be missing from it")
})

test("every detector is named in both the usage surface and the design", () => {
  const readme = read("README.md")
  const design = read("docs/design.md")

  const missing = DETECTOR_IDS.flatMap((id) => {
    const gaps: string[] = []
    if (!readme.includes(id)) gaps.push(`README.md is missing ${id}`)
    if (!design.includes(id)) gaps.push(`docs/design.md is missing ${id}`)
    return gaps
  })

  assert.deepEqual(missing, [], "a rule nobody can find is a rule that surprises its user")
})

test("the environment variables in the README are the ones the loader reads", () => {
  // A renamed variable that the documentation keeps under its old name is a
  // switch that silently does nothing, which is the failure this guards against.
  //
  // The names come from the reads (`env.AGENT_UNSTUCK_*`) and from the constants
  // assigned in `paths.ts`, not from every mention: a comment naming a variable
  // is not a variable the loader can honour.
  const documented = [...new Set(read("README.md").match(/AGENT_UNSTUCK_[A-Z_]+/g) ?? [])].sort()
  const implemented = [...new Set(envNames(read("src/config.ts"), read("src/paths.ts")))].sort()

  assert.deepEqual(
    documented,
    implemented,
    "the variable table and the loader must list the same names",
  )
})

/** Every `AGENT_UNSTUCK_*` name the code can read, in either form it is written. */
function envNames(...sources: string[]): string[] {
  const reads = /\benv\.(AGENT_UNSTUCK_[A-Z_]+)/g
  const declarations = /const [A-Z_]+ = "(AGENT_UNSTUCK_[A-Z_]+)"/g
  return sources.flatMap((source) => [
    ...[...source.matchAll(reads)].map((match) => match[1]),
    ...[...source.matchAll(declarations)].map((match) => match[1]),
  ])
}

test("the highest released version in the changelog is the version in package.json", () => {
  const changelog = read("CHANGELOG.md")
  const declared = (JSON.parse(read("package.json")) as { version: string }).version

  // Released headings only: `## [Unreleased]` has no number and no date.
  const released = [...changelog.matchAll(/^## \[(\d+\.\d+\.\d+)\] - \d{4}-\d{2}-\d{2}$/gm)].map(
    (match) => match[1],
  )

  assert.ok(released.length > 0, "the changelog must record at least one release")
  assert.equal(
    released[0],
    declared,
    "the newest release and package.json disagree: either the bump or the changelog entry is missing",
  )
})
