import {
  AdapterError,
  durationMs,
  type ActionsAdapter,
  type ExecResult,
  type Project,
  type ServicesAdapter,
  type WatchHint,
  type WorkspaceSettings,
  type Worktree,
  type WorktreesAdapter,
} from "../workspace/index.js"
import type { UiHostOps } from "../ui/index.js"
import {
  HOST_PROTOCOL,
  type HostFailure,
  type HostHello,
  type HostServices,
  type HostMessage,
  type HostReads,
  type HostUi,
} from "./HostServer.js"
import { BOX_HOST, hostOf, remoteArgv, servedHosts, type ServedHost } from "./Machines.js"
import type { Delivery, SignalCommand } from "./Signals.js"
import { DEFAULT_POLL, type Banner } from "./Snapshot.js"

/** The two pipes of one `gtd workspace host` process. */
export interface HostLink {
  readonly send: (line: string) => void
  /** `line` for each line the host writes; `ended` once, when the process is gone. */
  readonly listen: (line: (text: string) => void, ended: (reason: string) => void) => void
  readonly close: () => void
}

type HostState = "online" | "offline"

const FIRST_RETRY_MS = 1000
const MAX_RETRY_MS = 60_000
/** A host that has not answered `hello`, or listed its projects, by then is offline: startup waits no longer. */
export const HELLO_TIMEOUT_MS = 10_000
/** Long enough for a slow `create` or `services.up`. */
export const REQUEST_TIMEOUT_MS = 10 * 60_000

interface HostConnection {
  readonly state: () => HostState
  /** Whether the host's worktrees adapter watches, as its last `hello` reply said. */
  readonly watches: () => boolean
  /** Settles once the first connection is online or has ended. */
  readonly ready: Promise<void>
  /** `timeoutMs: null` waits for the reply as long as the host is online. */
  readonly call: (
    kind: string,
    args: readonly unknown[],
    timeoutMs?: number | null,
  ) => Promise<unknown>
  /**
   * `event` for each event; `ended` if the host refuses it. Offline, it does
   * nothing. The result unsubscribes.
   */
  readonly subscribe: (
    kind: string,
    args: readonly unknown[],
    event: (value: unknown) => void,
    ended: () => void,
  ) => () => void
  /** Calls `changed` on each change of `state`; the result stops. */
  readonly onChange: (changed: () => void) => () => void
  readonly close: () => void
}

const errorOf = (failure: HostFailure): Error =>
  failure.adapter !== undefined && failure.op !== undefined
    ? new AdapterError({
        adapter: failure.adapter,
        op: failure.op,
        message: failure.message,
      })
    : new Error(failure.message)

/** A failure of a request of `kind`, as its adapter's when it names one. */
const failureOf = (kind: string, message: string): Error => {
  const dot = kind.indexOf(".")
  // Stryker disable next-line EqualityOperator: no kind starts with "."
  return dot < 0
    ? new Error(message)
    : new AdapterError({
        adapter: kind.slice(0, dot),
        op: kind.slice(dot + 1),
        message,
      })
}

/**
 * One host process, opened again with a backoff each time it ends. It is
 * `online` from its `hello` reply until it ends.
 */
