/**
 * Content-level repetition primitives.
 *
 * Counting tool calls cannot see a model that repeats itself *inside one step*:
 * there is no second action to compare against, and a degenerate call may never
 * end at all. These rules judge the step's own generated text instead.
 *
 * Adapted from dsh-loop-guard (https://github.com/MrWeiCodes/dsh-loop-guard,
 * MIT). The algorithms are kept, along with the three measurements that
 * justify their shape — dropping the reasoning behind them would leave rules
 * that look arbitrary and get "simplified" back into false positives:
 *
 *  1. **Exactness, not a ratio.** A coverage measure over repeated n-grams reads
 *     0.72 for a 40-row markdown table, 0.76 for a log listing, 0.82 for
 *     generated CSS rows and 0.84 for a JSON dump, against 0.92-0.99 for a real
 *     bleed. Separating a loop from legitimate repetitive output by 0.06 is not
 *     a margin worth cutting somebody's call over; verbatim periodicity is 0 for
 *     every one of those samples and non-zero only for the degenerate shape.
 *  2. **A period cap below the real period fails silently.** Measured bleed
 *     periods reached 409 characters, so the cap here is 512. At 256 that bleed
 *     returned 0, the guard never fired, and the turn had to be aborted by hand.
 *  3. **A bleed can reshuffle a small phrase pool** instead of repeating one
 *     period, and that shape has no period at any cap. Counting the mass sitting
 *     in lines already seen catches it. Coverage alone cannot separate it from a
 *     code block quoted twice (the before/after of a planned edit), so the
 *     concentration guard is required, not decorative.
 *
 * Nothing here reads files, the clock, or the SDK: these are pure functions and
 * accumulators, which is what lets the offline tools replay a recorded session
 * through the same rules the live guard applies.
 */

/** Fixed window for the cross-step similarity measure, in characters. */
export const GRAM_SIZE = 4

/**
 * Characters of new text required before the cycle rule re-scans the tail.
 *
 * The scan is bounded by the period cap and the minimum span, so a fixed stride
 * keeps the whole rule linear in emitted characters: a 400 000-character bleed
 * is scanned ~12 500 times, each scan bounded, instead of once per 2-character
 * token.
 */
const CYCLE_STRIDE = 32

/**
 * The shortest line the phrase-pool rule counts.
 *
 * Generated code repeats `}` and `);` by the hundred legitimately, and a brace
 * is one character. Two characters is the floor at which a line starts carrying
 * content (`OK`, `Go`), which is exactly the vocabulary a pool bleed recombines.
 */
const LINE_MIN_CHARS = 2

/**
 * A line longer than this is counted by its tail only.
 *
 * The pool exists to recognise small phrases; a 400 000-character line without
 * a newline is not a phrase, and holding it whole would make the accumulator's
 * memory grow with the bleed. Bounding it costs nothing: a line that long is
 * never repeated verbatim, so it can never drive the coverage ratio.
 */
const MAX_LINE_CHARS = 4096

/** Distinct 4-grams kept for one step before the accumulator stops growing. */
const GRAM_LIMIT = 20_000

/** Parts tracked at once. A step has a handful; the rest are history. */
const PART_LIMIT = 16

/**
 * How many identical characters end `text` (the run containing the last one).
 *
 * Exists so the "template has at least two distinct characters" guard does not
 * have to materialize the template. Written as `new Set(template).size < 2` the
 * guard allocates and deduplicates the period's characters for *every* candidate
 * period, which makes one scan O(maxPeriod^2); measured on a real 183 760-char
 * reasoning bleed that form cost 17.6 s of CPU, against 0.2 s for this one.
 *
 * The two are equivalent, not merely similar: "every character in the last
 * `period` positions is the same" holds exactly when the trailing run of
 * identical characters is at least `period` long.
 */
function trailingRunLength(text: string): number {
  const length = text.length
  if (length === 0) return 0
  const last = text[length - 1]
  let run = 1
  while (run < length && text[length - 1 - run] === last) run++
  return run
}

export interface CycleMatch {
  /** Characters of periodic tail found (`>= minSpan`). */
  span: number
  /** Length of the repeating unit, in characters. */
  period: number
}

