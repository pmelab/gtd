import { Given, Then, When, type DataTable } from "quickpickle"
import assert from "node:assert"
import { connect } from "node:net"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { isDeepStrictEqual } from "node:util"
import { supervisorLink, type SupervisorLink } from "../../../../src/platform/index.js"
import { SUPERVISOR_ENV, SUPERVISOR_WORKTREE_ENV } from "../../../../src/wire/index.js"
import { stateDirectory } from "../../../../src/supervisor/index.js"
import { settle } from "../../../../src/twins/index.js"
import type { StatusRecord } from "../../../../src/workspace/index.js"
import type { GtdWorld } from "../world.js"
import { filled } from "./workspace-notify.steps.js"
import { bench, worktreeView } from "./workspace.steps.js"

Given(
  "a driver that an earlier supervisor started runs in {string}",
  async (world: GtdWorld, ref: string) => {
    await bench(world).seedDriver(ref)
  },
)

Given(
  "a driver that an earlier supervisor started on the rex server {string} runs in {string}",
  async (world: GtdWorld, rex: string, ref: string) => {
    await bench(world).seedDriver(ref, rex)
  },
)

Then(
  "every driver pane on the rex server {string} is closed",
  async (world: GtdWorld, rex: string) => {
    const b = bench(world)
    const panes = b.terminal.panes().filter((p) => p.rex === rex)
    assert.ok(panes.length > 0, `no pane was opened on ${rex}`)
    for (const pane of panes)
      assert.strictEqual(await b.terminal.adapter.status(pane.handle), undefined, pane.handle)
  },
)

Given(
  "the terminal cannot tell whether the driver in {string} runs",
  async (world: GtdWorld, ref: string) => {
    const b = bench(world)
    b.untold.add(await b.paneOf(ref))
  },
)

Given(
  "the terminal can tell again whether the driver in {string} runs",
  async (world: GtdWorld, ref: string) => {
    const b = bench(world)
    b.untold.delete(await b.paneOf(ref))
  },
)

When("the machine with the rex server {string} goes offline", (world: GtdWorld, rex: string) => {
  bench(world).offlineRex.add(rex)
})

When("the machine with the rex server {string} is back", (world: GtdWorld, rex: string) => {
  bench(world).offlineRex.delete(rex)
})

Given("the driver in {string} reports:", async (world: GtdWorld, ref: string, record: string) => {
  const b = bench(world)
  b.terminal.report(await b.paneOf(ref), JSON.parse(record) as StatusRecord)
  await settle()
})

Given(
  "the driver in {string} reports without a hint:",
  async (world: GtdWorld, ref: string, record: string) => {
    const b = bench(world)
    b.terminal.report(await b.paneOf(ref), JSON.parse(record) as StatusRecord, true)
  },
)

Given(
  "the driver pane of {string} holds only its login shell",
  async (world: GtdWorld, ref: string) => {
    const b = bench(world)
    b.terminal.strand(await b.paneOf(ref))
    await settle()
  },
)

When("the driver in {string} exits {int}", async (world: GtdWorld, ref: string, code: number) => {
  const b = bench(world)
  b.terminal.exit(await b.paneOf(ref), code)
  await settle()
})

Given("the driver pane of {string} is gone", async (world: GtdWorld, ref: string) => {
  const b = bench(world)
  b.terminal.lose(await b.paneOf(ref))
  await settle()
})

Then("gtd opened these driver panes:", async (world: GtdWorld, table: DataTable) => {
  const b = bench(world)
  const heads = new Map(
    (await b.projects()).flatMap((p) => p.worktrees).map((w) => [w.path, w.head]),
  )
  const opened = await Promise.all(
    b.terminal
      .panes()
      .filter((pane) => !b.seeded.has(pane.handle) && !("GTD_WORKSPACE_STATUS" in pane.env))
      .map(async (pane) => ({
        worktree: await b.refOf(pane.worktree),
        argv: pane.argv.map((arg) => (arg === heads.get(pane.worktree) ? "<HEAD>" : arg)).join(" "),
        ...(table.raw()[0]?.includes("rex") ? { rex: pane.rex ?? "" } : {}),
      })),
  )
  assert.deepStrictEqual(opened, table.hashes())
})

Then("gtd opened these leg panes:", async (world: GtdWorld, table: DataTable) => {
  const b = bench(world)
  const legs = b.terminal.panes().filter((pane) => "GTD_LEG" in pane.env)
  const opened = await Promise.all(
    legs.map(async ({ worktree, rex, argv }) => ({
      worktree: await b.refOf(worktree),
      rex,
      branch: argv[argv.indexOf("--branch") + 1],
      proceed: argv.includes("--proceed") ? argv.at(-1) : "",
    })),
  )
  assert.deepStrictEqual(opened, table.hashes())
})

Then(
  "the Projects view shows a leg on {string} for {string}",
  async (world: GtdWorld, machine: string, ref: string) => {
    assert.strictEqual((await worktreeView(bench(world), ref))?.leg?.machine, machine)
  },
)

Then(
  "the Projects view shows the leg of {string} as {string}",
  async (world: GtdWorld, ref: string, text: string) => {
    const since = (await worktreeView(bench(world), ref))?.leg?.unreachableSince
    assert.strictEqual(
      since === undefined ? "reachable" : `unreachable since ${new Date(since).toISOString()}`,
      text,
    )
  },
)