const hostConnection = (deps: {
  readonly name: string
  readonly open: () => HostLink
  readonly hello: HostHello
  readonly after: (ms: number, run: () => void) => () => void
  readonly log: (line: string) => void
}): HostConnection => {
  let state: HostState = "offline"
  // Stryker disable next-line BooleanLiteral: read only once online, after hello set it
  let watches = true
  /** Whether a connection ended: only then is coming online news worth a log line. */
  let dropped = false
  let link: HostLink | undefined
  let closed = false
  let retryMs = FIRST_RETRY_MS
  let cancelRetry = (): void => {}
  let lastId = 0
  const pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >()
  const subscribers = new Map<number, (event: unknown) => void>()
  const listeners = new Set<() => void>()
  let settleReady = (): void => {}
  const ready = new Promise<void>((resolve) => (settleReady = resolve))

  const setState = (next: HostState): void => {
    if (state === next) return
    state = next
    for (const changed of listeners) changed()
  }

  const offline = (kind: string): Error => failureOf(kind, `host ${deps.name} is offline`)

  const receive = (text: string): void => {
    let message: HostMessage
    try {
      message = JSON.parse(text) as HostMessage
    } catch {
      return
    }
    if ("event" in message) {
      subscribers.get(message.id)?.(message.event)
      return
    }
    const waiting = message.id === null ? undefined : pending.get(message.id)
    if (waiting === undefined) return
    // Stryker disable next-line CallExpression: only frees the entry; ids are never reused
    pending.delete(message.id!)
    if (message.ok) waiting.resolve(message.value)
    else waiting.reject(errorOf(message.error))
  }

  /** Without `timeoutMs`, it waits until the reply or the end of the process. */
  const request = (
    kind: string,
    args: readonly unknown[],
    timeoutMs?: number,
  ): { id: number; reply: Promise<unknown> } => {
    const id = ++lastId
    const reply = new Promise<unknown>((resolve, reject) => {
      if (link === undefined) return reject(offline(kind))
      const cancel =
        timeoutMs === undefined
          ? () => {}
          : deps.after(timeoutMs, () => {
              // Stryker disable next-line CallExpression: only frees the entry; ids are never reused
              pending.delete(id)
              reject(
                failureOf(
                  kind,
                  `host ${deps.name} did not answer ${kind} within ${timeoutMs / 1000}s`,
                ),
              )
            })
      pending.set(id, {
        resolve: (value) => {
          cancel()
          resolve(value)
        },
        reject: (error) => {
          cancel()
          reject(error)
        },
      })
      link.send(JSON.stringify({ id, kind, args }))
    })
    return { id, reply }
  }

  const connect = (): void => {
    const opened = deps.open()
    link = opened
    let ended = false
    let cancelHello = (): void => {}
    const drop = (reason: string): void => {
      if (ended) return
      ended = true
      dropped = true
      cancelHello()
      link = undefined
      for (const [id, waiting] of pending) {
        // Stryker disable next-line CallExpression: only frees the entry; ids are never reused
        pending.delete(id)
        // Stryker disable next-line StringLiteral: any kind without a "." fails the same
        waiting.reject(offline(""))
      }
      subscribers.clear()
      deps.log(`host ${deps.name}: offline${reason === "" ? "" : `: ${reason}`}\n`)
      setState("offline")
      settleReady()
      if (closed) return
      cancelRetry = deps.after(retryMs, connect)
      retryMs = Math.min(retryMs * 2, MAX_RETRY_MS)
    }
    opened.listen(receive, drop)
    // A process that never answers is ended, so it neither holds startup nor stays half open.
    cancelHello = deps.after(HELLO_TIMEOUT_MS, () => {
      opened.close()
      drop(`no answer to hello within ${HELLO_TIMEOUT_MS / 1000}s`)
    })
    request("hello", [deps.hello]).reply.then(
      (value) => {
        cancelHello()
        watches = (value as { readonly watches?: boolean } | undefined)?.watches !== false
        retryMs = FIRST_RETRY_MS
        if (dropped) deps.log(`host ${deps.name}: online\n`)
        setState("online")
        settleReady()
      },
      (error: unknown) => {
        if (ended) return
        cancelHello()
        deps.log(`host ${deps.name}: ${error instanceof Error ? error.message : String(error)}\n`)
        opened.close()
      },
    )
  }
  connect()

  return {
    state: () => state,
    watches: () => watches,
    ready,
    call: (kind, args, timeoutMs = REQUEST_TIMEOUT_MS) =>
      state === "online"
        ? request(kind, args, timeoutMs ?? undefined).reply
        : Promise.reject(offline(kind)),
    subscribe: (kind, args, event, ended) => {
      if (state !== "online") return () => {}
      const { id, reply } = request(kind, args, REQUEST_TIMEOUT_MS)
      subscribers.set(id, event)
      reply.catch(() => {
        subscribers.delete(id)
        ended()
      })
      return () => {
        if (!subscribers.delete(id)) return
        link?.send(JSON.stringify({ id: ++lastId, kind: "unwatch", args: [id] }))
      }
    },
    onChange: (changed) => {
      listeners.add(changed)
      // Stryker disable next-line ArrowFunction: only frees the listener; a finished watch ignores it
      return () => void listeners.delete(changed)
    },
    close: () => {
      closed = true
      cancelRetry()
      link?.close()
    },
  }
}

