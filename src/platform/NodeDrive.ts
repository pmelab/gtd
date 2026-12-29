import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { appendFileSync, mkdirSync, readFileSync, realpathSync, unlinkSync } from "node:fs"
import { connect, createServer, type Server, type Socket } from "node:net"
import { tmpdir } from "node:os"
import { dirname, join, resolve as resolvePath } from "node:path"
import {
  drive,
  type DriveEngine,
  type DriveEvent,
  type DriveLeg,
  type DrivePorts,
  type Key,
} from "../drive/index.js"
import type { AgentAdapter } from "../flows/index.js"
import { DRIVE_PROTOCOL, SUPERVISOR_ENV, SUPERVISOR_WORKTREE_ENV } from "../wire/index.js"
import { supervisorLink, type LinkState, type SupervisorLink } from "./NodeSupervisorLink.js"

/** What `gtd drive` asks of the live loop: the loop itself, or a one-shot command to a running driver. */
export interface LiveDriveRequest {
  readonly action: "run" | "proceed" | "retry" | "quit" | "status"
  readonly commit?: string
  readonly proceed?: string
  readonly retry?: string
  readonly wait: boolean
  readonly working: boolean
  readonly json: boolean
  readonly agent: AgentAdapter
  readonly prepare?: () => string | undefined
  /** Set in a leg: opens the driver's link to the box. */
  readonly leg?: () => DriveLeg
  readonly cwd: string
  readonly env: Readonly<Record<string, string | undefined>>
}

/** The exit status, what a one-shot command prints, and a refusal's reason. */
export interface LiveDriveOutcome {
  readonly code: number
  readonly stdout: string
  readonly stderr?: string
}

interface Reply {
  readonly ok: boolean
  readonly message?: string
  readonly phase?: "working" | "gate"
  readonly commit?: string
}

/** One socket for each worktree, below a directory only this user opens. */
const controlPath = (cwd: string): string => {
  const root = realpathSync(cwd)
  const dir = join(tmpdir(), `gtd-drive-${process.getuid?.() ?? 0}`)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  return join(dir, `${createHash("sha256").update(root).digest("hex").slice(0, 24)}.sock`)
}

/** Sends one request to the driver of the worktree; `undefined` when none runs. */
const ask = (path: string, request: object): Promise<Reply | undefined> =>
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

const oneShot = async (request: LiveDriveRequest): Promise<LiveDriveOutcome> => {
  const reply = await ask(controlPath(request.cwd), {
    action: request.action,
    commit: request.commit,
  })
  if (reply === undefined) return { code: 2, stdout: "" }
  if (request.action === "status") {
    const document = `${JSON.stringify({ phase: reply.phase, commit: reply.commit })}\n`
    const stdout = request.json ? document : ""
    return { code: request.working && reply.phase !== "working" ? 1 : 0, stdout }
  }
  return reply.ok
    ? { code: 0, stdout: "" }
    : { code: 1, stdout: "", stderr: reply.message ?? "refused" }
}

const KEYS: Readonly<Record<string, Key>> = {
  p: "p",
  e: "e",
  s: "s",
  r: "r",
  q: "q",
  "\u0003": "ctrl-c",
}

/** The stdin `gtd drive` reads keys from. */
export interface KeyInput {
  readonly isTTY?: boolean
  readonly setRawMode: (raw: boolean) => unknown
  readonly resume: () => unknown
  readonly pause: () => unknown
  readonly on: (event: "data", listener: (chunk: Buffer) => void) => unknown
  readonly off: (event: "data", listener: (chunk: Buffer) => void) => unknown
}

/** Raw keys from a terminal. `off` never throws: a closed terminal fails `setRawMode` with EIO. */
export const rawKeys = (
  stdin: KeyInput,
  onData: (chunk: Buffer) => void,
): { readonly on: () => void; readonly off: () => void } => ({
  on: () => {
    if (stdin.isTTY) {
      stdin.setRawMode(true)
      stdin.resume()
      stdin.on("data", onData)
    }
  },
  off: () => {
    if (!stdin.isTTY) return
    stdin.off("data", onData)
    stdin.pause()
    try {
      stdin.setRawMode(false)
    } catch {
      // The terminal is gone: there is no mode to restore.
    }
  },
})

/** The OSC 7501 root record the terminal adapter reads. */
const osc = (state: string, title: string, message?: string): string => {
  const b64 = (text: string): string => Buffer.from(text).toString("base64")
  const msg = message === undefined ? "" : `:msg=${b64(message)}`
  return `\u001b]7501;state=${state}:title=${b64(title)}${msg}\u001b\\`
}

/** Runs a script step; a relative log path lies in `cwd`, an absolute one stays where it is. */
export const runScript = (
  cwd: string,
  env: Readonly<Record<string, string | undefined>> | undefined,
  script: string,
  log: string,
): Promise<number> =>
  new Promise((resolve) => {
    const file = resolvePath(cwd, log)
    mkdirSync(dirname(file), { recursive: true })
    const child = spawn("sh", ["-c", script], {
      cwd,
      env: { ...process.env, ...env, GTD_DRIVER: DRIVE_PROTOCOL },
      stdio: ["ignore", "pipe", "pipe"],
    })
    const note = (chunk: Buffer): void => appendFileSync(file, chunk)
    child.stdout.on("data", note)
    child.stderr.on("data", note)
    child.on("error", () => resolve(127))
    child.on("close", (status) => resolve(status ?? 1))
  })

