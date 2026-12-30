import {
  isAdapterFailure,
  type InboxItem,
  type ServicesAdapter,
  type Worktree,
  type WorkspaceSettings,
  type WorktreesAdapter,
} from "../workspace/index.js"
import { idOf } from "../workspace/internal.js"
import type { ActionRun, ActionRuns } from "./Actions.js"
import { branchProblem } from "./Branch.js"
import type { Drivers } from "./Drivers.js"
import type { FeedRunner } from "./Feeds.js"
import type { Lifecycle } from "./Lifecycle.js"
import { boxMachine, machineOf, placement } from "./Machines.js"
import type { PauseScope } from "./Pauses.js"
import type { ProjectView } from "./Scan.js"
import { nameBy, ownedWorktree, userBranch, worktreeOn } from "./OwnedWorktree.js"
import {
  drivesIn,
  drivesOf,
  holdsDrive,
  limitedAtAll,
  placeLeg,
  total,
  waitReason,
  type LegMachines,
  type Placement,
} from "./Drives.js"
import { driverRuns } from "./Status.js"

export interface DispatchDeps {
  readonly feeds: FeedRunner
  readonly worktrees: WorktreesAdapter
  readonly services: ServicesAdapter
  readonly actions: ActionRuns
  readonly drivers: Drivers
  /** Whether a worktree is free for an item. */
  readonly lifecycle: Pick<Lifecycle, "free">
  /** The Projects view as of now: its worktrees carry the claims. */
  readonly projects: () => readonly ProjectView[]
  /** Reads the project again, so the Projects view shows a new worktree and its claim at once. */
  readonly refresh: (project: string) => Promise<void>
  /** The config as last loaded: its limits apply at each dispatch. */
  readonly settings: () => WorkspaceSettings
  /** The worktrees that hold a drive, by project, as the snapshot last read them. */
  readonly driving: () => ReadonlyMap<string, readonly string[]>
  /** The project's space, when it is offline: no drive starts there. */
  readonly offlineSpace?: (project: string) => string | undefined
  /** Runs first in each pass: a queued press ranks before every item. */
  readonly before?: () => Promise<void>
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
  /** Why a new drive of the project, of a process of `workflow`, waits now: a limit, or no machine fits; none when it may start. */
  readonly limited: (
    project: string,
    workflow?: string,
    /** The worktree's services are held. */
    held?: boolean,
  ) => Promise<string | undefined>
  /** The machine the worktree's next drive goes to: one with a free slot, else, for a start no limit holds, one that fits. */
  readonly place: (
    project: string,
    worktree: string,
    workflow: string | undefined,
    lastMachine: string | undefined,
    /** The worktree's services are held: only the box will do. */
    held?: boolean,
  ) => Promise<Placement>
  /** Runs `run` between passes, so its slot check and start never race a pass's. */
  readonly serial: <T>(run: () => Promise<T>) => Promise<T>
  /** As the snapshot last saw the drivers: the dashboard asks every few seconds. */
  readonly drives: () => DrivesView
  /** The drives in use in the workspace, a project, or among a feed's items in its project. */
  readonly drivesIn: (scope: PauseScope) => Promise<number>
  /** An item is starting in the worktree. */
  readonly starting: (worktree: string) => boolean
}

const messageOf = (error: unknown): string =>
  isAdapterFailure(error) || error instanceof Error ? error.message : String(error)

/** The branch an item starts on: its own, else `<feed>/<key>` made a valid branch name. */
const branchOf = (item: InboxItem): string =>
  item.branch ??
  `${item.feed}/${item.key.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[-.]+|[-.]+$/g, "")}`

