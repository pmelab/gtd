/** What the Now view needs of a worktree: shared by the dashboard and the terminal. */
export interface NowWorktree {
  readonly status: "needsYou" | "working" | "error" | "idle" | "waiting" | "queued"
  readonly kind?: string | undefined
  readonly errorKind?: string | undefined
  /** The next move is a person's. */
  readonly humanRest?: boolean | undefined
  /** The next step is gtd's, and no driver runs it yet. */
  readonly awaitsDrive?: true | undefined
  readonly label?: string | undefined
  readonly message?: string | undefined
  readonly branch?: string | undefined
  readonly description?: string | undefined
  readonly path: string
  readonly signal?: { readonly kinds: readonly string[]; readonly timeout?: string } | undefined
  /** When the wait began, in ms since the epoch. */
  readonly waitingSince?: number | undefined
  /** With `queued`: the place in the queue, from 1, and why the drive limits hold it. */
  readonly queued?: { readonly position: number; readonly reason: string } | undefined
}

export interface NowProject<W extends NowWorktree = NowWorktree> {
  readonly worktrees: readonly W[]
}

export interface NowEntry<P extends NowProject<NowWorktree>> {
  readonly project: P
  readonly worktree: P["worktrees"][number]
}

export const nowView = <P extends NowProject<NowWorktree>>(
  projects: readonly P[],
): {
  readonly attention: readonly NowEntry<P>[]
  readonly working: readonly NowEntry<P>[]
  readonly waiting: readonly NowEntry<P>[]
  /** The worktrees whose drive waits for a slot, in queue order. */
  readonly queued: readonly NowEntry<P>[]
} => {
  const all = projects.flatMap((project) =>
    project.worktrees.map((worktree) => ({ project, worktree })),
  )
  return {
    attention: all.filter(
      ({ worktree }) => worktree.status === "needsYou" || worktree.status === "error",
    ),
    working: all.filter(({ worktree }) => worktree.status === "working"),
    waiting: all.filter(({ worktree }) => worktree.status === "waiting"),
    queued: all
      .filter(({ worktree }) => worktree.status === "queued")
      .sort((a, b) => (a.worktree.queued?.position ?? 0) - (b.worktree.queued?.position ?? 0)),
  }
}

/**
 * Whether Proceed is taken: at a gate, for a step that waits for its drive, and where only a
 * person can move on without being asked to (a text-only stall, uncaptured changes at idle).
 */
export const takesProceed = (w: NowWorktree): boolean =>
  w.status === "needsYou" ||
  (w.status === "waiting" && w.awaitsDrive === true) ||
  (w.humanRest === true && (w.status === "idle" || w.errorKind === "stalled"))

export const worktreeName = (w: NowWorktree): string =>
  w.branch ?? w.path.split("/").at(-1) ?? w.path

/** Line 1 of the description, else the branch or directory name. */
export const worktreeTitle = (w: NowWorktree): string =>
  w.description?.split("\n")[0]?.trim() || worktreeName(w)

/** Line 2 of the description, when there is one. */
export const worktreeSubtitle = (w: NowWorktree): string =>
  w.description?.split("\n")[1]?.trim() ?? ""

const STATUS_TEXT: Readonly<Record<NowWorktree["status"], string>> = {
  needsYou: "needs you",
  working: "working",
  error: "error",
  idle: "idle",
  waiting: "waiting",
  queued: "queued",
}

/** The status in words: `needs you (question)`, `error (crashed)`. */
export const statusText = (w: NowWorktree): string => {
  const kind = w.errorKind ?? w.kind
  return kind === undefined ? STATUS_TEXT[w.status] : `${STATUS_TEXT[w.status]} (${kind})`
}

/** What the worktree waits for, and why: its label, then its message. */
export const detailText = (w: NowWorktree): string =>
  [w.label, w.message].filter((s) => s !== undefined && s !== "").join(" — ")

/** The detail, unless it only repeats the status ("Idle" beside "idle"): empty then. */
export const reasonText = (w: NowWorktree): string => {
  const detail = detailText(w)
  return detail.toLowerCase() === statusText(w) ? "" : detail
}

/** The branch shown beside the title, when the title is not the branch. */
export const worktreeBranch = (w: NowWorktree): string | undefined =>
  w.description?.split("\n")[0]?.trim() ? w.branch : undefined

const DURATION_UNITS: readonly (readonly [string, number])[] = [
  ["d", 86_400_000],
  ["h", 3_600_000],
  ["m", 60_000],
]

/** Whole days, hours and minutes: `1h 30m`; `<1m` below a minute. */
const duration = (ms: number): string => {
  let rest = Math.max(ms, 0)
  const parts: string[] = []
  for (const [unit, size] of DURATION_UNITS) {
    const n = Math.floor(rest / size)
    rest -= n * size
    if (n > 0) parts.push(`${n}${unit}`)
  }
  return parts.slice(0, 2).join(" ") || "<1m"
}

