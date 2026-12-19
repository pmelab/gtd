import {
  AdapterError,
  type ActionsAdapter,
  type Project,
  type ServicesAdapter,
  type WatchHint,
  type WorkspaceSettings,
  type WorktreesAdapter,
} from "../workspace/index.js"
import {
  HOST_PROTOCOL,
  type HostFailure,
  type HostHello,
  type HostMessage,
  type HostReads,
} from "./HostServer.js"
import type { Banner } from "./Snapshot.js"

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

interface HostConnection {
  readonly state: () => HostState
  /** Settles once the first connection is online or has ended. */
  readonly ready: Promise<void>
  readonly call: (kind: string, args: readonly unknown[]) => Promise<unknown>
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
    ? new AdapterError({ adapter: failure.adapter, op: failure.op, message: failure.message })
    : new Error(failure.message)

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

  const offline = (kind: string): Error => {
    const dot = kind.indexOf(".")
    const message = `host ${deps.name} is offline`
    // Stryker disable next-line EqualityOperator: no kind starts with "."
    return dot < 0
      ? new Error(message)
      : new AdapterError({ adapter: kind.slice(0, dot), op: kind.slice(dot + 1), message })
  }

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

  const request = (
    kind: string,
    args: readonly unknown[],
  ): { id: number; reply: Promise<unknown> } => {
    const id = ++lastId
    const reply = new Promise<unknown>((resolve, reject) => {
      if (link === undefined) return reject(offline(kind))
      pending.set(id, { resolve, reject })
      link.send(JSON.stringify({ id, kind, args }))
    })
    return { id, reply }
  }

  const connect = (): void => {
    const opened = deps.open()
    link = opened
    let ended = false
    opened.listen(receive, (reason) => {
      if (ended) return
      ended = true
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
    })
    request("hello", [deps.hello]).reply.then(
      () => {
        retryMs = FIRST_RETRY_MS
        deps.log(`host ${deps.name}: online\n`)
        setState("online")
        settleReady()
      },
      (error: unknown) => {
        deps.log(`host ${deps.name}: ${error instanceof Error ? error.message : String(error)}\n`)
        opened.close()
      },
    )
  }
  connect()

