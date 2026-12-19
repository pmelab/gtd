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

const snapshotOf = (
  worktrees: readonly Worktree[],
  more: {
    readonly list?: () => Promise<readonly Worktree[]>
    readonly offline?: (project: string) => string | undefined
    readonly projects?: Record<string, object>
  } = {},
) =>
  liveSnapshot({
    ...(more.offline !== undefined ? { offline: more.offline } : {}),
    configName: "workspace.json",
    after: () => () => undefined,
    worktrees: {
      projects: async () => [{ id: "p", path: "/p" }],
      list: more.list ?? (async () => worktrees),
    } as unknown as WorktreesAdapter,
    lifecycle: lifecycle({
      next: async () => ({ status: 0, stdout: "{}", stderr: "" }),
      drivers: { state: async () => ({ kind: "none" }), panes: () => [] },
      terminal: { status: async () => undefined },
      panes: { of: () => [] },
    }),
    settings: () => (more.projects !== undefined ? { projects: more.projects } : {}),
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

describe("liveSnapshot with a project whose list fails", () => {
  const failingAfterFirst = () => {
    let calls = 0
    return async (): Promise<readonly Worktree[]> => {
      if (calls++ > 0) throw new Error("wt list failed")
      return [worktree("/w/a")]
    }
  }

  it("shows the failure on the project, greys its last worktrees and raises a banner", async () => {
    const snapshot = snapshotOf([], { list: failingAfterFirst() })
    await snapshot.start()
    await snapshot.refresh("p")
    const [project] = snapshot.projects()
    const banners = snapshot.banners()
    snapshot.close()
    expect(project!.failure?.message).toBe("wt list failed")
    expect(project!.worktrees.map((w) => w.unavailable?.message)).toEqual(["wt list failed"])
    expect(banners.map((b) => b.message)).toEqual(["worktrees unavailable: wt list failed"])
  })

  it("shows an offline host's project with its last worktrees and the badge, without a failure", async () => {
    const snapshot = snapshotOf([], { list: failingAfterFirst(), offline: () => "mbp" })
    await snapshot.start()
    await snapshot.refresh("p")
    const [project] = snapshot.projects()
    const banners = snapshot.banners()
    snapshot.close()
    expect(project).not.toHaveProperty("failure")
    expect(project!.offline).toBe("mbp")
    expect(project!.worktrees.map((w) => [w.path, w.offline, w.unavailable])).toEqual([
      ["/w/a", "mbp", undefined],
    ])
    expect(banners).toEqual([])
  })

  it("names no project of an offline host as unknown", async () => {
    const snapshot = snapshotOf([worktree("/w/a")], {
      offline: (id) => (id === "q" ? "mbp" : undefined),
      projects: { q: {}, gone: {} },
    })
    await snapshot.start()
    const banners = snapshot.banners()
    snapshot.close()
    expect(banners.map((b) => b.message)).toEqual([
      "workspace.json: workspace.projects.gone: no project has this id",
    ])
  })
})
