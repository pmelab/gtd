import { Effect } from "effect"
import type {
  ActionsAdapter,
  ExecResult,
  ProjectServices,
  ServicesAdapter,
  WatchHint,
  Worktree,
  WorkspaceServices,
  WorktreesAdapter,
} from "../workspace/index.js"
import { UiHost, type SpawnOutcome, type UiHostOps } from "../ui/index.js"
import { eachLine } from "./Lines.js"
import { SupervisorHost } from "./Ports.js"
import { signalCommand, type Delivery } from "./Signals.js"

/** Bumped when a message changes shape; `hello` refuses any other version. */
export const SPACE_PROTOCOL = 4

/** The options of the space's services adapter: the workspace's `services`, and the stack of each of the space's projects that has one. */
export interface SpaceServices extends WorkspaceServices {
  readonly projects?: Readonly<Record<string, ProjectServices & { readonly kit?: string }>>
}

/** The first request: the protocol version, where the space's projects are, and their services. */
export interface SpaceHello {
  readonly version: number
  readonly roots: readonly string[]
  readonly services?: SpaceServices
}

/** The reads the supervisor makes beside the adapters, run on the space. */
export interface SpaceReads {
  readonly next: (worktree: string) => Promise<SpawnOutcome>
  readonly branchHistory: (worktree: string) => Promise<SpawnOutcome>
  readonly fingerprint: (worktree: string) => Promise<string>
  readonly readFile: (path: string) => Promise<string | undefined>
  readonly isPidAlive: (pid: number) => boolean
  readonly oneShot: (argv: readonly string[], worktree: string) => Promise<ExecResult>
  readonly runAction: (
    argv: readonly string[],
    worktree: string,
    env: Readonly<Record<string, string>>,
  ) => Promise<ExecResult>
  readonly watchFile: (file: string, changed: () => Promise<void>) => () => void
}

/** What a gate page reads and writes in a worktree. */
export type SpaceUi = Pick<
  UiHostOps,
  "run" | "headSha" | "readLocalGtdVersion" | "readFile" | "readMedia" | "writeFile"
>

/** What `gtd workspace serve` serves, made once `hello` names the roots. */
export interface SpaceSide {
  readonly worktrees: WorktreesAdapter
  readonly services: ServicesAdapter
  readonly actions: ActionsAdapter
  readonly reads: SpaceReads
  readonly ui: SpaceUi
  /** Calls `changed` when the worktree's `.gtd/` changes; the result stops watching. */
  readonly watchGtd: (worktree: string, changed: () => void) => () => void
}

/** A request; `args` are the arguments of the adapter method or read that `kind` names. */
interface SpaceRequest {
  readonly id: number
  readonly kind: string
  readonly args?: readonly unknown[]
}

export interface SpaceFailure {
  readonly message: string
  readonly adapter?: string
  readonly op?: string
}

/** A reply ends a request; an event belongs to the subscription its request opened. */
export type SpaceMessage =
  | { readonly id: number | null; readonly ok: true; readonly value?: unknown }
  | {
      readonly id: number | null
      readonly ok: false
      readonly error: SpaceFailure
    }
  | { readonly id: number; readonly event: unknown }

const failureOf = (error: unknown): SpaceFailure => {
  if (typeof error !== "object" || error === null) return { message: String(error) }
  const { message, adapter, op } = error as Partial<Record<string, unknown>>
  return {
    message: typeof message === "string" ? message : JSON.stringify(error),
    ...(typeof adapter === "string" ? { adapter } : {}),
    ...(typeof op === "string" ? { op } : {}),
  }
}

const GROUPS = ["worktrees", "services", "actions", "ui"] as const

const methodOf = (
  side: SpaceSide,
  kind: string,
): ((...args: readonly unknown[]) => unknown) | undefined => {
  const dot = kind.indexOf(".")
  const group = dot < 0 ? "reads" : kind.slice(0, dot)
  const name = kind.slice(dot + 1)
  if (group !== "reads" && !(GROUPS as readonly string[]).includes(group)) return undefined
  const target = side[group as (typeof GROUPS)[number] | "reads"] as unknown as Record<
    string,
    unknown
  >
  // Own members only: `constructor` and the like are no request kinds.
  const method = Object.hasOwn(target, name) ? target[name] : undefined
  return typeof method === "function"
    ? (...args) => (method as (...a: unknown[]) => unknown).apply(target, [...args])
    : undefined
}

/**
 * One connection's requests, one JSON line each. `open` makes the adapters once
 * `hello` names the roots; a bad line, an unknown kind or another protocol
 * version gets an error reply, never an exception.
 */
