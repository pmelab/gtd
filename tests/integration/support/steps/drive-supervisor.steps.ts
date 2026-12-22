import { Given, Then } from "quickpickle"
import assert from "node:assert"
import { mkdtempSync, rmSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { SUPERVISOR_ENV, SUPERVISOR_WORKTREE_ENV } from "../../../../src/wire/index.js"
import type { GtdWorld } from "../world.js"

interface Heard {
  readonly lines: Record<string, unknown>[]
  closed: boolean
}

const heard = new WeakMap<GtdWorld, Heard>()

Given(
  "a supervisor listens for drivers, for the worktree {string}",
  async (world: GtdWorld, worktree: string) => {
    const dir = mkdtempSync(join(tmpdir(), "gtd-link-"))
    const path = join(dir, "drivers.sock")
    const state: Heard = { lines: [], closed: false }
    const server = createServer((socket) => {
      let buffer = ""
      socket.setEncoding("utf8")
      socket.on("data", (chunk: string) => {
        buffer += chunk
        let end: number
        while ((end = buffer.indexOf("\n")) !== -1) {
          state.lines.push(JSON.parse(buffer.slice(0, end)) as Record<string, unknown>)
          buffer = buffer.slice(end + 1)
        }
      })
      socket.on("close", () => (state.closed = true))
    })
    await new Promise<void>((listening) => server.listen(path, listening))
    heard.set(world, state)
    world.liveEnvOverrides[SUPERVISOR_ENV] = path
    world.liveEnvOverrides[SUPERVISOR_WORKTREE_ENV] = worktree
    world.closers.push(
      () =>
        new Promise((closed) =>
          server.close(() => {
            rmSync(dir, { recursive: true, force: true })
            closed()
          }),
        ),
    )
  },
)

Then(
  "the supervisor heard the driver of {string} end with the record {string} {string}",
  (world: GtdWorld, worktree: string, state: string, title: string) => {
    const got = heard.get(world)!
    assert.ok(got.closed, "the driver's connection is still open")
    assert.ok(got.lines.length > 0, "the driver never connected")
    for (const line of got.lines) assert.strictEqual(line["worktree"], worktree)
    assert.deepStrictEqual(got.lines.at(-1)?.["record"], { state, title })
  },
)