/**
 * Find a period that repeats at the tail of `text`.
 *
 * The decision rule used while a stream is still open. It stops as soon as the
 * minimum span is met, so the returned `span` is a lower bound, not the full
 * extent of the repetition — that distinction matters when reporting, and is
 * why {@link periodicTailSpan} exists.
 *
 * Two guards keep it off legitimate output:
 *
 *  - **A period of at least two distinct characters.** A run of `=` or `-` is a
 *    legitimate divider, and a one-character period would flag every long rule
 *    line in a generated document.
 *  - **The whole span must match verbatim.** A near-repeat does not qualify; see
 *    the module comment for why exactness beats a ratio here.
 *
 * @param text - accumulated output of one part.
 * @param maxPeriod - longest period to consider, in characters.
 * @param minSpan - shortest qualifying tail span, in characters.
 */
export function trailingCycle(text: string, maxPeriod: number, minSpan: number): CycleMatch | null {
  if (maxPeriod < 1) return null
  const length = text.length
  if (length < 2) return null
  const tailRun = trailingRunLength(text)

  for (let period = 1; period <= maxPeriod && period < length; period++) {
    // A template of one repeated character is a divider, not a cycle.
    if (tailRun >= period) continue
    // The last `period` characters are the template; walk backwards while the
    // text still matches itself one period earlier.
    const need = Math.max(minSpan, 2 * period) - period
    const limit = Math.min(length - period, need)
    let matched = 0
    while (matched < limit && text[length - period - 1 - matched] === text[length - 1 - matched]) {
      matched++
    }
    if (matched >= need) return { span: matched + period, period }
  }
  return null
}

/**
 * The full extent of the periodic tail, for reporting how much actually
 * repeated.
 *
 * {@link trailingCycle} is the decision rule and deliberately stops early. That
 * is right for deciding and wrong for telling the model how long it has been
 * going in circles: a bleed that cycles for 20 000 characters would be reported
 * as 512, the threshold. This walks the same qualifying period all the way back.
 * It runs once, at the update that trips the rule.
 */
export function periodicTailSpan(text: string, maxPeriod: number, minSpan: number): number {
  if (maxPeriod < 1) return 0
  const length = text.length
  if (length < 2) return 0
  const tailRun = trailingRunLength(text)

  for (let period = 1; period <= maxPeriod && period < length; period++) {
    if (tailRun >= period) continue
    const need = Math.max(minSpan, 2 * period) - period
    const limit = length - period
    let matched = 0
    while (matched < limit && text[length - period - 1 - matched] === text[length - 1 - matched]) {
      matched++
    }
    if (matched >= need) return matched + period
  }
  return 0
}

/**
 * The phrase-pool accumulator.
 *
 * Measures "how much of this text sits in lines already seen more than once",
 * and "how concentrated that vocabulary is". Both are needed: a model that
 * quotes one code block twice (before and after a planned edit) puts nearly all
 * of its mass in lines seen exactly twice, so coverage alone reads ~1.0 on a
 * call that is planning, not bleeding. Concentration — average sightings per
 * distinct line — separates them: measured real phrase-pool bleeds sit at 6.4 to
 * 84 sightings per distinct line, code-quoting calls at 1.4 to 2.5, and the
 * threshold of 4 leaves a factor of ~1.6 on each side.
 *
 * Incremental: each completed line is folded in exactly once, so the cost stays
 * linear in emitted characters.
 */
export class PhrasePool {
  /** Sightings per counted line. */
  private readonly counts = new Map<string, number>()
  /** Characters sitting in counted lines. */
  private total = 0
  /** Characters sitting in lines that have been seen more than once. */
  private repeat = 0
  /** Total sightings of counted lines (the denominator of the concentration). */
  private instances = 0
  /** Trailing text not yet terminated by a newline. */
  private partial = ""

  /** The repeated mass so far, for the report. */
  get repeatedChars(): number {
    return this.repeat
  }

