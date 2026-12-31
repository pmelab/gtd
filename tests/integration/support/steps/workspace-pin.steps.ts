import { Given, Then, When } from "quickpickle"
import assert from "node:assert"
import { execFile, execFileSync } from "node:child_process"
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { boxLegs } from "../../../../src/platform/index.js"
import {
  handBackMessage,
  leaseMessage,
  parseCommitMessage,
  PIN_STATES,
} from "../../../../src/replay/index.js"
import { readPin } from "../../../../src/workflow/index.js"
import type { GtdWorld } from "../world.js"
import { bench } from "./workspace.steps.js"

interface Ended {
  readonly status: number
  readonly stdout: string
  readonly stderr: string
}

/** What each scenario started and has not yet waited for. */
const startups = new WeakMap<GtdWorld, Promise<unknown>>()

const runGtd = (world: GtdWorld, ...args: string[]): Promise<Ended> =>
  new Promise((ended) => {
    execFile(
      process.execPath,
      [world.gtdBin, ...args],
      { cwd: world.repoDir, env: world.spawnEnv() },
      (error, stdout, stderr) =>
        ended({
          status: error === null ? 0 : typeof error.code === "number" ? error.code : 1,
          stdout,
          stderr,
        }),
    )
  })

const until = async (what: string, holds: () => boolean): Promise<void> => {
  for (let i = 0; i < 600; i++) {
    if (holds()) return
    await delay(50)
  }
  assert.fail(`never happened: ${what}`)
}

const shimFile = (world: GtdWorld, name: string): string => join(world.pathShimDir!, name)

// The gtd on PATH, whose `gtd bundle` stops after `bytes` bytes until it is released.
Given(
  "gtd bundle on PATH prints {int} bytes of the pin and is held there",
  (world: GtdWorld, bytes: number) => {
    const at = (name: string) => shimFile(world, name)
    writeFileSync(
      at("gtd"),
      `#!/bin/sh
[ "$1" = bundle ] || exec node "${world.gtdBin}" "$@"
node "${world.gtdBin}" bundle > "${at("whole")}" || exit 1
head -c ${bytes} "${at("whole")}"
touch "${at("held")}"
while [ ! -e "${at("released")}" ]; do sleep 0.05; done
[ ! -e "${at("fails")}" ] || { echo "gtd bundle: out of luck" >&2; exit 1; }
tail -c +${bytes + 1} "${at("whole")}"
`,
    )
    // A scenario that fails while it is held must not leave the process behind.
    world.closers.push(async () => {
      writeFileSync(at("released"), "")
      await startups.get(world)?.catch(() => {})
    })
  },
)

Given(
  "gtd next --json in {string} is a real run in the test project",
  async (world: GtdWorld, ref: string) => {
    const b = bench(world)
    b.realNext.set(await b.pathOf(ref), () => runGtd(world, "next", "--json"))
  },
)

const heldBundle = (world: GtdWorld): Promise<void> =>
  until("gtd bundle is held", () => existsSync(shimFile(world, "held")))

When("the box's driver starts and its gtd bundle is held", async (world: GtdWorld) => {
  startups.set(
    world,
    runGtd(world, "drive").then(({ status, stdout, stderr }) => {
      world.lastResult = { exitCode: status, stdout, stderr }
    }),
  )
  await heldBundle(world)
})

const legsOf = (world: GtdWorld) =>
  boxLegs({
    env: world.spawnEnv(),
    home: world.repoDir,
    store: join(world.repoDir, "store"),
    self: [process.execPath, world.gtdBin],
    workflowModule: "gtd.config.ts",
    pinSource: (bytes) => readPin(bytes).source,
    pinState: PIN_STATES.add,
    legIn: (message) => parseCommitMessage(message).leg,
    leaseMessage,
    handBackMessage,
  })

When("the box prepares a leg and its gtd bundle is held", async (world: GtdWorld) => {
  startups.set(world, legsOf(world).prepare(world.repoDir, ["--wait"]))
  await heldBundle(world)
})

When("the held gtd bundle finishes", async (world: GtdWorld) => {
  writeFileSync(shimFile(world, "released"), "")
  await startups.get(world)
})

When("the held gtd bundle fails", async (world: GtdWorld) => {
  writeFileSync(shimFile(world, "fails"), "")
  writeFileSync(shimFile(world, "released"), "")
  await startups.get(world)?.catch(() => {})
})

Then("the leg may start, and its lease is the last commit", async (world: GtdWorld) => {
  const ready = await startups.get(world)
  assert.deepStrictEqual(ready, { kind: "ready", branch: "main", proceed: true })
  const hash = legsOf(world).lease(world.repoDir, { id: "leg-1", machine: "mbp" })
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: world.repoDir, encoding: "utf8" })
  assert.strictEqual(head.trim(), hash)
})

Then("the leg is refused with {string}", async (world: GtdWorld, message: string) => {
  await assert.rejects(startups.get(world)!, { message })
})

Then("the driver's log contains {string}", async (world: GtdWorld, text: string) => {
  const { log } = JSON.parse((await runGtd(world, "next", "--json")).stdout) as { log: string }
  const written = readFileSync(resolve(world.repoDir, log), "utf8")
  assert.ok(written.includes(text), written)
})

When("the workspace reads gtd next in {string} again", async (world: GtdWorld, ref: string) => {
  const b = bench(world)
  const path = await b.pathOf(ref)
  const before = b.nextRuns.filter((p) => p === path).length
  await b.changeGtd(path)
  b.prints.set(path, `${b.prints.get(path) ?? ""}x`)
  // Waits for the runs it starts.
  await b.advance(30_000)
  assert.ok(b.nextRuns.filter((p) => p === path).length > before, "gtd next did not run")
})

Then("the pin's commit changed only the pin", (world: GtdWorld) => {
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: world.repoDir, encoding: "utf8" }).trim()
  const pins = git("log", "--all", "--grep=^Gtd-Pin: add", "--format=%H").split("\n")
  assert.strictEqual(pins.length, 1, pins.join("\n"))
  assert.strictEqual(git("show", "--name-status", "--format=", pins[0]!), "A\t.gtd/process.gtdpin")
})

Then("no pin file is in the worktree", (world: GtdWorld) => {
  const left = readdirSync(join(world.repoDir, ".gtd")).filter((f) => f.includes("gtdpin"))
  assert.deepStrictEqual(left, [])
})

Then("no command starting with {string} ran", (world: GtdWorld, prefix: string) => {
  assert.deepStrictEqual(
    bench(world).executed.filter((argv) => argv.startsWith(prefix)),
    [],
  )
})

Then(
  "the workspace shows {string} as the error of {string}",
  async (world: GtdWorld, message: string, ref: string) => {
    const views = (await bench(world).projects()).flatMap((project) => project.worktrees)
    const path = await bench(world).pathOf(ref)
    const shown = views.find((w) => w.path === path)
    assert.strictEqual(shown?.status, "error")
    assert.ok(shown.message?.includes(message), shown.message)
  },
)
