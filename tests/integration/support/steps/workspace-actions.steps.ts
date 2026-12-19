import { Given, Then, When, type DataTable } from "quickpickle"
import assert from "node:assert"
import { setTimeout as delay } from "node:timers/promises"
import { inMemoryTerminal } from "../../../../src/twins/index.js"
import type { Action } from "../../../../src/workspace/index.js"
import type { GtdWorld } from "../world.js"
import { bench } from "./workspace.steps.js"

const results = new WeakMap<GtdWorld, unknown>()

const target = async (world: GtdWorld, ref: string) => {
  const [project] = ref.split("/") as [string]
  return { project, worktree: await bench(world).pathOf(ref) }
}

Given("the actions adapter offers these actions:", (world: GtdWorld, actions: string) => {
  bench(world).actions.offer(JSON.parse(actions) as readonly Action[])
})

Given(
  "the program {string} exits {int} as soon as it starts",
  (world: GtdWorld, program: string, code: number) => {
    bench(world).terminal = inMemoryTerminal({
      programs: (argv) =>
        argv.join(" ").startsWith(program) ? (process) => process.exit(code) : undefined,
    })
  },
)

Then(
  "the action picker of {string} offers:",
  async (world: GtdWorld, ref: string, table: DataTable) => {
    const picker = (await bench(world).call("actions", await target(world, ref), "query")) as {
      status: string
      actions: readonly Action[]
    }
    const rows = picker.actions.map((a) => ({
      status: picker.status,
      action: a.id,
      fields: a.fields.map((f) => f.name).join(", "),
    }))
    assert.deepStrictEqual(rows, table.hashes())
  },
)

const runAction = async (world: GtdWorld, id: string, ref: string, values: unknown) => {
  const input = { ...(await target(world, ref)), action: id, values }
  results.set(world, await bench(world).call("runAction", input, "mutation"))
}

When("I run the action {string} in {string}", async (world: GtdWorld, id: string, ref: string) => {
  await runAction(world, id, ref, {})
})

When(
  "I run the action {string} in {string} with:",
  async (world: GtdWorld, id: string, ref: string, values: string) => {
    await runAction(world, id, ref, JSON.parse(values))
  },
)

Then("gtd refuses the action with:", (world: GtdWorld, message: string) => {
  const error = results.get(world) as { message?: string } | undefined
  assert.strictEqual(error?.message, message.trim(), JSON.stringify(error))
})

Then("gtd opened these action panes:", async (world: GtdWorld, table: DataTable) => {
  const b = bench(world)
  const opened = await Promise.all(
    b.terminal
      .panes()
      .filter((pane) => "GTD_WORKSPACE_STATUS" in pane.env)
      .map(async (pane) => ({
        worktree: await b.refOf(pane.worktree),
        argv: JSON.stringify(pane.argv),
      })),
  )
  assert.deepStrictEqual(opened, table.hashes())
})

Then(
  "the panes of {string} opened on the rex server {string}",
  (world: GtdWorld, project: string, rex: string) => {
    const panes = bench(world)
      .terminal.panes()
      .filter((pane) => pane.project === project)
    assert.ok(panes.length > 0)
    assert.deepStrictEqual(
      panes.map((pane) => pane.rex),
      panes.map(() => rex),
    )
  },
)

Then("the panes of {string} opened with no host", (world: GtdWorld, project: string) => {
  const panes = bench(world)
    .terminal.panes()
    .filter((pane) => pane.project === project)
  assert.ok(panes.length > 0)
  assert.deepStrictEqual(
    panes.map((pane) => pane.rex),
    panes.map(() => undefined),
  )
})

// `<HEAD>` stands for the worktree's HEAD commit.
Then(
  "the action in {string} got GTD_WORKSPACE_STATUS:",
  async (world: GtdWorld, ref: string, expected: string) => {
    const b = bench(world)
    const handle = await b.actionPaneOf(ref)
    const pane = b.terminal.panes().find((p) => p.handle === handle)!
    const [project, branch] = ref.split("/") as [string, string]
    const head = (await b.worktrees.adapter.list(project)).find((w) => w.branch === branch)!.head
    assert.deepStrictEqual(
      JSON.parse(pane.env["GTD_WORKSPACE_STATUS"]!),
      JSON.parse(expected.replaceAll("<HEAD>", head)),
    )
  },
)

// Returns once the supervisor shows the exit on the worktree, so whatever
// follows a start action's exit has happened.
When("the action in {string} exits {int}", async (world: GtdWorld, ref: string, code: number) => {
  const b = bench(world)
  b.terminal.exit(await b.actionPaneOf(ref), code)
  const path = await b.pathOf(ref)
  const shownExit = async () =>
    (await b.projects()).flatMap((p) => p.worktrees).find((w) => w.path === path)?.action?.exit
  for (let i = 0; i < 200 && (await shownExit()) !== code; i++) await delay(10)
  assert.strictEqual(await shownExit(), code, `the supervisor never showed exit ${code} in ${ref}`)
})

Then("the Projects view shows these last actions:", async (world: GtdWorld, table: DataTable) => {
  const rows = (await bench(world).projects()).flatMap((project) =>
    project.worktrees.flatMap((w) =>
      w.action === undefined
        ? []
        : [
            {
              worktree: `${project.id}/${w.branch ?? w.path}`,
              action: w.action.id,
              exit: w.action.exit === null ? "running" : String(w.action.exit),
            },
          ],
    ),
  )
  assert.deepStrictEqual(rows, table.hashes())
})

// Returns once the answer shows: Triage and Resolve end without a pane.
Then(
  "the Projects view shows the answer of {string} on {string}:",
  async (world: GtdWorld, id: string, ref: string, answer: string) => {
    const b = bench(world)
    const path = await b.pathOf(ref)
    const shown = async () =>
      JSON.stringify(
        (await b.projects()).flatMap((p) => p.worktrees).find((w) => w.path === path)?.action,
      )
    const expected = JSON.stringify({
      id,
      label: id === "gtd:triage" ? "Triage" : "Resolve",
      exit: 0,
      answer: String(answer),
    })
    for (let i = 0; i < 200 && (await shown()) !== expected; i++) await delay(10)
    assert.strictEqual(await shown(), expected)
  },
)
