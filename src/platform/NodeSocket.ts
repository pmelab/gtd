import { createHash } from "node:crypto"
import { mkdirSync, realpathSync, unlinkSync } from "node:fs"
import { connect, createServer, type Server, type Socket } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"

/** One socket for each key, below a directory only this user opens. */
export const socketPath = (key: string): string => {
  const dir = join(tmpdir(), `gtd-drive-${process.getuid?.() ?? 0}`)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  return join(dir, `${createHash("sha256").update(key).digest("hex").slice(0, 24)}.sock`)
}

/** The control socket of a worktree's driver. */
export const driverSocket = (worktree: string): string => socketPath(realpathSync(worktree))

/** Sends one request to the socket's holder; `undefined` when there is none. */
export const ask = <Reply>(path: string, request: object): Promise<Reply | undefined> =>
  new Promise((resolve) => {
    const socket = connect(path)
    let data = ""
    socket.on("error", () => resolve(undefined))
    socket.on("data", (chunk) => (data += chunk))
    socket.on("end", () => {
      try {
        resolve(JSON.parse(data) as Reply)
      } catch {
        resolve(undefined)
      }
    })
    socket.write(`${JSON.stringify(request)}\n`)
  })

/** Holds the socket as a lock, served by `serve`; `undefined` when a live process holds it. */
export const claimSocket = async (
  path: string,
  serve: (socket: Socket) => void,
): Promise<Server | undefined> => {
  const listen = (): Promise<Server | undefined> =>
    new Promise((resolve) => {
      const server = createServer(serve)
      server.on("error", () => resolve(undefined))
      server.listen(path, () => resolve(server))
    })
  const server = await listen()
  if (server !== undefined) return server
  // A socket nobody answers is left by a process that died: take it over.
  if ((await ask(path, { action: "status" })) !== undefined) return undefined
  try {
    unlinkSync(path)
  } catch {
    // Already gone.
  }
  return listen()
}
