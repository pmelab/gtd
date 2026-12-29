import { connect, type Socket } from "node:net"

/** What a driver tells its supervisor: its whole state, on each change and on each reconnect. */
export interface LinkState {
  readonly record?: { readonly state: string; readonly title?: string; readonly msg?: string }
  readonly phase?: "working" | "gate"
  readonly commit?: string
}

export interface SupervisorLink {
  readonly send: (state: LinkState) => void
  readonly close: () => void
}

const FIRST_RETRY_MS = 100
const MAX_RETRY_MS = 2_000

/**
 * Keeps a connection to the supervisor at `path` open while the driver runs.
 * The open connection is the driver's liveness; a supervisor that restarts
 * gets the whole state again once the driver reconnects. `leg` is the leg the
 * driver runs as, if any.
 */
export const supervisorLink = (path: string, worktree: string, leg?: string): SupervisorLink => {
  let state: LinkState = {}
  let socket: Socket | undefined
  let closed = false
  let retry = FIRST_RETRY_MS
  let timer: NodeJS.Timeout | undefined
  const line = (): string => `${JSON.stringify({ worktree, leg, ...state })}\n`
  const open = (): void => {
    if (closed) return
    const s = connect(path)
    s.on("connect", () => {
      if (closed) {
        s.end()
        return
      }
      retry = FIRST_RETRY_MS
      socket = s
      s.write(line())
    })
    s.on("error", () => undefined)
    s.on("close", () => {
      if (socket === s) socket = undefined
      if (closed) return
      timer = setTimeout(open, retry)
      timer.unref()
      retry = Math.min(retry * 2, MAX_RETRY_MS)
    })
    // The connection alone must not keep a driver running.
    s.unref()
  }
  open()
  return {
    send: (next) => {
      state = next
      socket?.write(line())
    },
    close: () => {
      closed = true
      clearTimeout(timer)
      socket?.end()
    },
  }
}