  /**
   * Fold one delta in, counting only the lines it completes.
   *
   * The two guards keep a long single-line bleed linear: a delta with no newline
   * cannot complete a line, so the scan is skipped entirely, and the partial line
   * is trimmed at twice the cap rather than on every push. Trimming on every push
   * would copy the buffer once per delta — measured as the dominant cost of a
   * 320 000-character run.
   */
  push(text: string): void {
    this.partial += text
    if (text.includes("\n")) {
      let index: number
      while ((index = this.partial.indexOf("\n")) >= 0) {
        this.addLine(this.partial.slice(0, index).trim())
        this.partial = this.partial.slice(index + 1)
      }
    }
    if (this.partial.length > MAX_LINE_CHARS * 2) {
      this.partial = this.partial.slice(-MAX_LINE_CHARS)
    }
  }

  /**
   * Whether the accumulated pool has crossed every threshold.
   *
   * @param minRepeat - characters that must sit in repeated lines.
   * @param minCoverage - share of counted characters that must be repeated.
   * @param minConcentration - average sightings per distinct line.
   */
  tripped(minRepeat: number, minCoverage: number, minConcentration: number): boolean {
    if (this.repeat < minRepeat) return false
    if (this.total === 0) return false
    if (this.repeat / this.total < minCoverage) return false
    if (this.counts.size === 0) return false
    return this.instances / this.counts.size >= minConcentration
  }

  /**
   * Fold one complete line into the running counts.
   *
   * The repeat mass is maintained rather than recomputed: on the *second*
   * sighting both copies become repetition, hence `* 2`, and every sighting
   * after that adds one more copy. Lines below {@link LINE_MIN_CHARS} are
   * dropped entirely, so they never enter the denominator either.
   */
  private addLine(line: string): void {
    if (line.length < LINE_MIN_CHARS) return
    const previous = this.counts.get(line) ?? 0
    this.counts.set(line, previous + 1)
    this.total += line.length
    this.instances += 1
    if (previous === 1) this.repeat += line.length * 2
    else if (previous > 1) this.repeat += line.length
  }
}

/**
 * The distinct fixed-length windows of one text.
 *
 * Fixed-length rather than token-based on purpose: a CJK loop ("好。执行。") has
 * no whitespace, so a token histogram collapses to one token and can never
 * distinguish repetition from new material.
 */
export function grams(text: string, size = GRAM_SIZE): Set<string> {
  const out = new Set<string>()
  for (let i = 0; i + size <= text.length; i++) out.add(text.slice(i, i + size))
  return out
}

/**
 * Containment of one gram set in another: the fraction of the SMALLER set's
 * grams present in the larger.
 *
 * Containment rather than Jaccard, deliberately. A stuck model restates the
 * previous step's material and appends another sentence, so the new set is a
 * near-superset of the old one. Jaccard divides by the union and would let that
 * look like progress; containment reports the repetition directly.
 */
export function containment(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 || b.size === 0) return 0
  const [small, large] = a.size <= b.size ? [a, b] : [b, a]
  let shared = 0
  for (const gram of small) if (large.has(gram)) shared++
  return shared / small.size
}

export interface ContentLimits {
  /** Longest period considered, in characters. */
  maxPeriod: number
  /** Shortest tail span that must repeat before a cycle qualifies. */
  minSpan: number
  /** Repeated-line characters needed before the phrase-pool rule speaks. */
  minRepeat: number
  /** Share of counted characters that must sit in repeated lines. */
  minCoverage: number
  /** Sightings per distinct line required before a pool counts as a pool. */
  minConcentration: number
}

/**
 * Visible-output limits.
 *
 * `minSpan` of 256 requires a quarter-kilobyte of verbatim repetition before a
 * cycle counts — roughly 64 periods of the shortest reported shape, and far
 * beyond any table or log that merely looks repetitive.
 */
export const TEXT_LIMITS: ContentLimits = {
  maxPeriod: 512,
  minSpan: 256,
  minRepeat: 2048,
  minCoverage: 0.6,
  minConcentration: 4,
}

/**
 * Reasoning limits, stricter than the visible-output ones on purpose.
 *
 * Reasoning is private scratch space that legitimately restates a heading or a
 * plan step, so the same rule demands twice the verbatim run (512 characters)
 * before it calls a reasoning tail degenerate.
 */
export const REASONING_LIMITS: ContentLimits = { ...TEXT_LIMITS, minSpan: 512 }

