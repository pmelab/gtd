import { describe, expect, it } from "vitest"
import {
  legText,
  noteText,
  filterCounts,
  filterProjects,
  noFilter,
  parseScreen,
  nowView,
  pressFor,
  projectCounts,
  reasonText,
  screenUrl,
  waitingText,
  waitedText,
  waitText,
  statusText,
  worktreeName,
  type ProjectView,
  type WorktreeView,
} from "./view.js"

const worktree = (branch: string, over: Partial<WorktreeView>): WorktreeView => ({
  path: `/ws/${branch}`,
  branch,
  head: "abc",
  main: false,
  gate: `/p/${branch}/gate`,
  status: "idle",
  label: "Idle",
  ...over,
})

const projects: readonly ProjectView[] = [
  {
    id: "api",
    name: "api",
    worktrees: [
      worktree("main", { main: true }),
      worktree("broken", { status: "error", errorKind: "crashed", label: "Driver crashed" }),
      worktree("build", { status: "working", label: "Building" }),
    ],
  },
  {
    id: "portal",
    name: "Portal",
    worktrees: [
      worktree("plan", { status: "needsYou", kind: "question", label: "Answer the plan" }),
      worktree("tests", { status: "working", label: "Tests" }),
    ],
  },
]

const names = (entries: readonly { project: ProjectView; worktree: WorktreeView }[]) =>
  entries.map((e) => `${e.project.id}/${worktreeName(e.worktree)}`)

describe("legText", () => {
  it("names the machine of the leg, and nothing without one", () => {
    const leg = { id: "leg-1", machine: "mbp" }
    expect(legText(worktree("plan", { status: "working", leg }))).toBe("leg on mbp")
    expect(legText(worktree("plan", { status: "working" }))).toBeUndefined()
  })

  it("says since when the leg is unreachable", () => {
    const since = Date.UTC(2026, 0, 2, 3, 4)
    const leg = { id: "leg-1", machine: "mbp", unreachableSince: since }
    expect(legText(worktree("plan", { status: "working", leg }))).toBe(
      `leg on mbp, unreachable since ${new Date(since).toLocaleString()}`,
    )
  })
})

describe("nowView", () => {
  it("lists only the gates and errors across all projects as needing attention", () => {
    expect(names(nowView(projects).attention)).toEqual(["api/broken", "portal/plan"])
  })

  it("keeps the working worktrees apart, to show them collapsed", () => {
    expect(names(nowView(projects).working)).toEqual(["api/build", "portal/tests"])
  })

  it("has nothing for a workspace where nothing needs anyone", () => {
    expect(nowView([{ id: "api", name: "api", worktrees: [worktree("main", {})] }])).toEqual({
      attention: [],
      working: [],
      waiting: [],
      queued: [],
    })
  })

  it("lists a worktree at a wait step as waiting, and not as working or needing anyone", () => {
    const waiting = worktree("ci", { status: "waiting", signal: { kinds: ["checks"] } })
    const view = nowView([{ id: "api", name: "api", worktrees: [waiting] }])
    expect(names(view.waiting)).toEqual(["api/ci"])
    expect(view.working).toEqual([])
    expect(view.attention).toEqual([])
  })
})

describe("waitingText", () => {
  const now = 10_000_000
  it("shows the label, the kinds and how long it has waited", () => {
    const w = worktree("ci", {
      status: "waiting",
      label: "Waiting for CI",
      signal: { kinds: ["checks", "timeout"] },
      waitingSince: now - 90 * 60_000,
    })
    expect(waitingText(w, now)).toBe("Waiting for CI — checks, timeout — waiting 1h 30m")
  })

  it("adds when the timeout fires", () => {
    const w = worktree("ci", {
      status: "waiting",
      label: "Waiting for a review",
      signal: { kinds: ["review"], timeout: "2h" },
      waitingSince: now - 30 * 60_000,
    })
    expect(waitingText(w, now)).toBe(
      "Waiting for a review — review — waiting 30m — times out in 1h 30m",
    )
  })
})

describe("waitedText", () => {
  const now = 10_000_000
  it("shows only how long it has waited and when the timeout fires", () => {
    const w = worktree("ci", {
      status: "waiting",
      label: "Waiting for a review",
      signal: { kinds: ["review"], timeout: "2h" },
      waitingSince: now - 30 * 60_000,
    })
    expect(waitedText(w, now)).toBe("waiting 30m — times out in 1h 30m")
  })

  it("is empty before the wait began", () => {
    expect(waitedText(worktree("ci", { status: "waiting" }), now)).toBe("")
  })
})

