import type { InboxItem, ProjectView, WorktreeView } from "./view.js"

const worktree = (project: string, branch: string, over: Partial<WorktreeView>): WorktreeView => ({
  path: `/ws/${project}-${branch}`,
  branch,
  head: `${branch}-head`,
  main: branch === "main",
  // A real gate path would load the story host itself into the frame.
  gate: `data:text/html,gate of ${project}/${branch}`,
  status: "idle",
  label: "Idle",
  ...over,
})

/** A workspace with a worktree in each status, chips, a refusal, a note and a greyed project. */
export const workspace: readonly ProjectView[] = [
  {
    id: "api",
    name: "api",
    worktrees: [
      worktree("api", "main", {}),
      worktree("api", "broken", {
        status: "error",
        errorKind: "crashed",
        label: "Driver crashed",
        message: "the driver exited with 1",
      }),
      worktree("api", "build", {
        status: "working",
        label: "Building",
        workflow: "build",
        workflowLabel: "build",
      }),
    ],
  },
  {
    id: "portal",
    name: "Portal",
    worktrees: [
      worktree("portal", "main", {
        services: [{ name: "web", url: "https://web.portal.example.ts.net", running: true }],
      }),
      worktree("portal", "plan", {
        status: "needsYou",
        humanRest: true,
        kind: "question",
        label: "Answer the plan",
        workflow: "lean",
        workflowLabel: "Lean",
        workflowColor: "#2e7d32",
        gated: true,
        refusal: "busy: still answering the last question",
      }),
      worktree("portal", "login", {
        note: { message: "merged into main", error: false },
        services: [
          { name: "web", url: "https://web.login.portal.example.ts.net", running: false },
          { name: "jobs", running: false, error: "exit code 3" },
        ],
      }),
    ],
  },
]

/** The Portal project read while the worktrees adapter is down: last known statuses, greyed. */
export const outage: readonly ProjectView[] = [
  {
    id: "portal",
    name: "Portal",
    failure: { adapter: "worktrees", op: "list", message: "wt list failed" },
    worktrees: [
      worktree("portal", "main", {
        unavailable: { adapter: "worktrees", op: "list", message: "wt list failed" },
        servicesFailure: {
          adapter: "services",
          op: "list",
          message: "the pitchfork supervisor is not running",
        },
        services: [],
      }),
    ],
  },
]

/** A project on the host mbp while mbp is offline: its last known worktrees. */
export const offlineHost: readonly ProjectView[] = [
  {
    id: "portal",
    name: "Portal",
    offline: "mbp",
    worktrees: [
      worktree("portal", "main", { offline: "mbp" }),
      worktree("portal", "plan", {
        offline: "mbp",
        status: "working",
        label: "Build",
      }),
    ],
  },
  { id: "shop", name: "shop", worktrees: [worktree("shop", "main", {})] },
]

export const nothingNeedsYou: readonly ProjectView[] = [
  { id: "api", name: "api", worktrees: [worktree("api", "main", {})] },
]

const statusCases = (project: string): Record<string, WorktreeView> => ({
  idle: worktree(project, "idle", {}),
  idleNote: worktree(project, "idle-note", {
    note: { message: "merged into main", error: false },
  }),
  gate: worktree(project, "gate", {
    status: "needsYou",
    humanRest: true,
    label: "Answer the plan",
  }),
  permission: worktree(project, "permission", {
    status: "needsYou",
    kind: "permission",
    label: "Allow the edit",
  }),
  question: worktree(project, "question", {
    status: "needsYou",
    kind: "question",
    label: "Pick a store",
  }),
  noDriver: worktree(project, "no-driver", {
    status: "needsYou",
    label: "Build the change",
    message: "no driver runs",
  }),
  working: worktree(project, "working", { status: "working", label: "Building" }),
  stalled: worktree(project, "stalled", {
    status: "error",
    errorKind: "stalled",
    label: "Stalled",
    message: "the process cannot go on",
  }),
  crashed: worktree(project, "crashed", {
    status: "error",
    errorKind: "crashed",
    label: "Driver crashed",
    message: "the driver exited with 1",
  }),
  driver: worktree(project, "driver", {
    status: "error",
    errorKind: "driver",
    label: "Driver failed",
    message: "the model refused",
  }),
  note: worktree(project, "note", {
    status: "error",
    errorKind: "note",
    label: "Note failed",
    message: "gh: not logged in",
    note: { message: "gh: not logged in", error: true },
  }),
})

