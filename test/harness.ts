import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { UnstuckPlugin } from "../src/index"
import { CONFIG_FILE } from "../src/paths"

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
   * Stream a text or reasoning part the way OpenCode 1.19 does: one
   * `message.part.delta` per chunk, then a `message.part.updated` snapshot.
   * Callers pass the part's *accumulated* text.
   */
  part(kind: "text" | "reasoning", text: string, partID?: string): Promise<void>
  /** Stream a chunk with no snapshot — the host's steady state. */
  delta(kind: "text" | "reasoning", text: string, partID?: string): Promise<void>
  /** Emit a `message.updated` event, which is the only carrier of a role. */
  message(role: "user" | "assistant", messageID?: string): Promise<void>
  /** Open a new step, the boundary at which queued notes go stale. */
  beginStep(): Promise<void>
  /** Start a turn whose parts belong to `messageID`. */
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
  /** File name under `.opencode/`; the default is the current one. */
  configName?: string
  env?: Record<string, string | undefined>
  sessionID?: string
}

let counter = 0

export async function createHarness(options: HarnessOptions = {}): Promise<Harness> {
  const directory = mkdtempSync(join(tmpdir(), "agent-unstuck-test-"))
  mkdirSync(join(directory, ".opencode"), { recursive: true })
  writeFileSync(
    join(directory, ".opencode", options.configName ?? CONFIG_FILE),
    options.rawConfig ?? JSON.stringify({ trace: false, ...options.config }),
  )

  // The plugin trusts `XDG_*` to say where config and traces live. Left at the
  // host's value, a test that falls back to defaults — a malformed config file
  // is the case — writes into the operator's real state directory.
  const isolation = { XDG_CONFIG_HOME: directory, XDG_STATE_HOME: directory }

  const saved: Record<string, string | undefined> = {}
  for (const [key, value] of Object.entries({ ...isolation, ...options.env })) {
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
  let role: "user" | "assistant" = "assistant"
  let messageID = "msg_1"

  /**
   * Emit a raw event.
   *
   * The V1 event union this plugin is typed against lags the host: streaming
   * arrives as `message.part.delta`, and `message.updated` carries `sessionID`,
   * neither of which the union declares. The shapes are pinned by the tests in
   * `test/host-contract.test.ts`, so the cast is the only thing being bypassed.
   */
  const emit = async (event: unknown): Promise<void> => {
    await hooks.event?.({ event: event as never })
  }

  const stream = async (
    kind: "text" | "reasoning",
    text: string,
    partID?: string,
  ): Promise<void> => {
    const id = partID ?? `prt_${kind}`
    const previous = published.get(id) ?? ""
    // A real host emits a delta only while the text grows from its last state;
    // a part rewritten from the start publishes a snapshot with no delta.
    const grew = text.length > previous.length && text.startsWith(previous)
    published.set(id, text)

    if (grew) {
      await emit({
        type: "message.part.delta",
        properties: {
          sessionID,
          messageID,
          partID: id,
          field: kind,
          delta: text.slice(previous.length),
        },
      })
    }

    await emit({
      type: "message.part.updated",
      properties: {
        part: {
          id,
          sessionID,
          messageID,
          type: kind,
          text,
          time: { start: 0 },
        },
      },
    })
  }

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
      await stream(kind, text, partID)
    },
    async delta(kind, text, partID) {
      const id = partID ?? `prt_${kind}`
      // Deltas are the host's own record of what it streamed; the later
      // snapshot must agree with them, so the harness keeps the ledger too.
      published.set(id, (published.get(id) ?? "") + text)
      await emit({
        type: "message.part.delta",
        properties: {
          sessionID,
          messageID,
          partID: id,
          field: kind,
          delta: text,
        },
      })
    },
    async message(next, id) {
      role = next
      if (id) messageID = id
      await emit({
        type: "message.updated",
        properties: { sessionID, info: { id: messageID, role } },
      })
    },
    async beginStep() {
      parts += 1
      await emit({
        type: "message.part.updated",
        properties: {
          part: { id: `prt_start_${parts}`, sessionID, messageID, type: "step-start" },
        },
      })
    },
    async step(reason, tokens) {
      parts += 1
      await emit({
        type: "message.part.updated",
        properties: {
          part: {
            id: `prt_${parts}`,
            sessionID,
            messageID,
            type: "step-finish",
            reason,
            cost: 0,
            tokens: { input: 0, output: tokens.output, reasoning: tokens.reasoning, cache: { read: 0, write: 0 } },
          },
        },
      })
    },
    async turn() {
      await hooks["chat.message"]?.({ sessionID }, { message: {} as never, parts: [] })
    },
    async event(next) {
      await emit(next)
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