/** The reads `hostedWorkspace` routes by path. */
type RoutedReads = Omit<HostReads, "isPidAlive">

/**
 * Hints from every online host; it ends when a host goes online or offline.
 * A host whose worktrees adapter has no watch gets a hint for every project
 * each `pollMs`, as polling reads them.
 */
const mergedWatch = (
  hosts: readonly HostConnection[],
  pollMs: number,
  after: (ms: number, run: () => void) => () => void,
): AsyncIterator<WatchHint> => {
  const queue: WatchHint[] = []
  let done = false
  let wake: (() => void) | undefined
  const stops: (() => void)[] = []
  const finish = (): void => {
    if (done) return
    done = true
    for (const stop of stops) stop()
    wake?.()
  }
  const push = (hint: WatchHint): void => {
    queue.push(hint)
    wake?.()
  }
  let cancelPoll: (() => void) | undefined
  const poll = (): void => {
    if (cancelPoll !== undefined) return
    const tick = (): void => {
      cancelPoll = after(pollMs, () => {
        push({})
        tick()
      })
    }
    tick()
    stops.push(() => cancelPoll?.())
  }
  // An offline host ends the stream only when it comes online; an online one also when it drops.
  for (const host of hosts) {
    void host.ready.then(() => {
      if (done) return
      stops.push(host.onChange(finish))
      if (host.state() !== "online") return
      if (!host.watches()) poll()
      stops.push(
        host.subscribe(
          "worktrees.watch",
          [],
          (hint) => (hint === null ? finish() : push(hint as WatchHint)),
          finish,
        ),
      )
    })
  }
  const next = async (): Promise<IteratorResult<WatchHint>> => {
    for (;;) {
      const hint = queue.shift()
      if (hint !== undefined) return { value: hint, done: false }
      if (done) return { value: undefined, done: true }
      await new Promise<void>((resolve) => (wake = resolve))
      wake = undefined
    }
  }
  return {
    next,
    return: async () => {
      finish()
      return { value: undefined, done: true }
    },
  }
}

type Exec = (argv: readonly string[], cwd: string) => Promise<ExecResult>

export interface HostedWorkspace {
  readonly worktrees: WorktreesAdapter
  readonly services: ServicesAdapter
  readonly actions: ActionsAdapter
  readonly reads: RoutedReads
  /** A command in a worktree, run by the host process that serves it. */
  readonly exec: Exec
  readonly signal: SignalCommand
  /** `local`, with the reads and writes of a gate page run by the host process that serves the worktree. */
  readonly ui: (local: UiHostOps) => UiHostOps
  /** Why `next` cannot be applied without a restart: it moves a project to another host. */
  readonly reloadRefusal: (next: WorkspaceSettings) => string | undefined
  /** One per host that is offline. */
  readonly banners: () => readonly Banner[]
  /** Whether a host process serves the project. */
  readonly onHost: (project: string) => boolean
  /** The project's host, when it is offline. */
  readonly offlineHost: (project: string) => string | undefined
  /** Calls `changed` each time a host goes online or offline. */
  readonly onHostChange: (changed: (host: string, online: boolean) => void) => void
  /** Whether the host process of the host is offline. */
  readonly offline: (host: string) => boolean
  readonly close: () => void
}

/** Each project on a host, with what reaches that host. */
const hostRouting = (settings: WorkspaceSettings): string =>
  JSON.stringify(
    Object.entries(settings.projects ?? {})
      .filter(([, p]) => p.host !== undefined)
      .map(([id]) => {
        const host = servedHosts(settings).get(hostOf(settings, id))
        return [id, host?.name, host && remoteArgv(host), host?.roots]
      })
      .sort(([a], [b]) => String(a).localeCompare(String(b))),
  )

/** The services options a host process gets in its `hello`. */
const hostServices = (settings: WorkspaceSettings, host: string): HostServices => ({
  ...settings.services,
  projects: Object.fromEntries(
    Object.entries(settings.projects ?? {}).flatMap(([id, p]) =>
      p.services !== undefined && hostOf(settings, id) === host ? [[id, p.services]] : [],
    ),
  ),
})

