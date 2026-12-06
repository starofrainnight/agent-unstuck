import { readFileSync, statSync } from "node:fs"
import { resolve } from "node:path"
import { LRUCache } from "lru-cache"
import { classifyIntent, writeTargets } from "./intent"
import { normalizeCall, shortHash } from "./normalize"
import type { SessionState } from "./state"
import type { ActionRecord } from "./types"

/** Build the immutable identity of a call before it executes. */
export function buildRecord(
  state: SessionState,
  tool: string,
  callID: string,
  args: unknown,
): ActionRecord {
  const { key, label, command } = normalizeCall(tool, args)
  const a = (args ?? {}) as Record<string, unknown>
  const subject =
    command ||
    (typeof a.filePath === "string" ? a.filePath : "") ||
    (typeof a.path === "string" ? a.path : "") ||
    label

  return {
    seq: state.nextSeq(),
    callID,
    tool: tool.toLowerCase(),
    intent: classifyIntent(tool, command),
    key,
    label,
    subject,
    epoch: state.epoch,
    at: Date.now(),
    ok: true,
    blocked: false,
    mutated: false,
    outputHash: "",
    exitCode: null,
    timedOut: false,
  }
}

/** Reading larger files to verify changes costs more than the check is worth. */
const MAX_VERIFY_BYTES = 1_000_000
const TRACKED_PATHS = 512

export interface MutationTracker {
  /** Record content supplied by a write tool. Returns true when it changed. */
  note(path: string, content: string): boolean
  /** Re-read a path from disk. Returns true when it changed since we last saw it. */
  noteFile(path: string): boolean
}

/**
 * Content-level change detection, shared by direct writes and file events.
 *
 * The point is to make "progress" mean new bytes, not new activity. An agent
 * that rewrites a file with identical content, or that runs a no-op `sed -i`,
 * gets no progress credit and stays subject to the counters.
 *
 * Unreadable or oversized files are treated as changed: when we cannot verify,
 * the safe direction is to assume progress and let the action pass.
 */
export function createMutationTracker(): MutationTracker {
  // `lru-cache` keeps the map bounded, and `set` on a key that exists refreshes
  // its recency — which is what "recently seen path" has to mean when the cap
  // is 512 and a build touches more files than that.
  const hashes = new LRUCache<string, string>({ max: TRACKED_PATHS })

  const remember = (path: string, hash: string): boolean => {
    if (hashes.get(path) === hash) return false
    hashes.set(path, hash)
    return true
  }

  return {
    note(path, content) {
      return remember(path, shortHash(content))
    },
    noteFile(path) {
      try {
        const stat = statSync(path)
        if (!stat.isFile()) return false
        if (stat.size > MAX_VERIFY_BYTES) return true
        return remember(path, shortHash(readFileSync(path, "utf8")))
      } catch {
        return true
      }
    },
  }
}

/**
 * Paths a shell command may have written, for re-reading after it ran.
 *
 * `writeTargets` answers the classification question — "is this command a
 * write?" — and stops there. Accounting needs a wider net: `sed -i` and `rm`
 * name their operand with no redirection at all, and `cat > f <<'EOF'` hides
 * the target behind a heredoc. Missing any of them leaves the workspace
 * generation standing still while the bytes underneath it move.
 */
function mutationTargets(command: string): string[] {
  const targets = writeTargets(command)
  const operandCommand = /\b(sed|rm)\b([^|;&]*)/g

  let match: RegExpExecArray | null
  while ((match = operandCommand.exec(command)) !== null) {
    const name = match[1]
    const words = (match[2] ?? "").trim().split(/\s+/)
    // `sed` without `-i` only prints; it writes nothing.
    if (name === "sed" && !words.some((word) => /^(?:-[a-zA-Z]*i|--in-place)/.test(word))) continue

    let sawScript = false
    for (const word of words) {
      if (!word || word.startsWith("-")) continue
      // The first bare word after `sed` is the script expression, not a file.
      if (name === "sed" && !sawScript) {
        sawScript = true
        continue
      }
      targets.push(word.replace(/^['"]|['"]$/g, ""))
    }
  }

  return targets
}

/**
 * Decide whether a completed tool call changed workspace content.
 *
 * A shell command is the one case that needs parsing: the write happens inside
 * the command, and OpenCode emits no `file.edited` for it (measured: the event
 * fires for the `edit` tool only). Leaving shell writes unseen made
 * `repeat-test` report "no file changed" through a run of real changes and
 * block the rerun it exists to allow.
 *
 * Everything here is best-effort and fails open: a target that cannot be read
 * counts as changed, because assuming progress only ever makes the guard
 * quieter.
 */
export function applyMutation(
  tracker: MutationTracker,
  tool: string,
  args: unknown,
  base: string,
): boolean {
  const a = (args ?? {}) as Record<string, unknown>
  const t = tool.toLowerCase()
  const path = typeof a.filePath === "string" ? a.filePath : ""

  if (t === "write" && path) {
    return tracker.note(resolve(base, path), typeof a.content === "string" ? a.content : "")
  }

  if ((t === "edit" || t === "patch" || t === "multiedit") && path) {
    const oldText = typeof a.oldString === "string" ? a.oldString : ""
    const newText = typeof a.newString === "string" ? a.newString : ""
    // A multi-edit payload has no single before/after pair; the tool already
    // succeeded, so treat it as progress.
    if (!oldText && !newText) return true
    return oldText !== newText
  }

  if (t === "bash" || t === "shell") {
    const command = typeof a.command === "string" ? a.command : ""
    let changed = false
    // Every target is noted, not just the first that changed: the ones skipped
    // keep a stale hash and would read as a change on the next identical write.
    for (const target of mutationTargets(command)) {
      if (tracker.noteFile(resolve(base, target))) changed = true
    }
    return changed
  }

  return false
}