const livePorts = (
  request: LiveDriveRequest,
  engine: DriveEngine,
  judge: (document: string) => Promise<string>,
): DrivePorts => {
  const path = controlPath(request.cwd)
  const queue: DriveEvent[] = []
  let waiting: ((event: DriveEvent) => void) | undefined
  let watcher: (() => void) | undefined
  let phase: "working" | "gate" = "working"
  let commit = ""
  let server: Server | undefined
  let link: SupervisorLink | undefined
  let record: LinkState["record"]
  const report = (): void =>
    link?.send({ ...(record !== undefined ? { record } : {}), phase, commit })

  const push = (event: DriveEvent): void => {
    if (waiting !== undefined) {
      const resolve = waiting
      waiting = undefined
      resolve(event)
    } else queue.push(event)
  }
  const key = (name: Key): void => {
    if (name === "ctrl-c" && watcher !== undefined) watcher()
    else push({ kind: "key", key: name })
  }

  const stdin = process.stdin
  const onData = (chunk: Buffer): void => {
    const name = KEYS[chunk.toString()]
    if (name !== undefined) key(name)
  }
  const onSigint = (): void => key("ctrl-c")
  const { on: rawOn, off: rawOff } = rawKeys(stdin, onData)
  const foreground = (command: string, args: readonly string[]): Promise<void> =>
    new Promise((resolve) => {
      rawOff()
      const child = spawn(command, args, { stdio: "inherit", cwd: request.cwd })
      const done = (): void => {
        rawOn()
        resolve()
      }
      child.on("error", done)
      child.on("close", done)
    })

  // The socket first: an open server keeps a driver whose terminal is gone running, and counted as a drive.
  const release = (): void => {
    server?.close()
    server = undefined
    try {
      unlinkSync(path)
    } catch {
      // Already gone.
    }
    link?.close()
    link = undefined
    process.off("SIGINT", onSigint)
    rawOff()
  }

  const serve = (socket: Socket): void => {
    let data = ""
    socket.on("error", () => undefined)
    socket.on("data", (chunk) => {
      data += chunk
      if (!data.includes("\n")) return
      const message = JSON.parse(data) as { action: string; commit: string }
      const reply = (answer: Reply): void => void socket.end(JSON.stringify(answer))
      if (message.action === "status") return reply({ ok: true, phase, commit })
      if (message.action !== "quit" && phase !== "gate")
        return reply({ ok: false, message: "the driver is busy" })
      push({
        kind: message.action as "proceed" | "retry" | "quit",
        commit: message.commit,
        reply: (answer) => reply(answer),
      })
    })
  }

  return {
    engine,
    env: request.env,
    sh: (script, log, env) => runScript(request.cwd, { ...request.env, ...env }, script, log),
    read: (file) => {
      try {
        return readFileSync(join(request.cwd, file), "utf8")
      } catch {
        return undefined
      }
    },
    agent: request.agent,
    ...(request.prepare !== undefined ? { prepare: request.prepare } : {}),
    ...(request.leg !== undefined ? { leg: request.leg() } : {}),
    judge,
    events: {
      next: () =>
        queue.length > 0
          ? Promise.resolve(queue.shift()!)
          : new Promise((resolve) => void (waiting = resolve)),
      watchInterrupt: (onInterrupt) => {
        watcher = onInterrupt
        return () => {
          watcher = undefined
        }
      },
    },
    terminal: {
      status: (state, title, message) => {
        process.stdout.write(osc(state, title, message))
        record = { state, title, ...(message !== undefined ? { msg: message } : {}) }
        report()
      },
      print: (line) => void process.stdout.write(`${line}\n`),
    },
    editor: (file) => foreground(process.env["VISUAL"] || process.env["EDITOR"] || "vi", [file]),
    subshell: () => foreground(process.env["SHELL"] || "sh", []),
    acquire: async () => {
      const listen = (): Promise<boolean> =>
        new Promise((resolve) => {
          const s = createServer(serve)
          s.on("error", () => resolve(false))
          s.listen(path, () => {
            server = s
            resolve(true)
          })
        })
      const keys = (): true => {
        // Without a terminal the driver lets go of its socket, so it ends.
        try {
          rawOn()
        } catch (error) {
          release()
          throw error
        }
        process.on("SIGINT", onSigint)
        const supervisor = request.env[SUPERVISOR_ENV]
        if (supervisor !== undefined && supervisor !== "") {
          link = supervisorLink(supervisor, request.env[SUPERVISOR_WORKTREE_ENV] ?? request.cwd)
          report()
        }
        return true
      }
      if (await listen()) return keys()
      // A socket nobody answers is left by a driver that died: take it over.
      if ((await ask(path, { action: "status" })) !== undefined) return false
      try {
        unlinkSync(path)
      } catch {
        // Already gone.
      }
      if (!(await listen())) return false
      return keys()
    },
    release,
    publish: (next, at) => {
      phase = next
      commit = at
      report()
    },
    reexec: (args) =>
      new Promise((resolve) => {
        const child = spawn(process.argv[0]!, [process.argv[1]!, "drive", ...args], {
          stdio: "inherit",
          cwd: request.cwd,
        })
        child.on("close", (status) => resolve(status ?? 1))
        child.on("error", () => resolve(1))
      }),
    cwd: request.cwd,
    now: () => Date.now(),
  }
}

/** The live `gtd drive`: the loop with real keys, a real terminal and the control socket, or a one-shot command to a running driver. */
export const runLiveDrive = async (
  request: LiveDriveRequest,
  engine: DriveEngine,
  judge: (document: string) => Promise<string>,
): Promise<LiveDriveOutcome> => {
  if (request.action !== "run") return oneShot(request)
  const ports = livePorts(request, engine, judge)
  const code = await drive(
    {
      ...(request.proceed !== undefined ? { proceed: request.proceed } : {}),
      ...(request.retry !== undefined ? { retry: request.retry } : {}),
      wait: request.wait,
    },
    ports,
  )
  return { code, stdout: "" }
}
