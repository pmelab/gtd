import { execFile, spawn, type ChildProcessByStdio } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import type { Readable } from "node:stream"
import { basename, join } from "node:path"
import {
  AdapterError,
  type PaneStatus,
  type StatusRecord,
  type TerminalAdapter,
} from "../workspace/index.js"

export interface RexOptions {
  /** The Rex server, as `rex -S` takes it; the default server when absent. */
  readonly server?: string
  /** The login shell whose environment a pane gets; Rex's default when absent. */
  readonly shell?: string
  /** The `rex` executable. */
  readonly bin?: string
}

interface Outcome {
  readonly code: number
  readonly stdout: string
  readonly stderr: string
}

interface RexProcess {
  readonly child?: { readonly pid: number; readonly argv0?: string } | null
  readonly foreground?: { readonly pid: number } | null
  readonly last_exit?: {
    readonly exit_code: number
    readonly error?: string
  } | null
}

interface RexRecord extends StatusRecord {
  readonly id?: string
}

// Go's names for the signals that end a process, as Rex reports them in
// `last_exit.error` ("signal: interrupt"); the numbers agree on Linux and macOS.
const SIGNALS: Readonly<Record<string, number>> = {
  hangup: 1,
  interrupt: 2,
  quit: 3,
  "illegal instruction": 4,
  "trace/breakpoint trap": 5,
  aborted: 6,
  "floating point exception": 8,
  killed: 9,
  "segmentation fault": 11,
  "broken pipe": 13,
  "alarm clock": 14,
  terminated: 15,
}

const exitCode = (last: NonNullable<RexProcess["last_exit"]>): number => {
  if (last.exit_code >= 0) return last.exit_code
  const signal = /^signal: (.+)$/.exec(last.error ?? "")?.[1]
  const number = signal === undefined ? undefined : SIGNALS[signal]
  return number === undefined ? last.exit_code : 128 + number
}

const rootRecord = (records: readonly RexRecord[]): StatusRecord | undefined => {
  const root = records.find((r) => r.id === undefined || r.id === "")
  if (root === undefined) return undefined
  const { state, kind, title, msg } = root
  return {
    state,
    ...(kind === undefined ? {} : { kind }),
    ...(title === undefined ? {} : { title }),
    ...(msg === undefined ? {} : { msg }),
  }
}

// A pane whose foreground is still its login shell (argv0 `-zsh`) after
// STARTUP_MS never ran its command. Drivers started inside that shell instead of
// in its place run as its foreground job.
const STARTUP_MS = 30_000

// How long a pane's status is reused. While a watch is open its events drop the
// status of a changed pane, so a pane is read again only as a rare safety check;
// without one, reads in the same moment still share one.
const WATCHED_STATUS_MS = 30_000
const UNWATCHED_STATUS_MS = 1_000

const idleLoginShell = ({ child, foreground }: RexProcess): boolean =>
  child?.argv0?.startsWith("-") === true && (foreground == null || foreground.pid === child.pid)

const paneStatus = (
  process: RexProcess,
  records: readonly RexRecord[],
  starting: boolean,
): PaneStatus => {
  const last = process.last_exit ?? null
  const { child, foreground } = process
  return {
    record: rootRecord(records),
    alive: last === null && (starting || !idleLoginShell(process)),
    busy: last === null && foreground != null && child != null && foreground.pid !== child.pid,
    exit: last === null ? null : { code: exitCode(last) },
  }
}

const isGone = (outcome: Outcome): boolean => outcome.code !== 0 && /not found/.test(outcome.stderr)

// The pane's command must be argv itself: `env` sets gtd's variables after
// the login shell's startup files have run, then execs argv in its place.
const withEnv = (argv: readonly string[], env: Readonly<Record<string, string>>): string[] => [
  "env",
  "--",
  ...Object.entries(env).map(([name, value]) => `${name}=${value}`),
  ...argv,
]

const BLOCK_EVENTS: ReadonlySet<string> = new Set([
  "program_status_changed",
  "program_status_removed",
  "process_changed",
  "child_exited",
])

