import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createServer, type Socket } from "node:net"
import { join } from "node:path"
import type { PaneStatus, StatusRecord } from "../workspace/index.js"

// Drivers retry at most every 2 s: this is how long a restarted supervisor waits for them.
const GRACE_MS = 3_000
const MAX_LINE_BYTES = 64 * 1024
// The socket can close before the terminal records the driver's exit: read the pane again then.
const REREAD_MS = [1_000, 5_000]

/**
 * The drivers connected to the supervisor. A driver that connects keeps its
 * connection open while it runs, so its state needs no read of the terminal.
 */
export interface Links {
  /** The socket a driver connects to. */
  readonly path: string
  /** The connected driver of the worktree, as a running pane; `undefined` when none is connected. */
  readonly status: (worktree: string) => PaneStatus | undefined
  /** Resolves once every driver connected to the last supervisor is back, or after a grace period. */
  readonly ready: () => Promise<void>
  readonly close: () => Promise<void>
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null

const parse = (line: string): { worktree: string; record?: StatusRecord } | undefined => {
  let value: unknown
  try {
    value = JSON.parse(line)
  } catch {
    return undefined
  }
  if (!isRecord(value) || typeof value["worktree"] !== "string") return undefined
  const record = value["record"]
  return isRecord(record) && typeof record["state"] === "string"
    ? { worktree: value["worktree"], record: record as unknown as StatusRecord }
    : { worktree: value["worktree"] }
}

export const serveLinks = async (
  directory: string,
  changed: (worktree: string) => void,
  after: (ms: number, run: () => void) => () => void,
): Promise<Links> => {
  const path = join(directory, "drivers.sock")
  // The worktrees whose driver was connected: after a restart, these are expected back.
  const file = join(directory, "links.json")
  const readExpected = (): Set<string> => {
    try {
      return new Set(JSON.parse(readFileSync(file, "utf8")) as string[])
    } catch {
      return new Set()
    }
  }
  const expected = readExpected()
  const write = (): void =>
    writeFileSync(file, `${JSON.stringify([...expected])}\n`, { mode: 0o600 })
  const connected = new Map<string, { socket: Socket; record?: StatusRecord }>()
  const sockets = new Set<Socket>()
  const rereads = new Set<() => void>()
  let closing = false
  let waiting: (() => void) | undefined
  const allBack = (): boolean => [...expected].every((w) => connected.has(w))

  const take = (socket: Socket, worktree: string, record: StatusRecord | undefined): void => {
    connected.set(worktree, { socket, ...(record !== undefined ? { record } : {}) })
    if (!expected.has(worktree)) {
      expected.add(worktree)
      write()
    }
    if (allBack()) waiting?.()
    changed(worktree)
  }

  const serve = (socket: Socket): void => {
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
        worktree = message.worktree
        take(socket, worktree, message.record)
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
    status: (worktree) => {
      const link = connected.get(worktree)
      return link === undefined
        ? undefined
        : { record: link.record, alive: true, busy: false, exit: null }
    },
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
