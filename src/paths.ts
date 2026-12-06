/**
 * The file names the plugin looks for.
 *
 * This lives in its own module because two layers with different constraints
 * both need the name: the loader (`src/config.ts`, which may use the
 * filesystem) and the advice a blocked agent receives (`src/detectors/`, which
 * may not import anything with a runtime dependency — see
 * `test/purity.test.ts`). A constant next to the loader would pull `node:fs`
 * into the rules; a literal in each message would drift from it.
 */

/** The tuning file, named after the plugin. JSONC: comments are welcome. */
export const CONFIG_FILE = "agent-unstuck.jsonc"

/** The name this file had until 0.2.0. Still read, so an install keeps working. */
export const LEGACY_CONFIG_FILE = "unstuck.json"
