import { execFile, spawn, type ChildProcess } from "node:child_process"
import { watch, type FSWatcher } from "node:fs"
import { readFile } from "node:fs/promises"
import { constants } from "node:os"
import { basename, dirname, join } from "node:path"
import { Context, Layer } from "effect"
import type { SpaceLink } from "./Spaces.js"
import { remoteArgv, type ServedSpace } from "./Machines.js"
import { eachLine } from "./Lines.js"
import type { SpaceServices } from "./SpaceServer.js"
import { worktreeFingerprint } from "./Snapshot.js"
import { liveRunInWorktree, type SpawnOutcome } from "../ui/index.js"
import { mise, pitchfork, rex, webPush, worktrunk } from "../workspace-adapters/index.js"
import type {
  ActionsAdapter,
  ExecResult,
  NotificationsAdapter,
  ServicesAdapter,
  TerminalAdapter,
  WorktreesAdapter,
} from "../workspace/index.js"

/**
 * What the supervisor reaches outside its process besides the adapters a
 * workspace configures. The in-memory twin answers `gtd next` from a table.
 */
interface SupervisorHostOps {
  /** `gtd next --json`, run in the worktree as its own subprocess. */
  readonly next: (worktree: string) => Promise<SpawnOutcome>
  /** `gtd history branch --json`, run in the worktree as its own subprocess. */
  readonly branchHistory: (worktree: string) => Promise<SpawnOutcome>
  /** The worktrees adapter of a workspace that names none, over these `roots`. */
  readonly defaultWorktrees: (roots: readonly string[]) => WorktreesAdapter
  /** The terminal adapter of a workspace that names none. */
  readonly defaultTerminal: () => TerminalAdapter
  /** The space process's services adapter, with the options its `hello` names. */
  readonly defaultServices: (options?: SpaceServices) => ServicesAdapter
  /** The actions adapter of a workspace that names none. */
  readonly defaultActions: () => ActionsAdapter
  /** The notifications adapter of a workspace that names none. */
  readonly defaultNotifications: () => NotificationsAdapter
  readonly isPidAlive: (pid: number) => boolean
  /** Runs `run` once after `ms`; the result cancels it. The twin's clock moves only when a test moves it. */
  readonly after: (ms: number, run: () => void) => () => void
  /** Calls `changed` after `file` was written; the result stops watching. */
  readonly watchFile: (file: string, changed: () => Promise<void>) => () => void
  /** A driver one-shot (`<driver> proceed <commit>`, …), run with the worktree as cwd. */
  readonly oneShot: (argv: readonly string[], worktree: string) => Promise<ExecResult>
  /** An action, run with the worktree as cwd and `env` added; it dies with this process. */
  readonly runAction: (
    argv: readonly string[],
    worktree: string,
    env: Readonly<Record<string, string>>,
  ) => Promise<ExecResult>
  /** Kills the running actions: a signal death skips Node's `exit` event. */
  readonly stopActions: () => void
  /** What `.gtd/` and the index hold, as a string that changes with them. */
  readonly fingerprint: (worktree: string) => Promise<string>
  /** A file's text, or `undefined` when it cannot be read. */
  readonly readFile: (path: string) => Promise<string | undefined>
  /** Calls `changed` after a file in the worktree's `.gtd/` changed; the result stops watching. */
  readonly watchGtd: (worktree: string, changed: () => void) => () => void
  /** `gtd workspace serve` for the space: over ssh or the machine's command, or a child process on the box. */
  readonly connectSpace: (space: ServedSpace) => SpaceLink
}

// An editor's save is several events (write, rename, chmod); one call after they stop covers them.
const SAVE_SETTLE_MS = 200

const watchFile = (file: string, changed: () => Promise<void>): (() => void) => {
  let timer: NodeJS.Timeout | undefined
  // The directory, not the file: an editor that saves by rename replaces the watched inode.
  const watcher = watch(dirname(file), (_event, name) => {
    if (name !== basename(file)) return
    clearTimeout(timer)
    timer = setTimeout(() => void changed(), SAVE_SETTLE_MS)
  })
  watcher.on("error", () => {})
  return () => {
    clearTimeout(timer)
    watcher.close()
  }
}

const connectSpace = (space: ServedSpace): SpaceLink => {
  const remote = remoteArgv(space)
  // On the box, this same gtd starts the space process: no ssh to itself.
  const [command, ...args] = remote ?? [process.argv[0]!, process.argv[1]!, "workspace", "serve"]
  const program = remote === undefined ? "gtd workspace serve" : command
  const child = spawn(command!, args)
  let stderr = ""
  child.stderr.on("data", (chunk: Buffer) => (stderr = (stderr + chunk.toString()).slice(-2000)))
  child.stdin.on("error", () => {})
  return {
    send: (line) => void child.stdin.write(`${line}\n`),
    listen: (line, ended) => {
      eachLine(child.stdout, line)
      child.on("error", (error) => ended(error.message))
      child.on("close", (code) => ended(stderr.trim() || `${program} exited ${code}`))
    },
    close: () => void child.kill(),
  }
}

