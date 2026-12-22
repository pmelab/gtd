import {
  AdapterError,
  durationMs,
  type ActionsAdapter,
  type ExecResult,
  type HostSettings,
  type Project,
  type ServicesAdapter,
  type WatchHint,
  type WorkspaceSettings,
  type WorktreesAdapter,
} from "../workspace/index.js"
import type { UiHostOps } from "../ui/index.js"
import {
  HOST_PROTOCOL,
  type HostFailure,
  type HostHello,
  type HostMessage,
  type HostReads,
  type HostUi,
} from "./HostServer.js"
import type { SignalCommand } from "./Signals.js"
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
      () => {
        cancelHello()
        retryMs = FIRST_RETRY_MS
        deps.log(`host ${deps.name}: online\n`)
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

/** Hints from the local stream and every online host; it ends when a host goes online or offline. */
const mergedWatch = (
  local: AsyncIterable<WatchHint>,
  hosts: readonly HostConnection[],
): AsyncIterator<WatchHint> => {
  const queue: WatchHint[] = []
  let done = false
  let wake: (() => void) | undefined
  const stops: (() => void)[] = []
  const finish = (): void => {
    if (done) return
    done = true
    for (const stop of stops) stop()
    void stream.return?.()
    wake?.()
  }
  const push = (hint: WatchHint): void => {
    queue.push(hint)
    wake?.()
  }
  const stream = local[Symbol.asyncIterator]()
  // An offline host ends the stream only when it comes online; an online one also when it drops.
  for (const host of hosts) {
    void host.ready.then(() => {
      if (done) return
      stops.push(host.onChange(finish))
      stops.push(host.subscribe("worktrees.watch", [], (hint) => push(hint as WatchHint), finish))
    })
  }
  void (async () => {
    try {
      for (let r = await stream.next(); !r.done && !done; r = await stream.next()) push(r.value)
    } catch {
      // Ends like a finished stream: the snapshot watches again.
    }
    finish()
  })()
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

/** For a local adapter without `watch`: a hint for every project each `ms`, as polling reads them. */
const polling = (
  ms: number,
  after: (ms: number, run: () => void) => () => void,
): AsyncIterable<WatchHint> => ({
  [Symbol.asyncIterator]: () => {
    let cancel = (): void => {}
    return {
      next: () =>
        new Promise<IteratorResult<WatchHint>>((resolve) => {
          cancel = after(ms, () => resolve({ value: {}, done: false }))
        }),
      return: async () => {
        cancel()
        return { value: undefined, done: true }
      },
    }
  },
})

type Exec = (argv: readonly string[], cwd: string) => Promise<ExecResult>

export interface HostedWorkspace {
  readonly worktrees: WorktreesAdapter
  readonly services: ServicesAdapter
  readonly actions: ActionsAdapter
  readonly reads: RoutedReads
  /** `local`, with a worktree of a project on a host run there. */
  readonly exec: (local: Exec) => Exec
  readonly signal: (local: SignalCommand) => SignalCommand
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
  readonly close: () => void
}

/** The argv whose stdio is the host's `gtd workspace host`, when the host is remote. */
const hostArgv = (host: HostSettings | undefined): readonly string[] | undefined =>
  host?.command ??
  (host?.ssh === undefined ? undefined : ["ssh", host.ssh, "gtd", "workspace", "host"])

/** Each project on a host, with what reaches that host. */
const hostRouting = (settings: WorkspaceSettings): string =>
  JSON.stringify(
    Object.entries(settings.projects ?? {})
      .filter(([, p]) => p.host !== undefined)
      .map(([id, { host }]) => [
        id,
        host,
        hostArgv(settings.hosts?.[host!]),
        settings.hosts?.[host!]?.roots,
      ])
      .sort(([a], [b]) => String(a).localeCompare(String(b))),
  )

/**
 * The adapters and reads of the supervisor, with each project on a host with
 * an `ssh` target or a `command` served by that host's process. Without such a project, they
 * are the local ones, unchanged.
 */
export const hostedWorkspace = (deps: {
  readonly settings: WorkspaceSettings
  /** The workspace root: `<root>/*` is a host's default root. */
  readonly root: string
  /** Spawns the argv whose stdio is the host process. */
  readonly connect: (argv: readonly string[]) => HostLink
  readonly after: (ms: number, run: () => void) => () => void
  readonly log: (line: string) => void
  readonly worktrees: WorktreesAdapter
  readonly services: ServicesAdapter
  readonly actions: ActionsAdapter
  readonly reads: RoutedReads
}): HostedWorkspace => {
  const { settings } = deps
  const routing = hostRouting(settings)
  const reloadRefusal = (next: WorkspaceSettings): string | undefined =>
    hostRouting(next) === routing
      ? undefined
      : "a change to a project's host takes a restart of gtd workspace"
  const connections = new Map<string, HostConnection>()
  for (const project of Object.values(settings.projects ?? {})) {
    const name = project.host
    const host = name === undefined ? undefined : settings.hosts?.[name]
    const argv = hostArgv(host)
    if (name === undefined || argv === undefined || connections.has(name)) continue
    connections.set(
      name,
      hostConnection({
        name,
        open: () => deps.connect(argv),
        hello: {
          version: HOST_PROTOCOL,
          roots: host!.roots ?? [`${deps.root}/*`],
        },
        after: deps.after,
        log: deps.log,
      }),
    )
  }
  if (connections.size === 0) {
    const { worktrees, services, actions, reads } = deps
    return {
      worktrees,
      services,
      actions,
      reads,
      exec: (local) => local,
      signal: (local) => local,
      ui: (local) => local,
      reloadRefusal,
      banners: () => [],
      onHost: () => false,
      offlineHost: () => undefined,
      onHostChange: () => {},
      close: () => {},
    }
  }

  const byProject = (project: string): HostConnection | undefined => {
    const name = settings.projects?.[project]?.host
    return name === undefined ? undefined : connections.get(name)
  }
  /** Each path listed (main checkouts, worktrees, here or on a host), with its project. */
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

  /** A method that runs on the project's host, else on the local adapter, which may lack it. */
  const perProject = <A extends readonly unknown[], R>(
    kind: string,
    local: ((project: string, ...rest: A) => Promise<R>) | undefined,
    seen?: (project: string, value: R) => void,
  ) => {
    const here =
      local ??
      (async () => {
        throw failureOf(kind, `the local adapter has no ${kind}`)
      })
    return async (project: string, ...rest: A): Promise<R> => {
      const connection = byProject(project)
      const value =
        connection === undefined
          ? await here(project, ...rest)
          : ((await connection.call(kind, [project, ...rest])) as R)
      seen?.(project, value)
      return value
    }
  }
  /** A method the local adapter lacks stays absent: only `create`, `claim` and `remove` must reach a host. */
  const optional = <A extends readonly unknown[], R>(
    kind: string,
    local: ((project: string, ...rest: A) => Promise<R>) | undefined,
    seen?: (project: string, value: R) => void,
  ) => (local === undefined ? undefined : perProject(kind, local, seen))
  /** A read that runs on the host whose worktree holds `path`, else here; `failed` answers for a host that cannot. */
  const perPath =
    <A extends readonly unknown[], R>(
      kind: string,
      local: (...args: A) => Promise<R>,
      /** Which argument is the path. */
      at: number,
      failed?: (message: string) => R,
    ) =>
    (...args: A): Promise<R> => {
      const connection = byPath(args[at] as string)
      if (connection === undefined) return local(...args)
      const reply = connection.call(kind, args) as Promise<R>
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
  const local = deps.worktrees
  /** The methods that are there: an absent one is no key, not `undefined`. */
  const present = <T extends object>(value: T): { [K in keyof T]?: Exclude<T[K], undefined> } =>
    Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as {
      [K in keyof T]?: Exclude<T[K], undefined>
    }
  const bound = <F>(method: F | undefined): F | undefined =>
    (method as ((...args: unknown[]) => unknown) | undefined)?.bind(local) as F | undefined
  const pollMs = durationMs(settings.pollEvery ?? DEFAULT_POLL)

  const worktrees: WorktreesAdapter = {
    projects: async () => {
      const here = (await local.projects()).filter((p) => byProject(p.id) === undefined)
      for (const p of here) learn(p.id, p.path)
      const remote = await Promise.all(
        [...connections].map(async ([name, connection]) => {
          try {
            await connection.ready
            const found = (
              (await connection.call(
                "worktrees.projects",
                [],
                HELLO_TIMEOUT_MS,
              )) as readonly Project[]
            ).filter((p) => settings.projects?.[p.id]?.host === name)
            known.set(name, found)
            for (const p of found) learn(p.id, p.path)
          } catch {
            // An offline host keeps its projects: each fails its list, not the workspace.
          }
          return known.get(name) ?? []
        }),
      )
      return [...here, ...remote.flat()]
    },
    list: perProject("worktrees.list", bound(local.list), (project, found) => {
      for (const w of found) learn(project, w.path)
    }),
    create: perProject("worktrees.create", bound(local.create), learn),
    claim: perProject("worktrees.claim", bound(local.claim)),
    remove: perProject("worktrees.remove", bound(local.remove)),
    ...present({
      switch: optional("worktrees.switch", bound(local.switch), learn),
      unpushed: optional("worktrees.unpushed", bound(local.unpushed)),
      own: optional("worktrees.own", bound(local.own)),
      disown: optional("worktrees.disown", bound(local.disown)),
      branches: optional("worktrees.branches", bound(local.branches)),
      claims: optional("worktrees.claims", bound(local.claims)),
      refresh: optional("worktrees.refresh", bound(local.refresh)),
    }),
    watch: () => ({
      [Symbol.asyncIterator]: () =>
        mergedWatch(
          local.watch === undefined ? polling(pollMs, deps.after) : local.watch.call(local),
          [...connections.values()],
        ),
    }),
  }

  const services = deps.services
  const hostedServices: ServicesAdapter = {
    list: perProject("services.list", services.list.bind(services)),
    up: perProject("services.up", services.up.bind(services)),
    down: perProject("services.down", services.down.bind(services)),
    ...present({
      idle: optional("services.idle", services.idle?.bind(services)),
      hold: optional("services.hold", services.hold?.bind(services)),
      held: optional("services.held", services.held?.bind(services)),
    }),
  }

  const actions = deps.actions
  const reads = deps.reads

  return {
    worktrees,
    services: hostedServices,
    actions: {
      list: perPath("actions.list", actions.list.bind(actions), 0),
      argv: perPath("actions.argv", actions.argv.bind(actions), 0),
    },
    reads: {
      next: perPath("next", reads.next, 0, spawnFailed),
      branchHistory: perPath("branchHistory", reads.branchHistory, 0, spawnFailed),
      // A host that cannot answer reads as changed: its worktrees are read again once it can.
      fingerprint: perPath("fingerprint", reads.fingerprint, 0, (message) => message),
      oneShot: perPath("oneShot", reads.oneShot, 1, (message) => ({
        status: 255,
        stdout: "",
        stderr: `${message}\n`,
      })),
      readFile: perPath("readFile", reads.readFile, 0, () => undefined),
      // An action runs as long as it takes: a deadline would stop following a child that still runs.
      runAction: (argv, worktree, env) => {
        const connection = byPath(worktree)
        return connection === undefined
          ? reads.runAction(argv, worktree, env)
          : (connection.call("runAction", [argv, worktree, env], null) as Promise<ExecResult>)
      },
      watchFile: (file, changed) => {
        const connection = byPath(file)
        return connection === undefined
          ? reads.watchFile(file, changed)
          : connection.subscribe(
              "watchFile",
              [file],
              () => void changed(),
              () => {},
            )
      },
    },
    exec: (here) => perPath("oneShot", here, 1),
    signal: (here) => perPath("signal", here, 0),
    ui: (here) => {
      const routed: HostUi = {
        run: perPath("ui.run", here.run, 0, spawnFailed),
        headSha: perPath("ui.headSha", here.headSha, 0, () => undefined),
        readLocalGtdVersion: perPath(
          "ui.readLocalGtdVersion",
          here.readLocalGtdVersion,
          0,
          () => undefined,
        ),
        readFile: perPath("ui.readFile", here.readFile, 0, () => ({
          kind: "unreadable" as const,
        })),
        writeFile: perPath("ui.writeFile", here.writeFile, 0),
      }
      return { ...here, ...routed }
    },
    reloadRefusal,
    banners: () =>
      [...connections]
        .filter(([, c]) => c.state() === "offline")
        .map(([name]) => ({
          kind: "hostOffline" as const,
          message: `host ${name} is offline: ${hostArgv(settings.hosts![name])!.join(" ")} does not answer`,
        })),
    onHost: (project) => byProject(project) !== undefined,
    offlineHost: (project) => {
      const name = settings.projects?.[project]?.host
      return name !== undefined && connections.get(name)?.state() === "offline" ? name : undefined
    },
    onHostChange: (changed) => {
      for (const [name, connection] of connections)
        connection.onChange(() => changed(name, connection.state() === "online"))
    },
    close: () => {
      for (const connection of connections.values()) connection.close()
    },
  }
}
