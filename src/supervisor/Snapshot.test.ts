import { describe, expect, it, vi } from "vitest"
import type { Worktree, WorktreesAdapter } from "../workspace/index.js"
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { driverPanes, drivers, lifecycle } from "./index.js"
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
    readonly offlineSpace?: (project: string) => string | undefined
    readonly projects?: () => Promise<readonly { id: string; path: string }[]>
    readonly after?: (ms: number, run: () => void) => () => void
    readonly settings?: () => unknown
    readonly drivers?: unknown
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
    drivers: extra.drivers ?? {
      state: async () => ({ kind: "none" }),
      start: async () => false,
      pane: () => undefined,
      forget: () => undefined,
    },
    ...(extra.offlineSpace !== undefined ? { offlineSpace: extra.offlineSpace } : {}),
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

  it("shows the HEAD a worktree moved to when its driver is read again", async () => {
    let head = "abc"
    const snapshot = snapshotOf([], { list: async () => [{ ...worktree("/w/a"), head }] })
    await snapshot.start()
    head = "def"
    await snapshot.refreshDriver("/w/a")
    const [a] = snapshot.projects()[0]!.worktrees
    snapshot.close()
    expect(a!.head).toBe("def")
  })

  it("names the space a project runs on, and none for a project without one", async () => {
    const snapshot = snapshotOf([], {
      ids: ["p", "q"],
      settings: () => ({
        machines: { mbp: { rex: "mbp" } },
        spaces: { mbp: { machine: "mbp" } },
        projects: { p: { space: "mbp" } },
      }),
    })
    await snapshot.start()
    const [p, q] = snapshot.projects()
    snapshot.close()
    expect(p!.space).toBe("mbp")
    expect(q).not.toHaveProperty("space")
  })

  it("shows a project on an offline space as offline, not failed, and an online project's failure", async () => {
    let failing = false
    const snapshot = snapshotOf([], {
      ids: ["p", "q"],
      list: async (id) => {
        if (failing) throw new Error(`${id} is unreachable`)
        return [worktree(`/w/${id}`)]
      },
      offlineSpace: (id) => (id === "p" ? "mbp" : undefined),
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

  it("shows no failure to read the projects on the worktrees of an offline space", async () => {
    let failing = false
    const timers: (() => void)[] = []
    const snapshot = snapshotOf([worktree("/w/p")], {
      projects: async () => {
        if (failing) throw new Error("projects are unreachable")
        return [{ id: "p", path: "/p" }]
      },
      offlineSpace: () => "mbp",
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

describe("liveSnapshot driver status", () => {
  const idle = { record: undefined, alive: true, busy: false, exit: null }
  const timers = () => {
    const due: { ms: number; run: () => void }[] = []
    return {
      after: (ms: number, run: () => void) => {
        due.push({ ms, run })
        return () => undefined
      },
      fire: (ms: number) => {
        const now = due.filter((t) => t.ms === ms)
        due.splice(0, due.length, ...due.filter((t) => t.ms !== ms))
        for (const t of now) t.run()
      },
    }
  }
  const terminal = (watch: boolean) => {
    const reads: string[] = []
    return {
      reads,
      run: async () => "new",
      status: async (handle: string) => {
        reads.push(handle)
        return idle
      },
      close: async () => {},
      ...(watch
        ? {
            watch: () => ({
              [Symbol.asyncIterator]: () => ({
                next: () => new Promise(() => {}),
              }),
            }),
          }
        : {}),
    }
  }

  it("reads each idle driver at most once per fallback interval while the terminal sends no event", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gtd-drivers-"))
    const panes = driverPanes(dir)
    const paths = ["/w/a", "/w/b", "/w/c"]
    for (const p of paths) panes.set(p, `pane${p}`)
    const term = terminal(true)
    const clock = timers()
    const snapshot = snapshotOf(
      paths.map((p) => worktree(p)),
      {
        after: clock.after,
        drivers: drivers(term as never, panes),
      },
    )
    await snapshot.start()
    term.reads.splice(0)
    clock.fire(60_000)
    await vi.waitFor(() => expect(term.reads).toHaveLength(3))
    clock.fire(60_000)
    await vi.waitFor(() => expect(term.reads).toHaveLength(6))
    snapshot.close()
    expect([...term.reads].sort()).toEqual(paths.flatMap((p) => [`pane${p}`, `pane${p}`]))
  })

  it("reads only the hinted pane's worktree on a terminal event", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gtd-drivers-"))
    const panes = driverPanes(dir)
    const paths = ["/w/a", "/w/b", "/w/c"]
    for (const p of paths) panes.set(p, `pane${p}`)
    const hints: string[] = []
    let wake = () => {}
    const term = {
      ...terminal(false),
      watch: () => ({
        [Symbol.asyncIterator]: () => ({
          next: async () => {
            while (hints.length === 0) await new Promise<void>((r) => (wake = r))
            return { done: false, value: hints.shift()! }
          },
        }),
      }),
    }
    const snapshot = snapshotOf(
      paths.map((p) => worktree(p)),
      { drivers: drivers(term as never, panes) },
    )
    await snapshot.start()
    term.reads.splice(0)
    hints.push("pane/w/b", "unknown-pane")
    wake()
    await vi.waitFor(() => expect(term.reads).toEqual(["pane/w/b"]))
    snapshot.close()
  })

  it("reads a pane that sends a burst of events once at once and once after the spacing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gtd-drivers-"))
    const panes = driverPanes(dir)
    panes.set("/w/a", "pane/w/a")
    const hints: string[] = []
    let wake = () => {}
    const term = {
      ...terminal(false),
      watch: () => ({
        [Symbol.asyncIterator]: () => ({
          next: async () => {
            while (hints.length === 0) await new Promise<void>((r) => (wake = r))
            return { done: false, value: hints.shift()! }
          },
        }),
      }),
    }
    const clock = timers()
    const snapshot = snapshotOf([worktree("/w/a")], {
      after: (ms, run) => clock.after(Math.round(ms / 1000) * 1000, run),
      drivers: drivers(term as never, panes),
    })
    await snapshot.start()
    term.reads.splice(0)
    hints.push("pane/w/a", "pane/w/a", "pane/w/a")
    wake()
    await vi.waitFor(() => expect(hints).toEqual([]))
    await new Promise((r) => setTimeout(r, 10))
    expect(term.reads).toEqual(["pane/w/a"])
    clock.fire(2_000)
    await vi.waitFor(() => expect(term.reads).toEqual(["pane/w/a", "pane/w/a"]))
    snapshot.close()
  })

  it("reads a queued worktree once when its pane sends a hint while another is read", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gtd-drivers-"))
    const panes = driverPanes(dir)
    const paths = ["/w/a", "/w/b"]
    for (const p of paths) panes.set(p, `pane${p}`)
    const hints: string[] = []
    let wake = () => {}
    let holding = false
    let release = () => {}
    const base = terminal(false)
    const term = {
      ...base,
      status: async (handle: string) => {
        base.reads.push(handle)
        if (holding && handle === "pane/w/a") await new Promise<void>((r) => (release = r))
        return idle
      },
      watch: () => ({
        [Symbol.asyncIterator]: () => ({
          next: async () => {
            while (hints.length === 0) await new Promise<void>((r) => (wake = r))
            return { done: false, value: hints.shift()! }
          },
        }),
      }),
    }
    const clock = timers()
    const snapshot = snapshotOf(
      paths.map((p) => worktree(p)),
      { after: clock.after, drivers: drivers(term as never, panes) },
    )
    await snapshot.start()
    base.reads.splice(0)
    holding = true
    clock.fire(60_000)
    await vi.waitFor(() => expect(base.reads).toEqual(["pane/w/a"]))
    hints.push("pane/w/b")
    wake()
    await new Promise((r) => setTimeout(r, 10))
    holding = false
    release()
    await vi.waitFor(() => expect(base.reads).toEqual(["pane/w/a", "pane/w/b"]))
    await new Promise((r) => setTimeout(r, 10))
    snapshot.close()
    expect(base.reads).toEqual(["pane/w/a", "pane/w/b"])
  })

  it("lets go of the driver panes of a worktree the listing no longer holds", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gtd-drivers-"))
    const panes = driverPanes(dir)
    panes.set("/w/a", "tab1")
    panes.set("/w/b", "tab2")
    let listed = [worktree("/w/a"), worktree("/w/b")]
    const snapshot = snapshotOf([], {
      list: async () => listed,
      drivers: drivers(terminal(false) as never, panes),
    })
    await snapshot.start()
    listed = [worktree("/w/a")]
    await snapshot.refresh("p")
    snapshot.close()
    expect(JSON.parse(readFileSync(join(dir, "drivers.json"), "utf8"))).toEqual({
      "/w/a": ["tab1"],
    })
  })

  it("prunes at start the driver panes of worktrees no project lists", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gtd-drivers-"))
    writeFileSync(
      join(dir, "drivers.json"),
      JSON.stringify({ "/w/a": ["tab1"], "/w/gone": ["tab2", "tab3"] }),
    )
    const snapshot = snapshotOf([worktree("/w/a")], {
      drivers: drivers(terminal(false) as never, driverPanes(dir)),
    })
    await snapshot.start()
    snapshot.close()
    expect(JSON.parse(readFileSync(join(dir, "drivers.json"), "utf8"))).toEqual({
      "/w/a": ["tab1"],
    })
  })

  it("keeps the driver panes when a project's space is offline at start", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gtd-drivers-"))
    writeFileSync(join(dir, "drivers.json"), JSON.stringify({ "/mbp/w": ["tab2"] }))
    const snapshot = snapshotOf([], {
      settings: () => ({ projects: { p: {}, q: { space: "mbp" } } }),
      offlineSpace: (id) => (id === "q" ? "mbp" : undefined),
      drivers: drivers(terminal(false) as never, driverPanes(dir)),
    })
    await snapshot.start()
    snapshot.close()
    expect(JSON.parse(readFileSync(join(dir, "drivers.json"), "utf8"))).toEqual({
      "/mbp/w": ["tab2"],
    })
  })

  it("keeps the driver panes when a project's listing fails at start", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gtd-drivers-"))
    writeFileSync(join(dir, "drivers.json"), JSON.stringify({ "/w/gone": ["tab2"] }))
    const snapshot = snapshotOf([], {
      list: async () => {
        throw new Error("unreachable")
      },
      drivers: drivers(terminal(false) as never, driverPanes(dir)),
    })
    await snapshot.start()
    snapshot.close()
    expect(JSON.parse(readFileSync(join(dir, "drivers.json"), "utf8"))).toEqual({
      "/w/gone": ["tab2"],
    })
  })
})