/** The pane handle a `rex events --json` line names, when the line changes a pane's status. */
export const changedPane = (line: string): string | undefined => {
  let event: {
    type?: string
    payload?: { event?: { type?: string; payload?: unknown } }
  }
  try {
    event = JSON.parse(line) as typeof event
  } catch {
    return undefined
  }
  const inner = event.payload?.event
  if (event.type !== "session_event" || inner === undefined) return undefined
  const payload = inner.payload as { block_id?: string; name?: string } | undefined
  if (inner.type === "block_closed") return payload?.block_id
  if (inner.type === "block_event" && BLOCK_EVENTS.has(payload?.name ?? "")) {
    return payload?.block_id
  }
  return undefined
}

type EventsChild = ChildProcessByStdio<null, Readable, null>

/** Subscribes to a server's changed panes until `onEnd`; returns the unsubscribe. */
type Feed = (onBlock: (block: string) => void, onEnd: () => void) => () => void

/**
 * The feed of one `rex events` child, shared by every subscriber: the child
 * starts with the first subscriber and is killed with the last. When it ends,
 * every subscriber ends.
 */
const sharedFeed = (start: () => EventsChild): Feed => {
  type Listener = { readonly block: (block: string) => void; readonly end: () => void }
  let current: { readonly child: EventsChild; readonly listeners: Set<Listener> } | undefined
  return (onBlock, onEnd) => {
    if (current === undefined) {
      const child = start()
      const shared = { child, listeners: new Set<Listener>() }
      let pending = ""
      // Always read stdout: a paused pipe would back up into rex.
      child.stdout.on("data", (chunk) => {
        const lines = (pending + String(chunk)).split("\n")
        // Stryker disable next-line StringLiteral: split() always yields at least one element
        pending = lines.pop() ?? ""
        for (const line of lines) {
          const block = changedPane(line)
          if (block !== undefined) for (const l of shared.listeners) l.block(block)
        }
      })
      const ended = (): void => {
        if (current === shared) current = undefined
        for (const l of shared.listeners) l.end()
      }
      // after exit and the end of stdout, and after a failed spawn too
      child.on("close", ended)
      // Without a listener a failed spawn (no rex on PATH) throws and kills gtd.
      child.on("error", ended)
      current = shared
    }
    const shared = current
    const listener = { block: onBlock, end: onEnd }
    shared.listeners.add(listener)
    return () => {
      if (!shared.listeners.delete(listener) || shared.listeners.size > 0) return
      if (current === shared) current = undefined
      shared.child.kill()
    }
  }
}

/**
 * The pane handles of each feed, with that feed's handle mapping. Ends, and
 * leaves every feed, when any feed ends or `end` is called. Hand-written,
 * not a generator: a generator's `return()` waits behind a pending `next()`,
 * so the children would live on until their next event.
 */
const paneEvents = (
  feeds: readonly (readonly [Feed, (block: string) => string])[],
  onChange: (handle: string) => void,
  onEnd: () => void,
): AsyncIterator<string> & {
  readonly end: () => void
  readonly hint: (handle: string) => void
  readonly return: () => Promise<IteratorResult<string>>
} => {
  const handles: string[] = []
  let ended = false
  let wake = (): void => {}
  const leaves: (() => void)[] = []
  const end = (): void => {
    if (ended) return
    ended = true
    // Stryker disable next-line all: onEnd only frees memory
    onEnd()
    for (const leave of leaves) leave()
    wake()
  }
  const hint = (handle: string): void => {
    onChange(handle)
    handles.push(handle)
    wake()
  }
  for (const [feed, handleOf] of feeds) leaves.push(feed((block) => hint(handleOf(block)), end))
  return {
    end,
    hint,
    next: async () => {
      while (handles.length === 0 && !ended) await new Promise<void>((resolve) => (wake = resolve))
      const value = handles.shift()
      return value === undefined ? { done: true, value: undefined } : { done: false, value }
    },
    return: async () => {
      handles.length = 0
      end()
      return { done: true, value: undefined }
    },
  }
}