/** What one part's content looks like to the repetition rule. */
export interface ContentObservation {
  /** The part being judged. */
  kind: "text" | "reasoning"
  /** Characters emitted into this part so far. */
  chars: number
  /** Characters of repetition at the tail, the quantity thresholds compare. */
  repeated: number
  /** Which rule qualified, or `null` while neither does. */
  rule: "cycle" | "lines" | null
  /** Period length of the qualifying cycle, in characters (`0` for a pool). */
  period: number
}

/**
 * One part's content, judged incrementally as it streams.
 *
 * `sync` takes the part's *latest full text* rather than a delta. That is the
 * more defensive contract: it does not depend on whether a provider emits
 * `message.part.updated` per delta or per update, nor on the `delta` field
 * being populated, and it self-heals when a part is rewritten from the start
 * (a retried attempt) by resetting on a shrink.
 */
export class ContentTrack {
  private readonly pool = new PhrasePool()
  /** Tail window, long enough to hold the largest qualifying cycle. */
  private tail = ""
  private emitted = 0
  private cycle: CycleMatch | null = null
  /**
   * Characters of repetition in the current qualifying cycle.
   *
   * Counted forward from the moment the cycle qualifies rather than measured
   * inside the tail window: a bleed that repeats for a megabyte still reports a
   * figure above every threshold, and the window can stay small.
   */
  private cycleChars = 0
  private checkedAt = 0
  /**
   * Whether an advisory has already been issued for the current repetition.
   *
   * The rule is level-triggered and would otherwise speak on every 4-character
   * update between the warn and abort thresholds — a thousand identical notes
   * queued for one request, which is how a channel gets trained to be ignored.
   * The wiring marks this on the first advisory; a broken cycle clears it, so a
   * new repetition can speak again.
   */
  noted = false

  constructor(
    readonly kind: "text" | "reasoning",
    private readonly limits: ContentLimits,
  ) {}

  /** Characters emitted into this part. */
  get chars(): number {
    return this.emitted
  }

  /**
   * Append text the host streamed as a bare delta.
   *
   * OpenCode 1.19 publishes streaming as `message.part.delta` (`field` plus
   * `delta`) and only sends `message.part.updated` snapshots at the start and
   * the end of a part. Judging snapshots alone leaves the guard blind until the
   * step is over — which is exactly when a bleed can no longer be stopped.
   */
  append(delta: string): void {
    if (delta.length === 0) return
    this.push(delta)
  }

  /**
   * Feed the part's latest state; returns the newly appended chunk.
   *
   * Used for snapshots. `delta` is used when the host provides it and it
   * accounts for exactly the growth, because slicing an accumulated string is
   * not free: a part's text is rebuilt by concatenation on every update, and
   * `slice` flattens the whole rope. On a 300 000-character part that is
   * quadratic in updates — measured at 96 s of CPU for 160 000 updates, all of it
   * spent copying text we already had. The delta path makes the same run linear.
   *
   * The length comparison is the safety net in both directions: a delta that
   * does not account for the growth falls back to the full text, and a snapshot
   * shorter than what was accumulated (a retried attempt) resets the track
   * instead of appending a duplicate.
   */
  sync(text: string, delta?: string): string {
    if (
      delta !== undefined &&
      delta.length > 0 &&
      text.length === this.emitted + delta.length
    ) {
      this.push(delta)
      return delta
    }
    if (text.length < this.emitted) this.reset()
    if (text.length <= this.emitted) return ""
    const chunk = text.slice(this.emitted)
    this.push(chunk)
    return chunk
  }

  private reset(): void {
    this.tail = ""
    this.emitted = 0
    this.cycle = null
    this.cycleChars = 0
    this.checkedAt = 0
    this.noted = false
  }

