import { describe, expect, it } from "vitest"
import type { Worktree, WorktreesAdapter } from "../workspace/index.js"
import { lifecycle } from "./index.js"
import { liveSnapshot } from "./Snapshot.js"

const worktree = (path: string, claim?: string): Worktree => ({
  path,
  branch: "feat-x",
  head: "abc",
  main: false,
  integrated: undefined,
  ...(claim !== undefined ? { claim } : {}),
})

const snapshotOf = (worktrees: readonly Worktree[]) =>
  liveSnapshot({
    configName: "workspace.json",
    after: () => () => undefined,
    worktrees: {
      projects: async () => [{ id: "p", path: "/p" }],
      list: async () => worktrees,
    } as unknown as WorktreesAdapter,
    lifecycle: lifecycle({
      next: async () => ({ status: 0, stdout: "{}", stderr: "" }),
      drivers: { state: async () => ({ kind: "none" }), panes: () => [] },
      terminal: { status: async () => undefined },
      panes: { of: () => [] },
    }),
    settings: () => ({}),
    drivers: {
      state: async () => ({ kind: "none" }),
      start: async () => false,
      pane: () => undefined,
      forget: () => undefined,
    },
  } as never)

describe("liveSnapshot", () => {
  it("carries a worktree's claim into the dashboard view", async () => {
    const snapshot = snapshotOf([worktree("/w/a", "jira/GTD-1"), worktree("/w/b")])
    await snapshot.start()
    const [a, b] = snapshot.projects()[0]!.worktrees
    snapshot.close()
    expect(a!.claim).toBe("jira/GTD-1")
    expect(b).not.toHaveProperty("claim")
  })
})
