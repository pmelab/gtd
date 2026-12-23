import { describe, expect, it } from "vitest"
import type { WorkspaceSettings } from "../workspace/index.js"
import {
  drivesIn,
  drivesOf,
  driversRunning,
  holdsDrive,
  limitedAtAll,
  limitReason,
  idleWorktrees,
  type Activity,
  total,
} from "./Drives.js"
import type { DriverState, WorktreeStatus } from "./Status.js"

const alive: DriverState = {
  kind: "pane",
  pane: { record: { state: "working" }, alive: true, busy: true, exit: null },
}
const quit: DriverState = {
  kind: "pane",
  pane: {
    record: { state: "working" },
    alive: false,
    busy: false,
    exit: { code: 0 },
  },
}
const working: WorktreeStatus = { status: "working", label: "Build" }
const atGate: WorktreeStatus = {
  status: "needsYou",
  label: "Review",
  humanRest: true,
}
const waitsForSignal: WorktreeStatus = {
  status: "waiting",
  label: "Wait for merge",
  signal: { kinds: ["merged"] },
}
const asksAgent: WorktreeStatus = {
  status: "needsYou",
  label: "Permission",
  kind: "permission",
}

describe("holdsDrive", () => {
  it.each([
    ["a running driver", alive, working, true],
    ["a driver the terminal cannot tell", { kind: "unknown" } as const, working, false],
    ["a driver waiting for permission", alive, asksAgent, true],
    ["a driver at a human gate", alive, atGate, false],
    [
      "a driver the terminal cannot tell at a human gate",
      { kind: "unknown" } as const,
      atGate,
      false,
    ],
    ["a driver at a signal wait", alive, waitsForSignal, false],
    [
      "a driver the terminal cannot tell at a signal wait",
      { kind: "unknown" } as const,
      waitsForSignal,
      false,
    ],
    [
      "a driver in error at a human gate",
      alive,
      {
        status: "error",
        errorKind: "driver",
        label: "Review",
        humanRest: true,
      } as const,
      false,
    ],
    [
      "a driver in error at a check",
      alive,
      { status: "error", errorKind: "driver", label: "Build" } as const,
      false,
    ],
    ["a driver of an idle process", alive, { status: "idle", label: "Idle" } as const, false],
    [
      "a driver the terminal cannot tell of an idle process",
      { kind: "unknown" } as const,
      { status: "idle", label: "Idle" } as const,
      false,
    ],
    ["a quit driver", quit, working, false],
    [
      "a pane left as a bare login shell",
      {
        kind: "pane",
        pane: { record: undefined, alive: false, busy: false, exit: null },
      } as const,
      working,
      false,
    ],
    ["no driver", { kind: "none" } as const, working, false],
  ])("%s", (_, driver, status, expected) => {
    expect(holdsDrive(driver, status)).toBe(expected)
  })
})

describe("drive counts", () => {
  const inUse = drivesOf(
    new Map([
      ["a", ["/a/1", "/a/2"]],
      ["b", ["/b/1"]],
    ]),
    [
      ["a", "/a/2"],
      ["a", "feed:item"],
      ["c", "/c/1"],
    ],
  )

  it("counts a starting item once, also when its driver already runs", () => {
    expect(total(inUse)).toBe(5)
  })

  it("counts per workspace, project and feed", () => {
    expect(drivesIn(inUse, undefined)).toBe(5)
    expect(drivesIn(inUse, "a")).toBe(3)
    expect(drivesIn(inUse, "d")).toBe(0)
    expect(drivesIn(inUse, "a", new Set(["/a/1", "feed:item", "/b/1"]))).toBe(2)
  })

  it("counts running drivers at a human gate too", () => {
    expect(
      driversRunning([
        ["/a/1", alive],
        ["/a/2", quit],
        ["/a/3", { kind: "unknown" }],
      ]),
    ).toEqual(new Set(["/a/1", "/a/3"]))
  })
})

