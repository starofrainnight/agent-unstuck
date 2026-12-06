import { readFileSync, statSync } from "node:fs"
import { LRUCache } from "lru-cache"
import { classifyIntent } from "./intent"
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
 * Decide whether a completed tool call changed workspace content.
 *
 * Shell-driven edits (`sed -i`, redirects) are not visible here; they arrive
 * through the `file.edited` event instead, which is filesystem truth.
 */
export function applyMutation(
  tracker: MutationTracker,
  tool: string,
  args: unknown,
): boolean {
  const a = (args ?? {}) as Record<string, unknown>
  const t = tool.toLowerCase()
  const path = typeof a.filePath === "string" ? a.filePath : ""

  if (t === "write" && path) {
    return tracker.note(path, typeof a.content === "string" ? a.content : "")
  }

  if ((t === "edit" || t === "patch" || t === "multiedit") && path) {
    const oldText = typeof a.oldString === "string" ? a.oldString : ""
    const newText = typeof a.newString === "string" ? a.newString : ""
    // A multi-edit payload has no single before/after pair; the tool already
    // succeeded, so treat it as progress.
    if (!oldText && !newText) return true
    return oldText !== newText
  }

  return false
}
