import type { WorkspaceSettings } from "../workspace/index.js"
import { boxMachine, machineOf, placement, spaceMeetsNeeds, spaceOf } from "./Machines.js"
import { driverKnownRuns, driverRuns, type DriverState, type WorktreeStatus } from "./Status.js"

/** The worktrees, or starting items' ids, that hold a drive, by project. */
export type DrivesInUse = ReadonlyMap<string, ReadonlySet<string>>

/**
 * A drive: the worktree's driver is known to run at an agent or check step, also when it
 * asks for a permission there. Idle, a signal wait, a rest on a person and an
 * error hold none. A leg on another machine holds one until its hand-back, seen or not,
 * unless its pane is known to have crashed: nothing drives there then.
 */
export const holdsDrive = (driver: DriverState, status: WorktreeStatus): boolean =>
  (status.leg !== undefined && status.errorKind !== "crashed") ||
  (driverKnownRuns(driver) &&
    status.humanRest !== true &&
    (status.status === "working" || status.status === "needsYou"))

/** The drives in use: the running ones, plus the items starting (a worktree, else the item's id). */
export const drivesOf = (
  running: ReadonlyMap<string, readonly string[]>,
  starting: readonly (readonly [project: string, worktree: string])[] = [],
): DrivesInUse => {
  const inUse = new Map([...running].map(([project, paths]) => [project, new Set(paths)]))
  for (const [project, worktree] of starting)
    inUse.set(project, (inUse.get(project) ?? new Set()).add(worktree))
  return inUse
}

export const total = (inUse: DrivesInUse): number =>
  [...inUse.values()].reduce((n, worktrees) => n + worktrees.size, 0)

/** The drives in use in a project; with `ofFeed`, only those among the feed's items. */
export const drivesIn = (
  inUse: DrivesInUse,
  project: string | undefined,
  ofFeed?: ReadonlySet<string>,
): number => {
  if (project === undefined) return total(inUse)
  const worktrees = [...(inUse.get(project) ?? [])]
  return ofFeed === undefined ? worktrees.length : worktrees.filter((w) => ofFeed.has(w)).length
}

/** The machine of each worktree's leg, by path: its drive runs there, not where its project's space is. */
export type LegMachines = ReadonlyMap<string, string>

const NO_LEGS: LegMachines = new Map()

/** The drives in use that `holds` names. */
const usedBy = (
  inUse: DrivesInUse,
  holds: (project: string, worktree: string) => boolean,
): number =>
  [...inUse].reduce((n, [p, worktrees]) => n + [...worktrees].filter((w) => holds(p, w)).length, 0)

const usedOn = (
  settings: WorkspaceSettings,
  inUse: DrivesInUse,
  legs: LegMachines,
  machine: string,
): number => usedBy(inUse, (p, w) => (legs.get(w) ?? machineOf(settings, p)) === machine)

/** The `maxDrives` of the project's machine, then of its space, each with the drives that count against it. */
const groupLimits = (
  settings: WorkspaceSettings,
  project: string,
  legs: LegMachines = NO_LEGS,
): readonly {
  readonly kind: "machine" | "space"
  readonly name: string
  readonly key: string
  readonly max: number
  readonly used: (inUse: DrivesInUse) => number
}[] => {
  const machine = machineOf(settings, project)
  const space = spaceOf(settings, project)
  const machineMax = settings.machines?.[machine]?.maxDrives
  const spaceMax = settings.spaces?.[space]?.maxDrives
  return [
    ...(machineMax === undefined
      ? []
      : [
          {
            kind: "machine" as const,
            name: machine,
            key: `machines.${machine}.maxDrives`,
            max: machineMax,
            used: (inUse: DrivesInUse) => usedOn(settings, inUse, legs, machine),
          },
        ]),
    ...(spaceMax === undefined
      ? []
      : [
          {
            kind: "space" as const,
            name: space,
            key: `spaces.${space}.maxDrives`,
            max: spaceMax,
            used: (inUse: DrivesInUse) => usedBy(inUse, (p) => spaceOf(settings, p) === space),
          },
        ]),
  ]
}

/** Whether `limits.maxDrives`, a machine's or space's `maxDrives` or a `wip` limit applies to the project where its space is. */
export const limitedAtAll = (settings: WorkspaceSettings, project: string): boolean =>
  settings.limits?.maxDrives !== undefined ||
  groupLimits(settings, project).length > 0 ||
  (settings.projects?.[project]?.wip ?? settings.limits?.wip) !== undefined

/** Why `limits.maxDrives`, the project's machine or space, or its `wip` holds a new drive now; none when it may start. */
export const limitReason = (
  settings: WorkspaceSettings,
  project: string,
  inUse: DrivesInUse,
  /** `false` leaves out the machine's limit: the drive may go to another machine. */
  onMachine = true,
  legs: LegMachines = NO_LEGS,
): string | undefined => {
  const { limits, projects } = settings
  const used = total(inUse)
  const max = limits?.maxDrives
  if (max !== undefined && used >= max) return `${used} of ${max} drives in use (limits.maxDrives)`
  for (const group of groupLimits(settings, project, legs)) {
    if (group.kind === "machine" && !onMachine) continue
    const inGroup = group.used(inUse)
    if (inGroup >= group.max)
      return `${group.name}: ${inGroup} of ${group.max} drives in use (${group.key})`
  }
  const own = projects?.[project]?.wip
  const wip = own ?? limits?.wip
  const inProject = inUse.get(project)?.size ?? 0
  if (wip === undefined || inProject < wip) return undefined
  const key = own !== undefined ? `projects.${project}.wip` : "limits.wip"
  return `${project}: ${inProject} of ${wip} drives in use (${key})`
}