// Inside a Rex pane REX_SESSION scopes every bare block target to that
// session; handles must resolve across sessions.
const scopeFreeEnv = (): NodeJS.ProcessEnv => {
  const { REX_SESSION: _s, REX_BLOCK: _b, ...env } = process.env
  return env
}

interface RexClient {
  readonly client_id: string
  readonly info?: { readonly kind?: string }
  readonly connected_at?: string
  readonly session_ids?: readonly string[]
}

// App clients attached to the caller's session, else the latest-connected app.
const clientsToSwitch = (
  clients: readonly RexClient[],
  caller: string | undefined,
): RexClient[] => {
  const apps = clients.filter((c) => c.info?.kind === "app")
  const at = (c: RexClient): number => Date.parse(c.connected_at ?? "")
  const attached = (caller === undefined ? [] : apps.filter((c) => c.session_ids?.includes(caller)))
    .slice()
    .sort((x, y) => at(x) - at(y))
  if (attached.length > 0) return attached
  const latest = apps.reduce<RexClient | undefined>(
    (a, b) => (a === undefined || at(b) > at(a) ? b : a),
    undefined,
  )
  return latest === undefined ? [] : [latest]
}

// Line 1 of the title gtd gives, else of the branch description, else the directory name.
const displayName = async (
  worktree: string,
  options: { readonly title?: string } | undefined,
): Promise<string> => {
  const given = options?.title?.split("\n")[0]?.trim()
  if (given !== undefined && given !== "") return given
  const git = (...args: string[]): Promise<string> =>
    new Promise((resolve) =>
      execFile("git", ["-C", worktree, ...args], { encoding: "utf8" }, (error, stdout) =>
        resolve(error === null ? stdout.trim() : ""),
      ),
    )
  const branch = await git("branch", "--show-current")
  const first =
    branch === ""
      ? ""
      : ((await git("config", `branch.${branch}.description`)).split("\n")[0] ?? "")
  return first.trim() || basename(worktree)
}

/**
 * The terminal adapter over Rex. Each project is a Rex session; each `run`
 * opens a new window there whose terminal runs argv through the login shell
 * and keeps the pane open after argv exits. A handle is the block id, with
 * `@<server>` when the pane is on the server of the project's space.
 */