  private push(delta: string): void {
    this.emitted += delta.length
    this.pool.push(delta)

    const keep = this.limits.maxPeriod + this.limits.minSpan + CYCLE_STRIDE
    this.tail += delta
    // Trim at twice the window: the scan re-slices to `keep`, so a per-update
    // copy of the whole window buys nothing.
    if (this.tail.length > keep * 2) this.tail = this.tail.slice(-keep)

    // A cycle that is already qualified only needs the new characters checked
    // against its own period — O(delta), not a re-scan. Continuing to scan would
    // cost O(cap) per 32 characters for no new information, and a bleed runs for
    // hundreds of thousands of characters.
    if (this.cycle !== null) {
      if (this.continuesCycle(delta)) {
        this.cycleChars += delta.length
        return
      }
      this.cycle = null
      this.cycleChars = 0
      this.noted = false
    }

    if (this.emitted - this.checkedAt < CYCLE_STRIDE) return
    this.checkedAt = this.emitted
    const window = this.tail.length > keep ? this.tail.slice(-keep) : this.tail
    const match = trailingCycle(window, this.limits.maxPeriod, this.limits.minSpan)
    if (match === null) return
    this.cycle = match
    // Start from the full extent visible in the window, not the decision
    // rule's capped lower bound.
    this.cycleChars = periodicTailSpan(window, this.limits.maxPeriod, this.limits.minSpan) || match.span
  }

  /** Whether the characters just appended still respect the qualified period. */
  private continuesCycle(delta: string): boolean {
    const period = this.cycle?.period ?? 0
    if (period <= 0) return false
    const length = this.tail.length
    const checked = Math.min(delta.length, length - period)
    if (checked <= 0) return false
    for (let i = 0; i < checked; i++) {
      if (this.tail[length - 1 - i] !== this.tail[length - 1 - i - period]) return false
    }
    return true
  }

  /** Judge the part as it stands now. */
  observation(): ContentObservation {
    const pool = this.pool.tripped(
      this.limits.minRepeat,
      this.limits.minCoverage,
      this.limits.minConcentration,
    )
    const cycleSpan = this.cycle === null ? 0 : this.cycleChars

    if (cycleSpan === 0 && !pool) {
      return { kind: this.kind, chars: this.emitted, repeated: 0, rule: null, period: 0 }
    }
    if (cycleSpan >= this.pool.repeatedChars) {
      return {
        kind: this.kind,
        chars: this.emitted,
        repeated: cycleSpan,
        rule: "cycle",
        period: this.cycle?.period ?? 0,
      }
    }
    return {
      kind: this.kind,
      chars: this.emitted,
      repeated: this.pool.repeatedChars,
      rule: "lines",
      period: 0,
    }
  }
}

/** What one finished step looked like, relative to the step before. */
export interface StepObservation {
  /** Characters in the channel that just finished. */
  chars: number
  /** `containment` of the previous step's distinct grams in this step's. */
  similarity: number
  /** Whether this step restated the previous step's material. */
  repeated: boolean
}

/**
 * What a step is compared on: one minimum and one similarity per channel.
 *
 * Two channels, two settings, because the two are not the same failure.
 * Reasoning is private scratch space that legitimately restates a heading or a
 * plan, so it needs a lot of material before restatement means anything.
 * Visible text is the answer itself: repeating it is the loop, and a
 * 160-character answer that comes back unchanged carries no new information at
 * any length.
 */
export interface StepLimits {
  reasoning: { minChars: number; similarity: number }
  text: { minChars: number; similarity: number }
}

/**
 * The vocabulary of one step, compared with the step before it.
 *
 * One accumulator per channel. The three fields worth keeping distinct:
 * `grams` (the step being generated), `previous` (what the next step is
 * compared against) and `last` (the measurement, for evidence lines).
 */
class StepAccumulator {
  private grams = new Set<string>()
  private chars = 0
  /** Last `GRAM_SIZE - 1` characters, so grams spanning deltas are complete. */
  private carry = ""
  private previous: Set<string> | undefined
  private previousChars = 0
  /** The most recent comparison, kept for the evidence lines of a rule. */
  last: StepObservation | undefined

  /** Fold one delta into the step in progress. */
  push(delta: string): void {
    this.chars += delta.length
    if (this.grams.size >= GRAM_LIMIT) return
    const text = this.carry + delta
    for (let i = 0; i + GRAM_SIZE <= text.length; i++) this.grams.add(text.slice(i, i + GRAM_SIZE))
    this.carry = text.slice(-(GRAM_SIZE - 1))
  }

