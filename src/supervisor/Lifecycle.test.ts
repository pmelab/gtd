import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { inMemoryTerminal, inMemoryWorktrees } from "../twins/index.js"
import { driverPanes, drivers, liveSnapshot } from "./index.js"
import { blockers, lifecycle, type WorktreeFacts } from "./Lifecycle.js"

const free: WorktreeFacts = {
  main: false,
  processEnded: true,
  driverRuns: false,
  paneBusy: false,
  actionRuns: false,
  starting: false,
  errorNote: false,
  dirty: false,
}

describe("blockers", () => {
  it("lets a free worktree go and take an item", () => {
    expect(blockers(free, "remove")).toEqual([])
    expect(blockers(free, "item")).toEqual([])
  })

  it.each([
    [{ main: true }, "it is the main checkout"],
    [{ processEnded: false }, "its process has not ended"],
    [{ driverRuns: true }, "its driver runs"],
    [{ paneBusy: true }, "a pane runs a command"],
    [{ actionRuns: true }, "an action runs in it"],
    [{ starting: true }, "an item is starting in it"],
    [{ errorNote: true }, "it has an error note"],
  ])("keeps a worktree when %j", (fact, reason) => {
    expect(blockers({ ...free, ...fact }, "remove")).toEqual([reason])
  })

  it.each([
    [{ processEnded: false }, "its process has not ended"],
    [{ driverRuns: true }, "its driver runs"],
    [{ starting: true }, "an item is starting in it"],
    [{ dirty: true }, "the tree has uncommitted changes"],
  ])("holds an item when %j", (fact, reason) => {
    expect(blockers({ ...free, ...fact }, "item")).toEqual([reason])
  })

  it("asks only before Remove for a dirty tree", () => {
    expect(blockers({ ...free, dirty: true }, "remove")).toEqual([])
  })
})

const RUNNING = JSON.stringify({ kind: "prompt", actor: "agent", idle: false, label: "Build" })
const IDLE = JSON.stringify({ idle: true, label: "Done" })

const setup = (cleanup: (path: string) => boolean = () => true) => {
  const twin = inMemoryWorktrees()
  twin.addProject("p", "/p")
  const path = twin.addWorktree("p", "b")
  twin.own("p", "b")
  const terminal = inMemoryTerminal()
  const driverRuns = drivers(terminal.adapter, driverPanes(mkdtempSync(join(tmpdir(), "gtd-lc-"))))
  let answer: { status: number; stdout: string } = { status: 0, stdout: RUNNING }
  const runs: string[] = []
  const cleaned: string[] = []
  const facts = lifecycle({
    next: async (worktree) => {
      runs.push(worktree)
      return { ...answer, stderr: "" }
    },
    drivers: driverRuns,
    terminal: terminal.adapter,
    panes: { of: () => [] },
    cleanup: async (_project, worktree) => {
      cleaned.push(worktree)
      return cleanup(worktree)
    },
  })
  const snapshot = liveSnapshot({
    worktrees: twin.adapter,
    lifecycle: facts,
    settings: () => ({}),
    drivers: driverRuns,
    configName: "gtd.workspace.ts",
    after: () => () => {},
  })
  /** One poll: `gtd next` answers `stdout` after a commit, and the snapshot is read. */
  const poll = async (stdout?: string, status = 0): Promise<void> => {
    if (stdout !== undefined) {
      answer = { status, stdout }
      twin.commit("p", "b")
    }
    await snapshot.refresh("p")
    await facts.settle(snapshot.projects())
  }
  const worktree = async () => (await twin.adapter.list("p")).find((w) => w.path === path)!
  return { path, poll, runs, cleaned, facts, worktree, twin }
}

describe("the worktree lifecycle", () => {
  it("running → no process on an owned clean tree → cleanup called once", async () => {
    const { path, poll, cleaned } = setup()
    await poll()
    expect(cleaned).toEqual([])
    await poll(IDLE)
    expect(cleaned).toEqual([path])
    await poll()
    await poll(IDLE)
    expect(cleaned).toEqual([path])
  })

  it("does not clean up a worktree no process ran in while it watched", async () => {
    const { poll, cleaned } = setup()
    await poll(IDLE)
    await poll(IDLE)
    expect(cleaned).toEqual([])
  })

  it("takes a failed gtd next for no news, not for the end of the process", async () => {
    const { path, poll, cleaned } = setup()
    await poll()
    await poll("", 1)
    expect(cleaned).toEqual([])
    await poll(RUNNING)
    expect(cleaned).toEqual([])
    await poll(IDLE)
    expect(cleaned).toEqual([path])
  })

  it("tries cleanup again on each poll until it settles", async () => {
    let settled = false
    const { path, poll, cleaned } = setup(() => settled)
    await poll()
    await poll(IDLE)
    await poll()
    expect(cleaned).toEqual([path, path])
    settled = true
    await poll()
    await poll()
    expect(cleaned).toEqual([path, path, path])
  })

  it("tries a cleanup that threw again on the next poll", async () => {
    let fails = true
    const { path, poll, cleaned } = setup(() => {
      if (fails) throw new Error("not yet")
      return true
    })
    await poll()
    await poll(IDLE)
    expect(cleaned).toEqual([path])
    fails = false
    await poll()
    await poll()
    expect(cleaned).toEqual([path, path])
  })

  it("forgets the process of a worktree that is no longer listed", async () => {
    const { poll, cleaned, twin } = setup()
    await poll()
    twin.leave("p", "b")
    await poll()
    twin.addWorktree("p", "b")
    await poll(IDLE)
    expect(cleaned).toEqual([])
  })

  it("runs gtd next once per worktree per poll, whoever asks", async () => {
    const { path, poll, runs, facts, worktree } = setup()
    await poll(IDLE)
    const w = await worktree()
    await Promise.all([facts.free(w), facts.removable(w), facts.next(w)])
    expect(runs.filter((r) => r === path)).toHaveLength(1)
    await poll(RUNNING)
    expect(runs.filter((r) => r === path)).toHaveLength(2)
  })

  it("shares one run between callers that ask at the same time", async () => {
    const { path, runs, facts, worktree } = setup()
    const w = await worktree()
    await Promise.all([facts.next(w), facts.free(w), facts.removable(w)])
    expect(runs.filter((r) => r === path)).toHaveLength(1)
  })
})
