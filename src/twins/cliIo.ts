import type { CliIo, ToolCommands } from "../cli/index.js"
import type { InMemRepo } from "./InMemRepo.js"
import { testLayers } from "./Layers.js"
import type { CommandTable } from "./Ports.js"

export interface CapturedCliResult {
  readonly stdout: string
  /** stdout as written, for a binary artifact `stdout` would decode. */
  readonly stdoutBytes: Uint8Array
  readonly stderr: string
  readonly exitCode: number
}

export const makeCapturingCliIo = (
  repo: InMemRepo,
  env: Readonly<Record<string, string | undefined>> = {},
  tools: Partial<ToolCommands["Service"]> = {},
  stdin = "",
  /** The working directory gtd sees; `testLayers`' default when absent. */
  root?: string,
  /** The commands a script a command runs may name. */
  commands?: CommandTable,
): { readonly io: CliIo; readonly result: () => CapturedCliResult } => {
  let stdout: Buffer = Buffer.alloc(0)
  let stderr = ""
  let exitCode = 0
  const io: CliIo = {
    stdout: (chunk) => {
      stdout = Buffer.concat([stdout, Buffer.from(chunk)])
    },
    stderr: (chunk) => {
      stderr += chunk
    },
    exit: (code) => {
      exitCode = code
    },
    // `narrate: io.stderr` is the SAME sink `stderr` above already captures
    // errors into — narration lands in the exact same buffer, exactly like a
    // real invocation's narration and remediation share one fd.
    layers: (verbose) =>
      testLayers(repo, {
        env,
        narrate: (line) => (stderr += line),
        verbose,
        tools,
        stdin,
        ...(root !== undefined ? { root } : {}),
        ...(commands !== undefined ? { commands } : {}),
      }),
  }
  return {
    io,
    result: () => ({ stdout: stdout.toString("utf8"), stdoutBytes: stdout, stderr, exitCode }),
  }
}