export const rex = (options: RexOptions = {}): TerminalAdapter => {
  const bin = options.bin ?? "rex"
  // The rex servers of spaces seen in a run or a handle: a watch follows each.
  const servers = new Set<string>()
  const watching = new Set<{ readonly end: () => void; readonly hint: (handle: string) => void }>()
  const statuses = new Map<string, { until: number; read: Promise<PaneStatus | undefined> }>()
  const seen = (server: string): void => {
    if (servers.has(server)) return
    servers.add(server)
    // A watch started before ends, so that gtd watches again with this server too.
    for (const w of watching) w.end()
  }
  const pane = (handle: string): { block: string; server: string | undefined } => {
    const at = handle.indexOf("@")
    // Stryker disable next-line EqualityOperator: a block id is never empty, so no handle starts with "@"
    if (at < 0) return { block: handle, server: options.server }
    const server = handle.slice(at + 1)
    seen(server)
    return { block: handle.slice(0, at), server }
  }
  const serverOf = (space: { readonly rex: string } | undefined): string | undefined =>
    space?.rex ?? options.server
  const openedAt = new Map<string, number>()
  const handleOf = (block: string, server: string | undefined): string => {
    if (server === undefined || server === options.server) return block
    seen(server)
    return `${block}@${server}`
  }
  const opened = (handle: string): string => {
    openedAt.set(handle, Date.now())
    // No rex event marks the end of the grace: a pane still at its login shell must be read again.
    setTimeout(() => {
      for (const w of watching) w.hint(handle)
    }, STARTUP_MS).unref()
    return handle
  }
  const global = (autostart: boolean, server: string | undefined): string[] => [
    ...(server === undefined ? [] : ["-S", server]),
    ...(autostart ? [] : ["--autostart=false"]),
  ]
  // One `rex events` child per server, however many watches follow it.
  const feeds = new Map<string | undefined, Feed>()
  const feedOf = (server: string | undefined): Feed => {
    const known = feeds.get(server)
    if (known !== undefined) return known
    const feed = sharedFeed(() =>
      spawn(bin, [...global(false, server), "events", "--all", "--json"], {
        stdio: ["ignore", "pipe", "ignore"],
      }),
    )
    feeds.set(server, feed)
    return feed
  }
  const callOn = (
    args: readonly string[],
    autostart: boolean,
    server: string | undefined,
  ): Promise<Outcome> =>
    new Promise((resolve) => {
      execFile(
        bin,
        [...global(autostart, server), ...args],
        {
          encoding: "utf8",
          timeout: 30_000,
          maxBuffer: 16 * 1024 * 1024,
          env: scopeFreeEnv(),
        },
        (error, stdout, stderr) => {
          const code = error === null ? 0 : typeof error.code === "number" ? error.code : -1
          resolve({ code, stdout, stderr: stderr || (error?.message ?? "") })
        },
      )
    })
  const fail = (op: string, outcome: Pick<Outcome, "code" | "stderr">): never => {
    throw new AdapterError({
      adapter: "terminal",
      op,
      message: `rex: ${outcome.stderr.trim().split("\n")[0] || `exit ${outcome.code}`}`,
      detail: { exitCode: outcome.code, stderr: outcome.stderr },
    })
  }
  const noBlockId = (): never => fail("run", { code: 0, stderr: "no block id" })
  const json = <A>(op: string, outcome: Outcome): A => {
    if (outcome.code !== 0) return fail(op, outcome)
    try {
      return JSON.parse(outcome.stdout) as A
    } catch {
      return fail(op, { ...outcome, stderr: `not JSON: ${outcome.stdout}` })
    }
  }
  const terminalFlags = (worktree: string, cwd = worktree): string[] => [
    "--json",
    "--keep-open",
    "--interactive",
    ...(options.shell === undefined ? [] : ["--shell", options.shell]),
    "-c",
    cwd,
  ]
  // `--label` names the block; the window needs its own name. Best-effort.
  const nameWindow = async (
    call: (args: readonly string[]) => Promise<Outcome>,
    project: string,
    block: string,
    label: string,
  ): Promise<void> => {
    try {
      const found = JSON.parse((await call(["block", "inspect", block, "--json"])).stdout) as {
        block?: { window_id?: string }
      }
      const window = found.block?.window_id
      if (window !== undefined) {
        await call(["window", "rename", "-s", project, window, label])
      }
    } catch {
      // the block id is still the handle
    }
  }

  const readStatus = async (handle: string): Promise<PaneStatus | undefined> => {
    const { block, server } = pane(handle)
    const call = (args: readonly string[]): Promise<Outcome> => callOn(args, false, server)
    const processOutcome = await call(["block", "call", "-b", block, "process"])
    if (isGone(processOutcome)) return undefined
    const process = json<RexProcess>("status", processOutcome)
    const recordsOutcome = await call(["block", "call", "-b", block, "program_status"])
    if (isGone(recordsOutcome)) return undefined
    const { records } = json<{ records?: readonly RexRecord[] }>("status", recordsOutcome)
    const starting = Date.now() - (openedAt.get(handle) ?? -Infinity) < STARTUP_MS
    return paneStatus(process, records ?? [], starting)
  }

  return {
    run: async (project, worktree, argv, env, runOptions = {}) => {
      const server = serverOf(runOptions.space)
      // Only the adapter's own server may autostart: rex falls back to it when a space's server is down.
      const call = (args: readonly string[], autostart = false): Promise<Outcome> =>
        callOn(args, autostart && server === options.server, server)
      const command = [...terminalFlags(worktree, runOptions.cwd), "--", ...withEnv(argv, env)]
      const label = await displayName(worktree, runOptions)
      const { sessions } = json<{ sessions: readonly { label: string }[] }>(
        "run",
        await call(["session", "ls", "--json"], true),
      )
      const exists = sessions.some((s) => s.label.toLowerCase() === project.toLowerCase())
      if (exists) {
        const created = json<{ block_ids?: readonly string[] }>(
          "run",
          await call(["run", "-s", project, "--focus=false", "--label", label, ...command], true),
        )
        const block = created.block_ids?.[0] ?? noBlockId()
        await nameWindow(call, project, block, label)
        return opened(handleOf(block, runOptions.space?.rex))
      }
      const created = json<{
        initial_windows?: readonly { block_ids?: readonly string[] }[]
      }>("run", await call(["new", project, "--window", label, ...command], true))
      return opened(
        handleOf(
          created.initial_windows?.[0]?.block_ids?.[0] ?? noBlockId(),
          runOptions.space?.rex,
        ),
      )
    },
    copy: async (space, from, to, marker) => {
      const cp = (...args: string[]): Promise<Outcome> => callOn(["cp", ...args], false, space.rex)
      const scratch = mkdtempSync(join(tmpdir(), "gtd-rex-cp-"))
      try {
        // rex has no test for a file: only one that is there copies back.
        if ((await cp(`:${to}/${marker}`, join(scratch, marker))).code === 0) return
      } finally {
        rmSync(scratch, { recursive: true, force: true })
      }
      const outcome = await cp("-r", from, `:${to}`)
      if (outcome.code !== 0) fail("copy", outcome)
    },
    status: (handle) => {
      const known = statuses.get(handle)
      if (known !== undefined && Date.now() < known.until) return known.read
      // Reading a pane on a new server ends the watch, so the ttl is chosen after.
      const read = readStatus(handle)
      const ttl = watching.size > 0 ? WATCHED_STATUS_MS : UNWATCHED_STATUS_MS
      const entry = { until: Date.now() + ttl, read }
      statuses.set(handle, entry)
      entry.read.catch(() => {
        if (statuses.get(handle) === entry) statuses.delete(handle)
      })
      return entry.read
    },
    close: async (handle) => {
      statuses.delete(handle)
      const { block, server } = pane(handle)
      const outcome = await callOn(["block", "close", block], false, server)
      if (outcome.code !== 0 && !isGone(outcome)) fail("close", outcome)
    },
    focus: async (handle) => {
      const { block, server } = pane(handle)
      const call = (args: readonly string[]): Promise<Outcome> => callOn(args, false, server)
      const caller = process.env.REX_SESSION
      const found = json<{
        session_id?: unknown
        block?: { window_id?: string }
      }>("focus", await call(["block", "inspect", block, "--json"]))
      // The client switch is best-effort: a failure must not stop `rex focus`.
      if (typeof found.session_id === "string" && found.session_id !== "") {
        try {
          const listed = json<{ clients?: readonly RexClient[] }>(
            "focus",
            await call(["client", "ls", "--all", "--json"]),
          )
          for (const client of clientsToSwitch(listed.clients ?? [], caller)) {
            await call([
              "do",
              "-C",
              client.client_id,
              "session.select",
              `session_id=${found.session_id}`,
              ...(found.block?.window_id === undefined
                ? []
                : [`window_id=${found.block.window_id}`]),
            ])
          }
        } catch {
          // fall through to `rex focus`
        }
      }
      const outcome = await call(["focus", block])
      if (outcome.code !== 0) fail("focus", outcome)
    },
    watch: () => ({
      [Symbol.asyncIterator]: () => {
        const iterator = paneEvents(
          [
            [feedOf(options.server), (block) => block],
            ...[...servers].map(
              (server) => [feedOf(server), (block: string) => `${block}@${server}`] as const,
            ),
          ],
          (handle) => statuses.delete(handle),
          // Events after the end are not seen: every status is read again.
          () => {
            watching.delete(iterator)
            statuses.clear()
          },
        )
        watching.add(iterator)
        return iterator
      },
    }),
  }
}
