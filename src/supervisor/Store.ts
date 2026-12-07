import { readFileSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"

/**
 * `state.json` in the state directory. Everything in it can be rebuilt: a
 * deleted or unreadable store loses only what a person decided, such as
 * the notes and the pauses.
 */
export interface Store {
  /** Notes by worktree path, unchecked. */
  readonly notes: () => Readonly<Record<string, unknown>>
  readonly saveNotes: (notes: Readonly<Record<string, unknown>>) => void
  /** The notification keys sent, oldest first; `undefined` when no supervisor kept any yet. */
  readonly notified: () => readonly string[] | undefined
  readonly saveNotified: (keys: readonly string[]) => void
  /** The endpoints of the devices that subscribed, for the start line. */
  readonly pushed: () => readonly string[]
  readonly savePushed: (endpoints: readonly string[]) => void
  /** The scopes where dispatch is paused, unchecked. */
  readonly paused: () => readonly unknown[]
  readonly savePaused: (scopes: readonly unknown[]) => void
  /** The last worktree statuses by path, unchecked; `undefined` when no supervisor kept any yet. */
  readonly statuses: () => Readonly<Record<string, unknown>> | undefined
  readonly saveStatuses: (statuses: Readonly<Record<string, unknown>>) => void
  /** How often autotriage ran in each worktree since it was last idle, unchecked. */
  readonly triaged: () => Readonly<Record<string, unknown>>
  readonly saveTriaged: (counts: Readonly<Record<string, number>>) => void
}

type StoreData = Record<string, unknown>

export const openStore = (directory: string): Store => {
  const path = join(directory, "state.json")
  const read = (): StoreData => {
    try {
      const data: unknown = JSON.parse(readFileSync(path, "utf8"))
      return typeof data === "object" && data !== null && !Array.isArray(data)
        ? (data as StoreData)
        : {}
    } catch {
      return {}
    }
  }
  const write = (data: StoreData): void => {
    const temporary = `${path}.${process.pid}.tmp`
    writeFileSync(temporary, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 })
    renameSync(temporary, path)
  }
  return {
    notes: () => {
      const notes = read()["notes"]
      return typeof notes === "object" && notes !== null && !Array.isArray(notes)
        ? (notes as Record<string, unknown>)
        : {}
    },
    saveNotes: (notes) => write({ ...read(), notes }),
    pushed: () => {
      const endpoints = read()["pushed"]
      return Array.isArray(endpoints)
        ? endpoints.filter((e): e is string => typeof e === "string")
        : []
    },
    savePushed: (endpoints) => write({ ...read(), pushed: endpoints }),
    notified: () => {
      const keys = read()["notified"]
      return Array.isArray(keys)
        ? keys.filter((key): key is string => typeof key === "string")
        : undefined
    },
    saveNotified: (keys) => write({ ...read(), notified: keys }),
    paused: () => {
      const scopes = read()["paused"]
      return Array.isArray(scopes) ? scopes : []
    },
    savePaused: (paused) => write({ ...read(), paused }),
    statuses: () => {
      const statuses = read()["statuses"]
      return typeof statuses === "object" && statuses !== null && !Array.isArray(statuses)
        ? (statuses as Record<string, unknown>)
        : undefined
    },
    saveStatuses: (statuses) => write({ ...read(), statuses }),
    triaged: () => {
      const counts = read()["triaged"]
      return typeof counts === "object" && counts !== null && !Array.isArray(counts)
        ? (counts as Record<string, unknown>)
        : {}
    },
    saveTriaged: (triaged) => write({ ...read(), triaged }),
  }
}