const watchGtd = (worktree: string, changed: () => void): (() => void) => {
  let timer: NodeJS.Timeout | undefined
  const settled = (): void => {
    clearTimeout(timer)
    timer = setTimeout(changed, SAVE_SETTLE_MS)
  }
  let gtd: FSWatcher | undefined
  const watchGtdDir = (): void => {
    try {
      // Stryker disable next-line StringLiteral: on Linux a watcher reports a removed directory as "rename", never "error"
      gtd ??= watch(join(worktree, ".gtd"), settled).on("error", () => {})
    } catch {
      // No `.gtd/` yet: the worktree's own watch sees it appear.
    }
  }
  watchGtdDir()
  // `gtd start` makes `.gtd/`; a process that ends may remove it.
  const rootChanged = (_event: string, name: string | null): void => {
    if (name !== ".gtd") return
    gtd?.close()
    gtd = undefined
    watchGtdDir()
    settled()
  }
  let root: FSWatcher | undefined
  try {
    // Stryker disable next-line StringLiteral: on Linux a watcher reports a removed directory as "rename", never "error"
    root = watch(worktree, rootChanged).on("error", () => {})
  } catch {
    // A worktree that is gone has nothing to watch.
  }
  return () => {
    clearTimeout(timer)
    gtd?.close()
    root?.close()
  }
}

const runningActions = new Set<ChildProcess>()

/** Output an action keeps per stream: only its first line is shown, and a chatty one runs for hours. */
const ACTION_OUTPUT_LIMIT = 64 * 1024

const capped = (kept: string, chunk: Buffer): string =>
  kept.length >= ACTION_OUTPUT_LIMIT
    ? kept
    : (kept + chunk.toString()).slice(0, ACTION_OUTPUT_LIMIT)

const runAction = (
  argv: readonly string[],
  cwd: string,
  env: Readonly<Record<string, string>>,
): Promise<ExecResult> =>
  new Promise((resolve, reject) => {
    const [file, ...args] = argv
    if (file === undefined) return reject(new Error("runAction: argv is empty"))
    if (runningActions.size === 0) process.once("exit", killActions)
    const child = spawn(file, args, {
      cwd,
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    })
    runningActions.add(child)
    let stdout = ""
    let stderr = ""
    child.stdout.on("data", (chunk: Buffer) => (stdout = capped(stdout, chunk)))
    child.stderr.on("data", (chunk: Buffer) => (stderr = capped(stderr, chunk)))
    const done = (): void => {
      runningActions.delete(child)
      if (runningActions.size === 0) process.off("exit", killActions)
    }
    child.on("error", (error) => {
      done()
      reject(error)
    })
    child.on("close", (code, signal) => {
      done()
      const status = code ?? 128 + (signal === null ? 0 : (constants.signals[signal] ?? 0))
      resolve({ status, stdout, stderr })
    })
  })

const killActions = (): void => {
  for (const child of runningActions) child.kill()
}

const isPidAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

export class SupervisorHost extends Context.Service<SupervisorHost, SupervisorHostOps>()(
  "SupervisorHost",
) {
  static readonly Live = Layer.succeed(SupervisorHost, {
    next: (worktree) => liveRunInWorktree(worktree, "gtd next --json"),
    branchHistory: (worktree) => liveRunInWorktree(worktree, "gtd history branch --json"),
    // Each directory at the workspace root that is a repository's main checkout.
    defaultWorktrees: (roots) => worktrunk({ roots }),
    defaultTerminal: () => rex(),
    defaultServices: (options) => pitchfork(options),
    defaultActions: () => mise(),
    defaultNotifications: () => webPush(),
    isPidAlive,
    after: (ms, run) => {
      const timer = setTimeout(run, ms)
      return () => clearTimeout(timer)
    },
    watchFile,
    oneShot: (argv, worktree) => exec(argv, worktree),
    runAction,
    stopActions: killActions,
    fingerprint: worktreeFingerprint,
    readFile: (path) => readFile(path, "utf8").catch(() => undefined),
    watchGtd,
    connectSpace,
  })
}

/** The tools a feed's `ctx` lends; tests answer them from a table. */
interface UserlandToolsOps {
  readonly exec: (argv: readonly string[], cwd: string) => Promise<ExecResult>
  readonly fetch: typeof globalThis.fetch
}

const exec = (argv: readonly string[], cwd: string): Promise<ExecResult> =>
  new Promise((resolve, reject) => {
    const [file, ...args] = argv
    if (file === undefined) return reject(new Error("exec: argv is empty"))
    execFile(file, args, { cwd, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
      // A string code (ENOENT, …) means the command never ran.
      if (error !== null && typeof error.code !== "number") return reject(error)
      resolve({
        status: error === null ? 0 : (error.code as number),
        stdout,
        stderr,
      })
    })
  })

export class UserlandTools extends Context.Service<UserlandTools, UserlandToolsOps>()(
  "UserlandTools",
) {
  static readonly Live = Layer.succeed(UserlandTools, {
    exec,
    fetch: globalThis.fetch,
  })
}

/** Time for the supervisor's schedules; tests move it by hand. */
interface SupervisorClockOps {
  readonly now: () => number
  /** Runs `task` now and then every `ms`, until the returned function cancels it. */
  readonly every: (ms: number, task: () => Promise<void>) => () => void
}

export class SupervisorClock extends Context.Service<SupervisorClock, SupervisorClockOps>()(
  "SupervisorClock",
) {
  static readonly Live = Layer.succeed(SupervisorClock, {
    now: () => Date.now(),
    every: (ms, task) => {
      void task()
      const timer = setInterval(() => void task(), ms)
      return () => clearInterval(timer)
    },
  })
}
