import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createServer, type Socket } from "node:net"
import { join } from "node:path"
import type { StatusRecord } from "../workspace/index.js"

// Drivers retry at most every 2 s: this is how long a restarted supervisor waits for them.
const GRACE_MS = 3_000
const MAX_LINE_BYTES = 64 * 1024
// The socket can close before the terminal records the driver's exit: read the pane again then.
const REREAD_MS = [1_000, 5_000]

/** What a connected driver last reported; a driver without `phase` is taken at its record. */
export interface LinkReport {
  readonly record?: StatusRecord
  readonly phase?: "working" | "gate"
  /** The HEAD the driver works or waits at. */
  readonly commit?: string
}

/**
 * The drivers connected to the supervisor. A driver that connects keeps its
 * connection open while it runs, so its state needs no read of the terminal.
 */
export interface Links {
  /** The socket a driver connects to. */
  readonly path: string
  /** The last report of the worktree's connected driver; `undefined` when none is connected. */
  readonly status: (worktree: string) => LinkReport | undefined
  /** Resolves once every driver connected to the last supervisor is back, or after a grace period. */
  readonly ready: () => Promise<void>
  /** Ignores the leg's connections from now on, also after a restart: it may still run, but holds the process no more. */
  readonly release: (worktree: string, leg: string) => void
  readonly close: () => Promise<void>
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null

/**
 * What a leg's driver reports for. The engine is the one its process is pinned to, and every
 * release sends this value back unchanged: a field of its own would be missing from older pins.
 */
export const legWorktree = (worktree: string, leg: string): string => `${worktree}#${leg}`

const LEG_WORKTREE = /^(.*)#(leg-[0-9a-f]+)$/s

const reportOf = ({ record, phase, commit }: Record<string, unknown>): LinkReport => ({
  ...(isRecord(record) && typeof record["state"] === "string"
    ? { record: record as unknown as StatusRecord }
    : {}),
  ...(phase === "working" || phase === "gate" ? { phase } : {}),
  ...(typeof commit === "string" ? { commit } : {}),
})

const parse = (
  line: string,
): { worktree: string; leg?: string; report: LinkReport } | undefined => {
  let value: unknown
  try {
    value = JSON.parse(line)
  } catch {
    return undefined
  }
  if (!isRecord(value) || typeof value["worktree"] !== "string") return undefined
  const [, worktree = value["worktree"], leg] = LEG_WORKTREE.exec(value["worktree"]) ?? []
  return {
    worktree,
    ...(leg !== undefined ? { leg } : {}),
    report: reportOf(value),
  }
}

export const serveLinks = async (
  directory: string,
  changed: (worktree: string) => void,
  after: (ms: number, run: () => void) => () => void,
): Promise<Links> => {
  const path = join(directory, "drivers.sock")
  // The worktrees whose driver was connected: after a restart, these are expected back.
  const file = join(directory, "links.json")
  const releasedFile = join(directory, "released-legs.json")
  const readSet = (from: string): Set<string> => {
    try {
      return new Set(JSON.parse(readFileSync(from, "utf8")) as string[])
    } catch {
      return new Set()
    }
  }
  const expected = readSet(file)
  const released = readSet(releasedFile)
  const write = (): void =>
    writeFileSync(file, `${JSON.stringify([...expected])}\n`, { mode: 0o600 })
  const connected = new Map<
    string,
    { socket: Socket; opened: number; leg?: string; report: LinkReport }
  >()
  let connections = 0
  const sockets = new Set<Socket>()
  const rereads = new Set<() => void>()
  let closing = false
  let waiting: (() => void) | undefined
  const allBack = (): boolean => [...expected].every((w) => connected.has(w))

  const take = (
    socket: Socket,
    opened: number,
    worktree: string,
    leg: string | undefined,
    report: LinkReport,
  ): void => {
    // A newer connection is the worktree's current driver: what an older one still sends is late.
    if ((connected.get(worktree)?.opened ?? 0) > opened) return
    connected.set(worktree, { socket, opened, ...(leg !== undefined ? { leg } : {}), report })
    if (!expected.has(worktree)) {
      expected.add(worktree)
      write()
    }
    if (allBack()) waiting?.()
    changed(worktree)
  }

  const serve = (socket: Socket): void => {
    const opened = ++connections
    let worktree: string | undefined
    let buffer = ""
    sockets.add(socket)
    socket.setEncoding("utf8")
    socket.on("error", () => undefined)
    socket.on("data", (chunk: string) => {
      if (closing) return
      buffer += chunk
      let end: number
      while ((end = buffer.indexOf("\n")) !== -1) {
        const message = parse(buffer.slice(0, end))
        buffer = buffer.slice(end + 1)
        if (message === undefined || (worktree !== undefined && message.worktree !== worktree))
          continue
        if (message.leg !== undefined && released.has(message.leg)) continue
        worktree = message.worktree
        take(socket, opened, worktree, message.leg, message.report)
      }
      if (buffer.length > MAX_LINE_BYTES) socket.destroy()
    })
    socket.on("close", () => {
      sockets.delete(socket)
      if (closing || worktree === undefined || connected.get(worktree)?.socket !== socket) return
      const gone = worktree
      connected.delete(worktree)
      expected.delete(worktree)
      write()
      changed(worktree)
      for (const ms of REREAD_MS) {
        const cancel = after(ms, () => {
          rereads.delete(cancel)
          if (!connected.has(gone)) changed(gone)
        })
        rereads.add(cancel)
      }
    })
  }

  mkdirSync(directory, { recursive: true, mode: 0o700 })
  // The lock makes this the only supervisor: a socket left here is stale.
  rmSync(path, { force: true })
  const server = createServer(serve)
  await new Promise<void>((listening, failed) => {
    server.once("error", failed)
    server.listen(path, () => {
      server.off("error", failed)
      listening()
    })
  })
  chmodSync(path, 0o600)

  return {
    path,
    status: (worktree) => connected.get(worktree)?.report,
    ready: async () => {
      if (!allBack()) {
        await new Promise<void>((resolve) => {
          const cancel = after(GRACE_MS, resolve)
          waiting = () => {
            cancel()
            resolve()
          }
        })
        waiting = undefined
      }
      // A driver that did not come back has ended: the terminal tells how.
      for (const w of expected) if (!connected.has(w)) expected.delete(w)
      write()
    },
    release: (worktree, leg) => {
      released.add(leg)
      writeFileSync(releasedFile, `${JSON.stringify([...released])}\n`, { mode: 0o600 })
      const link = connected.get(worktree)
      if (link?.leg !== undefined && link.leg !== leg) return
      // A leg started by a supervisor that did not name legs yet: only its connection tells it.
      link?.socket.removeAllListeners("data").resume()
      connected.delete(worktree)
      expected.delete(worktree)
      write()
    },
    close: () =>
      new Promise((closed) => {
        closing = true
        rmSync(path, { force: true })
        for (const cancel of rereads) cancel()
        for (const socket of sockets) socket.destroy()
        server.close(() => closed())
      }),
  }
}
