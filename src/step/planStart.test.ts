import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import { planStart, type StartOutcome } from "./planStart.js"
import { InMemRepo, testLayers } from "../twins/index.js"
import { ConfigService } from "../workflow/index.js"
import { GtdUsageError } from "../platform/index.js"

const WORKFLOW = `import { workflow } from "@pmelab/gtd/flows"

export default async ({ human, scope }) => scope({}, async ({ agent }) => {
  await human("idle", { message: "hi" })
  await agent("work", "work-prompt")
})

export const working = workflow(
  async ({ scope }) => scope({}, async ({ agent }) => {
    await agent("work", "work-prompt")
  }),
  { params: { base: "" } },
)

export const reviewcheck = workflow(
  async ({ scope }) => scope({}, async ({ agent }) => {
    await agent("work", "work-prompt")
  }),
  { params: { base: "" }, base: (_workflow, vars) => vars.base ?? "" },
)

export const gated = workflow(
  async ({ scope }) => scope({}, async ({ agent }) => {
    await agent("work", "work-prompt")
  }),
  {
    params: { ticket: "", mode: "fast", retries: "1" },
    required: ["ticket"],
    checks: { mode: ["fast", "slow"], retries: "number" },
  },
)
`

const repoAt = (): InMemRepo => {
  const repo = new InMemRepo()
  repo.writeFile("gtd.config.ts", WORKFLOW)
  repo.seedCommit("chore: add custom workflow")
  return repo
}

/** Loads the real compiled workflows (via `ConfigService`, same as `Edge.ts`'s `restAt`) so `planStart`'s checks see the loaded workflow, then runs `planStart` against it. */
const start = (
  repo: InMemRepo,
  state: string,
  actor: string,
  req: {
    readonly workflow: string
    readonly commandLabel: string
    readonly vars: Record<string, string>
  },
  startRefusal?: string,
): Promise<StartOutcome> =>
  Effect.runPromise(
    Effect.gen(function* () {
      const config = yield* (yield* ConfigService).load
      const workflow = config.workflowNamed(req.workflow)
      if (workflow === undefined) throw new Error(`no workflow ${req.workflow}`)
      return yield* planStart({ state, idle: state === config.workflow.initial }, actor, {
        workflow,
        first: startRefusal === undefined ? { firstStep: "work" } : { refusal: startRefusal },
        commandLabel: req.commandLabel,
        vars: req.vars,
      })
    }).pipe(Effect.provide(testLayers(repo))),
  )

