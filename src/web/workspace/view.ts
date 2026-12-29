import type { inferRouterOutputs } from "@trpc/server"
import type { WorkspaceRouter } from "../../supervisor/index.js"

/** The API's answers as they arrive: JSON, so a key that was `undefined` is absent. */
type Outputs = inferRouterOutputs<WorkspaceRouter>
export type ProjectView = Outputs["projects"][number]
export type WorktreeView = ProjectView["worktrees"][number]
export type Service = NonNullable<WorktreeView["services"]>[number]
export type Banner = Outputs["banners"][number]
export type InboxItem = Outputs["inbox"]["items"][number]
export type FeedView = Outputs["inbox"]["feeds"][number]
export type DrivesView = Outputs["inbox"]["drives"]
export type PauseScope = Outputs["inbox"]["paused"][number]
export type Action = Outputs["actions"]["actions"][number]
export type ActionField = Action["fields"][number]

export type StatusName = WorktreeView["status"]

/** One worktree with the project it belongs to. */
export interface Entry {
  readonly project: ProjectView
  readonly worktree: WorktreeView
}

export {
  nowView,
  worktreeName,
  worktreeBranch,
  worktreeSubtitle,
  worktreeTitle,
  statusText,
  waitingText,
  waitedText,
  detailText,
  reasonText,
  NO_WORKFLOW,
  filterCounts,
  filterProjects,
  type FilterDimension,
} from "../../workspace/internal.js"

import { DIMENSIONS, isFiltered, noFilter, type WorktreeFilter } from "../../workspace/internal.js"
export { DIMENSIONS, isFiltered, noFilter, type WorktreeFilter }

/** The worktree's note, when the status message does not already say it. */
export const noteText = (w: WorktreeView): string | undefined =>
  w.errorKind === "note" ? undefined : w.note?.message

/** Where the worktree's process runs while a leg on another machine drives it, and since when that leg is unreachable. */
export const legText = ({ leg }: WorktreeView): string | undefined => {
  if (leg === undefined) return undefined
  const since = leg.unreachableSince
  return since === undefined
    ? `leg on ${leg.machine}`
    : `leg on ${leg.machine}, unreachable since ${new Date(since).toLocaleString()}`
}

/** The control a worktree's status offers, if any. */
export const pressFor = (w: WorktreeView): "proceed" | "retry" | "start" | undefined =>
  w.status === "needsYou" || (w.status === "waiting" && w.awaitsDrive === true)
    ? "proceed"
    : w.status === "error"
      ? "retry"
      : w.status === "queued"
        ? "start"
        : undefined

export type View = "now" | "projects" | "inbox"

/** What the address shows: a worktree's detail, or one of the views, and the filter of Now and Projects. */
export interface Screen {
  readonly view: View
  readonly worktree?: string | undefined
  readonly filter?: WorktreeFilter | undefined
}

/**
 * `?view=` names the view (default Now); `?worktree=<path>` opens a detail over it;
 * `?space=`, `?project=`, `?workflow=` and `?kind=`, each repeatable, filter Now and Projects.
 */
export const parseScreen = (search: string): Screen => {
  const params = new URLSearchParams(search)
  const worktree = params.get("worktree") ?? undefined
  const view = params.get("view")
  const filter: WorktreeFilter = {
    space: params.getAll("space"),
    project: params.getAll("project"),
    workflow: params.getAll("workflow"),
    kind: params.getAll("kind"),
  }
  return {
    view: view === "projects" || view === "inbox" ? view : "now",
    ...(worktree !== undefined ? { worktree } : {}),
    ...(isFiltered(filter) ? { filter } : {}),
  }
}

export const screenUrl = ({ view, worktree, filter = noFilter }: Screen): string => {
  const params = new URLSearchParams()
  if (view !== "now") params.set("view", view)
  for (const d of DIMENSIONS) for (const value of filter[d]) params.append(d, value)
  if (worktree !== undefined) params.set("worktree", worktree)
  const query = params.toString()
  return query === "" ? "/" : `/?${query}`
}

/** Worktrees of a project that need you or are in error. */
export const attentionCount = (project: ProjectView): number =>
  project.worktrees.filter((w) => w.status === "needsYou" || w.status === "error").length

/** How many of a project's worktrees need you, and how many are in error. */
export const projectCounts = (project: ProjectView): { needsYou: number; error: number } => ({
  needsYou: project.worktrees.filter((w) => w.status === "needsYou").length,
  error: project.worktrees.filter((w) => w.status === "error").length,
})

/** Why a queued item waits, in words, when the reason is a drive limit or a missing machine; the raw reason names the setting. */
export const waitText = (message: string): string | undefined => {
  const max = /^(\d+ of \d+ drives in use) \(limits\.maxDrives\)$/.exec(message)
  if (max !== null) return `${max[1]} — the workspace limit`
  const group = /^(.+): (\d+ of \d+ drives in use) \((spaces|machines)\..+\.maxDrives\)$/.exec(
    message,
  )
  if (group !== null)
    return `${group[2]} — the limit of ${group[3] === "spaces" ? "space" : "machine"} ${group[1]}`
  const needs = /^waiting for a machine with (.+)$/.exec(message)
  if (needs !== null) return `No machine offers ${needs[1]}`
  const wip = /^.+: (\d+ of \d+ drives in use) \((?:projects\..+\.wip|limits\.wip)\)$/.exec(message)
  return wip === null ? undefined : `${wip[1]} — the project limit`
}