export const dispatcher = (deps: DispatchDeps): Dispatcher => {
  // The items being started, by id: the worktree is known once it exists.
  // `machine`: the one away from the box its leg will go to, which holds the slot there meanwhile.
  const starts = new Map<
    string,
    { readonly project: string; readonly worktree?: string; readonly machine?: string }
  >()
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

  const starting = (path: string): boolean => {
    return [...starts.values()].some((s) => s.worktree === path)
  }

  const claimed = (): ReadonlySet<string> =>
    new Set([
      // A claim in the main checkout holds only while a process is underway there.
      ...deps
        .projects()
        .flatMap((p) =>
          p.worktrees.flatMap((w) =>
            w.claim && (!w.main || w.workflow !== undefined) ? [w.claim] : [],
          ),
        ),
      ...starts.keys(),
    ])

  // The worktrees an item is starting in (else the item's id), by project.
  const startingIn = (): readonly (readonly [string, string])[] => {
    return [...starts].map(([id, s]) => [s.project, s.worktree ?? id] as const)
  }

  // The worktrees that hold a drive by their driver, by project; with `any`, every one whose driver runs.
  const running = async (any = false): Promise<ReadonlyMap<string, readonly string[]>> => {
    const listed = await Promise.all(
      deps.projects().map(async (project) => {
        const runs = await Promise.all(
          project.worktrees.map(async (w) => {
            const driver = await deps.drivers.state(w.path, w.head)
            return any ? driverRuns(driver) : holdsDrive(driver, w)
          }),
        )
        return [project.id, project.worktrees.filter((_, i) => runs[i]).map((w) => w.path)] as const
      }),
    )
    return new Map(listed)
  }

  // The machines of the starting items' legs, keyed as `startingIn` names them.
  const reserved = (): LegMachines =>
    new Map(
      [...starts].flatMap(([id, s]) =>
        s.machine === undefined ? [] : [[s.worktree ?? id, s.machine] as const],
      ),
    )

  const legs = (starting: LegMachines): LegMachines =>
    new Map([
      ...starting,
      ...deps
        .projects()
        .flatMap((p) =>
          p.worktrees.flatMap((w) =>
            w.leg === undefined ? [] : [[w.path, w.leg.machine] as const],
          ),
        ),
    ])

  // The worktree's own start holds no slot against itself.
  const place: Dispatcher["place"] = async (project, worktree, workflow, lastMachine, held) => {
    const starting = startingIn().filter(([, w]) => w !== worktree)
    const slots = reserved()
    const last = slots.get(worktree) ?? lastMachine
    const others = [...(await running())].map(
      ([p, paths]) => [p, paths.filter((w) => w !== worktree)] as const,
    )
    const inUse = drivesOf(new Map(others), starting)
    const placed = placeLeg(deps.settings(), project, workflow, inUse, last, legs(slots), held)
    return "waits" in placed
      ? placeLeg(deps.settings(), project, workflow, new Map(), last, undefined, held)
      : placed
  }

  // The machine an item's leg will go to; none when it drives where its project's space is.
  const awayMachine = async (item: InboxItem): Promise<string | undefined> => {
    const settings = deps.settings()
    const box = boxMachine(settings).name
    if (machineOf(settings, item.project) !== box) return undefined
    const placed = await place(item.project, idOf(item.feed, item.key), item.workflow, undefined)
    return "waits" in placed || placed.machine === box ? undefined : placed.machine
  }

  // Why the limits or the process's needs hold a drive of the project now; none when it may start.
  // The drives are counted at each check: an item dispatched before may have started its driver.
  // The starting items are read first: one that starts meanwhile then counts by its driver.
  const limited: Dispatcher["limited"] = async (project, workflow, held) => {
    const settings = deps.settings()
    const counts =
      limitedAtAll(settings, project) ||
      placement(settings, project, workflow).machines.some(
        (name) => settings.machines?.[name]?.maxDrives !== undefined,
      )
    if (!counts) return waitReason(settings, project, workflow, new Map(), undefined, held)
    const starting = startingIn()
    const slots = reserved()
    const inUse = drivesOf(await running(), starting)
    return waitReason(deps.settings(), project, workflow, inUse, legs(slots), held)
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
          ? await nameBy(hook, item.title, item.project)
          : { branch: branchOf(item), description: item.title }
    names.set(id, name)
    return name
  }

  // The start command's exit settles the item: a failure leaves the worktree in error.
  // A start that is no longer the item's current one (pruned, or replaced) notes nothing: its
  // worktree may be gone, and a new one at the same path is not its own.
  const ended = (id: string, worktree: string) => {
    const start = starts.get(id)
    return (run: ActionRun): void => {
      if (starts.get(id) !== start) return
      starts.delete(id)
      if (run.exit === 0 && run.message === undefined) return
      deps.note(worktree, run.message ?? `gtd start exited ${run.exit}`)
    }
  }

  const startArgv = (item: InboxItem): readonly string[] => [
    "gtd",
    "start",
    item.workflow,
    ...Object.entries(item.params).flatMap(([k, v]) => ["--param", `${k}=${v}`]),
  ]

  // Claims the item in its worktree and runs `gtd start` there.
  const begin = async (
    id: string,
    item: InboxItem,
    branch: string,
    reuse: string | undefined,
    machine: string | undefined,
  ): Promise<void> => {
    const start = { project: item.project, ...(machine !== undefined ? { machine } : {}) }
    starts.set(id, { ...start, ...(reuse !== undefined ? { worktree: reuse } : {}) })
    let made: { path: string; failure?: string }
    try {
      made = await ownedWorktree(deps, item.project, branch, {
        ...(reuse === undefined ? { description: (await nameOf(item)).description } : {}),
        claim: id,
        ...(reuse !== undefined ? { reuse } : {}),
      })
    } catch (error) {
      // No claim, no error note: the worktree stays free, and the next pass tries again.
      starts.delete(id)
      hold(item, messageOf(error))
      logFailure(id, messageOf(error))
      return
    }
    const { path, failure } = made
    starts.set(id, { ...start, worktree: path })
    logged.delete(id)
    try {
      await deps.refresh(item.project)
      if (failure !== undefined) throw new Error(failure)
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
      ...(await deps.lifecycle.free(found)),
    ]
  }

  // The free worktree on the branch to start in, `null` for a new one.
  // `undefined` holds the item, with its reason in `waits`.
  const worktreeFor = async (
    item: InboxItem,
    branch: string,
  ): Promise<string | null | undefined> => {
    const problem = branchProblem(branch)
    if (problem !== undefined) {
      hold(item, problem)
      return undefined
    }
    const found = worktreeOn(await deps.worktrees.list(item.project), branch)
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
    return found?.path ?? null
  }

  // The main checkout and its branch, for an item with `main`; `undefined` holds the item.
  const mainFor = async (
    item: InboxItem,
  ): Promise<{ path: string; branch: string } | undefined> => {
    const found = (await deps.worktrees.list(item.project)).find((w) => w.main)
    const branch = userBranch(found?.branch)
    if (found === undefined || branch === undefined) {
      hold(item, `${item.project} has no main checkout on a branch`)
      return undefined
    }
    if (found.dirty !== false) {
      hold(item, "the main checkout is not clean")
      return undefined
    }
    if ((await deps.lifecycle.free(found)).length > 0) {
      hold(item, "a process is underway in the main checkout")
      return undefined
    }
    if (!claimable(item)) return undefined
    return { path: found.path, branch }
  }

  // A failure before the worktree exists is a notice: the next pass tries again.
  const dispatch = async (item: InboxItem): Promise<void> => {
    const id = idOf(item.feed, item.key)
    if (deps.worktrees.claim === undefined)
      return hold(item, "the worktrees adapter writes no claims")
    try {
      const machine = await awayMachine(item)
      if (item.main === true) {
        const main = await mainFor(item)
        if (main === undefined) return
        waits.delete(id)
        deps.feeds.taken(item.feed, item.key)
        return await begin(id, item, main.branch, main.path, machine)
      }
      const { branch } = await nameOf(item)
      const reuse = await worktreeFor(item, branch)
      if (reuse === undefined) return
      waits.delete(id)
      await begin(id, item, branch, reuse ?? undefined, machine)
    } catch (error) {
      hold(item, messageOf(error))
      logFailure(id, messageOf(error))
    }
  }

  // One dispatch at a time, so two items never take the same free worktree.
  let queue: Promise<void> = Promise.resolve()
  const heldReason = async (item: InboxItem): Promise<string | undefined> => {
    const listed = deps.projects().find((p) => p.id === item.project)
    const offline = deps.offlineSpace?.(item.project)
    return (
      deps.paused?.(item) ??
      (offline !== undefined ? `space ${offline} is offline` : undefined) ??
      (listed === undefined || listed.failure !== undefined
        ? `${item.project} lists no worktrees`
        : undefined) ??
      (await limited(item.project, item.workflow))
    )
  }
  const serial = <T>(work: () => Promise<T>): Promise<T> => {
    const run = queue.then(work)
    queue = run.then(
      () => {},
      () => {},
    )
    return run
  }
  const pass = (): Promise<void> =>
    serial(async () => {
      // Until every feed has polled, a feed may still hold work that ranks first.
      if (!deps.feeds.ready()) return
      await deps.before?.()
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

  return {
    items: () =>
      deps.feeds.items().map((item) => {
        const message = waits.get(idOf(item.feed, item.key))
        return message === undefined ? item : { ...item, message }
      }),
    claimed,
    pass,
    limited,
    place,
    serial,
    drives: () => {
      const max = deps.settings().limits?.maxDrives
      const inUse = total(drivesOf(deps.driving(), startingIn()))
      return { inUse, ...(max !== undefined ? { max } : {}) }
    },
    // Every driver that runs counts, idle, in error or at a human gate too, and so does a
    // deciding item, so `pause --wait` cannot return while one may still change the worktree.
    drivesIn: async ({ project, feed }) => {
      const claims = [...deciding].map(([id, item]) => [item.project, id] as const)
      const inUse = drivesOf(await running(true), [...startingIn(), ...claims])
      if (project === undefined || feed === undefined) return drivesIn(inUse, project)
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
      return drivesIn(inUse, project, ofFeed)
    },
    starting,
  }
}