  /**
   * Close the step and compare it with the previous one.
   *
   * Both sides must clear `minChars`: a short answer that happens to be a
   * subset of a long one would otherwise read as 100% containment, which is a
   * measurement artefact rather than a repetition. `similarity: 0` disables
   * the comparison without disabling the accounting that feeds it.
   */
  compare(minChars: number, similarity: number): StepObservation {
    const chars = this.chars
    const current = this.grams
    const previous = this.previous

    const comparable =
      previous !== undefined &&
      previous.size > 0 &&
      current.size > 0 &&
      similarity > 0 &&
      chars >= minChars &&
      this.previousChars >= minChars
    const score = comparable ? containment(previous, current) : 0

    this.previous = current
    this.previousChars = chars
    this.clearStep()

    const observation: StepObservation = {
      chars,
      similarity: score,
      repeated: comparable && score >= similarity,
    }
    this.last = observation
    return observation
  }

  /** Drop the step in progress; keep what the next step is compared against. */
  clearStep(): void {
    this.grams = new Set<string>()
    this.chars = 0
    this.carry = ""
  }

  /** Forget everything, including the comparison partner. */
  reset(): void {
    this.clearStep()
    this.previous = undefined
    this.previousChars = 0
    this.last = undefined
  }
}

/**
 * Per-session content state.
 *
 * Holds three things the action log cannot reconstruct: the live accumulators
 * for parts that are still streaming, the comparison partner for each step
 * channel, and the cross-step streaks.
 *
 * A new user turn clears the step in progress and the reasoning channel, but
 * deliberately keeps the *answer* channel: a parent agent re-prompting a stuck
 * child produces a new "user" message, and forgetting the last answer there
 * would hide exactly the loop this layer exists for.
 */
export class ContentState {
  private readonly tracks = new Map<string, ContentTrack>()
  private readonly reasoning = new StepAccumulator()
  private readonly text = new StepAccumulator()
  /** Consecutive steps that restated their predecessor's reasoning. */
  restatedStreak = 0

  /** The reasoning channel's last comparison, for evidence lines. */
  get last(): StepObservation | undefined {
    return this.reasoning.last
  }

  /** The visible-text channel's last comparison, for evidence lines. */
  get lastText(): StepObservation | undefined {
    return this.text.last
  }

  /** The accumulator for one part, created on first sight. */
  track(partID: string, kind: "text" | "reasoning"): ContentTrack {
    const existing = this.tracks.get(partID)
    if (existing) {
      // Refresh its position so the oldest part is the one evicted.
      this.tracks.delete(partID)
      this.tracks.set(partID, existing)
      return existing
    }

    const created = new ContentTrack(kind, kind === "reasoning" ? REASONING_LIMITS : TEXT_LIMITS)
    this.tracks.set(partID, created)
    if (this.tracks.size > PART_LIMIT) {
      const oldest = this.tracks.keys().next()
      if (!oldest.done) this.tracks.delete(oldest.value)
    }
    return created
  }

  /** Fold reasoning text into the current step's vocabulary. */
  pushReasoning(delta: string): void {
    this.reasoning.push(delta)
  }

  /** Fold visible answer text into the current step's vocabulary. */
  pushText(delta: string): void {
    this.text.push(delta)
  }

  /**
   * Close the current step: measure both channels against the step before.
   *
   * Runs whether or not the rules that read it are enabled, so switching a
   * detector on mid-session does not leave it blind for three more steps.
   */
  finishStep(limits: StepLimits): void {
    const reasoning = this.reasoning.compare(limits.reasoning.minChars, limits.reasoning.similarity)
    this.restatedStreak = reasoning.repeated ? this.restatedStreak + 1 : 0
    this.text.compare(limits.text.minChars, limits.text.similarity)
  }

  /** A new user turn: the step in progress is stale, the answer memory is not. */
  beginTurn(): void {
    this.tracks.clear()
    this.reasoning.reset()
    this.text.clearStep()
    this.restatedStreak = 0
  }

  /**
   * Forget everything, including what the next answer is compared against.
   *
   * `beginTurn` is the narrower reset the plugin uses on a new instruction.
   * This one is for a caller that must drop the memory entirely — a replay
   * harness starting a second pass, and the unit tests.
   */
  reset(): void {
    this.tracks.clear()
    this.reasoning.reset()
    this.text.reset()
    this.restatedStreak = 0
  }
}
