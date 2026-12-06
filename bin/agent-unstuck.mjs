#!/usr/bin/env node
/**
 * Reads the trigger log agent-unstuck writes, so "why was I blocked?" has an
 * answer after the fact. Black-box enforcement cannot be maintained.
 *
 *   agent-unstuck                 list sessions
 *   agent-unstuck report <id>     explain one session
 *   agent-unstuck --dir <path>    override the trace directory
 *   agent-unstuck --json          machine-readable output
 */

import { existsSync, readFileSync, readdirSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { parseArgs } from "node:util"

const USAGE =
  "usage: agent-unstuck [list] | agent-unstuck report <sessionID> [--dir <path>] [--json]"

function defaultDir() {
  const stateHome = process.env.XDG_STATE_HOME || join(homedir(), ".local", "state")
  return join(stateHome, "opencode-agent-unstuck")
}

/**
 * Flags come from `node:util.parseArgs`, the built-in for exactly this, rather
 * than a loop over `argv`: a hand-written loop re-learns its edge cases one bug
 * at a time — a missing value, `--`, an option after a positional.
 */
function readArgs(argv) {
  const result = { command: "list", session: "", dir: defaultDir(), json: false }

  let parsed
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        dir: { type: "string" },
        json: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    })
  } catch (error) {
    // `parseArgs` rejects a missing value (`--dir` with nothing after it) and an
    // unknown option; both are the operator's typo, and both print the usage.
    return { ...result, command: "usage", session: String(error?.message ?? error) }
  }

  if (parsed.values.dir !== undefined) result.dir = parsed.values.dir
  if (parsed.values.json) result.json = true

  const [verb, session] = parsed.positionals
  if (verb === "report" && session) {
    result.command = "report"
    result.session = session
  } else if (verb === "report") {
    result.command = "usage"
    result.session = "report needs a session id"
  } else if (verb && verb !== "list") {
    result.command = "error"
    result.session = verb
  }
  // `--help` wins over whatever else was typed; it is the one thing a lost
  // operator reaches for.
  if (parsed.values.help) result.command = "help"

  return result
}

function readSessions(dir) {
  if (!existsSync(dir)) return []
  const sessions = []
  for (const file of readdirSync(dir)) {
    if (!file.endsWith(".jsonl")) continue
    // Plugin-level events (load, internal errors) are not sessions.
    if (file === "plugin.jsonl") continue
    const records = []
    for (const line of readFileSync(join(dir, file), "utf8").split("\n")) {
      if (!line.trim()) continue
      try {
        records.push(JSON.parse(line))
      } catch {
        // A torn final line is not a reason to fail the whole report.
      }
    }
    if (records.length > 0) sessions.push({ file, records })
  }
  return sessions
}

function summarize(records) {
  const summary = records.find((record) => record.kind === "summary") ?? {}
  const blocks = records.filter((record) => record.kind === "block")
  const advisories = records.filter((record) => record.kind === "advisory")
  const aborts = records.filter((record) => record.kind === "abort")
  const verdicts = records.filter(
    (record) => record.kind === "block" || record.kind === "advisory" || record.kind === "abort",
  )
  const byDetector = {}
  for (const record of [...blocks, ...advisories, ...aborts]) {
    byDetector[record.detector ?? record.source] = (byDetector[record.detector ?? record.source] ?? 0) + 1
  }
  return {
    session: records[0]?.session ?? "unknown",
    calls: summary.calls ?? null,
    blockedAttempts: summary.blockedAttempts ?? blocks.length,
    blocks: summary.blocks ?? blocks.length,
    advisories: summary.advisories ?? advisories.length,
    aborts: summary.aborts ?? aborts.length,
    byDetector,
    first: verdicts[0] ?? null,
    last: verdicts[verdicts.length - 1] ?? null,
  }
}

function formatTime(ts) {
  if (!ts) return "?"
  return new Date(ts).toISOString().replace("T", " ").slice(0, 19)
}

function printList(sessions, asJson) {
  const summaries = sessions.map(({ records }) => summarize(records))
  if (asJson) {
    console.log(JSON.stringify(summaries, null, 2))
    return
  }
  if (summaries.length === 0) {
    console.log(`no trace files found — the guard writes them on its first trigger`)
    return
  }
  console.log("session                          calls  blocked  advised  aborted  last trigger")
  for (const item of summaries) {
    const last = item.last
    const detail = last
      ? `${last.detector ?? last.source ?? "?"} ${last.observed ?? 0}/${last.threshold ?? 0}`
      : "-"
    console.log(
      [
        item.session.padEnd(32).slice(0, 32),
        String(item.calls ?? "?").padStart(5),
        String(item.blocks).padStart(8),
        String(item.advisories).padStart(8),
        String(item.aborts).padStart(8),
        ` ${detail} (${formatTime(last?.ts)})`,
      ].join(" "),
    )
  }
}

function printReport(sessions, sessionID, asJson) {
  const match = sessions.find(({ records }) =>
    records.some((record) => record.session === sessionID || record.session.replace(/[^A-Za-z0-9_-]/g, "_") === sessionID),
  )
  if (!match) {
    console.error(`no trace for session ${sessionID}`)
    process.exitCode = 1
    return
  }

  const summary = summarize(match.records)
  if (asJson) {
    console.log(JSON.stringify(summary, null, 2))
    return
  }

  console.log(`session ${summary.session}`)
  console.log(`  executed actions : ${summary.calls ?? "unknown"}`)
  console.log(`  blocked attempts : ${summary.blockedAttempts}`)
  console.log(`  advisories       : ${summary.advisories}`)
  console.log(`  session aborts   : ${summary.aborts}`)
  const detectors = Object.entries(summary.byDetector).sort((a, b) => b[1] - a[1])
  console.log(
    `  detectors        : ${detectors.length ? detectors.map(([id, count]) => `${id}×${count}`).join(", ") : "none"}`,
  )

  const events = match.records.filter(
    (record) => record.kind === "block" || record.kind === "advisory" || record.kind === "abort",
  )
  if (events.length > 0) {
    console.log("\n  first 10 verdicts")
    for (const event of events.slice(0, 10)) {
      const severity = String(event.severity ?? event.kind)
      const source = event.detector ?? event.source ?? "?"
      console.log(
        `    ${formatTime(event.ts)}  ${severity.padEnd(8)} ${source} ${event.observed ?? 0}/${event.threshold ?? 0}  ${event.summary}`,
      )
      for (const line of event.evidence ?? []) console.log(`        - ${line}`)
    }
    if (events.length > 10) console.log(`    ... ${events.length - 10} more`)
  }
}

const args = readArgs(process.argv.slice(2))
if (args.command === "help") {
  console.log(USAGE)
} else if (args.command === "usage") {
  console.error(args.session)
  console.error(USAGE)
  process.exitCode = 2
} else if (args.command === "error") {
  console.error(`unknown command or option: ${args.session}`)
  console.error(USAGE)
  process.exitCode = 2
} else {
  const sessions = readSessions(args.dir)
  if (args.command === "report") printReport(sessions, args.session, args.json)
  else printList(sessions, args.json)
}