describe("liveSnapshot reads that overlap", () => {
  const pane = (state: string) => ({
    kind: "pane",
    pane: { record: { state }, alive: true, busy: false, exit: null },
  })
  const held = <A>() => {
    let give = (_value: A): void => {}
    const value = new Promise<A>((resolve) => (give = resolve))
    return { value, give }
  }
  const driversOf = (state: () => unknown) => ({
    state: async () => state(),
    start: async () => false,
    pane: () => undefined,
    forget: () => undefined,
  })
  const statusIn = (snapshot: ReturnType<typeof snapshotOf>) =>
    snapshot.projects()[0]!.worktrees[0]!.status

  it("drops a driver read that ends after a later one", async () => {
    let answer: unknown = pane("blocked")
    const snapshot = snapshotOf([worktree("/w/a")], { drivers: driversOf(() => answer) })
    await snapshot.start()
    const slow = held<unknown>()
    answer = slow.value
    const first = snapshot.refreshDriver("/w/a")
    await new Promise((r) => setTimeout(r, 10))
    answer = pane("working")
    await snapshot.refreshDriver("/w/a")
    slow.give(pane("blocked"))
    await first
    snapshot.close()
    expect(statusIn(snapshot)).toBe("working")
  })

  it("keeps the driver and HEAD read while a slower recheck of the project ran", async () => {
    let answer = pane("blocked")
    let list: () => Promise<readonly Worktree[]> = async () => [worktree("/w/a")]
    const snapshot = snapshotOf([], { list: () => list(), drivers: driversOf(() => answer) })
    await snapshot.start()
    const slow = held<readonly Worktree[]>()
    list = () => slow.value
    const recheck = snapshot.refresh("p")
    list = async () => [{ ...worktree("/w/a"), head: "def" }]
    answer = pane("working")
    await snapshot.refreshDriver("/w/a")
    slow.give([worktree("/w/a")])
    await recheck
    snapshot.close()
    expect(statusIn(snapshot)).toBe("working")
    expect(snapshot.projects()[0]!.worktrees[0]!.head).toBe("def")
  })
})
