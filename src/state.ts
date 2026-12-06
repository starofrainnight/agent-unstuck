import { LRUCache } from "lru-cache"
import { ContentState } from "./content"
import type { ActionRecord, Detection, TriggerRecord, TriggerSource } from "./types"

/**
 * Actions older than this are dropped. Detection only ever looks at a trailing
 * window, and an unbounded log in a plugin that runs for hours is a leak.
 */
export const HISTORY_LIMIT = 400

export interface CycleScan {
  period: number
  rounds: number
}

/**
 * Search every period length for a trailing repetition.
 *
 * The period of a loop is not knowable in advance: `[edit, build]` repeats every
 * 2 actions, `[read, edit, build]` every 3. Testing a single assumed length
 * misses most real loops, so all periods up to `maxPeriod` are tried and the
 * strongest match wins.
 */
export function scanCycle(keys: string[], maxPeriod = 8): CycleScan | null {
  const n = keys.length
  let best: CycleScan | null = null

  for (let period = 2; period <= Math.min(maxPeriod, Math.floor(n / 2)); period++) {
    let matched = 0
    for (let i = n - 1; i - period >= 0; i--) {
      if (keys[i] !== keys[i - period]) break
      matched++
    }
    if (matched < period) continue

    const rounds = Math.floor(matched / period) + 1
    // Prefer more rounds; on a tie prefer the shorter period, which is the
    // more specific explanation of what the agent is doing.
    if (!best || rounds > best.rounds) best = { period, rounds }
  }

  return best
}

/**
 * Mutable state for one session.
 *
 * Only executed actions enter `history`; blocked attempts are counted
 * separately. Counting a blocked call as an action would let a blocked agent
 * "grow" its own counter and would let one successful action reset a streak it
 * never broke.
 */
export class SessionState {
  readonly id: string
  /** Monotonic workspace generation: increments only on verified content change. */
  epoch = 0
  history: ActionRecord[] = []
  /** Set in `before`, consumed in `after` for the same callID. */
  pending: ActionRecord | null = null
  /** Advisory produced before execution, delivered with the result text. */
  pendingAdvisory: { callID: string; detection: Detection } | null = null
  /** True once any productive action succeeded in this session. */
  everWrote = false
  calls = 0
  blocks = 0
  advisories = 0
  aborts = 0
  blockedAttempts = 0
  /** Consecutive blocks of the same action identity. */
  blockStreak = 0
  lastBlockedKey = ""
  /**
   * Set once the session has been aborted. Everything else stays silent
   * afterwards: an aborted session cannot be helped by another verdict, and a
   * second abort request against a stopped session is noise.
   */
  aborted = false
  /** Content-level accumulators, which the action log cannot reconstruct. */
  readonly content = new ContentState()
  triggers: TriggerRecord[] = []
  zeroReasoningStreak = 0
  /**
   * Whether this provider has ever reported a non-zero reasoning token count.
   * If it never does, reasoning is unobservable and must not be judged.
   */
  reasoningReported = false
  /**
   * Executed tool calls in the step that is being finished.
   *
   * Reset at every step boundary; a step that ends with this still at zero is a
   * step in which the model said something and changed nothing.
   */
  stepCalls = 0
  /** Finished steps in a row that executed no tool call at all. */
  quietSteps = 0
  /**
   * Consecutive answers that repeated the previous answer with no action in
   * between, and no workspace change since the first of them.
   *
   * Survives `beginTurn` on purpose: a parent agent re-prompting a stuck child
   * opens a new turn every time, and that is precisely when the child repeats
   * itself. The epoch anchor is what keeps this from accusing a session that
   * really did work in between.
   */
  answerLoopStreak = 0
  /** Workspace generation at the first answer of the current streak. */
  answerEpoch = 0
  lastStepPart = ""
  /** Notes queued for the next model request (the only channel at step level). */
  steering: string[] = []
  /** Remaining free passes granted for this session. */
  allowOnce: number

  private seq = 0

  constructor(id: string, allowOnce = 0) {
    this.id = id
    this.allowOnce = allowOnce
  }

  nextSeq(): number {
    this.seq += 1
    return this.seq
  }

