import { fakeAgent, type FakeAgent } from "../agent/index.js"
import { softResetTo } from "../emit/index.js"
import type { DriveEvent, DrivePorts, Key, RanGtd } from "../drive/index.js"
import type { TestRepo } from "./TestRepo.js"

/** The keys, the terminal and the control channel in memory, over a `testRepo`: the loop's ports, driven by a test. */
export interface DriveTwin {
  readonly ports: DrivePorts
  readonly agent: FakeAgent
  /** Queues a key press for the next time the driver waits for one. */
  press(key: Key): void
  /** Queues Ctrl+C for the next step that runs. */
  interruptNextStep(): void
  /** Queues a one-shot `gtd drive proceed|retry|quit`; the answer lands in `replies`. */
  send(kind: "proceed" | "retry" | "quit", commit: string): void
  readonly replies: { readonly ok: boolean; readonly message?: string }[]
  /** Everything the terminal showed, in order: `print` lines and `status:` records. */
  readonly screen: string[]
  /** What `gtd drive status` would say: the last published phase and commit. */
  readonly published: () => { readonly phase: string; readonly commit: string } | undefined
  /** What each key opened or ran. */
  readonly opened: string[]
  /** The arguments of each restart in the same pane. */
  readonly restarts: (readonly string[])[]
  /** The in-memory driver lock; a second driver on the same one refuses. */
  readonly lock: { held: boolean }
}

export interface DriveTwinOptions {
  /** The verdict the judge gives for a judge gate's document. */
  readonly judge?: (document: string) => string | Promise<string>
  readonly lock?: { held: boolean }
  /** What `e` does to the tree: the person's edit. */
  readonly edit?: (file: string, repo: TestRepo) => void
  /** The exit status a restart in the same pane reports. */
  readonly restarted?: number
  /**
   * Stands in for `gtd land` after an agent turn, which a repository in memory
   * cannot refuse on its own: `undefined` lets the engine land; a result is
   * what the landing answered instead, with nothing landed.
   */
  readonly landing?: (call: number) => RanGtd | undefined
  /** What a script beat's script does in memory; the repository's own run otherwise. */
  readonly scripts?: (script: string, env: Readonly<Record<string, string>>) => number | undefined
  /** The host environment the driver reads `GTD_<NAME>` from. */
  readonly env?: Readonly<Record<string, string | undefined>>
  /** Readies the worktree before each agent turn; a reason refuses the turn. */
  readonly prepare?: () => string | undefined
}

export const driveTwin = (repo: TestRepo, options: DriveTwinOptions = {}): DriveTwin => {
  const agent = fakeAgent()
  const queue: DriveEvent[] = []
  const screen: string[] = []
  const opened: string[] = []
  const restarts: (readonly string[])[] = []
  const replies: { ok: boolean; message?: string }[] = []
  const lock = options.lock ?? { held: false }
  let interrupts = 0
  let lands = 0
  let published: { phase: string; commit: string } | undefined
  const logs = new Map<string, string>()

  const ports: DrivePorts = {
    gtd: async (args, stdin) => {
      if (args[0] === "land") {
        const standIn = options.landing?.(++lands)
        if (standIn !== undefined) return standIn
      }
      const done =
        stdin === undefined ? await repo.gtd(...args) : await repo.gtdStdin(stdin, ...args)
      return { exitCode: done.exitCode, stdout: done.stdout, stderr: done.stderr }
    },
    env: options.env ?? {},
    sh: async (script, log, env) => {
      const canned = options.scripts?.(script, env)
      if (canned !== undefined) return canned
      const ran = repo.sh(script)
      logs.set(log, (logs.get(log) ?? "") + ran.output)
      return ran.status
    },
    head: async () => repo.hashes().at(-1) ?? "",
    uncommit: async (since) => {
      const hashes = repo.hashes()
      const at = hashes.indexOf(since)
      const count = at < 0 ? 0 : hashes.length - 1 - at
      if (count > 0) repo.sh(softResetTo(since))
      return count
    },
    read: (path) => repo.read(path),
    agent,
    ...(options.prepare !== undefined ? { prepare: options.prepare } : {}),
    judge: async (document) => {
      if (options.judge === undefined) throw new Error("no judge in memory")
      return options.judge(document)
    },
    events: {
      next: async () => {
        const event = queue.shift()
        if (event === undefined) {
          throw new Error("the driver waits for a key or a command, and none is queued")
        }
        return event
      },
      watchInterrupt: (onInterrupt) => {
        if (interrupts > 0) {
          interrupts--
          onInterrupt()
        }
        return () => undefined
      },
    },
    terminal: {
      status: (state, title, message) =>
        void screen.push(`status:${state}:${title}${message === undefined ? "" : `:${message}`}`),
      print: (line) => void screen.push(line),
    },
    editor: async (file) => {
      opened.push(`editor:${file}`)
      options.edit?.(file, repo)
    },
    subshell: async () => void opened.push("shell"),
    acquire: async () => {
      if (lock.held) return false
      lock.held = true
      return true
    },
    release: () => {
      lock.held = false
    },
    publish: (phase, commit) => {
      published = { phase, commit }
    },
    reexec: async (args) => {
      restarts.push(args)
      return options.restarted ?? 0
    },
    cwd: ".",
    now: () => 0,
  }

  return {
    ports,
    agent,
    press: (key) => void queue.push({ kind: "key", key }),
    interruptNextStep: () => void interrupts++,
    send: (kind, commit) =>
      void queue.push({ kind, commit, reply: (answer) => void replies.push(answer) }),
    replies,
    screen,
    published: () => published,
    opened,
    restarts,
    lock,
  }
}
