import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { UnstuckPlugin } from "../src/index"

/**
 * Test harness that drives the plugin through the same hook contract OpenCode
 * uses: decide in `before`, execute, account in `after`.
 *
 * Testing the real plugin function rather than the detectors alone is
 * deliberate. Most of the interesting failure modes (a pending record leaking
 * between calls, an advisory attached to the wrong result, a block being
 * swallowed by the fail-open path) live in the wiring, not in the detectors.
 */

export interface CallResult {
  blocked: boolean
  error: string
  /** Tool output as the model would see it, including any advisory. */
  output: string
}

export interface Harness {
  readonly directory: string
  readonly sessionID: string
  /** Session ids the guard asked the client to abort, in order. */
  readonly aborts: string[]
  call(tool: string, args: Record<string, unknown>, result?: CallResultSpec): Promise<CallResult>
  step(reason: string, tokens: { reasoning: number; output: number }): Promise<void>
  /**
   * Stream a text or reasoning part. Pass the part's *accumulated* text, the way
   * OpenCode publishes it: callers that want a delta-by-delta replay simply keep
   * appending and re-send the whole string.
   */
  part(kind: "text" | "reasoning", text: string, partID?: string): Promise<void>
  turn(): Promise<void>
  event(event: unknown): Promise<void>
  systemPrompt(): Promise<string>
}

export interface CallResultSpec {
  output?: string
  metadata?: Record<string, unknown>
}

export interface HarnessOptions {
  config?: Record<string, unknown>
  /** Write this verbatim instead of serializing `config`, to test bad input. */
  rawConfig?: string
  env?: Record<string, string | undefined>
  sessionID?: string
}

let counter = 0

export async function createHarness(options: HarnessOptions = {}): Promise<Harness> {
  const directory = mkdtempSync(join(tmpdir(), "unstuck-test-"))
  mkdirSync(join(directory, ".opencode"), { recursive: true })
  writeFileSync(
    join(directory, ".opencode", "unstuck.json"),
    options.rawConfig ?? JSON.stringify({ trace: false, ...options.config }),
  )

  const saved: Record<string, string | undefined> = {}
  for (const [key, value] of Object.entries(options.env ?? {})) {
    saved[key] = process.env[key]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }

  counter += 1
  const sessionID = options.sessionID ?? `ses_test_${counter}`
  const aborts: string[] = []

  const hooks = await UnstuckPlugin(
    {
      directory,
      worktree: directory,
      project: { id: "test", worktree: directory, time: { created: 0 } },
      client: {
        session: {
          abort: async ({ path }: { path: { id: string } }) => {
            aborts.push(path.id)
            return { data: true }
          },
        },
      },
      serverUrl: new URL("http://localhost:4096"),
      $: () => Promise.resolve(),
      experimental_workspace: { register: () => {} },
    } as never,
    undefined,
  )

  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }

  let calls = 0
  let parts = 0
  /** Last text published per part, so the harness emits the delta like the host. */
  const published = new Map<string, string>()

  return {
    directory,
    sessionID,
    aborts,
    async call(tool, args, result) {
      calls += 1
      const callID = `call_${calls}`
      const before = hooks["tool.execute.before"]
      if (!before) return { blocked: false, error: "", output: "" }

      try {
        await before({ tool, sessionID, callID }, { args })
      } catch (error) {
        return { blocked: true, error: (error as Error).message, output: "" }
      }

      const output = {
        title: tool,
        output: result?.output ?? "",
        metadata: result?.metadata ?? {},
      }
      await hooks["tool.execute.after"]?.({ tool, sessionID, callID, args }, output)
      return { blocked: false, error: "", output: output.output }
    },
    async part(kind, text, partID) {
      const id = partID ?? `prt_${kind}`
      const previous = published.get(id) ?? ""
      // A real host publishes the part plus the delta that produced it; a part
      // rewritten from the start publishes no delta at all.
      const delta = text.length > previous.length && text.startsWith(previous)
        ? text.slice(previous.length)
        : undefined
      published.set(id, text)
      await hooks.event?.({
        event: {
          type: "message.part.updated",
          properties: {
            part: {
              id,
              sessionID,
              messageID: "msg_1",
              type: kind,
              text,
              time: { start: 0 },
            },
            ...(delta === undefined ? {} : { delta }),
          },
        },
      })
    },
    async step(reason, tokens) {
      parts += 1
      await hooks.event?.({
        event: {
          type: "message.part.updated",
          properties: {
            part: {
              id: `prt_${parts}`,
              sessionID,
              messageID: "msg_1",
              type: "step-finish",
              reason,
              cost: 0,
              tokens: { input: 0, output: tokens.output, reasoning: tokens.reasoning, cache: { read: 0, write: 0 } },
            },
          },
        },
      })
    },
    async turn() {
      await hooks["chat.message"]?.({ sessionID }, { message: {} as never, parts: [] })
    },
    async event(event) {
      await hooks.event?.({ event: event as never })
    },
    async systemPrompt() {
      const output = { system: [] as string[] }
      await hooks["experimental.chat.system.transform"]?.({ sessionID } as never, output)
      return output.system.join("\n")
    },
  }
}

/** A shell call whose outcome is a compiler-style failure. */
export function failed(result: CallResultSpec = {}): CallResultSpec {
  return {
    output: result.output ?? "error: something failed",
    metadata: { exit: 1, ...result.metadata },
  }
}
