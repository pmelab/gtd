import {
  isAdapterFailure,
  type InboxItem,
  type ServicesAdapter,
  type Worktree,
  type WorkspaceSettings,
  type WorktreesAdapter,
} from "../workspace/index.js"
import { idOf } from "../workspace/internal.js"
import type { SpawnOutcome } from "../ui/index.js"
import type { ActionRun, ActionRuns } from "./Actions.js"
import { branchProblem } from "./Branch.js"
import type { Drivers } from "./Drivers.js"
import type { FeedRunner } from "./Feeds.js"
import type { PauseScope } from "./Pauses.js"
import type { ProjectView } from "./Scan.js"
import { atHumanGate, driverRuns, processEnded } from "./Status.js"

export interface DispatchDeps {
  readonly feeds: FeedRunner
  readonly worktrees: WorktreesAdapter
  readonly services: ServicesAdapter
  readonly actions: ActionRuns
  readonly drivers: Drivers
  readonly next: (worktree: string) => Promise<SpawnOutcome>
  /** The Projects view as of now: its worktrees carry the claims. */
  readonly projects: () => readonly ProjectView[]
  /** Reads the project again, so the Projects view shows a new worktree and its claim at once. */
  readonly refresh: (project: string) => Promise<void>
  /** The config as last loaded: its limits apply at each dispatch. */
  readonly settings: () => WorkspaceSettings
  /** The worktrees that hold a drive, by project, as the snapshot last read them. */
  readonly driving: () => ReadonlyMap<string, readonly string[]>
  /** Why a pause holds an item now; none when no pause does. */
  readonly paused?: (item: InboxItem) => string | undefined
  /** `nameWorktree` from the config as last loaded. */
  readonly nameWorktree?: () =>
    | ((
        text: string,
        context: { project: string },
      ) => Promise<{ branch: string; description: string }>)
    | undefined
  /** Puts an error note on the worktree at `path`: its start failed. */
  readonly note: (path: string, message: string) => void
  readonly log: (line: string) => void
}

/** The drives in use, out of `limits.maxDrives` when it is set. */
export interface DrivesView {
  readonly inUse: number
  readonly max?: number
}

export interface Dispatcher {
  /** The Inbox: the unclaimed items of the feeds' last good polls, each with why it waits. */
  readonly items: () => readonly InboxItem[]
  /** The ids of the items a worktree claims or that are starting now. */
  readonly claimed: () => ReadonlySet<string>
  /** Starts each unclaimed item that may start now, in rank order. */
  readonly pass: () => Promise<void>
  /** Why `limits.maxDrives` or the project's `wip` holds a new drive now; none when it may start. */
  readonly limited: (project: string) => Promise<string | undefined>
  /** As the snapshot last saw the drivers: the dashboard asks every few seconds. */
  readonly drives: () => DrivesView
  /** The drives in use in the workspace, a project, or among a feed's items in its project. */
  readonly drivesIn: (scope: PauseScope) => Promise<number>
  /** An item is starting in the worktree. */
  readonly starting: (worktree: string) => boolean
  /** After a restart: follows the open `start` pane of each claimed worktree. */
  readonly resume: () => Promise<void>
}

const messageOf = (error: unknown): string =>
  isAdapterFailure(error) || error instanceof Error ? error.message : String(error)

/** The branch an item starts on: its own, else `<feed>/<key>` made a valid branch name. */
const branchOf = (item: InboxItem): string =>
  item.branch ??
  `${item.feed}/${item.key.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[-.]+|[-.]+$/g, "")}`

