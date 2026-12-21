import type { WorkspaceSettings } from "../workspace/index.js"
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

const hostOf = (settings: WorkspaceSettings, project: string): string | undefined =>
  settings.projects?.[project]?.host

const hostLimit = (
  settings: WorkspaceSettings,
  project: string,
): { readonly host: string; readonly max: number } | undefined => {
  const host = hostOf(settings, project)
  if (host === undefined) return undefined
  const max = settings.hosts?.[host]?.maxDrives
  return max === undefined ? undefined : { host, max }
}

/** Whether `limits.maxDrives`, the project's host's `maxDrives` or a `wip` limit applies to the project at all. */
export const limitedAtAll = (settings: WorkspaceSettings, project: string): boolean =>
  settings.limits?.maxDrives !== undefined ||
  hostLimit(settings, project) !== undefined ||
  (settings.projects?.[project]?.wip ?? settings.limits?.wip) !== undefined

/** Why `limits.maxDrives`, the project's host or its `wip` holds a new drive now; none when it may start. */
export const limitReason = (
  settings: WorkspaceSettings,
  project: string,
  inUse: DrivesInUse,
): string | undefined => {
  const { limits, projects } = settings
  const used = total(inUse)
  const max = limits?.maxDrives
  if (max !== undefined && used >= max) return `${used} of ${max} drives in use (limits.maxDrives)`
  const onHostLimit = hostLimit(settings, project)
  if (onHostLimit !== undefined) {
    const { host, max: hostMax } = onHostLimit
    const onHost = [...inUse]
      .filter(([p]) => hostOf(settings, p) === host)
      .reduce((n, [, worktrees]) => n + worktrees.size, 0)
    if (onHost >= hostMax)
      return `${host}: ${onHost} of ${hostMax} drives in use (hosts.${host}.maxDrives)`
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