  push(record: ActionRecord): void {
    this.history.push(record)
    if (this.history.length > HISTORY_LIMIT) {
      this.history.splice(0, this.history.length - HISTORY_LIMIT)
    }
  }

  /**
   * A new user turn is a fresh intent: earlier stagnation says nothing about
   * what the human just asked for. Workspace generation and totals survive,
   * because the files really did change.
   *
   * The answer loop is the one thing that survives too, and for the same
   * reason `history` is cleared: a caller that keeps asking the same thing is
   * still the same task, and a child session repeating its answer after each
   * re-prompt is the failure worth catching. It stays bounded by the epoch —
   * real work between the answers resets it.
   *
   * A note queued for the next request survives as well. Clearing it here was
   * the reason `answer-loop` could never be heard: its failure ends the turn,
   * so the next request only ever arrives with a new user message — which
   * wiped the note before any request could carry it. The note is cleared at
   * the next step boundary instead, where it has been delivered.
   */
  beginTurn(): void {
    this.history = []
    this.pending = null
    this.pendingAdvisory = null
    this.zeroReasoningStreak = 0
    this.blockStreak = 0
    this.lastBlockedKey = ""
    this.aborted = false
    this.content.beginTurn()
  }

  /**
   * Advance the workspace generation.
   *
   * Only called when content verifiably changed. A failed write, or a write of
   * bytes identical to what is already on disk, must not count: otherwise an
   * agent can manufacture "progress" by rewriting the same file.
   */
  bumpEpoch(): void {
    this.epoch += 1
  }

  takePending(callID: string): ActionRecord | null {
    if (!this.pending || this.pending.callID !== callID) return null
    const record = this.pending
    this.pending = null
    return record
  }

  recordTrigger(detection: Detection, label: string): void {
    this.triggers.push({
      at: Date.now(),
      seq: 0,
      detector: detection.detector,
      severity: detection.severity,
      observed: detection.observed,
      threshold: detection.threshold,
      summary: detection.summary,
      label,
    })
    if (this.triggers.length > 200) this.triggers.splice(0, this.triggers.length - 200)
    if (detection.severity === "block") this.blocks += 1
    else if (detection.severity === "abort") this.aborts += 1
    else this.advisories += 1
  }

  /** Track a blocked attempt without polluting the executed-action log. */
  noteBlock(record: ActionRecord): void {
    this.blockedAttempts += 1
    this.blockStreak = record.key === this.lastBlockedKey ? this.blockStreak + 1 : 1
    this.lastBlockedKey = record.key
  }

  /**
   * Record that the session was aborted, and why.
   *
   * "Why did the session stop?" is the same question as "why was my call
   * blocked?", so both live in the same log. A silent abort would be the least
   * maintainable thing the guard could do.
   */
  noteAbort(source: TriggerSource, summary: string, observed = 0, threshold = 0): void {
    this.aborts += 1
    this.aborted = true
    this.triggers.push({
      at: Date.now(),
      seq: 0,
      detector: source,
      severity: "abort",
      observed,
      threshold,
      summary,
      label: "",
    })
    if (this.triggers.length > 200) this.triggers.splice(0, this.triggers.length - 200)
  }

  consumeAllowOnce(): boolean {
    if (this.allowOnce <= 0) return false
    this.allowOnce -= 1
    return true
  }
}

/**
 * Sessions are keyed by id and evicted least-recently-used. Sub-agents create
 * many short-lived sessions, so an unbounded map is a real leak. `lru-cache`
 * evicts the genuinely least-recently-used entry; the hand-written version this
 * replaces was a `delete` plus "drop the first key" dance, repeated in
 * `MutationTracker` and in the content tracks.
 */
export class SessionStore {
  private readonly sessions: LRUCache<string, SessionState>

  constructor(limit = 32) {
    this.sessions = new LRUCache({ max: limit })
  }

  get(id: string, allowOnce = 0): SessionState {
    const existing = this.sessions.get(id)
    if (existing) return existing

    const created = new SessionState(id, allowOnce)
    this.sessions.set(id, created)
    return created
  }

  peek(id: string): SessionState | undefined {
    return this.sessions.peek(id)
  }

  all(): SessionState[] {
    return [...this.sessions.values()]
  }

  size(): number {
    return this.sessions.size
  }
}
