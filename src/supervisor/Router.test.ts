import { describe, expect, it } from "vitest"
import type { SpawnOutcome } from "../ui/index.js"
import { workspaceRouter, type Retrospective } from "./Router.js"

const HISTORY: Retrospective = {
  processes: [
    {
      entry: "e".repeat(40),
      finished: false,
      steps: [
        {
          hash: "e".repeat(40),
          actor: "human",
          from: "a",
          to: "b",
          time: "2026-01-01T10:01:30Z",
          gap: undefined,
          costs: [{ cost: 0.5, model: "opus" }],
          verdicts: [],
          approvedBy: undefined,
          committed: undefined,
          exit: undefined,
          ticked: ["two"],
          written: [],
          notes: [],
          todo: "Build it",
        },
      ],
      total: 0.5,
      byModel: { opus: 0.5 },
    },
  ],
  total: 0.5,
  byModel: { opus: 0.5 },
}

/** The `gtd history branch --json` twin: answers every worktree with `outcome`, and records where it ran. */
const ask = async (outcome: SpawnOutcome) => {
  const ran: string[] = []
  const ctx = {
    projects: () => [
      {
        id: "p",
        name: "p",
        worktrees: [{ path: "/w", branch: "feat", head: "h", main: false, gate: "/g" }],
      },
    ],
    branchHistory: async (worktree: string) => {
      ran.push(worktree)
      return outcome
    },
  }
  const caller = workspaceRouter.createCaller(ctx as never)
  const history = await caller.retrospective({ project: "p", worktree: "/w", head: "" })
  return { history, ran }
}

describe("retrospective", () => {
  it("is what gtd history branch prints, run in the worktree", async () => {
    const { history, ran } = await ask({
      status: 0,
      stdout: JSON.stringify(HISTORY),
      stderr: "",
    })
    expect(ran).toEqual(["/w"])
    expect(history).toEqual(JSON.parse(JSON.stringify(HISTORY)))
  })

  it("shows no process when gtd fails", async () => {
    const { history } = await ask({ status: 1, stdout: "", stderr: "gtd: boom" })
    expect(history).toEqual({ processes: [], total: 0, byModel: {} })
  })

  it("shows no process when gtd prints no JSON", async () => {
    const { history } = await ask({ status: 0, stdout: "nope", stderr: "" })
    expect(history).toEqual({ processes: [], total: 0, byModel: {} })
  })

  it("refuses an unknown worktree", async () => {
    const ctx = { projects: () => [], branchHistory: async () => ({}) }
    await expect(
      workspaceRouter
        .createCaller(ctx as never)
        .retrospective({ project: "p", worktree: "/nowhere", head: "" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" })
  })
})

describe("focusPane", () => {
  it("shows the worktree's pane, and says why it cannot", async () => {
    const asked: string[] = []
    const caller = (refusal?: string) =>
      workspaceRouter.createCaller({
        focusPane: async (worktree: string) => {
          asked.push(worktree)
          return refusal
        },
      } as never)
    await caller().focusPane({ worktree: "/w" })
    expect(asked).toEqual(["/w"])
    await expect(caller("no pane").focusPane({ worktree: "/w" })).rejects.toMatchObject({
      code: "CONFLICT",
      message: "no pane",
    })
  })
})
