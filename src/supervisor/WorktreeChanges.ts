import { basename } from "node:path"
import {
  isAdapterFailure,
  type ServicesAdapter,
  type TerminalAdapter,
  type Worktree,
  type WorktreesAdapter,
} from "../workspace/index.js"
import type { AuditLog } from "./Audit.js"
import { branchProblem } from "./Branch.js"
import type { Drivers } from "./Drivers.js"
import type { Lifecycle } from "./Lifecycle.js"
import { disown, nameBy, ownedWorktree, worktreeOn } from "./OwnedWorktree.js"
import type { OpenedPanes } from "./Panes.js"

export type WorktreeRefusalReason = "invalid" | "notFound" | "protected" | "unsupported"

/** A New worktree or Remove that gtd turns down before it changes anything. */
export class WorktreeRefusal extends Error {
  constructor(
    readonly reason: WorktreeRefusalReason,
    message: string,
  ) {
    super(message)
    this.name = "WorktreeRefusal"
  }
}

/** What a person must confirm before Remove throws work away. */
export const confirmations = (worktree: Worktree): readonly string[] =>
  [
    worktree.dirty !== false && "the tree has uncommitted changes",
    worktree.integrated !== true && "the branch is not integrated",
  ].filter((reason): reason is string => reason !== false)

export interface WorktreeChangesDeps {
  readonly worktrees: WorktreesAdapter
  readonly services: ServicesAdapter
  readonly terminal: Pick<TerminalAdapter, "close">
  readonly drivers: Pick<Drivers, "forget" | "release">
  /** The open lease of the worktree's process, and its hand-back on the box. */
  readonly legs: {
    readonly open: (worktree: string) => Promise<{ readonly id: string } | undefined>
    readonly handBack: (worktree: string, id: string) => void
  }
  /** Why gtd keeps a worktree, and its live panes. */
  readonly lifecycle: Pick<Lifecycle, "removable" | "panes" | "starting" | "actionRuns">
  /** The shell panes gtd opened in the worktree. */
  readonly panes: Pick<OpenedPanes, "forget">
  /** Puts an error note on the worktree. */
  readonly noteError?: (worktree: string, message: string) => void
  /** Reads the project again, so the Projects view shows the change at once. */
  readonly refresh: (project: string) => Promise<void>
  /** Lists the services again, so the Projects view shows a hold at once. */
  readonly refreshServices?: (paths: readonly string[]) => Promise<void>
  /** The end of a process removed the worktree; called before the project is read again. */
  readonly cleaned?: (project: string, worktree: Worktree) => void
  /** `nameWorktree` from the config as last loaded. */
  readonly nameWorktree?: () =>
    | ((
        text: string,
        context: { project: string },
      ) => Promise<{ branch: string; description: string }>)
    | undefined
  readonly audit: AuditLog
  readonly now: () => number
}

/** Who asked for a change, and through which endpoint. */
export interface Caller {
  /** The tailnet login, or `-` when gtd cannot know it. */
  readonly identity: string
  readonly endpoint: string
}

export type RestartResult = RemoveResult

export type RemoveResult = { readonly removed: true } | { readonly confirm: readonly string[] }

export type TakeBackResult = { readonly takenBack: true } | { readonly confirm: readonly string[] }

