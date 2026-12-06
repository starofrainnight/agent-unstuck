import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

/**
 * A temporary directory that does not outlive the test process.
 *
 * `mkdtemp` on its own leaks: one full `npm test` run left 2350 workspaces and
 * 32 MB in `/tmp`, and nothing ever removed them. Cleanup is registered on exit
 * rather than per test so that a run keeps its directories while it is still
 * running — a failing test leaves the evidence in place until the process ends.
 */
const created: string[] = []
let registered = false

export function tempDir(prefix: string): string {
  const directory = mkdtempSync(join(tmpdir(), prefix))
  created.push(directory)

  if (!registered) {
    registered = true
    process.once("exit", () => {
      for (const path of created) rmSync(path, { recursive: true, force: true })
    })
  }

  return directory
}
