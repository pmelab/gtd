import { Given, Then, When, type DataTable } from "quickpickle"
import assert from "node:assert"
import { settle } from "../../../../src/twins/index.js"
import type { GtdWorld } from "../world.js"
import { bench, worktreeView } from "./workspace.steps.js"

const results = new WeakMap<GtdWorld, unknown>()

// `<project>/<branch>`; a branch may hold a "/".
const split = (ref: string): [string, string] => {
  const slash = ref.indexOf("/")
  return [ref.slice(0, slash), ref.slice(slash + 1)]
}

Given("{string} is merged into main", (world: GtdWorld, ref: string) => {
  bench(world).worktrees.merge(...split(ref))
})

Given("{string} has uncommitted changes", (world: GtdWorld, ref: string) => {
  bench(world).worktrees.dirty(...split(ref), true)
})

Given(
  /^a person runs a command in the (driver) pane of "([^"]*)"$/,
  async (world: GtdWorld, _kind: string, ref: string) => {
    const b = bench(world)
    const handle = await b.paneOf(ref)
    b.terminal.panes().find((p) => p.handle === handle)!.busy = true
    await settle()
  },
)

When(
  "I create the worktree {string} in {string}",
  async (world: GtdWorld, branch: string, project: string) => {
    results.set(world, await bench(world).call("createWorktree", { project, branch }, "mutation"))
  },
)

When(
  "I create a worktree described {string} in {string}",
  async (world: GtdWorld, description: string, project: string) => {
    results.set(
      world,
      await bench(world).call("createWorktree", { project, description }, "mutation"),
    )
  },
)

const remove = async (world: GtdWorld, ref: string, confirmed: boolean) => {
  const b = bench(world)
  const input = { project: split(ref)[0], worktree: await b.pathOf(ref), confirmed }
  results.set(world, await b.call("removeWorktree", input, "mutation"))
}

When("I remove {string}", (world: GtdWorld, ref: string) => remove(world, ref, false))

When("I remove {string} and confirm", (world: GtdWorld, ref: string) => remove(world, ref, true))

Then("gtd refuses the worktree change with:", (world: GtdWorld, message: string) => {
  const error = results.get(world) as { message?: string } | undefined
  assert.strictEqual(error?.message, message.trim(), JSON.stringify(error))
})

Then("gtd asks to confirm:", (world: GtdWorld, reasons: string) => {
  const result = results.get(world) as { confirm?: readonly string[] } | undefined
  assert.deepStrictEqual(result?.confirm, reasons.trim().split("\n"), JSON.stringify(result))
})

Then("gtd made these adapter calls:", (world: GtdWorld, table: DataTable) => {
  assert.deepStrictEqual(bench(world).calls, table.hashes())
})

Then(
  "the worktree {string} was created with the description {string}",
  (world: GtdWorld, ref: string, description: string) => {
    assert.strictEqual(bench(world).descriptions[ref], description)
  },
)

Then("gtd made no adapter calls", (world: GtdWorld) => {
  assert.deepStrictEqual(bench(world).calls, [])
})

Given("{string} holds the claim {string}", (world: GtdWorld, ref: string, claim: string) => {
  bench(world).worktrees.holdClaim(...split(ref), claim)
})

const restart = async (world: GtdWorld, ref: string, confirmed: boolean) => {
  const b = bench(world)
  const input = { project: split(ref)[0], worktree: await b.pathOf(ref), confirmed }
  results.set(world, await b.call("restartWorktree", input, "mutation"))
}

When("I restart {string}", (world: GtdWorld, ref: string) => restart(world, ref, false))

When("I restart {string} and confirm", (world: GtdWorld, ref: string) => restart(world, ref, true))

/** As the dashboard does, with the leg it shows; `leg` stands for one that a stale page still shows. */
const takeBack = async (world: GtdWorld, ref: string, confirmed: boolean, leg?: string) => {
  const b = bench(world)
  const input = {
    project: split(ref)[0],
    worktree: await b.pathOf(ref),
    leg: leg ?? (await worktreeView(b, ref))?.leg?.id ?? "none",
    confirmed,
  }
  results.set(world, await b.call("takeBack", input, "mutation"))
}

When("I take back {string}", (world: GtdWorld, ref: string) => takeBack(world, ref, false))

When("I take back {string} and confirm", (world: GtdWorld, ref: string) =>
  takeBack(world, ref, true),
)

When("I take back {string} from leg {string}", (world: GtdWorld, ref: string, leg: string) =>
  takeBack(world, ref, true, leg),
)

Given("gtd owns the worktree {string}", (world: GtdWorld, ref: string) => {
  bench(world).worktrees.own(...split(ref))
})

Given("the commits of {string} are pushed", (world: GtdWorld, ref: string) => {
  bench(world).worktrees.push(...split(ref))
})

Given("git does not see {string} as merged", (world: GtdWorld, ref: string) => {
  bench(world).worktrees.reportIntegrated(...split(ref), false)
})

Then("the branch {string} is gone", async (world: GtdWorld, ref: string) => {
  const [project, branch] = split(ref)
  assert.strictEqual(await bench(world).worktrees.adapter.unpushed!(project, branch), undefined)
})
