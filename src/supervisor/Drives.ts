import type { WorkspaceSettings } from "../workspace/index.js"
import { hostOf, machineOf } from "./Machines.js"
import { driverKnownRuns, driverRuns, type DriverState, type WorktreeStatus } from "./Status.js"

/** The worktrees, or starting items' ids, that hold a drive, by project. */
export type DrivesInUse = ReadonlyMap<string, ReadonlySet<string>>

/**
 * A drive: the worktree's driver is known to run at an agent or check step, also when it
 * asks for a permission there. Idle, a signal wait, a rest on a person and an
 * error hold none.
 */
export const holdsDrive = (driver: DriverState, status: WorktreeStatus): boolean =>
  driverKnownRuns(driver) &&
  status.humanRest !== true &&
  (status.status === "working" || status.status === "needsYou")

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

/** The `maxDrives` of the project's machine, then of its host, each with whose projects count against it. */
const groupLimits = (
  settings: WorkspaceSettings,
  project: string,
): readonly {
  readonly name: string
  readonly key: string
  readonly max: number
  readonly holds: (project: string) => boolean
}[] => {
  const machine = machineOf(settings, project)
  const host = hostOf(settings, project)
  const machineMax = settings.machines?.[machine]?.maxDrives
  const hostMax = settings.hosts?.[host]?.maxDrives
  return [
    ...(machineMax === undefined
      ? []
      : [
          {
            name: machine,
            key: `machines.${machine}.maxDrives`,
            max: machineMax,
            holds: (p: string) => machineOf(settings, p) === machine,
          },
        ]),
    ...(hostMax === undefined
      ? []
      : [
          {
            name: host,
            key: `hosts.${host}.maxDrives`,
            max: hostMax,
            holds: (p: string) => hostOf(settings, p) === host,
          },
        ]),
  ]
}

/** Whether `limits.maxDrives`, a machine's or host's `maxDrives` or a `wip` limit applies to the project at all. */
export const limitedAtAll = (settings: WorkspaceSettings, project: string): boolean =>
  settings.limits?.maxDrives !== undefined ||
  groupLimits(settings, project).length > 0 ||
  (settings.projects?.[project]?.wip ?? settings.limits?.wip) !== undefined

/** Why `limits.maxDrives`, the project's machine or host, or its `wip` holds a new drive now; none when it may start. */
export const limitReason = (
  settings: WorkspaceSettings,
  project: string,
  inUse: DrivesInUse,
): string | undefined => {
  const { limits, projects } = settings
  const used = total(inUse)
  const max = limits?.maxDrives
  if (max !== undefined && used >= max) return `${used} of ${max} drives in use (limits.maxDrives)`
  for (const group of groupLimits(settings, project)) {
    const inGroup = [...inUse]
      .filter(([p]) => group.holds(p))
      .reduce((n, [, worktrees]) => n + worktrees.size, 0)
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

/** A worktree as a snapshot lists it: whether its driver runs, at a human gate too. */
export interface ListedDriver {
  readonly project: string
  readonly path: string
  readonly runs: boolean
}

/**
 * Follows the drivers across snapshots: each call answers the worktrees whose
 * driver ran at an earlier call and runs no more. A worktree no longer listed
 * is forgotten, not reported.
 */
export const stoppedDrivers = (): ((
  listed: readonly ListedDriver[],
) => readonly { project: string; path: string }[]) => {
  const running = new Set<string>()
  return (listed) => {
    const stopped: { project: string; path: string }[] = []
    for (const { project, path, runs } of listed) {
      if (runs) running.add(path)
      else if (running.delete(path)) stopped.push({ project, path })
    }
    const paths = new Set(listed.map((w) => w.path))
    for (const path of running) if (!paths.has(path)) running.delete(path)
    return stopped
  }
}

/** The worktrees whose driver runs, at a human gate too: services follow the driver, not the drive. */
export const driversRunning = (
  drivers: Iterable<readonly [path: string, driver: DriverState]>,
): ReadonlySet<string> =>
  new Set([...drivers].flatMap(([path, driver]) => (driverRuns(driver) ? [path] : [])))