  return {
    state: () => state,
    ready,
    call: (kind, args) =>
      state === "online" ? request(kind, args).reply : Promise.reject(offline(kind)),
    subscribe: (kind, args, event, ended) => {
      if (state !== "online") return () => {}
      const { id, reply } = request(kind, args)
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

export interface HostedWorkspace {
  readonly worktrees: WorktreesAdapter
  readonly services: ServicesAdapter
  readonly actions: ActionsAdapter
  readonly reads: RoutedReads
  /** One per host that is offline. */
  readonly banners: () => readonly Banner[]
  /** The name of the project's host while that host is offline. */
  readonly offline: (project: string) => string | undefined
  /** Calls `changed` each time a host goes online or offline. */
  readonly onHostChange: (changed: (host: string, online: boolean) => void) => void
  readonly close: () => void
}

/**
 * The adapters and reads of the supervisor, with each project on a host with
 * an `ssh` target served by that host's process. Without such a project, they
 * are the local ones, unchanged.
 */
export const hostedWorkspace = (deps: {
  readonly settings: WorkspaceSettings
  /** The workspace root: `<root>/*` is a host's default root. */
  readonly root: string
  readonly connect: (ssh: string) => HostLink
  readonly after: (ms: number, run: () => void) => () => void
  readonly log: (line: string) => void
  readonly worktrees: WorktreesAdapter
  readonly services: ServicesAdapter
  readonly actions: ActionsAdapter
  readonly reads: RoutedReads
}): HostedWorkspace => {
  const { settings } = deps
  const connections = new Map<string, HostConnection>()
  for (const project of Object.values(settings.projects ?? {})) {
    const name = project.host
    const host = name === undefined ? undefined : settings.hosts?.[name]
    if (name === undefined || host?.ssh === undefined || connections.has(name)) continue
    const ssh = host.ssh
    connections.set(
      name,
      hostConnection({
        name,
        open: () => deps.connect(ssh),
        hello: { version: HOST_PROTOCOL, roots: host.roots ?? [`${deps.root}/*`] },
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
      banners: () => [],
      offline: () => undefined,
      onHostChange: () => {},
      close: () => {},
    }
  }

  const byProject = (project: string): HostConnection | undefined => {
    const name = settings.projects?.[project]?.host
    return name === undefined ? undefined : connections.get(name)
  }
  /** Each path a host reported (main checkouts, worktrees), with the host's name. */
  const paths = new Map<string, string>()
  const learn = (name: string, path: string): void => void paths.set(path, name)
  const byPath = (path: string): HostConnection | undefined => {
    for (const [known, name] of paths) {
      if (path === known || path.startsWith(`${known}/`)) return connections.get(name)
    }
    return undefined
  }
  const hostName = (connection: HostConnection): string =>
    [...connections].find(([, c]) => c === connection)![0]

  /** A method that runs on the project's host, else on the local adapter. */
  const perProject = <A extends readonly unknown[], R>(
    kind: string,
    local: ((project: string, ...rest: A) => Promise<R>) | undefined,
    seen?: (name: string, value: R) => void,
  ) =>
    local === undefined
      ? undefined
      : async (project: string, ...rest: A): Promise<R> => {
          const connection = byProject(project)
          if (connection === undefined) return local(project, ...rest)
          const value = (await connection.call(kind, [project, ...rest])) as R
          seen?.(hostName(connection), value)
          return value
        }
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
  const optional = <K extends keyof WorktreesAdapter>(key: K, value: unknown) =>
    (value === undefined ? {} : { [key]: value }) as Partial<Pick<WorktreesAdapter, K>>

  const worktrees: WorktreesAdapter = {
    projects: async () => {
      const here = (await local.projects()).filter((p) => byProject(p.id) === undefined)
      const remote = await Promise.all(
        [...connections].map(async ([name, connection]) => {
          try {
            await connection.ready
            const found = (
              (await connection.call("worktrees.projects", [])) as readonly Project[]
            ).filter((p) => settings.projects?.[p.id]?.host === name)
            known.set(name, found)
            for (const p of found) learn(name, p.path)
          } catch {
            // An offline host keeps its projects: each fails its list, not the workspace.
          }
          return known.get(name) ?? []
        }),
      )
      return [...here, ...remote.flat()]
    },
    list: perProject("worktrees.list", local.list, (name, found) => {
      for (const w of found) learn(name, w.path)
    })!,
    ...optional(
      "create",
      perProject("worktrees.create", local.create, (name, path: string) => learn(name, path)),
    ),
    ...optional(
      "switch",
      perProject("worktrees.switch", local.switch, (name, path: string) => learn(name, path)),
    ),
    ...optional("unpushed", perProject("worktrees.unpushed", local.unpushed)),
    ...optional("claim", perProject("worktrees.claim", local.claim)),
    ...optional("own", perProject("worktrees.own", local.own)),
    ...optional("disown", perProject("worktrees.disown", local.disown)),
    ...optional("branches", perProject("worktrees.branches", local.branches)),
    ...optional("claims", perProject("worktrees.claims", local.claims)),
    ...optional("remove", perProject("worktrees.remove", local.remove)),
    ...optional("refresh", perProject("worktrees.refresh", local.refresh)),
    ...optional(
      "watch",
      local.watch === undefined
        ? undefined
        : () => ({
            [Symbol.asyncIterator]: () =>
              mergedWatch(local.watch!.call(local), [...connections.values()]),
          }),
    ),
  }

  const services = deps.services
  const servicesOptional = <K extends keyof ServicesAdapter>(key: K, value: unknown) =>
    (value === undefined ? {} : { [key]: value }) as Partial<Pick<ServicesAdapter, K>>
  const hostedServices: ServicesAdapter = {
    list: perProject("services.list", services.list.bind(services))!,
    up: perProject("services.up", services.up.bind(services))!,
    down: perProject("services.down", services.down.bind(services))!,
    ...servicesOptional("idle", perProject("services.idle", services.idle?.bind(services))),
    ...servicesOptional("hold", perProject("services.hold", services.hold?.bind(services))),
    ...servicesOptional("held", perProject("services.held", services.held?.bind(services))),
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
    banners: () =>
      [...connections]
        .filter(([, c]) => c.state() === "offline")
        .map(([name]) => ({
          kind: "hostOffline" as const,
          message: `host ${name} is offline: ssh ${settings.hosts![name]!.ssh} gtd workspace host does not answer`,
        })),
    offline: (project) => {
      const connection = byProject(project)
      return connection?.state() === "offline" ? hostName(connection) : undefined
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
