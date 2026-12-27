import { Given, Then, When, type DataTable } from "quickpickle"
import assert from "node:assert"
import type { Service } from "../../../../src/workspace/index.js"
import type { GtdWorld } from "../world.js"
import { bench } from "./workspace.steps.js"

interface ChipRow {
  readonly worktree: string
  readonly service: string
  readonly url: string
  readonly running: string
  readonly error: string
}

Given("the services adapter reports these services:", async (world: GtdWorld, table: DataTable) => {
  const b = bench(world)
  for (const row of table.hashes() as unknown as ChipRow[]) {
    b.services.report(await b.pathOf(row.worktree), {
      name: row.service,
      url: row.url === "" ? undefined : row.url,
      running: row.running === "yes",
      error: row.error === "" ? undefined : row.error,
    })
  }
})

Given("the services adapter fails with {string}", (world: GtdWorld, message: string) => {
  bench(world).services.unavailable(message)
})

Given("the services adapter holds its ups", (world: GtdWorld) => {
  bench(world).holdUps()
})

When("the services adapter finishes its ups", (world: GtdWorld) => {
  bench(world).releaseUps()
})

When("the services adapter answers again", (world: GtdWorld) => {
  bench(world).services.unavailable(undefined)
})

const blank = (value: string | undefined): string => value ?? ""

const chipRow = (worktree: string, s: Service): ChipRow => ({
  worktree,
  service: s.name,
  url: blank(s.url),
  running: s.running ? "yes" : "no",
  error: blank(s.error),
})

Then("the Projects view shows these service chips:", async (world: GtdWorld, table: DataTable) => {
  const rows = (await bench(world).projects()).flatMap((project) =>
    project.worktrees.flatMap((w) =>
      (w.services ?? []).map((s) => chipRow(`${project.id}/${w.branch ?? w.path}`, s)),
    ),
  )
  assert.deepStrictEqual(rows, table.hashes())
})

Then(
  "the Projects view shows {string} with services unavailable: {string}",
  async (world: GtdWorld, ref: string, message: string) => {
    const [project, branch] = ref.split("/")
    const worktree = (await bench(world).projects())
      .find((p) => p.id === project)
      ?.worktrees.find((w) => w.branch === branch)
    assert.strictEqual(worktree?.servicesFailure?.message, message)
    assert.deepStrictEqual(worktree.services, [])
  },
)

const holdServices = async (world: GtdWorld, ref: string, held: boolean) => {
  const b = bench(world)
  const input = { project: ref.split("/")[0], worktree: await b.pathOf(ref), held }
  await b.call("holdServices", input, "mutation")
}

When("I hold the services of {string}", (world: GtdWorld, ref: string) =>
  holdServices(world, ref, true),
)

When("I release the services of {string}", (world: GtdWorld, ref: string) =>
  holdServices(world, ref, false),
)

Then(
  /^the Projects view shows "([^"]*)" with services (held|not held)$/,
  async (world: GtdWorld, ref: string, state: string) => {
    const [project, branch] = ref.split("/")
    const worktree = (await bench(world).projects())
      .find((p) => p.id === project)
      ?.worktrees.find((w) => w.branch === branch)
    assert.strictEqual(worktree?.servicesHeld, state === "held")
  },
)

Then("gtd listed the services of:", (world: GtdWorld, table: DataTable) => {
  assert.deepStrictEqual(
    bench(world).listings,
    table.hashes().map((row: { worktree: string }) => row.worktree),
  )
})
