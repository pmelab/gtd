import { Given, Then, When } from "quickpickle"
import assert from "node:assert"
import type { GtdWorld } from "../world.js"
import { bench } from "./workspace.steps.js"

const split = (ref: string): [string, string] => {
  const slash = ref.indexOf("/")
  return [ref.slice(0, slash), ref.slice(slash + 1)]
}

Given("{string} has no uncommitted changes", (world: GtdWorld, ref: string) => {
  bench(world).worktrees.dirty(...split(ref), false)
})

When(
  "the worktree {string} moves to the branch {string}",
  (world: GtdWorld, ref: string, to: string) => {
    const [project, branch] = split(ref)
    bench(world).worktrees.rename(project, branch, to)
  },
)

When("the worktree {string} is gone but its branch stays", (world: GtdWorld, ref: string) => {
  bench(world).worktrees.leave(...split(ref))
})

Given("{string} has a commit that is on no remote", (world: GtdWorld, ref: string) => {
  bench(world).worktrees.commit(...split(ref))
})

Given("the tree of {string} has uncommitted changes", (world: GtdWorld, ref: string) => {
  bench(world).worktrees.dirty(...split(ref), true)
})

Given(
  "the worktree {string} is claimed by {string}",
  async (world: GtdWorld, ref: string, claim: string) => {
    const [project, branch] = split(ref)
    await bench(world).worktrees.adapter.claim!(project, branch, claim)
  },
)

Then(
  "the worktree {string} holds the claim {string}",
  async (world: GtdWorld, ref: string, claim: string) => {
    const [project, branch] = split(ref)
    const found = (await bench(world).worktrees.adapter.list(project)).find(
      (w) => w.branch === branch,
    )
    assert.strictEqual(found?.claim, claim)
  },
)

Given("the command {string} exits {int}", (world: GtdWorld, argv: string, status: number) => {
  bench(world).commands.set(argv, { status, stdout: "", stderr: "" })
})

When("the terminal adapter stops answering", (world: GtdWorld) => {
  bench(world).terminalStopped = true
})

// "2 of 3", or "2" when no `limits.maxDrives` is set.
Then("the Inbox counts {string} drives in use", async (world: GtdWorld, expected: string) => {
  const { drives } = await bench(world).inbox()
  assert.strictEqual(
    drives.max === undefined ? `${drives.inUse}` : `${drives.inUse} of ${drives.max}`,
    expected,
  )
})

Then(
  "the Projects view shows {string} as the main checkout",
  async (world: GtdWorld, ref: string) => {
    const path = await bench(world).pathOf(ref)
    const listed = (await bench(world).projects()).flatMap((p) => p.worktrees)
    assert.strictEqual(listed.find((w) => w.path === path)?.main, true)
  },
)