describe("limitReason", () => {
  const inUse = drivesOf(
    new Map([
      ["a", ["/a/1", "/a/2"]],
      ["b", ["/b/1"]],
    ]),
  )
  const limits = (settings: WorkspaceSettings) => limitReason(settings, "a", inUse)

  it("holds nothing without limits or below them", () => {
    expect(limits({})).toBeUndefined()
    expect(limits({ limits: { maxDrives: 4, wip: 3 } })).toBeUndefined()
  })

  it("names limits.maxDrives first", () => {
    expect(limits({ limits: { maxDrives: 3, wip: 1 } })).toBe(
      "3 of 3 drives in use (limits.maxDrives)",
    )
  })

  it("names the project's own wip over limits.wip", () => {
    expect(limits({ limits: { wip: 2 } })).toBe("a: 2 of 2 drives in use (limits.wip)")
    expect(limits({ limits: { wip: 5 }, projects: { a: { wip: 1 } } })).toBe(
      "a: 2 of 1 drives in use (projects.a.wip)",
    )
  })

  it("counts the drives of every project on the project's space against its maxDrives", () => {
    const machines = { mbp: { ssh: "me@mbp", rex: "unix:///mbp" } }
    const spaces = { work: { machine: "mbp", maxDrives: 3 } }
    expect(
      limits({ machines, spaces, projects: { a: { space: "work" }, b: { space: "work" } } }),
    ).toBe("work: 3 of 3 drives in use (spaces.work.maxDrives)")
    expect(limits({ machines, spaces, projects: { a: { space: "work" } } })).toBeUndefined()
    expect(
      limitReason(
        { machines, spaces, projects: { a: { space: "work" }, b: { space: "work" } } },
        "c",
        inUse,
      ),
    ).toBeUndefined()
  })

  it("counts the drives of every space on the project's machine against the machine's maxDrives, before the space's", () => {
    const machines = { mbp: { ssh: "me@mbp", rex: "unix:///mbp", maxDrives: 3 } }
    const spaces = { work: { machine: "mbp", maxDrives: 2 }, play: { machine: "mbp" } }
    expect(
      limits({ machines, spaces, projects: { a: { space: "work" }, b: { space: "play" } } }),
    ).toBe("mbp: 3 of 3 drives in use (machines.mbp.maxDrives)")
    expect(limits({ machines, spaces, projects: { a: { space: "work" } } })).toBe(
      "work: 2 of 2 drives in use (spaces.work.maxDrives)",
    )
  })

  it("counts the projects without a space against the box's maxDrives", () => {
    const machines = { box: { rex: "unix:///box", maxDrives: 3 } }
    expect(limits({ machines })).toBe("box: 3 of 3 drives in use (machines.box.maxDrives)")
  })
})

describe("limitedAtAll", () => {
  const rex = "unix:///mbp"

  it("limits a project only by the maxDrives of its own space and machine", () => {
    const machines = { mbp: { ssh: "me@mbp", rex }, mini: { ssh: "me@mini", rex, maxDrives: 2 } }
    const spaces = {
      work: { machine: "mbp", maxDrives: 2 },
      play: { machine: "mbp" },
      toy: { machine: "mini" },
    }
    const projects = { a: { space: "work" }, b: { space: "play" }, d: { space: "toy" } }
    expect(limitedAtAll({ machines, spaces, projects }, "a")).toBe(true)
    expect(limitedAtAll({ machines, spaces, projects }, "b")).toBe(false)
    expect(limitedAtAll({ machines, spaces, projects }, "c")).toBe(false)
    expect(limitedAtAll({ machines, spaces, projects }, "d")).toBe(true)
  })
})

describe("idleWorktrees", () => {
  const w = (path: string, activity: Activity) => ({
    project: "p",
    path,
    activity,
  })

  it("reports a worktree that held a drive and holds none, once", () => {
    const idled = idleWorktrees()
    expect(idled([w("/1", "drive"), w("/2", "none")])).toEqual([])
    expect(idled([w("/1", "waits"), w("/2", "none")])).toEqual([{ project: "p", path: "/1" }])
    expect(idled([w("/1", "waits"), w("/2", "none")])).toEqual([])
    expect(idled([w("/1", "none"), w("/2", "none")])).toEqual([])
  })

  it("keeps a worktree's state while the terminal cannot tell", () => {
    const idled = idleWorktrees()
    idled([w("/1", "drive")])
    expect(idled([w("/1", "unknown")])).toEqual([])
    expect(idled([w("/1", "drive")])).toEqual([])
    expect(idled([w("/1", "none")])).toEqual([{ project: "p", path: "/1" }])
  })

  it("reports a driver first seen waiting once it stops", () => {
    const idled = idleWorktrees()
    expect(idled([w("/1", "waits")])).toEqual([])
    expect(idled([w("/1", "waits")])).toEqual([])
    expect(idled([w("/1", "none")])).toEqual([{ project: "p", path: "/1" }])
  })

  it("does not report a worktree that is no longer listed, nor when it comes back stopped", () => {
    const idled = idleWorktrees()
    idled([w("/1", "drive")])
    expect(idled([])).toEqual([])
    expect(idled([w("/1", "none")])).toEqual([])
  })
})
