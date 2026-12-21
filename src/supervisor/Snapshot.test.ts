import { describe, expect, it, vi } from "vitest"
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
  extra: {
    readonly ids?: readonly string[]
    readonly list?: (id: string) => Promise<readonly Worktree[]>
    readonly offlineHost?: (project: string) => string | undefined
    readonly projects?: () => Promise<readonly { id: string; path: string }[]>
    readonly after?: (ms: number, run: () => void) => () => void
    readonly settings?: () => unknown
  } = {},
) =>
  liveSnapshot({
    configName: "workspace.json",
    after: extra.after ?? (() => () => undefined),
    worktrees: {
      projects:
        extra.projects ?? (async () => (extra.ids ?? ["p"]).map((id) => ({ id, path: `/${id}` }))),
      list: extra.list ?? (async () => worktrees),
    } as unknown as WorktreesAdapter,
    lifecycle: lifecycle({
      next: async () => ({ status: 0, stdout: "{}", stderr: "" }),
      drivers: { state: async () => ({ kind: "none" }), panes: () => [] },
      terminal: { status: async () => undefined },
      panes: { of: () => [] },
    }),
    settings: extra.settings ?? (() => ({})),
    drivers: {
      state: async () => ({ kind: "none" }),
      start: async () => false,
      pane: () => undefined,
      forget: () => undefined,
    },
    ...(extra.offlineHost !== undefined ? { offlineHost: extra.offlineHost } : {}),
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

  it("names the host a project runs on, and none for a project without one", async () => {
    const snapshot = snapshotOf([], {
      ids: ["p", "q"],
      settings: () => ({
        machines: { mbp: { rex: "mbp" } },
        hosts: { mbp: { machine: "mbp" } },
        projects: { p: { host: "mbp" } },
      }),
    })
    await snapshot.start()
    const [p, q] = snapshot.projects()
    snapshot.close()
    expect(p!.host).toBe("mbp")
    expect(q).not.toHaveProperty("host")
  })

  it("shows a project on an offline host as offline, not failed, and an online project's failure", async () => {
    let failing = false
    const snapshot = snapshotOf([], {
      ids: ["p", "q"],
      list: async (id) => {
        if (failing) throw new Error(`${id} is unreachable`)
        return [worktree(`/w/${id}`)]
      },
      offlineHost: (id) => (id === "p" ? "mbp" : undefined),
    })
    await snapshot.start()
    failing = true
    await snapshot.refresh("p")
    await snapshot.refresh("q")
    const [p, q] = snapshot.projects()
    const banners = snapshot.banners()
    snapshot.close()
    const failure = {
      adapter: "worktrees",
      op: "list",
      message: "q is unreachable",
    }
    expect(p).toMatchObject({ id: "p", offline: "mbp" })
    expect(p).not.toHaveProperty("failure")
    expect(p!.worktrees.map((w) => w.path)).toEqual(["/w/p"])
    expect(p!.worktrees[0]).not.toHaveProperty("unavailable")
    expect(q).not.toHaveProperty("offline")
    expect(q!.failure).toEqual(failure)
    expect(q!.worktrees[0]!.unavailable).toEqual(failure)
    expect(banners.map((b) => b.message)).toEqual(["worktrees unavailable: q is unreachable"])
  })

  it("shows no failure to read the projects on the worktrees of an offline host", async () => {
    let failing = false
    const timers: (() => void)[] = []
    const snapshot = snapshotOf([worktree("/w/p")], {
      projects: async () => {
        if (failing) throw new Error("projects are unreachable")
        return [{ id: "p", path: "/p" }]
      },
      offlineHost: () => "mbp",
      after: (_ms, run) => {
        timers.push(run)
        return () => undefined
      },
    })
    await snapshot.start()
    failing = true
    for (const run of timers.splice(0)) run()
    await vi.waitFor(() =>
      expect(snapshot.banners().map((b) => b.message)).toEqual([
        "worktrees unavailable: projects are unreachable",
      ]),
    )
    const [p] = snapshot.projects()
    snapshot.close()
    expect(p!.worktrees[0]).not.toHaveProperty("unavailable")
  })
})
