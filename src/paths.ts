/**
 * The names the plugin answers to.
 *
 * This lives in its own module because two layers with different constraints
 * both need them: the loader (`src/config.ts`, which may use the filesystem)
 * and the advice a blocked agent receives (`src/response.ts`, quoted in a tool
 * error, and `src/detectors/`, which may not import anything with a runtime
 * dependency — see `test/purity.test.ts`). A constant next to the loader would
 * pull `node:fs` into the rules; a literal in each message would drift from it.
 */

/** The tuning file, named after the plugin. JSONC: comments are welcome. */
export const CONFIG_FILE = "agent-unstuck.jsonc"

/**
 * Environment variables are named after the plugin too: `AGENT_UNSTUCK_DISABLE`
 * and friends. A bare `UNSTUCK_*` would look like another program's variable in
 * a shell that runs several guards.
 */
export const ENV_PREFIX = "AGENT_UNSTUCK_"

/**
 * The phase variable is the exception: no prefix, on purpose.
 *
 * Every other variable *configures this guard*; this one *describes the task*
 * the agent is in — a fact whoever launched it knows, and the guard only
 * consumes. A harness that drives several guards, or restarts one mid-run, sets
 * `AGENT_PHASE` once and every consumer reads the same value instead of learning
 * each guard's prefix. It is an input contract, not a plugin setting, so it must
 * not be renamed along with the `AGENT_UNSTUCK_*` family.
 *
 * The value is a name from a closed vocabulary, matched exactly: `main`,
 * `verify`, `fix`, each of the last two optionally followed by a kebab suffix
 * (`verify-1`). The suffix is the harness's; the spelling is the file's.
 *
 * The name is not ours alone. Other harnesses export a task context under the
 * same `AGENT_*` family — `dev_harness` sets `AGENT_PHASE` to `mutate` or
 * `autorepair`, LLM-Forge to `phase2` — with vocabularies that have nothing to
 * do with this one. That is why a value the guard does not recognise resolves to
 * `main`: a phase we know nothing about may leave the guard as strict as its
 * defaults, never laxer.
 */
export const PHASE_ENV = "AGENT_PHASE"

/**
 * The first line of every block. `src/index.ts` reads it back to tell its own
 * refusal from an internal bug, so it is a constant and not a literal twice.
 */
export const BLOCK_PREFIX = "agent-unstuck stopped this call"
