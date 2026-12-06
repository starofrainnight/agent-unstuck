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
 * The phase variable differs in meaning, not in name: it describes the task the
 * agent is in — a fact whoever launched it knows and the guard only consumes —
 * while every other variable configures this guard. It still carries the prefix,
 * because a name a shell exports is a name this plugin owns; the task vocabulary
 * is passed in through it, not the other way round.
 *
 * The value is a name from a closed vocabulary, matched exactly: `main`, and
 * `verify` optionally followed by a kebab suffix (`verify-1`). The suffix is the
 * harness's; the spelling is the file's. `fix` is not one of the names: nothing
 * read it, so accepting it only promised an effect that did not exist.
 *
 * Other harnesses describe a task under their own names (`dev_harness`:
 * `mutate` / `autorepair`; LLM-Forge: `phase2`) with vocabularies that have
 * nothing to do with this one, and a value the guard does not recognise resolves
 * to `main`: a phase we know nothing about may leave the guard as strict as its
 * defaults, never laxer.
 */
export const PHASE_ENV = "AGENT_UNSTUCK_PHASE"

/**
 * The first line of every block. `src/index.ts` reads it back to tell its own
 * refusal from an internal bug, so it is a constant and not a literal twice.
 */
export const BLOCK_PREFIX = "agent-unstuck stopped this call"
