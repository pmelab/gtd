import { existsSync, writeFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import { assist } from "./assist.js"
import { fakeAgent } from "./index.js"

// The prompt names the file the answer goes to.
const answerFile = (prompt: string): string => /Write your answer to (\S+),/.exec(prompt)![1]!

describe("assist", () => {
  it("runs one turn with gtd's prompt and returns what the agent wrote as its answer", async () => {
    const agent = fakeAgent({
      effect: (turn) => writeFileSync(answerFile(turn.prompt), "stale pin\nREDRIVE\n"),
    })
    const outcome = await assist({
      task: "triage",
      label: "Build",
      agent,
      cwd: "/w",
    })
    expect(outcome).toEqual({
      ok: true,
      answer: "stale pin\nREDRIVE",
      failure: undefined,
    })
    const [turn] = agent.turns
    expect(turn!.cwd).toBe("/w")
    expect(turn!.prompt).toContain("is stuck: Build.")
    expect(existsSync(answerFile(turn!.prompt))).toBe(false)
  })

  it("gives resolve its own prompt", async () => {
    const agent = fakeAgent()
    await assist({
      task: "resolve",
      label: "merge conflict",
      agent,
      cwd: "/w",
    })
    expect(agent.turns[0]!.prompt).toContain("Shipping the branch of this worktree failed")
    expect(agent.turns[0]!.prompt).toContain("RESOLVED")
  })

  it("reports a failed turn and an empty answer when the agent wrote none", async () => {
    const outcome = await assist({
      task: "triage",
      label: "Build",
      agent: fakeAgent({ ok: false }),
      cwd: "/w",
    })
    expect(outcome).toEqual({
      ok: false,
      answer: "",
      failure: "the in-memory agent failed",
    })
  })
})
