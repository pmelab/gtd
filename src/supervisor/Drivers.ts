import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { PaneSpace, TerminalAdapter } from "../workspace/index.js"
import { SUPERVISOR_ENV, SUPERVISOR_WORKTREE_ENV } from "../wire/index.js"
import type { Links } from "./Links.js"
import { driverKnownRuns, type DriverState } from "./Status.js"

/**
 * The pane handles of each worktree's driver runs, by worktree path, in the
 * state directory: a pane outlives the supervisor, so the next one must find
 * it. A new run closes the earlier runs' finished panes.
 */
export interface DriverPanes {
  /** The newest run's handle. */
  readonly get: (worktree: string) => string | undefined
  /** Every run's handle, oldest first. */
  readonly all: (worktree: string) => readonly string[]
  readonly set: (worktree: string, handle: string) => void
  readonly delete: (worktree: string) => void
  /** Lets go of these handles of the worktree. */
  readonly drop: (worktree: string, handles: ReadonlySet<string>) => void
  /** Keeps only the worktrees `keep` names. */
  readonly prune: (keep: (worktree: string) => boolean) => void
  /** The worktree a handle belongs to. */
  readonly owner: (handle: string) => string | undefined
}

export const driverPanes = (stateDirectory: string): DriverPanes => {
  const file = join(stateDirectory, "drivers.json")
  const read = (): Record<string, readonly string[]> => {
    try {
      const raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, string | string[]>
      return Object.fromEntries(
        Object.entries(raw).map(([path, handles]) => [path, [handles].flat()]),
      )
    } catch {
      return {}
    }
  }
  const write = (handles: Record<string, readonly string[]>): void => {
    mkdirSync(stateDirectory, { recursive: true, mode: 0o700 })
    writeFileSync(file, `${JSON.stringify(handles, null, 2)}\n`, {
      mode: 0o600,
    })
  }
  return {
    get: (worktree) => read()[worktree]?.at(-1),
    all: (worktree) => read()[worktree] ?? [],
    set: (worktree, handle) => {
      const handles = read()
      write({ ...handles, [worktree]: [...(handles[worktree] ?? []), handle] })
    },
    delete: (worktree) => {
      const { [worktree]: _gone, ...rest } = read()
      write(rest)
    },
    drop: (worktree, gone) => {
      const { [worktree]: handles, ...rest } = read()
      const kept = (handles ?? []).filter((h) => !gone.has(h))
      if (kept.length === (handles ?? []).length) return
      write(kept.length > 0 ? { ...rest, [worktree]: kept } : rest)
    },
    prune: (keep) => {
      const handles = read()
      if (Object.keys(handles).every(keep)) return
      write(Object.fromEntries(Object.entries(handles).filter(([path]) => keep(path))))
    },
    owner: (handle) => Object.entries(read()).find(([, handles]) => handles.includes(handle))?.[0],
  }
}

/** A driver on another machine than its worktree's. */
export interface LegStart {
  readonly argv: readonly string[]
  readonly env: Readonly<Record<string, string>>
  readonly space: PaneSpace
  /** A directory the machine has. */
  readonly cwd: string
  /** The pane did not open: takes the process back. */
  readonly failed: (error: unknown) => void
}

/**
 * Where a driver starts: `here` in the worktree, or on a leg. `none`: the process needs no driver
 * now; `queued`: its start waits in the queue.
 */
export type Launch = (
  project: string,
  worktree: string,
  args: readonly string[],
  env: Readonly<Record<string, string>>,
  /** The terminal reports that the worktree's last driver pane has ended. */
  ended: boolean,
) => Promise<"here" | "none" | "queued" | LegStart>

export interface Drivers {
  readonly state: (worktree: string) => Promise<DriverState>
  /**
   * Opens a pane running `gtd drive <args>`, unless the worktree's driver runs
   * or is starting; false when the start waits in the queue.
   */
  readonly start: (
    project: string,
    worktree: string,
    args: readonly string[],
    env?: Readonly<Record<string, string>>,
  ) => Promise<boolean>
  /** The handle of the driver pane `state` last followed, else the newest, while gtd keeps one. */
  readonly pane: (worktree: string) => string | undefined
  /** The handles of every driver pane gtd opened in the worktree. */
  readonly panes: (worktree: string) => readonly string[]
  /** Lets go of the worktree's driver pane, once the worktree is gone. */
  readonly forget: (worktree: string) => void
  /**
   * Lets go of a driver that may still run but holds the process no more: until the next start,
   * its panes and its connection are not the worktree's.
   */
  readonly release: (worktree: string) => void
  /** Lets go of the panes of every worktree `keep` does not name. */
  readonly prune?: (keep: (worktree: string) => boolean) => void
  /** The worktree whose driver pane has this handle. */
  readonly owner?: (handle: string) => string | undefined
  /** The terminal's hints, each a pane handle whose status may have changed. */
  readonly watch?: () => AsyncIterable<string>
  /** Resolves once the drivers connected to the last supervisor are back, or will not be. */
  readonly ready?: () => Promise<void>
}