describe("planStart", () => {
  it("refuses when a process is already underway", async () => {
    const repo = repoAt()
    const plan = await start(repo, "working", "human", {
      workflow: "working",
      commandLabel: "gtd test",
      vars: {},
    })
    expect(plan.kind).toBe("refusal")
    expect(plan.kind === "refusal" && plan.message).toContain("already underway")
  })

  it("refuses, under the command's label, a workflow that will not start", async () => {
    const repo = repoAt()
    const plan = await start(
      repo,
      "idle",
      "human",
      { workflow: "working", commandLabel: "gtd test", vars: {} },
      'workflow "working" cannot start — it reaches no step',
    )
    expect(plan).toEqual({
      kind: "refusal",
      message: 'gtd test: workflow "working" cannot start — it reaches no step',
    })
  })

  it("fails an undeclared --param name as a usage error", async () => {
    const repo = repoAt()
    const failure = await start(repo, "idle", "human", {
      workflow: "working",
      commandLabel: "gtd test",
      vars: { nope: "x" },
    }).catch((e: unknown) => e)
    expect(String(failure)).toContain(
      `${GtdUsageError.name}: gtd test: --param name(s) not declared`,
    )
  })

  describe("parameter rules", () => {
    const gated = (vars: Record<string, string>) =>
      start(repoAt(), "idle", "human", { workflow: "gated", commandLabel: "gtd test", vars }).catch(
        (e: unknown) => String(e),
      )

    it("fails a missing required parameter as a usage error", async () => {
      expect(await gated({})).toContain(
        `${GtdUsageError.name}: gtd test: parameter "ticket" is required`,
      )
    })

    it("fails a value outside the allowed values", async () => {
      expect(await gated({ ticket: "1", mode: "medium" })).toContain(
        `parameter "mode" must be one of fast, slow; got "medium"`,
      )
    })

    it("fails a value that is not a number", async () => {
      expect(await gated({ ticket: "1", retries: "many" })).toContain(
        `parameter "retries" must be a number; got "many"`,
      )
    })

    it("starts when every rule holds", async () => {
      expect(await gated({ ticket: "1", mode: "slow", retries: "3" })).toMatchObject({
        kind: "start",
      })
    })
  })

  describe("a workflow's diff base", () => {
    const REVIEW = { workflow: "reviewcheck", commandLabel: "gtd test" }

    it("resolves a blank base to the default branch's merge-base with HEAD", async () => {
      const repo = repoAt()
      const fork = repo.resolveRef("HEAD")!
      repo.updateRef("main", fork)
      repo.writeFile("a.txt", "a")
      repo.seedCommit("feat: ahead of main")
      const plan = await start(repo, "idle", "human", { ...REVIEW, vars: {} })
      if (plan.kind !== "start") throw new Error(`expected start, got ${JSON.stringify(plan)}`)
      const write = plan.steps.find((s) => s.kind === "gitWrite" && s.write.kind === "commitAll")
      if (write?.kind !== "gitWrite" || write.write.kind !== "commitAll")
        throw new Error("expected a gitWrite step")
      expect(write.write.message).toContain(`Gtd-Review-Base: ${fork}`)
    })

    it("pins the merge-base, not the named base, when the base has diverged", async () => {
      const repo = repoAt()
      const fork = repo.resolveRef("HEAD")!
      repo.writeFile("other.txt", "o")
      repo.seedCommit("feat: other branch")
      repo.updateRef("other", repo.resolveRef("HEAD")!)
      repo.hardResetTo(fork)
      repo.writeFile("mine.txt", "m")
      repo.seedCommit("feat: my branch")
      const plan = await start(repo, "idle", "human", { ...REVIEW, vars: { base: "other" } })
      if (plan.kind !== "start") throw new Error(`expected start, got ${JSON.stringify(plan)}`)
      const write = plan.steps.find((s) => s.kind === "gitWrite" && s.write.kind === "commitAll")
      if (write?.kind !== "gitWrite" || write.write.kind !== "commitAll")
        throw new Error("expected a gitWrite step")
      expect(write.write.message).toContain(`Gtd-Review-Base: ${fork}`)
    })

    it("refuses a base that does not resolve", async () => {
      const plan = await start(repoAt(), "idle", "human", { ...REVIEW, vars: { base: "nope" } })
      expect(plan).toEqual({
        kind: "refusal",
        message: 'gtd test: "nope" does not resolve to a commit',
      })
    })

    it("refuses a base that shares no common ancestor with HEAD", async () => {
      const repo = repoAt()
      repo.updateRef("old-root", repo.resolveRef("HEAD")!)
      repo.mixedResetTo("4b825dc642cb6eb9a060e54bf8d69288fbee4904")
      repo.writeFile("gtd.config.ts", WORKFLOW)
      repo.seedCommit("chore: a second root")
      const plan = await start(repo, "idle", "human", { ...REVIEW, vars: { base: "old-root" } })
      expect(plan).toEqual({
        kind: "refusal",
        message: 'gtd test: "old-root" shares no common ancestor with HEAD',
      })
    })

    it("refuses when HEAD has no commits beyond the base", async () => {
      const repo = repoAt()
      const plan = await start(repo, "idle", "human", { ...REVIEW, vars: {} })
      expect(plan).toEqual({
        kind: "refusal",
        message: "gtd test: nothing to review: HEAD has no commits beyond main",
      })
    })
  })

  it("succeeds and emits a commitAll + commit-outcome LandStep pair, data only", async () => {
    const repo = repoAt()
    const plan = await start(repo, "idle", "human", {
      workflow: "working",
      commandLabel: "gtd test",
      vars: {},
    })
    if (plan.kind !== "start") throw new Error(`expected start, got ${plan.kind}`)
    expect(plan.subject).toBe("gtd(human): work")
    expect(plan.steps).toEqual([
      { kind: "gitWrite", write: { kind: "switchBranch", branch: "gtd/main" } },
      {
        kind: "gitWrite",
        write: {
          kind: "commitAll",
          message: "gtd(human): work\n\nGtd-Workflow: working\nGtd-Param: base=\nGtd-Format: 7",
        },
      },
      { kind: "outcome", outcome: { kind: "commit", subject: "gtd(human): work" } },
    ])
  })

  it("folds --param overrides into a Gtd-Param: trailer on the commit message, never the outcome subject", async () => {
    const repo = repoAt()
    const plan = await start(repo, "idle", "human", {
      workflow: "working",
      commandLabel: "gtd test",
      vars: { base: "main" },
    })
    if (plan.kind !== "start") throw new Error(`expected start, got ${plan.kind}`)
    const write = plan.steps.find((s) => s.kind === "gitWrite" && s.write.kind === "commitAll")
    if (write?.kind !== "gitWrite" || write.write.kind !== "commitAll")
      throw new Error("expected a gitWrite step")
    expect(write.write.message).toBe(
      "gtd(human): work\n\nGtd-Workflow: working\nGtd-Param: base=main\nGtd-Format: 7",
    )
    const outcome = plan.steps.find((s) => s.kind === "outcome")
    expect(outcome).toEqual({
      kind: "outcome",
      outcome: { kind: "commit", subject: "gtd(human): work" },
    })
  })
})