export const serveSpace = (
  open: (hello: SpaceHello) => SpaceSide,
  write: (message: SpaceMessage) => void,
): { readonly line: (text: string) => void; readonly close: () => void } => {
  let side: SpaceSide | undefined
  const subscriptions = new Map<number, () => void>()
  const gtdWatches = new Map<string, () => void>()
  /** The paths each project listed last. */
  const listed = new Map<string, ReadonlySet<string>>()
  const hinted = new Set<(hint: WatchHint) => void>()

  const unwatchGtd = (path: string): void => {
    gtdWatches.get(path)?.()
    gtdWatches.delete(path)
  }

  // A worktree gone from the list loses its watch, so one made again at its path gets a fresh one.
  const watchListed = (project: string, worktrees: readonly Worktree[]): void => {
    const paths = new Set(worktrees.map((w) => w.path))
    // Stryker disable next-line ArrayDeclaration: unwatching a path that has no watch does nothing
    for (const path of listed.get(project) ?? []) if (!paths.has(path)) unwatchGtd(path)
    listed.set(project, paths)
    for (const path of paths) {
      if (gtdWatches.has(path)) continue
      gtdWatches.set(
        path,
        side!.watchGtd(path, () => {
          for (const hint of hinted) hint({ project })
        }),
      )
    }
  }

  const watchHints = (id: number): (() => void) => {
    const send = (hint: WatchHint): void => write({ id, event: hint })
    hinted.add(send)
    const stream = side!.worktrees.watch?.()[Symbol.asyncIterator]()
    let stopped = false
    void (async () => {
      if (stream === undefined) return
      try {
        for (let r = await stream.next(); !r.done; r = await stream.next()) send(r.value)
      } catch {
        // Ends like a finished stream.
      }
      // A `null` event ends the box's watch: it watches again and reads everything.
      if (!stopped) write({ id, event: null })
    })()
    return () => {
      stopped = true
      hinted.delete(send)
      void stream?.return?.()
    }
  }

  const hello = (args: readonly unknown[]): unknown => {
    const asked = args[0] as Partial<SpaceHello> | undefined
    if (asked?.version !== SPACE_PROTOCOL) {
      throw new Error(
        `protocol version ${String(asked?.version)} is not this space's ${SPACE_PROTOCOL}: install the same gtd on both`,
      )
    }
    side ??= open({
      version: SPACE_PROTOCOL,
      roots: asked.roots ?? [],
      ...(asked.services === undefined ? {} : { services: asked.services }),
    })
    // Without a watch, the box polls this space's projects.
    return { version: SPACE_PROTOCOL, watches: side.worktrees.watch !== undefined }
  }

  /** The requests that open or end a subscription instead of calling a method. */
  const subscribing: Readonly<Record<string, (id: number, args: readonly unknown[]) => void>> = {
    unwatch: (_id, [subscription]) => {
      subscriptions.get(subscription as number)?.()
      subscriptions.delete(subscription as number)
    },
    watchFile: (id, [file]) =>
      void subscriptions.set(
        id,
        side!.reads.watchFile(file as string, async () => write({ id, event: null })),
      ),
    "worktrees.watch": (id) => void subscriptions.set(id, watchHints(id)),
  }

  const answer = async ({ id, kind, args = [] }: SpaceRequest): Promise<unknown> => {
    if (kind === "hello") return hello(args)
    if (side === undefined) throw new Error(`${kind}: send hello first`)
    if (kind === "signal") {
      return signalCommand(side.reads.oneShot)(args[0] as string, args[1] as Delivery)
    }
    if (Object.hasOwn(subscribing, kind)) {
      subscribing[kind]!(id, args)
      return undefined
    }
    const method = methodOf(side, kind)
    if (method === undefined) throw new Error(`unknown request kind: ${kind}`)
    const value = await method(...args)
    if (kind === "worktrees.list") watchListed(args[0] as string, value as Worktree[])
    if (kind === "worktrees.remove") unwatchGtd(args[1] as string)
    return value
  }

  return {
    line: (text) => {
      let request: SpaceRequest
      try {
        request = JSON.parse(text) as SpaceRequest
        if (typeof request.id !== "number" || typeof request.kind !== "string") throw new Error()
      } catch {
        write({
          id: null,
          ok: false,
          error: { message: `not a request: ${text}` },
        })
        return
      }
      answer(request).then(
        (value) => write({ id: request.id, ok: true, value }),
        (error: unknown) => write({ id: request.id, ok: false, error: failureOf(error) }),
      )
    },
    close: () => {
      for (const stop of [...subscriptions.values(), ...gtdWatches.values()]) stop()
    },
  }
}

/** `gtd workspace serve`: serves stdin's requests on stdout until stdin ends. */
export const runServeCommand = (
  input: NodeJS.ReadableStream,
  output: NodeJS.WritableStream,
): Effect.Effect<void, never, SupervisorHost | UiHost> =>
  Effect.gen(function* () {
    const host = yield* SupervisorHost
    const ui = yield* UiHost
    const served = serveSpace(
      ({ roots, services }) => ({
        worktrees: host.defaultWorktrees(roots),
        services: host.defaultServices(services),
        actions: host.defaultActions(),
        reads: host,
        ui,
        watchGtd: host.watchGtd,
      }),
      (message) => void output.write(`${JSON.stringify(message)}\n`),
    )
    // A signal interrupts this fiber before stdin ends: the cleanup must run then too.
    yield* Effect.callback<void>((resume) => {
      eachLine(input, served.line, () => resume(Effect.void))
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          served.close()
          host.stopActions()
        }),
      ),
    )
  })