export interface WorktreeChanges {
  /** The new worktree's path, and why its services did not start. */
  readonly create: (
    project: string,
    branch: string,
    base: string | undefined,
    caller: Caller,
    description?: string,
  ) => Promise<{ readonly path: string; readonly failure?: string }>
  readonly remove: (
    project: string,
    worktree: string,
    confirmed: boolean,
    caller: Caller,
  ) => Promise<RemoveResult>
  /**
   * Restart: removes a worktree that holds a claim, forced. `{ confirm }` asks
   * once; the next dispatch starts the item again if its feed still lists it.
   */
  readonly restart: (
    project: string,
    worktree: string,
    confirmed: boolean,
    caller: Caller,
  ) => Promise<RestartResult>
  /**
   * Take back: hands the process back from the leg `leg` to the box. `{ confirm }` asks once;
   * the process then rests at the last commit the leg pushed.
   */
  readonly takeBack: (
    project: string,
    worktree: string,
    leg: string,
    confirmed: boolean,
    caller: Caller,
  ) => Promise<TakeBackResult>
  /**
   * The end of a process: removes the worktree and its branch if gtd owns it,
   * whatever the branch's merge state, and closes every pane gtd opened in it.
   * Uncommitted changes keep the worktree and its panes and put an error note
   * on it. Does nothing while the process runs: false then, so a later call tries again.
   */
  readonly end: (project: string, worktree: string) => Promise<boolean>
  /** Holds the worktree's services up, or releases the hold. */
  readonly hold: (project: string, worktree: string, held: boolean, caller: Caller) => Promise<void>
}

const ENDED: Caller = { identity: "-", endpoint: "end" }

const refuse = (reason: WorktreeRefusalReason, message: string): never => {
  throw new WorktreeRefusal(reason, message)
}

const nameOf = (worktree: Worktree): string => worktree.branch ?? basename(worktree.path)

const messageOf = (error: unknown): string =>
  isAdapterFailure(error) || error instanceof Error ? error.message : String(error)