describe("pressFor", () => {
  it("offers Proceed at a gate, Retry on an error and nothing otherwise", () => {
    expect(pressFor(worktree("a", { status: "needsYou" }))).toBe("proceed")
    expect(pressFor(worktree("a", { status: "error" }))).toBe("retry")
    expect(pressFor(worktree("a", { status: "working" }))).toBeUndefined()
    expect(pressFor(worktree("a", { status: "idle" }))).toBeUndefined()
    expect(pressFor(worktree("a", { status: "idle", humanRest: true }))).toBe("proceed")
    const rests = { status: "error", humanRest: true } as const
    expect(pressFor(worktree("a", { ...rests, errorKind: "stalled" }))).toBe("proceed")
    expect(pressFor(worktree("a", { ...rests, errorKind: "crashed" }))).toBe("retry")
    expect(pressFor(worktree("a", { status: "error", errorKind: "stalled" }))).toBe("retry")
    expect(pressFor(worktree("a", { status: "waiting", awaitsDrive: true }))).toBe("proceed")
    expect(pressFor(worktree("a", { status: "waiting" }))).toBeUndefined()
    expect(pressFor(worktree("a", { status: "queued", awaitsDrive: true }))).toBe("start")
  })
})

describe("statusText", () => {
  it("names what the driver waits for, or the kind of error", () => {
    expect(statusText(worktree("a", { status: "needsYou", kind: "permission" }))).toBe(
      "needs you (permission)",
    )
    expect(statusText(worktree("a", { status: "error", errorKind: "stalled" }))).toBe(
      "error (stalled)",
    )
    expect(statusText(worktree("a", { status: "working" }))).toBe("working")
  })
})

describe("reasonText", () => {
  it("drops a detail that only repeats the status", () => {
    expect(reasonText(worktree("a", {}))).toBe("")
    expect(reasonText(worktree("a", { status: "working", label: "Working" }))).toBe("")
    expect(reasonText(worktree("a", { status: "working", label: "Building" }))).toBe("Building")
    expect(reasonText(worktree("a", { label: "Idle", message: "merged" }))).toBe("Idle — merged")
  })
})

describe("projectCounts", () => {
  it("counts the worktrees that need you and those in error", () => {
    expect(projectCounts(projects[0]!)).toEqual({ needsYou: 0, error: 1 })
    expect(projectCounts(projects[1]!)).toEqual({ needsYou: 1, error: 0 })
  })
})

describe("waitText", () => {
  it("says a drive limit in words, and nothing for any other reason", () => {
    expect(waitText("2 of 2 drives in use (limits.maxDrives)")).toBe(
      "2 of 2 drives in use — the workspace limit",
    )
    expect(waitText("shop: 1 of 1 drives in use (projects.shop.wip)")).toBe(
      "1 of 1 drives in use — the project limit",
    )
    expect(waitText("shop: 1 of 1 drives in use (limits.wip)")).toBe(
      "1 of 1 drives in use — the project limit",
    )
    expect(waitText("mbp: 2 of 2 drives in use (spaces.mbp.maxDrives)")).toBe(
      "2 of 2 drives in use — the limit of space mbp",
    )
    expect(waitText("mbp: 3 of 3 drives in use (machines.mbp.maxDrives)")).toBe(
      "3 of 3 drives in use — the limit of machine mbp",
    )
    expect(waitText("waiting for a machine with xcode, linux")).toBe(
      "No machine offers xcode, linux",
    )
    expect(waitText("paused")).toBeUndefined()
  })
})

describe("worktreeName", () => {
  it("is the branch, else the directory of a detached worktree", () => {
    expect(worktreeName(worktree("plan", {}))).toBe("plan")
    const { branch: _, ...detached } = worktree("x", { path: "/ws/portal-detached" })
    expect(worktreeName(detached)).toBe("portal-detached")
  })
})

describe("noteText", () => {
  it("is the note, unless an error note already is the status message", () => {
    expect(noteText(worktree("a", {}))).toBeUndefined()
    expect(noteText(worktree("a", { note: { message: "merged", error: false } }))).toBe("merged")
    const stalled = { status: "error", errorKind: "stalled" } as const
    expect(
      noteText(worktree("a", { ...stalled, note: { message: "deploy failed", error: true } })),
    ).toBe("deploy failed")
    expect(
      noteText(
        worktree("a", {
          status: "error",
          errorKind: "note",
          message: "deploy failed",
          note: { message: "deploy failed", error: true },
        }),
      ),
    ).toBeUndefined()
  })
})

describe("screens", () => {
  it("reads the worktree a notification links to", () => {
    expect(parseScreen("?worktree=%2Fws%2Fportal.wt%2Flogin").worktree).toBe("/ws/portal.wt/login")
  })

  it("opens Now on the plain dashboard, Projects and Inbox by view", () => {
    expect(parseScreen("")).toEqual({ view: "now" })
    expect(parseScreen("?view=projects").view).toBe("projects")
    expect(parseScreen("?view=inbox").view).toBe("inbox")
  })

  it("builds the address a screen is read back from", () => {
    for (const screen of [
      { view: "now" },
      { view: "projects" },
      { view: "inbox" },
      { view: "now", worktree: "/ws/a b" },
      { view: "projects", worktree: "/ws/a" },
      {
        view: "projects",
        filter: {
          space: ["mbp"],
          project: ["portal", "api"],
          workflow: ["lean"],
          kind: ["none", "review"],
        },
      },
      {
        view: "now",
        worktree: "/ws/a",
        filter: { space: [], project: [], workflow: [], kind: ["own"] },
      },
    ] as const) {
      const url = screenUrl(screen)
      expect(parseScreen(url.slice(url.indexOf("?") + 1 || url.length))).toEqual(screen)
    }
  })
})