// A leg's own path to the socket is the forwarded one on its machine; here both ends are one host.
When("the leg of {string} connects to the supervisor", async (world: GtdWorld, ref: string) => {
  const b = bench(world)
  const socket = join(stateDirectory(b.stateHome, b.root), "drivers.sock")
  const handle = await b.paneOf(ref)
  const pane = b.terminal.panes().find((p) => p.handle === handle)!
  const link = supervisorLink(socket, pane.env[SUPERVISOR_WORKTREE_ENV]!)
  link.send({ record: { state: "working" } as StatusRecord })
  b.links.set(ref, link)
  await delay(100)
  await settle()
})

When("the leg of {string} loses its connection", async (world: GtdWorld, ref: string) => {
  bench(world).links.get(ref)?.close()
  await delay(100)
  await settle()
})

Then("the Projects view shows no leg for {string}", async (world: GtdWorld, ref: string) => {
  assert.strictEqual((await worktreeView(bench(world), ref))?.leg, undefined)
})

When(
  "the leg of {string} hands back, and gtd next --json there prints:",
  async (world: GtdWorld, ref: string, stdout: string) => {
    const b = bench(world)
    const [project = "", branch = ""] = ref.split("/")
    b.answer(await b.pathOf(ref), { status: 0, stdout, stderr: "" })
    b.worktrees.commit(project, branch)
    b.terminal.exit(await b.paneOf(ref), 11)
    await settle()
  },
)

Then("these driver panes are open:", async (world: GtdWorld, table: DataTable) => {
  const b = bench(world)
  const open = []
  for (const pane of b.terminal.panes()) {
    if ("GTD_WORKSPACE_STATUS" in pane.env) continue
    if ((await b.terminal.adapter.status(pane.handle)) === undefined) continue
    open.push({ worktree: await b.refOf(pane.worktree), argv: pane.argv.join(" ") })
  }
  assert.deepStrictEqual(open, table.hashes())
})

Then("the driver in {string} still runs", async (world: GtdWorld, ref: string) => {
  const b = bench(world)
  const status = await b.terminal.adapter.status(await b.paneOf(ref))
  assert.strictEqual(status?.alive, true, JSON.stringify(status))
})

Given(
  "the driver in {string} connects to the supervisor, reporting:",
  async (world: GtdWorld, ref: string, record: string) => {
    const b = bench(world)
    const handle = await b.paneOf(ref)
    const pane = b.terminal.panes().find((p) => p.handle === handle)!
    const path = pane.env[SUPERVISOR_ENV]
    assert.ok(path !== undefined, `the driver in ${ref} was started without ${SUPERVISOR_ENV}`)
    const link = supervisorLink(path, pane.env[SUPERVISOR_WORKTREE_ENV] ?? pane.worktree)
    link.send({ record: JSON.parse(record) as StatusRecord })
    b.links.set(ref, link)
  },
)

When(
  "the connected driver in {string} sends:",
  async (world: GtdWorld, ref: string, state: string) => {
    const b = bench(world)
    b.links
      .get(ref)!
      .send(JSON.parse(await filled(b, state)) as Parameters<SupervisorLink["send"]>[0])
    await delay(50)
    await settle()
  },
)

When("the driver in {string} is killed with SIGKILL", async (world: GtdWorld, ref: string) => {
  const b = bench(world)
  // The terminal sends no hint: only the closed connection tells the supervisor.
  b.terminal.exit(await b.paneOf(ref), 137, true)
  b.links.get(ref)?.close()
})

Then(
  "within {int} second(s) the Projects view lists:",
  async (world: GtdWorld, seconds: number, table: DataTable) => {
    const b = bench(world)
    const rows = async () =>
      (await b.projects()).flatMap((project) =>
        project.worktrees.map((w) => ({
          project: project.name,
          worktree: w.branch ?? w.path,
          status: [w.status, w.errorKind ?? w.kind]
            .filter(Boolean)
            .join(" ")
            .replace(/ (.+)$/, " ($1)"),
          label: [w.label, w.message].filter(Boolean).join(" — "),
        })),
      )
    const deadline = Date.now() + seconds * 1000
    let last = await rows()
    while (!isDeepStrictEqual(last, table.hashes()) && Date.now() < deadline) {
      await delay(20)
      last = await rows()
    }
    assert.deepStrictEqual(last, table.hashes())
  },
)

Then(
  "the terminal was asked for the status of the driver in {string} {int} time(s)",
  async (world: GtdWorld, ref: string, times: number) => {
    const b = bench(world)
    const handle = await b.paneOf(ref)
    assert.strictEqual(b.statusReads.filter((h) => h === handle).length, times)
  },
)

When(
  "the connection of the driver in {string} closes before its pane exits with {int}",
  async (world: GtdWorld, ref: string, code: number) => {
    const b = bench(world)
    const handle = await b.paneOf(ref)
    const reads = b.statusReads.filter((h) => h === handle).length
    b.links.get(ref)?.close()
    // The supervisor reads the pane while it still runs; the terminal records the exit later, with no hint.
    while (b.statusReads.filter((h) => h === handle).length === reads) await delay(10)
    await delay(50)
    b.terminal.exit(handle, code, true)
  },
)

When("a process connects to the drivers' socket and sends nothing", async (world: GtdWorld) => {
  const b = bench(world)
  const socket = connect(join(stateDirectory(b.stateHome, b.root), "drivers.sock"))
  await new Promise<void>((connected) => socket.once("connect", connected))
  world.closers.push(async () => void socket.destroy())
})
