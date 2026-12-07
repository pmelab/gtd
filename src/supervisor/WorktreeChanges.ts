import { basename } from "node:path"
import {
  isAdapterFailure,
  type ServicesAdapter,
  type TerminalAdapter,
  type Worktree,
  type WorktreesAdapter,
} from "../workspace/index.js"
import type { SpawnOutcome } from "../ui/index.js"
import type { AuditLog } from "./Audit.js"
import { branchProblem } from "./Branch.js"
import type { Drivers } from "./Drivers.js"
import type { OpenedPanes } from "./Panes.js"
import { processEnded, worktreeStatus } from "./Status.js"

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

/** What gtd knows of a worktree when it decides whether it may remove it. */
export interface RemovalFacts {
  readonly main: boolean
  readonly processEnded: boolean
  readonly driverRuns: boolean
  /** A pane of the worktree runs a command: a person's, or an action's. */
  readonly paneBusy: boolean
  readonly starting: boolean
  readonly errorNote: boolean
  /** The worktree's status is error: a stalled process or a driver that failed. */
  readonly errored: boolean
}

/** Why gtd keeps the worktree, whoever asks; none when it may go. A dirty tree only asks. */
export const protections = (facts: RemovalFacts): readonly string[] =>
  [
    facts.main && "it is the main checkout",
    !facts.processEnded && "its process has not ended",
    facts.driverRuns && "its driver runs",
    facts.paneBusy && "a pane runs a command",
    facts.starting && "an item is starting in it",
    facts.errorNote && "it has an error note",
  ].filter((reason): reason is string => reason !== false)

/** What a person must confirm before Remove throws work away. */
export const confirmations = (worktree: Worktree): readonly string[] =>
  [
    worktree.dirty !== false && "the tree has uncommitted changes",
    worktree.integrated !== true && "the branch is not integrated",
  ].filter((reason): reason is string => reason !== false)