/** The machine a leg goes to, or why its process waits. */
export type Placement = { readonly machine: string } | { readonly waits: string }

/**
 * Chooses the machine for the next leg of a process: of those with all its needs and a free
 * drive slot, the one of its last leg, then the box, then any other. A process whose services
 * are held stays on the box: a hold keeps a stack up only there.
 */
export const placeLeg = (
  settings: WorkspaceSettings,
  project: string,
  workflow: string | undefined,
  inUse: DrivesInUse,
  lastMachine?: string,
  legs: LegMachines = NO_LEGS,
  held = false,
): Placement => {
  const { needs, machines: fitting } = placement(settings, project, workflow)
  if (fitting.length === 0) return { waits: `waiting for a machine with ${needs.join(", ")}` }
  const box = boxMachine(settings).name
  const machines = held ? fitting.filter((name) => name === box) : fitting
  if (machines.length === 0)
    return {
      waits: `services held on ${box}: release them to use ${fitting.join(" or ")}`,
    }
  const limit = limitReason(settings, project, inUse, machines.join() === box, legs)
  if (limit !== undefined) return { waits: limit }
  const free = machines.filter((name) => {
    // A leg placed on the box drives where the project's space is.
    const target = name === box ? machineOf(settings, project) : name
    const max = settings.machines?.[target]?.maxDrives
    return max === undefined || usedOn(settings, inUse, legs, target) < max
  })
  if (free.length === 0)
    return { waits: `${machines.join(" and ")} ${machines.length === 1 ? "is" : "are"} full` }
  // The box is the first of the machines that fit.
  return { machine: free.find((name) => name === lastMachine) ?? free[0]! }
}

/** Why the next drive of a process waits; none when the supervisor may start it now. */
export const waitReason = (
  settings: WorkspaceSettings,
  project: string,
  workflow: string | undefined,
  inUse: DrivesInUse,
  legs: LegMachines = NO_LEGS,
  held = false,
): string | undefined => {
  // A drive that can start where the project's space is needs no leg.
  const home = machineOf(settings, project)
  const box = boxMachine(settings).name
  // Away from the box a process has no legs, so a hold there moves nothing.
  const placed = placeLeg(settings, project, workflow, inUse, home, legs, held && home === box)
  if ("waits" in placed) return placed.waits
  const { machine } = placed
  // Only a process whose worktree is on the box can go on a leg.
  return machine === home ||
    home === box ||
    (machine === box && spaceMeetsNeeds(settings, project, workflow))
    ? undefined
    : `placed on ${machine}: gtd cannot start a drive there yet`
}

/** As `waitReason`, for a start no limit holds: only the process's needs count. */
export const unfitReason = (
  settings: WorkspaceSettings,
  project: string,
  workflow: string | undefined,
): string | undefined => waitReason(settings, project, workflow, new Map())

/** A worktree's driver as a snapshot reads it: it holds a drive, it runs and waits, none runs, or the terminal cannot tell. */
export type Activity = "drive" | "waits" | "none" | "unknown"

export const activityOf = (driver: DriverState, status: WorktreeStatus): Activity =>
  driver.kind === "unknown"
    ? "unknown"
    : holdsDrive(driver, status)
      ? "drive"
      : driverKnownRuns(driver)
        ? "waits"
        : "none"

/** A worktree as a snapshot lists it. */
export interface ListedDriver {
  readonly project: string
  readonly path: string
  readonly activity: Activity
}

type Tracked = "drive" | "waits" | "idled"

/** A worktree's tracked state after a snapshot, and whether it went idle. "waits" is a driver first seen waiting; "idled" one already reported. */
const transition: Record<
  Exclude<Activity, "unknown">,
  (was: Tracked | undefined) => readonly [Tracked | undefined, boolean]
> = {
  drive: () => ["drive", false],
  waits: (was) => (was === "drive" ? ["idled", true] : [was ?? "waits", false]),
  none: (was) => [undefined, was === "drive" || was === "waits"],
}

/**
 * Follows the worktrees across snapshots: each call answers those that held a
 * drive and hold none now, and those whose driver, first seen waiting (as after
 * a restart), stopped. An unknown driver keeps its state; a worktree no longer
 * listed is forgotten, not reported.
 */
export const idleWorktrees = (): ((
  listed: readonly ListedDriver[],
) => readonly { project: string; path: string }[]) => {
  const tracked = new Map<string, Tracked>()
  return (listed) => {
    const idle: { project: string; path: string }[] = []
    for (const { project, path, activity } of listed) {
      if (activity === "unknown") continue
      const [state, idled] = transition[activity](tracked.get(path))
      if (state === undefined) tracked.delete(path)
      else tracked.set(path, state)
      if (idled) idle.push({ project, path })
    }
    const paths = new Set(listed.map((w) => w.path))
    for (const path of tracked.keys()) if (!paths.has(path)) tracked.delete(path)
    return idle
  }
}

/** The worktrees whose driver runs, at a human gate too. */
export const driversRunning = (
  drivers: Iterable<readonly [path: string, driver: DriverState]>,
): ReadonlySet<string> =>
  new Set([...drivers].flatMap(([path, driver]) => (driverRuns(driver) ? [path] : [])))