const cases = statusCases("shop")

export const statusWorktrees: Readonly<Record<string, WorktreeView>> = cases

const calm = (project: string, branches: readonly string[]): WorktreeView[] =>
  branches.map((b, i) =>
    worktree(project, b, i % 2 === 0 ? {} : { status: "working", label: "Building" }),
  )

export const fullWorkspace: readonly ProjectView[] = [
  { id: "shop", name: "shop", worktrees: Object.values(cases) },
  { id: "blog", name: "blog", worktrees: Object.values(statusCases("blog")) },
  { id: "docs", name: "docs", worktrees: calm("docs", ["main", "typos", "theme"]) },
  { id: "empty", name: "empty", worktrees: [] },
]

const feedItem = (project: string, key: string, over: Partial<InboxItem> = {}): InboxItem => ({
  feed: `${project}Feed`,
  project,
  key,
  title: `item ${key}`,
  workflow: "work",
  params: {},
  ...over,
})

export const fullInbox = {
  items: [
    feedItem("shop", "1", { message: "2 of 2 drives in use (limits.maxDrives)" }),
    feedItem("shop", "2", { tags: ["bug"] }),
    feedItem("blog", "3"),
    feedItem("docs", "4", { message: "docs/main is not free: its driver runs" }),
  ],
  drives: { inUse: 2, max: 2 },
  paused: [],
  feeds: [
    { feed: "shopFeed", project: "shop", every: "5m" },
    { feed: "blogFeed", project: "blog", every: "5m" },
    { feed: "docsFeed", project: "docs", every: "5m" },
  ],
}

/** One worktree in a wait step, its title and branch as long as real tickets get. */
export const waitingRow: readonly ProjectView[] = [
  {
    id: "gateway-iso",
    name: "AI - gateway-iso",
    worktrees: [
      worktree("gateway-iso", "TKF-763-fix-ticket-former-repo-name", {
        status: "waiting",
        label: "signals",
        description:
          "[TKF-763] docs(RB15, RB25): find the fix ticket of a repo under its former name too",
        signal: { kinds: ["review_requested", "merged", "closed", "review_unrequested"] },
        waitingSince: Date.now() - (19 * 60 + 54) * 60_000,
      }),
    ],
  },
]

/** The Now view as a phone sees it: long PR titles, branches, a step and a wait in each group. */
export const busyNow: readonly ProjectView[] = [
  {
    id: "bench-gtd",
    name: "Bench - gtd",
    worktrees: [
      worktree("bench-gtd", "gtd/feat/phone-first-now-view", {
        status: "needsYou",
        humanRest: true,
        kind: "question",
        label: "Answer the plan",
        gated: true,
        description: "[#862] Now view: put the project first, one fact per line",
      }),
      worktree("bench-gtd", "gtd/fix/squash-message-trailer", {
        status: "working",
        label: "implement.naive",
        description: "[#871] fix(land): keep the co-author trailer in the squash message",
      }),
    ],
  },
  {
    id: "gateway-iso",
    name: "AI - gateway-iso",
    worktrees: [
      worktree("gateway-iso", "TKF-763-fix-ticket-former-repo-name", {
        status: "waiting",
        label: "signals",
        description:
          "[TKF-763] docs(RB15, RB25): find the fix ticket of a repo under its former name too",
        signal: { kinds: ["review_requested", "merged", "closed"] },
        waitingSince: Date.now() - (43 * 60 + 12) * 60_000,
      }),
    ],
  },
]