export const drivers = (
  terminal: TerminalAdapter,
  panes: DriverPanes,
  links?: Pick<Links, "path" | "status" | "ready">,
  launch: Launch = async () => "here",
): Drivers => {
  const read = async (handle: string): Promise<DriverState> => {
    try {
      const pane = await terminal.status(handle)
      return pane === undefined ? { kind: "none" } : { kind: "pane", pane }
    } catch {
      return { kind: "unknown" }
    }
  }
  /** Closes the ended panes; `gone` holds those closed or gone. */
  const settle = async (handles: readonly string[]) => {
    const gone = new Set<string>()
    const untold = new Set<string>()
    for (const handle of handles) {
      const pane = await terminal.status(handle).catch(() => "unknown" as const)
      if (pane === "unknown") untold.add(handle)
      else if (
        pane === undefined ||
        (!pane.alive &&
          (await terminal.close(handle).then(
            () => true,
            () => false,
          )))
      )
        gone.add(handle)
    }
    return { gone, untold }
  }
  // The handle `state` last followed: the jump opens that pane. `pane` ignores one gtd no longer keeps.
  const followed = new Map<string, string>()
  const fromPanes = async (worktree: string): Promise<DriverState> => {
    let chosen: { handle: string; driver: DriverState } | undefined
    const [newest, ...older] = [...panes.all(worktree)].reverse()
    // A driver started while the newest could not be told of holds the drive lock if the newest is gone.
    for (const handle of [newest, ...older]) {
      if (handle === undefined) break
      const driver = await read(handle)
      if (driverKnownRuns(driver)) {
        chosen = { handle, driver }
        // Once the newest driver runs, the older ended panes are read no more.
        if (handle === newest && older.length > 0) panes.drop(worktree, (await settle(older)).gone)
        break
      }
      // Past a gone pane the next one is the driver: its crash must show.
      if (chosen === undefined || chosen.driver.kind === "none") chosen = { handle, driver }
    }
    if (chosen === undefined) return { kind: "none" }
    followed.set(worktree, chosen.handle)
    return chosen.driver
  }
  const released = new Set<string>()
  const state = async (worktree: string): Promise<DriverState> => {
    // A connected driver runs: the terminal is not asked.
    const linked = released.has(worktree) ? undefined : links?.status(worktree)
    if (linked === undefined) return fromPanes(worktree)
    const newest = panes.get(worktree)
    if (newest !== undefined) followed.set(worktree, newest)
    return { kind: "pane", pane: linked }
  }
  // Two presses that both found no driver share one start.
  const starting = new Map<string, Promise<boolean>>()
  const open = async (
    project: string,
    worktree: string,
    args: readonly string[],
    env: Readonly<Record<string, string>>,
  ): Promise<boolean> => {
    // A second driver the terminal could not tell of exits on the worktree's drive lock.
    const driver = await state(worktree)
    if (driverKnownRuns(driver)) return true
    const at = await launch(project, worktree, args, env, driver.kind === "pane")
    if (at === "none") {
      // No new run closes the ended pane, and its crash would hide the rest.
      panes.drop(worktree, (await settle(panes.all(worktree))).gone)
      return true
    }
    if (at === "queued") return false
    const all = panes.all(worktree)
    const { gone, untold } = await settle(all)
    const kept = all.filter((h) => !gone.has(h) && !untold.has(h))
    const linking =
      links === undefined
        ? {}
        : { [SUPERVISOR_ENV]: links.path, [SUPERVISOR_WORKTREE_ENV]: worktree }
    let handle: string
    if (at === "here") {
      handle = await terminal.run(project, worktree, ["gtd", "drive", ...args], {
        ...env,
        ...linking,
      })
    } else {
      try {
        const { argv, space, cwd } = at
        handle = await terminal.run(project, worktree, argv, at.env, { space, cwd })
      } catch (error) {
        at.failed(error)
        return false
      }
    }
    released.delete(worktree)
    panes.delete(worktree)
    // A driver the terminal could not tell of stays the newest: the new one exits on its lock while it runs.
    for (const k of [...kept, handle, ...all.filter((h) => untold.has(h))]) panes.set(worktree, k)
    return true
  }
  return {
    state,
    start: (project, worktree, args, env = {}) => {
      const pending = starting.get(worktree)
      if (pending !== undefined) return pending
      const started = open(project, worktree, args, env).finally(() => starting.delete(worktree))
      starting.set(worktree, started)
      return started
    },
    pane: (worktree) => {
      const handle = followed.get(worktree)
      return handle !== undefined && panes.all(worktree).includes(handle)
        ? handle
        : panes.get(worktree)
    },
    panes: panes.all,
    forget: panes.delete,
    release: (worktree) => {
      released.add(worktree)
      panes.delete(worktree)
    },
    prune: panes.prune,
    owner: panes.owner,
    ...(terminal.watch !== undefined ? { watch: terminal.watch.bind(terminal) } : {}),
    ...(links !== undefined ? { ready: links.ready } : {}),
  }
}