export const worktreeChanges = (deps: WorktreeChangesDeps): WorktreeChanges => {
  const listed = async (project: string): Promise<readonly Worktree[]> => {
    try {
      return await deps.worktrees.list(project)
    } catch {
      return refuse("notFound", `no project ${project}`)
    }
  }

  // With a description, the hook (when configured) names the branch.
  const named = async (
    project: string,
    requested: string,
    description: string | undefined,
  ): Promise<{ branch: string; described: string | undefined }> => {
    if (description === undefined) return { branch: requested, described: undefined }
    if (description.trim() === "") return refuse("invalid", "a description is required")
    const name = deps.nameWorktree?.()
    if (name === undefined) return { branch: requested, described: description }
    try {
      const result = await nameBy(name, description, project)
      return { branch: result.branch, described: result.description }
    } catch (error) {
      return refuse("invalid", messageOf(error))
    }
  }

  const audited = (caller: Caller, project: string, worktree: string, action: string): void =>
    deps.audit.write({
      time: new Date(deps.now()).toISOString(),
      ...caller,
      project,
      worktree,
      action,
      outcome: "accepted",
    })

  const removeNow = async (
    remove: NonNullable<WorktreesAdapter["remove"]>,
    project: string,
    worktree: Worktree,
    force: boolean,
  ): Promise<void> => {
    await deps.services.down(project, worktree.path)
    for (const { handle } of await deps.lifecycle.panes(worktree.path))
      await deps.terminal.close(handle)
    deps.drivers.forget(worktree.path)
    deps.panes.forget(worktree.path)
    await remove.call(deps.worktrees, project, worktree.path, { force })
    await disown(deps.worktrees, project, worktree)
  }

  return {
    // fallow-ignore-next-line complexity
    create: async (project, requested, base, caller, description) => {
      if (deps.worktrees.create === undefined)
        refuse("unsupported", "the worktrees adapter creates no worktrees")
      const { branch, described } = await named(project, requested, description)
      const problem = branchProblem(branch)
      if (problem !== undefined) refuse("invalid", problem)
      if (base !== undefined && (base === "" || base.startsWith("-"))) {
        refuse("invalid", 'a base is a ref that does not start with "-"')
      }
      if (worktreeOn(await listed(project), branch) !== undefined) {
        refuse("invalid", `${project} has a worktree on ${branch} already`)
      }
      const { path, failure } = await ownedWorktree(deps, project, branch, {
        ...(base !== undefined ? { base } : {}),
        ...(described !== undefined ? { description: described } : {}),
      })
      audited(caller, project, branch, "createWorktree")
      await deps.refresh(project)
      return failure === undefined ? { path } : { path, failure }
    },

    hold: async (project, path, held, caller) => {
      const hold =
        deps.services.hold ?? refuse("unsupported", "the services adapter holds no services")
      const worktree =
        (await listed(project)).find((w) => w.path === path) ??
        refuse("notFound", `no worktree ${path} in ${project}`)
      await hold.call(deps.services, project, path, held)
      audited(caller, project, nameOf(worktree), held ? "holdServices" : "releaseServices")
      await deps.refreshServices?.([path])
    },

    remove: async (project, path, confirmed, caller) => {
      const remove =
        deps.worktrees.remove ?? refuse("unsupported", "the worktrees adapter removes no worktrees")
      const worktree =
        (await listed(project)).find((w) => w.path === path) ??
        refuse("notFound", `no worktree ${path} in ${project}`)
      const kept = await deps.lifecycle.removable(worktree)
      if (kept.length > 0) {
        refuse("protected", `gtd keeps ${project}/${nameOf(worktree)}: ${kept.join(", ")}`)
      }
      const confirm = confirmations(worktree)
      if (confirm.length > 0 && !confirmed) return { confirm }
      await removeNow(remove, project, worktree, confirm.length > 0)
      audited(caller, project, nameOf(worktree), "removeWorktree")
      await deps.refresh(project)
      return { removed: true }
    },

    restart: async (project, path, confirmed, caller) => {
      const remove =
        deps.worktrees.remove ?? refuse("unsupported", "the worktrees adapter removes no worktrees")
      const worktree =
        (await listed(project)).find((w) => w.path === path) ??
        refuse("notFound", `no worktree ${path} in ${project}`)
      if (worktree.claim === undefined) {
        refuse("invalid", `${project}/${nameOf(worktree)} holds no item to restart`)
      }
      const kept = [
        worktree.main && "it is the main checkout",
        deps.lifecycle.starting(worktree.path) && "an item is starting in it",
        deps.lifecycle.actionRuns(worktree.path) && "an action runs in it",
      ].filter((reason): reason is string => reason !== false)
      if (kept.length > 0) {
        refuse("protected", `gtd keeps ${project}/${nameOf(worktree)}: ${kept.join(", ")}`)
      }
      if (!confirmed) return { confirm: ["the worktree and its changes are lost"] }
      await removeNow(remove, project, worktree, true)
      audited(caller, project, nameOf(worktree), "restartWorktree")
      await deps.refresh(project)
      return { removed: true }
    },

    takeBack: async (project, path, leg, confirmed, caller) => {
      const worktree =
        (await listed(project)).find((w) => w.path === path) ??
        refuse("notFound", `no worktree ${path} in ${project}`)
      // The leg may have handed back, or another one started, since the page loaded.
      if ((await deps.legs.open(path))?.id !== leg)
        refuse("protected", `${project}/${nameOf(worktree)} is not on leg ${leg} any more`)
      if (!confirmed) return { confirm: ["the work the leg did not push"] }
      deps.legs.handBack(path, leg)
      deps.drivers.release(path, leg)
      audited(caller, project, nameOf(worktree), "takeBack")
      await deps.refresh(project)
      return { takenBack: true }
    },

    end: async (project, path) => {
      const remove = deps.worktrees.remove
      const worktree = (await deps.worktrees.list(project)).find((w) => w.path === path)
      if (remove === undefined || worktree?.owned !== true || worktree.main) return true
      if ((await deps.lifecycle.removable(worktree)).length > 0) return false
      if (worktree.dirty !== false) {
        deps.noteError?.(
          path,
          `gtd keeps ${nameOf(worktree)} after its process ended: the tree has uncommitted changes`,
        )
        return true
      }
      // Forced for the branch, whatever its merge state: a squash merge or a closed PR
      // often leaves it unmerged. The tree is clean, so no change is lost.
      await removeNow(remove, project, worktree, true)
      audited(ENDED, project, nameOf(worktree), "end")
      deps.cleaned?.(project, worktree)
      await deps.refresh(project)
      return true
    },
  }
}