export const dispatcher = (deps: DispatchDeps): Dispatcher => {
  // The items being started, by id: the worktree is known once it exists.
  const starts = new Map<string, { readonly project: string; worktree?: string }>()
  // Why an item waits, by id.
  const waits = new Map<string, string>()
  // What `nameWorktree` made of an item: asked once.
  const names = new Map<string, { branch: string; description: string }>()
  // The items a pass is deciding on, by id: each may start before the pass awaits again.
  const deciding = new Map<string, InboxItem>()

  // The last failure logged for an item, by id: a pass that fails the same way stays quiet.
  const logged = new Map<string, string>()

  const hold = (item: InboxItem, message: string): void => {
    waits.set(idOf(item.feed, item.key), message)
  }

  const logFailure = (id: string, message: string): void => {
    if (logged.get(id) === message) return
    logged.set(id, message)
    deps.log(`dispatch ${id}: ${message}\n`)
  }

  const starting = (path: string): boolean => [...starts.values()].some((s) => s.worktree === path)

  const claimed = (): ReadonlySet<string> =>
    new Set([
      ...deps.projects().flatMap((p) => p.worktrees.flatMap((w) => (w.claim ? [w.claim] : []))),
      ...starts.keys(),
    ])

  // Why the worktree cannot take the item now; none when it is free.
  const busy = async (worktree: Worktree): Promise<readonly string[]> => {
    const [outcome, driver] = await Promise.all([
      deps.next(worktree.path),
      deps.drivers.state(worktree.path),
    ])
    return [
      starting(worktree.path) && "an item is starting in it",
      !processEnded(outcome) && "its process has not ended",
      driverRuns(driver) && "its driver runs",
      worktree.dirty !== false && "the tree has uncommitted changes",
    ].filter((reason): reason is string => reason !== false)
  }

  // The worktrees an item is starting in (else the item's id), by project.
  const startingIn = (): readonly (readonly [string, string])[] =>
    [...starts].map(([id, s]) => [s.project, s.worktree ?? id] as const)

  // The worktrees where a driver runs, by project, but for those waiting for a person.
  const running = async (): Promise<ReadonlyMap<string, readonly string[]>> => {
    const listed = await Promise.all(
      deps.projects().map(async (project) => {
        const runs = await Promise.all(
          project.worktrees.map(
            async (w) => !atHumanGate(w) && driverRuns(await deps.drivers.state(w.path)),
          ),
        )
        return [project.id, project.worktrees.filter((_, i) => runs[i]).map((w) => w.path)] as const
      }),
    )
    return new Map(listed)
  }

  // The worktrees that hold a drive, by project: a driver runs, or an item is starting in it.
  const drivesOf = (
    starting: readonly (readonly [string, string])[],
    running: ReadonlyMap<string, readonly string[]>,
  ): Map<string, Set<string>> => {
    const inUse = new Map([...running].map(([project, paths]) => [project, new Set(paths)]))
    for (const [project, worktree] of starting)
      inUse.set(project, (inUse.get(project) ?? new Set()).add(worktree))
    return inUse
  }

  // Read live, the starting items first: one that starts meanwhile then counts by its driver.
  const drives = async (): Promise<Map<string, Set<string>>> => {
    const starting = startingIn()
    return drivesOf(starting, await running())
  }

  const total = (inUse: ReadonlyMap<string, ReadonlySet<string>>): number =>
    [...inUse.values()].reduce((n, worktrees) => n + worktrees.size, 0)

  // Why the project's wip holds its items now; none when it does not.
  const wipHolds = (project: string, used: number): string | undefined => {
    const { limits, projects } = deps.settings()
    const own = projects?.[project]?.wip
    const wip = own ?? limits?.wip
    if (wip === undefined || used < wip) return undefined
    const key = own !== undefined ? `projects.${project}.wip` : "limits.wip"
    return `${project}: ${used} of ${wip} drives in use (${key})`
  }

  // Why `limits.maxDrives` holds every item now; none when it does not.
  const maxHolds = (used: number): string | undefined => {
    const max = deps.settings().limits?.maxDrives
    return max !== undefined && used >= max
      ? `${used} of ${max} drives in use (limits.maxDrives)`
      : undefined
  }

  const limitedAtAll = (project: string): boolean => {
    const { limits, projects } = deps.settings()
    return (
      limits?.maxDrives !== undefined || (projects?.[project]?.wip ?? limits?.wip) !== undefined
    )
  }

  // Why the limits hold an item of the project now; none when it may start.
  // The drives are counted at each check: an item dispatched before may have started its driver.
  const limited = async (project: string): Promise<string | undefined> => {
    if (!limitedAtAll(project)) return undefined
    const inUse = await drives()
    return maxHolds(total(inUse)) ?? wipHolds(project, inUse.get(project)?.size ?? 0)
  }

  // Still unclaimed: a poll may have dropped the item, or a claim may have come in, while the pass awaited.
  const waiting = (item: InboxItem): boolean =>
    deps.feeds.items().some((i) => i.feed === item.feed && i.key === item.key)

  // Checked again as the item starts: a pause or a poll may have come in while the pass awaited.
  const claimable = (item: InboxItem): boolean => {
    if (!waiting(item)) return false
    const paused = deps.paused?.(item)
    if (paused !== undefined) hold(item, paused)
    return paused === undefined
  }

  // The branch and description of an item's worktree.
  const nameOf = async (item: InboxItem): Promise<{ branch: string; description: string }> => {
    const id = idOf(item.feed, item.key)
    const known = names.get(id)
    if (known !== undefined) return known
    const hook = item.branch === undefined ? deps.nameWorktree?.() : undefined
    const name =
      item.branch !== undefined
        ? { branch: item.branch, description: item.title }
        : hook !== undefined
          ? await hook(item.title, { project: item.project })
          : { branch: branchOf(item), description: item.title }
    if (typeof name.branch !== "string" || typeof name.description !== "string")
      throw new Error("the nameWorktree hook returned no branch and description")
    names.set(id, name)
    return name
  }

  // A new worktree on the branch, or the branch's leftover when it holds no work of its own.
  const create = async (item: InboxItem, branch: string, description: string): Promise<string> => {
    if (deps.worktrees.create === undefined)
      throw new Error("the worktrees adapter creates no worktrees")
    const { switch: switchTo, unpushed } = deps.worktrees
    const leftover =
      switchTo !== undefined &&
      unpushed !== undefined &&
      (await unpushed.call(deps.worktrees, item.project, branch)) === false
    const path = leftover
      ? await switchTo.call(deps.worktrees, item.project, branch, {
          description,
        })
      : await deps.worktrees.create(item.project, branch, undefined, {
          description,
        })
    await deps.worktrees.own?.(item.project, branch)
    return path
  }

  // The start command's exit settles the item: a failure leaves the worktree in error.
  const ended =
    (id: string, worktree: string) =>
    (run: ActionRun): void => {
      starts.delete(id)
      if (run.exit === 0 && run.message === undefined) return
      deps.note(worktree, run.message ?? `gtd start exited ${run.exit}`)
    }

  const startArgv = (item: InboxItem): readonly string[] => [
    "gtd",
    "start",
    item.workflow,
    ...Object.entries(item.params).flatMap(([k, v]) => ["--param", `${k}=${v}`]),
  ]

  // Claims the item and runs `gtd start` in the worktree.
  const begin = async (
    id: string,
    item: InboxItem,
    branch: string,
    path: string,
  ): Promise<void> => {
    starts.set(id, { project: item.project, worktree: path })
    try {
      await deps.worktrees.claim!(item.project, branch, id)
    } catch (error) {
      // No claim, no error note: the worktree stays free, and the next pass tries again.
      starts.delete(id)
      hold(item, messageOf(error))
      logFailure(id, messageOf(error))
      return
    }
    logged.delete(id)
    try {
      await deps.refresh(item.project)
      await deps.services.up(item.project, path)
      await deps.actions.launch(item.project, path, startArgv(item), ended(id, path))
    } catch (error) {
      starts.delete(id)
      await deps.refresh(item.project).catch(() => {})
      deps.note(path, messageOf(error))
    }
  }

  const notFreeReasons = async (found: Worktree | undefined, branch: string): Promise<string[]> => {
    if (found === undefined) return []
    return [
      ...(found.branch !== branch ? [`a process runs on ${found.branch}`] : []),
      ...(found.claim !== undefined ? [`it holds ${found.claim}`] : []),
      ...(await busy(found)),
    ]
  }

  // The worktree to start in: the one on the branch when it is free, else a new one.
  // `undefined` holds the item, with its reason in `waits`.
  const worktreeFor = async (item: InboxItem, branch: string): Promise<string | undefined> => {
    const problem = branchProblem(branch)
    if (problem !== undefined) {
      hold(item, problem)
      return undefined
    }
    // A run on the item's branch shows on its process branch.
    const found = (await deps.worktrees.list(item.project)).find(
      (w) => w.branch === branch || w.branch === `gtd/${branch}`,
    )
    if (found?.main === true) {
      hold(item, `${item.project}/${branch} is the project's main checkout`)
      return undefined
    }
    const reasons = await notFreeReasons(found, branch)
    if (reasons.length > 0) {
      hold(item, `${item.project}/${branch} is not free: ${reasons.join(", ")}`)
      return undefined
    }
    if (!claimable(item)) return undefined
    return found?.path ?? create(item, branch, (await nameOf(item)).description)
  }

  // A failure before the worktree exists is a notice: the next pass tries again.
  const dispatch = async (item: InboxItem): Promise<void> => {
    const id = idOf(item.feed, item.key)
    if (deps.worktrees.claim === undefined)
      return hold(item, "the worktrees adapter writes no claims")
    let path: string | undefined
    try {
      const { branch } = await nameOf(item)
      path = await worktreeFor(item, branch)
      if (path === undefined) return
      waits.delete(id)
      await begin(id, item, branch, path)
    } catch (error) {
      if (path === undefined) {
        hold(item, messageOf(error))
        logFailure(id, messageOf(error))
      } else deps.note(path, messageOf(error))
    }
  }

  // One dispatch at a time, so two items never take the same free worktree.
  let queue: Promise<void> = Promise.resolve()
  const heldReason = async (item: InboxItem): Promise<string | undefined> => {
    const listed = deps.projects().find((p) => p.id === item.project)
    return (
      deps.paused?.(item) ??
      (listed === undefined || listed.failure !== undefined
        ? `${item.project} lists no worktrees`
        : undefined) ??
      (await limited(item.project))
    )
  }
  const pass = (): Promise<void> => {
    const run = queue.then(async () => {
      // Until every feed has polled, a feed may still hold work that ranks first.
      if (!deps.feeds.ready()) return
      for (const item of deps.feeds.items()) {
        const id = idOf(item.feed, item.key)
        deciding.set(id, item)
        try {
          const held = await heldReason(item)
          if (held !== undefined) hold(item, held)
          else if (waiting(item)) await dispatch(item)
        } finally {
          deciding.delete(id)
        }
      }
    })
    queue = run.catch(() => {})
    return run
  }

  return {
    items: () =>
      deps.feeds.items().map((item) => {
        const message = waits.get(idOf(item.feed, item.key))
        return message === undefined ? item : { ...item, message }
      }),
    claimed,
    pass,
    limited,
    drives: () => {
      const max = deps.settings().limits?.maxDrives
      const inUse = total(drivesOf(startingIn(), deps.driving()))
      return { inUse, ...(max !== undefined ? { max } : {}) }
    },
    // A deciding item counts, so `pause --wait` cannot return while it may still start.
    drivesIn: async ({ project, feed }) => {
      const claims = [...deciding].map(([id, item]) => [item.project, id] as const)
      const inUse = drivesOf([...startingIn(), ...claims], await running())
      if (project === undefined) return total(inUse)
      const worktrees = [...(inUse.get(project) ?? [])]
      if (feed === undefined) return worktrees.length
      const prefix = idOf(feed, "")
      const ofFeed = new Set([
        ...(deps.projects().find((p) => p.id === project)?.worktrees ?? [])
          .filter((w) => w.claim?.startsWith(prefix))
          .map((w) => w.path),
        ...[...starts].flatMap(([id, s]) =>
          s.project === project && id.startsWith(prefix) ? [s.worktree ?? id] : [],
        ),
        ...[...deciding].flatMap(([id, item]) =>
          item.project === project && item.feed === feed ? [id] : [],
        ),
      ])
      return worktrees.filter((worktree) => ofFeed.has(worktree)).length
    },
    starting,
    resume: async () => {
      for (const project of deps.projects())
        for (const w of project.worktrees)
          if (w.claim !== undefined) {
            const claim = w.claim
            // Counted as a start before the pane's exit can delete it.
            starts.set(claim, { project: project.id, worktree: w.path })
            const followed = await deps.actions.resume(project.id, w.path, ended(claim, w.path))
            if (!followed) starts.delete(claim)
          }
    },
  }
}