const servicesOf = (settings: WorkspaceSettings): string =>
  JSON.stringify([...servedHosts(settings).keys()].map((h) => hostServices(settings, h)))

/** The paths no host process serves: the supervisor reads none of them itself. */
const unserved = (kind: string, path: string): Error =>
  failureOf(kind, `no host process serves ${path}`)

/**
 * The adapters and reads of the supervisor, each project served by the host
 * process of its host: one on the box for the projects without a host, one
 * per host a project names, a local child process on the box and over ssh or
 * the machine's command elsewhere.
 */
export const hostedWorkspace = (deps: {
  readonly settings: WorkspaceSettings
  /** The workspace root: `<root>/*` is a host's default root. */
  readonly root: string
  readonly connect: (host: ServedHost) => HostLink
  readonly after: (ms: number, run: () => void) => () => void
  readonly log: (line: string) => void
}): HostedWorkspace => {
  const { settings } = deps
  const routing = hostRouting(settings)
  const serviceOptions = servicesOf(settings)
  const reloadRefusal = (next: WorkspaceSettings): string | undefined =>
    hostRouting(next) !== routing
      ? "a change to a project's host takes a restart of gtd workspace"
      : servicesOf(next) !== serviceOptions
        ? "a change to the services options takes a restart of gtd workspace"
        : undefined
  const served = servedHosts(settings)
  const named = new Set([
    ...Object.keys(settings.projects ?? {}).map((id) => hostOf(settings, id)),
    BOX_HOST,
  ])
  const connections = new Map<string, HostConnection>()
  for (const name of named) {
    const host = served.get(name)!
    connections.set(
      name,
      hostConnection({
        name,
        open: () => deps.connect(host),
        hello: {
          version: HOST_PROTOCOL,
          roots: host.roots ?? [`${deps.root}/*`],
          services: hostServices(settings, name),
        },
        after: deps.after,
        log: deps.log,
      }),
    )
  }

  const byProject = (project: string): HostConnection => connections.get(hostOf(settings, project))!
  /** Each path listed (main checkouts, worktrees), with its project. */
  const paths = new Map<string, string>()
  const learn = (project: string, path: string): void => void paths.set(path, project)
  /** The host of the project of the deepest listed path that holds `path`, as paths may nest across machines. */
  const byPath = (path: string): HostConnection | undefined => {
    let found: string | undefined
    for (const known of paths.keys()) {
      if (path !== known && !path.startsWith(`${known}/`)) continue
      // Stryker disable next-line EqualityOperator: two listed paths of one length that both hold `path` are the same path
      if (found === undefined || known.length > found.length) found = known
    }
    return found === undefined ? undefined : byProject(paths.get(found)!)
  }

  /** A method the project's host process runs. */
  const perProject =
    <A extends readonly unknown[], R>(kind: string, seen?: (project: string, value: R) => void) =>
    async (project: string, ...rest: A): Promise<R> => {
      const value = (await byProject(project).call(kind, [project, ...rest])) as R
      seen?.(project, value)
      return value
    }
  /** A read the host process that serves `path` runs; `failed` answers for one that cannot. */
  const perPath =
    <A extends readonly unknown[], R>(
      kind: string,
      /** Which argument is the path. */
      at: number,
      failed?: (message: string) => R,
    ) =>
    (...args: A): Promise<R> => {
      const path = args[at] as string
      const connection = byPath(path)
      const reply =
        connection === undefined
          ? Promise.reject(unserved(kind, path))
          : (connection.call(kind, args) as Promise<R>)
      return failed === undefined
        ? reply
        : reply.catch((error: unknown) =>
            failed(error instanceof Error ? error.message : String(error)),
          )
    }
  const spawnFailed = (message: string) => ({
    status: null,
    stdout: "",
    stderr: "",
    spawnError: message,
  })

  const known = new Map<string, readonly Project[]>()
  const pollMs = durationMs(settings.pollEvery ?? DEFAULT_POLL)
  const ownedBy = (name: string, project: string): boolean => hostOf(settings, project) === name

  const worktrees: WorktreesAdapter = {
    projects: async () => {
      const listed = await Promise.all(
        [...connections].map(async ([name, connection]) => {
          try {
            await connection.ready
            const found = (
              (await connection.call(
                "worktrees.projects",
                [],
                HELLO_TIMEOUT_MS,
              )) as readonly Project[]
            ).filter((p) => ownedBy(name, p.id))
            known.set(name, found)
            for (const p of found) learn(p.id, p.path)
          } catch {
            // An offline host keeps its projects: each fails its list, not the workspace.
          }
          return known.get(name) ?? []
        }),
      )
      return listed.flat()
    },
    list: perProject("worktrees.list", (project, found: readonly Worktree[]) => {
      for (const w of found) learn(project, w.path)
    }),
    create: perProject("worktrees.create", learn),
    claim: perProject("worktrees.claim"),
    remove: perProject("worktrees.remove"),
    switch: perProject("worktrees.switch", learn),
    unpushed: perProject("worktrees.unpushed"),
    own: perProject("worktrees.own"),
    disown: perProject("worktrees.disown"),
    branches: perProject("worktrees.branches"),
    claims: perProject("worktrees.claims"),
    refresh: perProject("worktrees.refresh"),
    watch: () => ({
      [Symbol.asyncIterator]: () => mergedWatch([...connections.values()], pollMs, deps.after),
    }),
  }

  const services: ServicesAdapter = {
    list: perProject("services.list"),
    up: perProject("services.up"),
    down: perProject("services.down"),
    idle: perProject("services.idle"),
    hold: perProject("services.hold"),
    held: perProject("services.held"),
  }

  const offline = (name: string): boolean => connections.get(name)?.state() === "offline"

  return {
    worktrees,
    services,
    actions: {
      list: perPath("actions.list", 0),
      argv: perPath("actions.argv", 0),
    },
    reads: {
      next: perPath("next", 0, spawnFailed),
      branchHistory: perPath("branchHistory", 0, spawnFailed),
      // A host that cannot answer reads as changed: its worktrees are read again once it can.
      fingerprint: perPath("fingerprint", 0, (message) => message),
      oneShot: perPath("oneShot", 1, (message) => ({
        status: 255,
        stdout: "",
        stderr: `${message}\n`,
      })),
      readFile: perPath("readFile", 0, () => undefined),
      // An action runs as long as it takes: a deadline would stop following a child that still runs.
      runAction: (argv, worktree, env) => {
        const connection = byPath(worktree)
        return connection === undefined
          ? Promise.reject(unserved("runAction", worktree))
          : (connection.call("runAction", [argv, worktree, env], null) as Promise<ExecResult>)
      },
      watchFile: (file, changed) => {
        const connection = byPath(file)
        return connection === undefined
          ? () => {}
          : connection.subscribe(
              "watchFile",
              [file],
              () => void changed(),
              () => {},
            )
      },
    },
    exec: perPath<[readonly string[], string], ExecResult>("oneShot", 1),
    signal: perPath<[string, Delivery], ExecResult>("signal", 0),
    ui: (here) => {
      const routed: HostUi = {
        run: perPath("ui.run", 0, spawnFailed),
        headSha: perPath("ui.headSha", 0, () => undefined),
        readLocalGtdVersion: perPath("ui.readLocalGtdVersion", 0, () => undefined),
        readFile: perPath("ui.readFile", 0, () => ({
          kind: "unreadable" as const,
        })),
        writeFile: perPath("ui.writeFile", 0),
      }
      return { ...here, ...routed }
    },
    reloadRefusal,
    banners: () =>
      [...connections.keys()].filter(offline).map((name) => {
        const host = served.get(name)!
        return {
          kind: "hostOffline" as const,
          message: `host ${name} is offline: ${(remoteArgv(host) ?? ["gtd", "workspace", "host"]).join(" ")} does not answer`,
        }
      }),
    onHost: (project) => remoteArgv(served.get(hostOf(settings, project))!) !== undefined,
    offlineHost: (project) => {
      const name = hostOf(settings, project)
      return offline(name) ? name : undefined
    },
    onHostChange: (changed) => {
      for (const [name, connection] of connections)
        connection.onChange(() => changed(name, connection.state() === "online"))
    },
    offline,
    close: () => {
      for (const connection of connections.values()) connection.close()
    },
  }
}
