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
 * The first line of every block. `src/index.ts` reads it back to tell its own
 * refusal from an internal bug, so it is a constant and not a literal twice.
 */
export const BLOCK_PREFIX = "agent-unstuck stopped this call"