export interface WorktreeChangesDeps {
  readonly worktrees: WorktreesAdapter
  readonly services: ServicesAdapter
  readonly terminal: TerminalAdapter
  readonly drivers: Drivers
  readonly next: (worktree: string) => Promise<SpawnOutcome>
  /** The action and shell panes gtd opened in the worktree. */
  readonly panes: Pick<OpenedPanes, "of" | "forget">
  /** An item is starting in the worktree. */
  readonly starting?: (worktree: string) => boolean
  /** The worktree has an error note. */
  readonly errorNote?: (worktree: string) => boolean
  /** Puts an error note on the worktree. */
  readonly noteError?: (worktree: string, message: string) => void
  /** Reads the project again, so the Projects view shows the change at once. */
  readonly refresh: (project: string) => Promise<void>
  /** Lists the services again, so the Projects view shows a hold at once. */
  readonly refreshServices?: () => Promise<void>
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
   * The end of a process: removes the worktree if gtd owns it, and closes every
   * pane gtd opened in it. Branches stay. Unsaved work keeps the worktree and
   * its panes and puts an error note on it. Does nothing while the process runs.
   */
  readonly end: (project: string, worktree: string) => Promise<void>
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
      const result = await name(description, { project })
      if (typeof result?.branch !== "string" || typeof result.description !== "string") {
        return refuse("invalid", "the nameWorktree hook returned no branch and description")
      }
      return { branch: result.branch, described: result.description }
    } catch (error) {
      return refuse("invalid", messageOf(error))
    }
  }

  const paneStates = async (path: string) => {
    const driver = deps.drivers.panes(path)
    const opened = deps.panes.of(path)
    const handles = [...driver, ...opened.map((p) => p.handle)]
    const states = await Promise.all(
      handles.map(async (handle) => ({
        handle,
        pane: await deps.terminal.status(handle),
      })),
    )
    // A shell keeps the worktree only while it runs a command; an action while it runs.
    const shell = (handle: string): boolean =>
      opened.some((p) => p.handle === handle && p.action === undefined)
    return states.flatMap(({ handle, pane }) =>
      pane === undefined ? [] : [{ handle, pane, quiet: driver.includes(handle) || shell(handle) }],
    )
  }

  const factsOf = async (worktree: Worktree): Promise<RemovalFacts> => {
    const [outcome, driver, panes] = await Promise.all([
      deps.next(worktree.path),
      deps.drivers.state(worktree.path),
      paneStates(worktree.path),
    ])
    return {
      main: worktree.main,
      processEnded: processEnded(outcome),
      driverRuns: driver.kind === "unknown" || (driver.kind === "pane" && driver.pane.alive),
      paneBusy: panes.some(({ pane, quiet }) => pane.busy || (!quiet && pane.alive)),
      starting: deps.starting?.(worktree.path) ?? false,
      errorNote: deps.errorNote?.(worktree.path) ?? false,
      errored: worktreeStatus(outcome, driver).status === "error",
    }
  }

  // Both the process branch and its `<b>` hold work; only `true` is unpushed.
  const unpushed = async (project: string, worktree: Worktree): Promise<boolean> => {
    const check = deps.worktrees.unpushed
    if (check === undefined) return false
    const branches = [worktree.branch, worktree.foreground].filter((b) => b !== undefined)
    for (const branch of branches) {
      if ((await check.call(deps.worktrees, project, branch)) === true) return true
    }
    return false
  }

  const unsavedWork = async (project: string, worktree: Worktree): Promise<string[]> =>
    [
      worktree.dirty !== false && "the tree has uncommitted changes",
      // A squash merge deletes the remote branch, so its commits look unpushed.
      worktree.integrated !== true &&
        (await unpushed(project, worktree)) &&
        "commits are not pushed",
    ].filter((reason): reason is string => reason !== false)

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
    keepBranch = false,
  ): Promise<void> => {
    await deps.services.down(project, worktree.path)
    for (const { handle } of await paneStates(worktree.path)) await deps.terminal.close(handle)
    deps.drivers.forget(worktree.path)
    deps.panes.forget(worktree.path)
    await remove.call(deps.worktrees, project, worktree.path, {
      force,
      keepBranch,
    })
  }

  return {
    // fallow-ignore-next-line complexity
    create: async (project, requested, base, caller, description) => {
      const create =
        deps.worktrees.create ?? refuse("unsupported", "the worktrees adapter creates no worktrees")
      const { branch, described } = await named(project, requested, description)
      const problem = branchProblem(branch)
      if (problem !== undefined) refuse("invalid", problem)
      if (base !== undefined && (base === "" || base.startsWith("-"))) {
        refuse("invalid", 'a base is a ref that does not start with "-"')
      }
      if ((await listed(project)).some((w) => w.branch === branch)) {
        refuse("invalid", `${project} has a worktree on ${branch} already`)
      }
      const path = await create.call(
        deps.worktrees,
        project,
        branch,
        base,
        described === undefined ? undefined : { description: described },
      )
      await deps.worktrees.own?.(project, branch)
      audited(caller, project, branch, "createWorktree")
      let failure: string | undefined
      try {
        await deps.services.up(project, path)
      } catch (error) {
        failure = messageOf(error)
      }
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
      await deps.refreshServices?.()
    },

    remove: async (project, path, confirmed, caller) => {
      const remove =
        deps.worktrees.remove ?? refuse("unsupported", "the worktrees adapter removes no worktrees")
      const worktree =
        (await listed(project)).find((w) => w.path === path) ??
        refuse("notFound", `no worktree ${path} in ${project}`)
      const kept = protections(await factsOf(worktree))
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
        deps.starting?.(worktree.path) === true && "an item is starting in it",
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

    end: async (project, path) => {
      const remove = deps.worktrees.remove
      const worktree = (await deps.worktrees.list(project)).find((w) => w.path === path)
      if (remove === undefined || worktree?.owned !== true || worktree.main) return
      if (protections(await factsOf(worktree)).length > 0) return
      const unsaved = await unsavedWork(project, worktree)
      if (unsaved.length > 0) {
        deps.noteError?.(
          path,
          `gtd keeps ${nameOf(worktree)} after its process ended: ${unsaved.join(", ")}`,
        )
        return
      }
      await removeNow(remove, project, worktree, false, true)
      audited(ENDED, project, nameOf(worktree), "end")
      deps.cleaned?.(project, worktree)
      await deps.refresh(project)
    },
  }
}