describe("the filter", () => {
  const filtered: readonly ProjectView[] = [
    {
      id: "api",
      name: "api",
      space: "mbp",
      worktrees: [
        worktree("main", {}),
        worktree("review", { workflow: "pr-review", workflowKind: "review" }),
        worktree("build", { workflow: "lean", workflowKind: "own" }),
      ],
    },
    {
      id: "portal",
      name: "Portal",
      worktrees: [
        worktree("plan", { workflow: "lean", workflowKind: "own" }),
        worktree("fix", { workflow: "hotfix" }),
      ],
    },
  ]
  const names = (projects: readonly ProjectView[]) =>
    projects.map((p) => [p.id, p.worktrees.map((w) => w.branch)])

  it("reads ?space=, ?project=, ?workflow= and ?kind=, each repeatable", () => {
    expect(
      parseScreen("?view=projects&space=mbp&project=portal&kind=review&kind=none").filter,
    ).toEqual({
      space: ["mbp"],
      project: ["portal"],
      workflow: [],
      kind: ["review", "none"],
    })
  })

  it("keeps everything when nothing is selected", () => {
    expect(filterProjects(filtered, noFilter)).toBe(filtered)
  })

  it("matches any value within a dimension and all dimensions together", () => {
    expect(names(filterProjects(filtered, { ...noFilter, kind: ["own", "review"] }))).toEqual([
      ["api", ["review", "build"]],
      ["portal", ["plan"]],
    ])
    expect(
      names(filterProjects(filtered, { ...noFilter, project: ["portal"], kind: ["own"] })),
    ).toEqual([["portal", ["plan"]]])
  })

  it("matches a worktree without a workflow or kind by none", () => {
    expect(names(filterProjects(filtered, { ...noFilter, workflow: ["none"] }))).toEqual([
      ["api", ["main"]],
    ])
    expect(names(filterProjects(filtered, { ...noFilter, kind: ["none"] }))).toEqual([
      ["api", ["main"]],
      ["portal", ["fix"]],
    ])
  })

  it("keeps the worktrees of a space's projects, and those of projects without a space by none", () => {
    expect(names(filterProjects(filtered, { ...noFilter, space: ["mbp"] }))).toEqual([
      ["api", ["main", "review", "build"]],
    ])
    expect(names(filterProjects(filtered, { ...noFilter, space: ["none"] }))).toEqual([
      ["portal", ["plan", "fix"]],
    ])
    expect(names(filterProjects(filtered, { ...noFilter, space: ["mbp"], kind: ["own"] }))).toEqual(
      [["api", ["build"]]],
    )
  })

  it("lists every known space, one without worktrees at 0", () => {
    expect(filterCounts(filtered, noFilter, "space", ["mbp", "studio"])).toEqual([
      { value: "mbp", count: 3 },
      { value: "studio", count: 0 },
      { value: "none", count: 2 },
    ])
  })

  it("counts each value under the other dimensions' filters, none last", () => {
    expect(filterCounts(filtered, noFilter, "kind")).toEqual([
      { value: "own", count: 2 },
      { value: "review", count: 1 },
      { value: "none", count: 2 },
    ])
    const portal = { ...noFilter, project: ["portal"], kind: ["review"] }
    expect(filterCounts(filtered, portal, "kind")).toEqual([
      { value: "own", count: 1 },
      { value: "review", count: 0 },
      { value: "none", count: 1 },
    ])
    expect(filterCounts(filtered, portal, "project")).toEqual([
      { value: "api", count: 1 },
      { value: "portal", count: 0 },
    ])
  })

  it("lists a value the other filters leave out, and a selected value no worktree has, at 0", () => {
    expect(filterCounts(filtered, { ...noFilter, project: ["portal"] }, "workflow")).toEqual([
      { value: "hotfix", count: 1 },
      { value: "lean", count: 1 },
      { value: "pr-review", count: 0 },
      { value: "none", count: 0 },
    ])
    expect(filterCounts(filtered, { ...noFilter, workflow: ["retired"] }, "workflow")).toEqual([
      { value: "hotfix", count: 1 },
      { value: "lean", count: 2 },
      { value: "pr-review", count: 1 },
      { value: "retired", count: 0 },
      { value: "none", count: 1 },
    ])
  })

  it("sorts none last even when it is found last", () => {
    const worktrees = [worktree("a", { workflowKind: "review" }), worktree("b", {})]
    expect(filterCounts([{ id: "api", name: "api", worktrees }], noFilter, "kind")).toEqual([
      { value: "review", count: 1 },
      { value: "none", count: 1 },
    ])
  })
})