const TIMEOUT_UNITS: Readonly<Record<string, number>> = {
  ms: 1,
  s: 1000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
}

/** How long a worktree has waited, and when its timeout fires: `waiting 30m — times out in 1h 30m`. */
export const waitedText = (w: NowWorktree, now: number): string => {
  if (w.waitingSince === undefined) return ""
  const waited = `waiting ${duration(now - w.waitingSince)}`
  const match = /^(\d+)(ms|s|m|h|d)$/.exec(w.signal?.timeout ?? "")
  if (match === null) return waited
  const left = w.waitingSince + Number(match[1]) * TIMEOUT_UNITS[match[2]!]! - now
  return `${waited} — ${left > 0 ? `times out in ${duration(left)}` : "timed out"}`
}

/** What a waiting worktree waits for: label, accepted kinds, time waited, time to timeout. */
export const waitingText = (w: NowWorktree, now: number): string =>
  [w.label ?? "", w.signal?.kinds.join(", ") ?? "", waitedText(w, now)]
    .filter((s) => s !== "")
    .join(" — ")

/** The dimensions the Now and Projects views filter by. */
export type FilterDimension = "space" | "project" | "workflow" | "kind"

/** Per dimension, the values to keep: empty keeps all; several match any (OR); dimensions combine with AND. */
export type WorktreeFilter = Readonly<Record<FilterDimension, readonly string[]>>

/** The value that matches a worktree without a running process (no workflow, no kind), or of a project without a space. */
export const NO_WORKFLOW = "none"

export const DIMENSIONS: readonly FilterDimension[] = ["space", "project", "workflow", "kind"]

export const noFilter: WorktreeFilter = {
  space: [],
  project: [],
  workflow: [],
  kind: [],
}

interface FilterWorktree {
  readonly workflow?: string | undefined
  readonly workflowKind?: string | undefined
}

interface FilterProject<W extends FilterWorktree> {
  readonly id: string
  readonly space?: string | undefined
  readonly worktrees: readonly W[]
}

/** A worktree's value in one dimension. */
const filterValue = (
  project: { readonly id: string; readonly space?: string | undefined },
  worktree: FilterWorktree,
  dimension: FilterDimension,
): string =>
  dimension === "project"
    ? project.id
    : dimension === "space"
      ? (project.space ?? NO_WORKFLOW)
      : ((dimension === "workflow" ? worktree.workflow : worktree.workflowKind) ?? NO_WORKFLOW)

const matches = (
  project: { readonly id: string; readonly space?: string | undefined },
  worktree: FilterWorktree,
  filter: WorktreeFilter,
): boolean =>
  DIMENSIONS.every(
    (d) => filter[d].length === 0 || filter[d].includes(filterValue(project, worktree, d)),
  )

export const isFiltered = (filter: WorktreeFilter): boolean =>
  DIMENSIONS.some((d) => filter[d].length > 0)

/** The projects with only the worktrees `filter` keeps; a project with none left is dropped when a filter is set. */
export const filterProjects = <W extends FilterWorktree, P extends FilterProject<W>>(
  projects: readonly P[],
  filter: WorktreeFilter,
): readonly P[] =>
  isFiltered(filter)
    ? projects.flatMap((project) => {
        const worktrees = project.worktrees.filter((w) => matches(project, w, filter))
        return worktrees.length === 0 ? [] : [{ ...project, worktrees }]
      })
    : projects

/**
 * Each value of `dimension` with how many worktrees have it, under the other
 * dimensions' filters, so a count says what selecting it would add. Selected
 * and `known` values stay listed even at 0.
 */
export const filterCounts = <W extends FilterWorktree, P extends FilterProject<W>>(
  projects: readonly P[],
  filter: WorktreeFilter,
  dimension: FilterDimension,
  known: readonly string[] = [],
): readonly { readonly value: string; readonly count: number }[] => {
  const counts = new Map<string, number>(known.map((value) => [value, 0]))
  for (const project of projects)
    for (const worktree of project.worktrees) {
      const value = filterValue(project, worktree, dimension)
      counts.set(value, 0)
    }
  for (const value of filter[dimension]) counts.set(value, 0)
  for (const project of filterProjects(projects, {
    ...filter,
    [dimension]: [],
  }))
    for (const worktree of project.worktrees) {
      const value = filterValue(project, worktree, dimension)
      counts.set(value, (counts.get(value) ?? 0) + 1)
    }
  return [...counts]
    .map(([value, count]) => ({ value, count }))
    .sort(
      (a, b) =>
        Number(a.value === NO_WORKFLOW) - Number(b.value === NO_WORKFLOW) ||
        a.value.localeCompare(b.value),
    )
}
