import { Effect, FileSystem, Layer } from "effect"
import { ChildProcessSpawner } from "effect/process"
import { tmpdir } from "node:os"
import { expect, it, vi } from "vitest"

const loaded = vi.hoisted(() => new Set<string>())
vi.mock("./ui/index.js", async (importOriginal) => (loaded.add("ui"), importOriginal()))
// lsp, judges and supervisor stand in for a broken install: importing any of them fails. Vitest
// replaces a factory's own message, so the tests below read only that a cause
// follows gtd's prefix.
vi.mock("./lsp/index.js", () => {
  loaded.add("lsp")
  throw new Error("missing")
})
vi.mock("./judges/index.js", () => {
  loaded.add("judges")
  throw new Error("missing")
})
vi.mock("./supervisor/index.js", () => {
  loaded.add("supervisor")
  throw new Error("missing")
})

import { runCli, ToolCommands } from "./cli/index.js"
import { CommandRunner, GtdError } from "./platform/index.js"
import { liveToolCommands } from "./program.js"
import { InMemRepo, makeCapturingCliIo } from "./twins/index.js"
import { EXIT_RUNTIME_ERROR } from "./wire/index.js"

const CONFIG = `
export default async ({ human }) => {
  await human("idle", "hi")
}
`

const tools = liveToolCommands.pipe(
  Layer.provide(CommandRunner.layer(() => Effect.fail(new Error("no shell in this test")))),
  Layer.provide(FileSystem.layerNoop({})),
  Layer.provide(
    Layer.succeed(
      ChildProcessSpawner.ChildProcessSpawner,
      ChildProcessSpawner.make(() => Effect.die("no spawn in this test")),
    ),
  ),
)

it("gtd next loads no ui, lsp or judge module", async () => {
  const repo = new InMemRepo()
  repo.writeFile("gtd.config.ts", CONFIG)
  repo.seedCommit("chore: init")
  const live = await Effect.runPromise(Effect.provide(ToolCommands, tools))
  const { io, result } = makeCapturingCliIo(repo, {}, live)

  await Effect.runPromise(runCli(["node", "gtd.js", "next", "--json"], io))

  expect(result().exitCode).toBe(0)
  expect([...loaded]).toEqual([])
})

it("a tool that fails to load fails its command as a GtdError, exit 1", async () => {
  const live = await Effect.runPromise(Effect.provide(ToolCommands, tools))
  const { io, result } = makeCapturingCliIo(new InMemRepo(), {}, live)

  await Effect.runPromise(runCli(["node", "gtd.js", "lsp"], io))

  expect(result().exitCode).toBe(EXIT_RUNTIME_ERROR)
  expect(result().stderr).toMatch(/gtd lsp: could not load — \S/)
  // `gtd drive` asks the judge in-process, so its port is driven here.
  const judged = live.judge({ provider: "fixed", cwd: tmpdir(), env: {}, input: "" })
  await expect(judged).rejects.toBeInstanceOf(GtdError)
  await expect(judged).rejects.toThrow(/^gtd judge: could not load — \S/)
})

it("gtd workspace serve fails as a GtdError when the supervisor fails to load", async () => {
  const live = await Effect.runPromise(Effect.provide(ToolCommands, tools))
  const { io, result } = makeCapturingCliIo(new InMemRepo(), {}, live)

  await Effect.runPromise(runCli(["node", "gtd.js", "workspace", "serve"], io))

  expect(result().exitCode).toBe(EXIT_RUNTIME_ERROR)
  expect(result().stderr).toMatch(/gtd workspace: could not load — \S/)
})
