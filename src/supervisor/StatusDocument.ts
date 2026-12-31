import type { FeedView } from "./Feeds.js"
import type { PauseScope } from "./Pauses.js"
import type { ProjectView, WorktreeView } from "./Scan.js"

export interface WorktreeStatusEntry {
  readonly path: string
  readonly branch?: string
  readonly main: boolean
  readonly status: WorktreeView["status"]
  readonly label: string
  readonly message?: string
  readonly workflow?: string
  readonly state?: string
  readonly gate?: string
  readonly errorKind?: string
  readonly claim?: string
  readonly queued?: { readonly position: number; readonly reason: string }
}

export interface ProjectStatusEntry {
  readonly id: string
  readonly name: string
  readonly space?: string
  readonly offline?: true
  readonly failure?: string
  readonly worktrees: readonly WorktreeStatusEntry[]
}

/** `gtd workspace status --json`: its shape is public, documented in the command's help. */
export interface StatusDocument {
  readonly projects: readonly ProjectStatusEntry[]
  readonly feeds: readonly {
    readonly feed: string
    readonly project: string
    readonly every: string
    readonly failing?: string
  }[]
  readonly paused: readonly PauseScope[]
}

// fallow-ignore-next-line complexity
const worktreeEntry = (w: WorktreeView): WorktreeStatusEntry => ({
  path: w.path,
  ...(w.branch !== undefined ? { branch: w.branch } : {}),
  main: w.main,
  status: w.status,
  label: w.label,
  ...(w.message !== undefined ? { message: w.message } : {}),
  ...(w.workflow !== undefined ? { workflow: w.workflow } : {}),
  ...(w.state !== undefined ? { state: w.state } : {}),
  ...(w.gated === true ? { gate: w.gateKind ?? "gate" } : {}),
  ...(w.errorKind !== undefined ? { errorKind: w.errorKind } : {}),
  ...(w.claim !== undefined ? { claim: w.claim } : {}),
  ...(w.queued !== undefined ? { queued: w.queued } : {}),
})

export const statusDocument = (
  projects: readonly ProjectView[],
  feeds: readonly FeedView[],
  paused: readonly PauseScope[],
): StatusDocument => ({
  projects: projects.map((p) => ({
    id: p.id,
    name: p.name,
    ...(p.space !== undefined ? { space: p.space } : {}),
    ...(p.offline !== undefined ? { offline: true as const } : {}),
    ...(p.failure !== undefined ? { failure: p.failure.message } : {}),
    worktrees: p.worktrees.map(worktreeEntry),
  })),
  feeds: feeds.map(({ feed, project, every, failing }) => ({
    feed,
    project,
    every,
    ...(failing !== undefined ? { failing } : {}),
  })),
  paused,
})
