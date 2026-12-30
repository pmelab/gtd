import { basename, dirname } from "node:path"
import { fetchRequestHandler } from "@trpc/server/adapters/fetch"
import { Effect, type FileSystem } from "effect"
import {
  currentRest,
  humanRestOf,
  MANIFEST_PATH,
  SERVICE_WORKER_PATH,
  dashboardServiceWorker,
  dashboardManifest,
  dashboardPage,
  exposeHandler,
  gateHandler,
  UiError,
  type ExposeOptions,
  type UiHandler,
  UiHost,
  type UiListener,
  type UiOut,
  type UiShell,
} from "../ui/index.js"
import { actionRuns } from "./Actions.js"
import { autotriage } from "./Autotriage.js"
import { auditLog } from "./Audit.js"
import { findWorkspaceModule, loadWorkspace, reloadWorkspace } from "./Config.js"
import { controls, pressQueue, type Controls } from "./Controls.js"
import { dispatcher, type Dispatcher } from "./Dispatch.js"
import { driverPanes, drivers } from "./Drivers.js"
import { serveLinks } from "./Links.js"
import { gateOf, isGatePath } from "./Gate.js"
import { legLaunch, type BoxLegs } from "./Legs.js"
import { lifecycle } from "./Lifecycle.js"
import { acquireLock, stateDirectory } from "./Lock.js"
import { feedRunner, type FeedView } from "./Feeds.js"
import { statusDocument } from "./StatusDocument.js"
import { servedWorkspace } from "./Spaces.js"
import { boxMachine, machineOf, servedSpaces } from "./Machines.js"
import { SupervisorClock, SupervisorHost, UserlandTools } from "./Ports.js"
import { announceUrl, linkBase, loopbackLine, pushRoutes, startNotifications } from "./Push.js"
import { openStore } from "./Store.js"
import { branchOf, signals } from "./Signals.js"
import { titledTerminal, userView } from "./OwnedWorktree.js"
import { workspaceRouter } from "./Router.js"
import type { ProjectView } from "./Scan.js"
import { liveSnapshot, type Banner } from "./Snapshot.js"
import { notes, type Notes } from "./Notes.js"
import { detailLink, notifier, type Notifier } from "./Notify.js"
import { pauses as pausesOf, whenNoDrive, type Pauses } from "./Pauses.js"
import { reactionRunner } from "./Reactions.js"
import {
  drainSpool,
  serveSocket,
  socketPath,
  type ControlReply,
  type ControlRequest,
  type SharedProject,
} from "./Socket.js"
import { worktreeChanges } from "./WorktreeChanges.js"
import { openedPanes } from "./Panes.js"
import { worktreeStatus } from "./Status.js"
import { idleWorktrees, unfitReason } from "./Drives.js"
import type { Reaction, ServicesAdapter } from "../workspace/index.js"

// How often waits are checked for a timeout.
const TIMEOUT_CHECK_MS = 30_000

export interface WorkspaceCommand {
  readonly flags: ExposeOptions & { readonly config?: string }
  readonly cwd: string
  readonly stateHome: string
  readonly version: string
  readonly loadModule: (path: string) => Promise<Readonly<Record<string, unknown>>>
  readonly legs: BoxLegs
}

const TRPC = "/trpc"

interface ControlDeps {
  readonly noted: Notes
  readonly control: Controls
  readonly notify: Notifier
  readonly projects: () => readonly ProjectView[]
  readonly noteChanged: () => void
  /** What the dashboard shows, each worktree with its driver pane. */
  readonly shared: () => readonly SharedProject[]
  readonly pauses: Pauses
  readonly feeds: () => readonly FeedView[]
  readonly dispatch: Dispatcher
  readonly after: (ms: number, run: () => void) => () => void
  /** New worktree, as the dashboard's form makes it from the same text. */
  readonly newWorktree: (
    project: string,
    text: string,
    endpoint: string,
  ) => Promise<{ readonly path: string; readonly failure?: string }>
}

const reply = (refusal: string | undefined): ControlReply =>
  refusal === undefined ? { ok: true } : { ok: false, message: refusal }

type PauseRequest = Extract<ControlRequest, { readonly command: "pause" | "resume" }>

const isPause = (request: ControlRequest): request is PauseRequest =>
  request.command === "pause" || request.command === "resume"

type NoteRequest = Extract<ControlRequest, { readonly command: "note" }>

const noteRequest = (
  { noted, notify, projects, noteChanged }: ControlDeps,
  request: NoteRequest,
  endpoint: string,
): ControlReply => {
  const refusal = noted.note(request.worktree, request.note, endpoint)
  if (refusal !== undefined) return reply(refusal)
  noteChanged()
  if (request.note?.notify === true) notify.note(projects(), request.worktree, request.note)
  return reply(undefined)
}

const pauseRequest = async (
  { pauses, dispatch, after }: ControlDeps,
  { command, wait, ...scope }: PauseRequest,
  endpoint: string,
): Promise<ControlReply> => {
  const refusal = pauses.set(scope, command === "pause", {
    identity: "-",
    endpoint,
  })
  if (refusal !== undefined) return reply(refusal)
  if (command === "resume") await dispatch.pass()
  if (wait === true) await whenNoDrive(() => dispatch.drivesIn(scope), after)
  return reply(undefined)
}

/** One dispatcher for the socket and the spool; `endpoint` goes into the audit log. */
const controlHandler =
  (deps: ControlDeps) =>
  (endpoint: string) =>
  async (request: ControlRequest): Promise<ControlReply> => {
    if (request.command === "projects") return { ok: true, projects: deps.shared() }
    if (request.command === "paused") return { ok: true, paused: deps.pauses.list() }
    if (request.command === "status") {
      return {
        ok: true,
        status: statusDocument(deps.shared(), deps.feeds(), deps.pauses.list()),
      }
    }
    if (request.command === "note") return noteRequest(deps, request, endpoint)
    if (isPause(request)) return pauseRequest(deps, request, endpoint)
    if (request.command === "new") {
      return {
        ok: true,
        ...(await deps.newWorktree(request.project, request.text, endpoint)),
      }
    }
    const { control } = deps
    const outcome = await control.press({
      action: request.command,
      worktree: request.worktree,
      commit: request.commit,
      ...(request.now === true ? { now: true } : {}),
      endpoint,
    })
    return outcome.outcome === "accepted" ? { ok: true } : { ok: false, message: outcome.message }
  }

const asUiError = (error: unknown): UiError =>
  error instanceof UiError
    ? error
    : new UiError(error instanceof Error ? error.message : String(error))

/**
 * `gtd workspace`: the one supervisor of a workspace. It serves the Projects
 * view until a signal ends it, then closes the server and frees the lock.
 */
export const runWorkspaceCommand = (
  command: WorkspaceCommand,
  out: UiOut,
): Effect.Effect<
  void,
  UiError,
  | SupervisorHost
  | UserlandTools
  | SupervisorClock
  | UiShell
  | UiHost
  | UiListener
  | FileSystem.FileSystem
> =>
  Effect.gen(function* () {
    const host = yield* SupervisorHost
    const uiHost = yield* UiHost
    const tools = yield* UserlandTools
    const clock = yield* SupervisorClock
    const file = yield* Effect.try({
      try: () => findWorkspaceModule(command.cwd, command.flags.config),
      catch: asUiError,
    })
    const root = dirname(file)
    const directory = stateDirectory(command.stateHome, root)
    const lock = yield* Effect.try({
      try: () => acquireLock(directory, root, host.isPidAlive),
      catch: asUiError,
    })
    let closeSnapshot = (): void => {}
    let closeLifecycle = (): void => {}
    let closeReload = (): void => {}
    let closeSocket = async (): Promise<void> => {}
    let closeLinks = async (): Promise<void> => {}
    let closeSpaces = (): void => {}
    yield* Effect.gen(function* () {
      const loaded = yield* Effect.tryPromise({
        try: () => loadWorkspace(file, command.loadModule),
        catch: asUiError,
      })
      // Adapters and `ui` are built here once: a reload changes the rest.
      const { settings } = loaded
      let current = settings
      const config = () => current
      const log = (line: string): void => {
        out.write(line)
        out.flush()
      }
      let stackUp = (_path: string): void => {}
      const served = servedWorkspace({
        settings,
        root,
        connect: host.connectSpace,
        after: host.after,
        log,
        stackUp: (path) => stackUp(path),
      })
      closeSpaces = served.close
      const reads = served.reads
      // A worktree's commands, and its gate page reads, run in the space process that serves it.
      const exec = served.exec
      const gateHost = served.ui(uiHost)
      const worktrees = userView(served.worktrees)
      const terminal = titledTerminal(
        settings.adapters?.terminal ?? host.defaultTerminal(),
        worktrees,
        config,
      )
      const services = served.services
      const panes = driverPanes(directory)
      const opened = openedPanes(directory)
      // A driver's connection closing, or its news, reads its worktree again.
      let linkChanged = (_worktree: string): void => {}
      const links = yield* Effect.tryPromise({
        try: () => serveLinks(directory, (worktree) => linkChanged(worktree), host.after),
        catch: asUiError,
      })
      closeLinks = links.close
      const queued = pressQueue()
      // The snapshot restarts orphans before `dispatch` exists: those of a leg wait in the queue for it.
      let placeOnceStarted: Dispatcher["place"] | undefined
      const processIn = async (path: string) =>
        worktreeStatus(await reads.next(path), { kind: "none" })
      const launch = legLaunch({
        settings: config,
        legs: command.legs,
        version: command.version,
        terminal,
        process: processIn,
        held: async (project, path) => (await services.held?.(project, path)) === true,
        place: async (...leg) => placeOnceStarted?.(...leg) ?? { waits: "gtd starts" },
        queue: (path, entry) => {
          if (queued.entries.get(path)?.reason !== entry.reason)
            log(`${path} queued: ${entry.reason}\n`)
          queued.entries.set(path, { action: "proceed", ...entry })
        },
      })
      const driverRuns = drivers(terminal, panes, links, launch, log)
      const store = openStore(directory)
      const audit = auditLog(directory)
      // `changes` and `dispatch` are built after the snapshot starts, which already
      // settles the lifecycle: a cleanup waits until they exist.
      let wired = (): void => {}
      const wiring = new Promise<void>((resolve) => (wired = resolve))
      const facts = lifecycle({
        next: reads.next,
        fingerprint: reads.fingerprint,
        drivers: driverRuns,
        terminal,
        panes: opened,
        starting: (path) => dispatch.starting(path),
        actionRuns: (path) => actions.running(path),
        errorNote: (path) => noted.errorNote(path),
        cleanup: async (project, path) => {
          await wiring
          return changes.end(project, path)
        },
        after: host.after,
        log,
      })
      closeLifecycle = facts.close
      const notifications = yield* Effect.tryPromise({
        try: () => startNotifications(settings, host, directory),
        catch: asUiError,
      })
      const push = pushRoutes(notifications, store, audit, () =>
        new Date(clock.now()).toISOString(),
      )
      const notify = notifier({
        adapter: notifications,
        store,
        settings: config,
        now: clock.now,
        log,
      })
      const noted = notes({
        store,
        projects: () => snapshot.projects(),
        audit,
        now: clock.now,
      })
      const unfit = (project: string, workflow?: string) => unfitReason(config(), project, workflow)
      // Queues a drive gtd starts itself, which no limit holds, while no machine fits its process.
      const park = (
        project: string,
        worktree: string,
        workflow: string | undefined,
        argv: readonly string[] = ["--wait"],
        env: Readonly<Record<string, string>> = {},
      ): boolean => {
        const reason = unfit(project, workflow)
        if (reason === undefined) return false
        queued.entries.set(worktree, { action: "proceed", project, argv, env, reason })
        return true
      }
      const actions = actionRuns({
        park,
        worktrees,
        actions: served.actions,
        drivers: driverRuns,
        exec,
        runAction: reads.runAction,
        refreshDriver: (path) => snapshot.refreshDriver(path),
        status: async (worktree) =>
          noted.withNote(
            worktree.path,
            worktreeStatus(
              await facts.next(worktree),
              await driverRuns.state(worktree.path, worktree.head),
            ),
          ),
      })
      const builtInReactions = (named: ReadonlyMap<string, Reaction>) =>
        new Map([...named, ["gtd:autotriage", autotriage(() => current.autotriage, store)]])
      const reactions = reactionRunner({
        reactions: builtInReactions(loaded.reactions),
        store,
        exec,
        fetch: tools.fetch,
        action: (project, worktree, id, values) => actions.run(project, worktree, id, values),
        // Reactions run only once the supervisor serves, after `control` exists.
        press: (press) => control.press(press),
        notify: ({ worktree, ...message }) =>
          notify.message({ ...message, link: detailLink(worktree) }),
        now: clock.now,
        log,
      })
      const idled = idleWorktrees()
      // The worktree holds a drive no more (a gate, a signal wait, the end), or its
      // waiting driver stopped: the services adapter may stop its services.
      const driversStopped = (): void => {
        const activity = snapshot.activity()
        const listed = snapshot.projects().flatMap((project) =>
          project.worktrees
            .filter((w) => !w.main)
            .map((w) => ({
              project: project.id,
              path: w.path,
              activity: activity.get(w.path) ?? ("none" as const),
            })),
        )
        for (const { project, path } of idled(listed)) idle(project, path)
      }
      const idle = (project: string, path: string): void =>
        void services.idle?.(project, path).catch((error: unknown) => {
          log(`idle ${path}: ${error instanceof Error ? error.message : String(error)}\n`)
        })
      const snapshot = liveSnapshot({
        worktrees,
        lifecycle: facts,
        settings: config,
        configName: basename(file),
        drivers: driverRuns,
        readFile: reads.readFile,
        committedAt: async (worktree) => {
          const out = await exec(["git", "log", "-1", "--format=%ct"], worktree)
          const at = Number(out.stdout.trim()) * 1000
          return out.status === 0 && Number.isFinite(at) ? at : undefined
        },
        services,
        lastAction: actions.last,
        after: host.after,
        offlineSpace: served.offlineSpace,
        park,
        now: clock.now,
        changed: () => {
          // Notes notify only when sent with --notify: the raw statuses, without them.
          notify.worktrees(queued.annotate(snapshot.projects()))
          reactions.worktrees(noted.withNotes(queued.annotate(snapshot.projects())))
          void facts.settle(snapshot.projects())
          driversStopped()
        },
      })
      closeSnapshot = snapshot.close
      linkChanged = (worktree) => void snapshot.refreshDriver(worktree)
      stackUp = (path) => void snapshot.refreshServices([path])
      yield* Effect.tryPromise({ try: snapshot.start, catch: asUiError })
      const control = controls({
        worktrees,
        drivers: driverRuns,
        // Only a process whose worktree is on the box goes on a leg.
        handedBack: (project, path) =>
          machineOf(config(), project) === boxMachine(config()).name
            ? command.legs.handedBack(path)
            : undefined,
        projects: () => noted.withNotes(snapshot.projects()),
        discover: snapshot.discover,
        oneShot: reads.oneShot,
        after: host.after,
        refresh: snapshot.refresh,
        refreshDriver: snapshot.refreshDriver,
        limited: (...drive) => dispatch.limited(...drive),
        unfit,
        serial: (run) => dispatch.serial(run),
        queue: queued,
        log,
        audit,
        now: clock.now,
      })
      const projects = () =>
        noted.withNotes(control.withRefusals(queued.annotate(snapshot.projects())))
      const feeds = feedRunner({
        feeds: loaded.feeds,
        root,
        worktrees,
        onSpace: served.onSpace,
        exec: tools.exec,
        fetch: tools.fetch,
        every: clock.every,
        claimed: () => dispatch.claimed(),
        priority: () => current.priority ?? [],
        holds: (project, feed) => paused.holds({ project, feed }),
        log,
        afterPoll: (feed) => notify.polled(feed, feeds.feeds()),
        polled: () => dispatch.pass(),
        waiting: (project) =>
          (projects().find((p) => p.id === project)?.worktrees ?? []).flatMap((w) => {
            const branch = branchOf(w)
            return branch === undefined || w.status !== "waiting" || w.signal === undefined
              ? []
              : [
                  {
                    branch,
                    worktree: w.path,
                    kinds: w.signal.kinds,
                    ...(w.signal.timeout === undefined ? {} : { timeout: w.signal.timeout }),
                  },
                ]
          }),
        signaled: (feed, project, news) => signalRunner.fromFeed(feed, project, news),
      })
      // A new worktree's services are listed once `up` attached them; `up` may attach the main checkout's too.
      const listedUp: ServicesAdapter = {
        ...services,
        up: async (project, path) => {
          try {
            await services.up(project, path)
          } finally {
            const main = snapshot
              .projects()
              .find((p) => p.id === project)
              ?.worktrees.find((w) => w.main)?.path
            void snapshot.refreshServices(
              main === undefined || main === path ? [path] : [path, main],
            )
          }
        },
      }
      const dispatch = dispatcher({
        feeds,
        worktrees,
        services: listedUp,
        actions,
        drivers: driverRuns,
        lifecycle: facts,
        projects: snapshot.projects,
        driving: snapshot.driving,
        refresh: snapshot.refresh,
        settings: config,
        before: () => control.drain(),
        paused: (item) => paused.holds(item),
        offlineSpace: served.offlineSpace,
        nameWorktree: () => current.nameWorktree,
        note: (path, message) => {
          noted.note(path, { message, error: true }, "dispatch")
          reactions.worktrees(noted.withNotes(queued.annotate(snapshot.projects())))
        },
        log,
      })
      // One push per machine: its spaces drop together when the machine does.
      served.onSpaceChange((name, online) => {
        const machine = servedSpaces(current).get(name)?.machine ?? name
        const onMachine = (project: string): boolean => machineOf(current, project) === machine
        if (online) {
          const spaces = [...servedSpaces(current).values()].filter((h) => h.machine === machine)
          if (spaces.every((h) => !served.offline(h.name))) notify.space(machine, undefined)
          void dispatch.pass().catch(() => {})
          return
        }
        const running = snapshot.drives()
        const drives = snapshot
          .projects()
          .filter((p) => onMachine(p.id))
          .flatMap((p) => p.worktrees)
          .filter((w) => running.has(w.path)).length
        notify.space(machine, drives)
      })
      const paused = pausesOf({
        store,
        projects: () => snapshot.projects().map((project) => project.id),
        feeds: feeds.feeds,
        audit,
        now: clock.now,
      })
      const signalRunner = signals({
        exec,
        signal: served.signal,
        drivers: driverRuns,
        projects: () => snapshot.projects(),
        refreshDriver: snapshot.refreshDriver,
        holds: (scope) => paused.holds(scope),
        limited: (...drive) => dispatch.limited(...drive),
        unfit,
        polls: snapshot.polls,
        now: clock.now,
        log,
      })
      const continueWaiting = async (
        worktree: string,
        note: string | undefined,
        caller: { readonly identity: string; readonly endpoint: string },
      ): Promise<string | undefined> => {
        const found = snapshot
          .projects()
          .flatMap((p) => p.worktrees.map((w) => ({ project: p.id, view: w })))
          .find((e) => e.view.path === worktree)
        if (found === undefined) return `no worktree at ${worktree}`
        if (found.view.status !== "waiting" || found.view.signal?.kinds.includes("person") !== true)
          return "this worktree does not wait for a person signal"
        const sent = await signalRunner.deliver(found.project, worktree, {
          kind: "person",
          fingerprint: `person:${found.view.head}:${clock.now()}`,
          data: note === undefined || note === "" ? null : { note },
        })
        audit.write({
          time: new Date(clock.now()).toISOString(),
          ...caller,
          project: found.project,
          worktree: found.view.branch ?? basename(worktree),
          action: "continue",
          outcome: sent ? "accepted" : "refused",
        })
        return sent ? undefined : "gtd did not deliver the signal; the wait may have moved on"
      }
      const changes = worktreeChanges({
        worktrees,
        services: listedUp,
        terminal,
        drivers: driverRuns,
        legs: {
          open: async (path) => (await processIn(path)).leg,
          handBack: command.legs.handBack,
        },
        lifecycle: facts,
        panes: opened,
        refresh: snapshot.refresh,
        refreshServices: snapshot.refreshServices,
        noteError: (path, message) => {
          noted.note(path, { message, error: true }, "end")
          reactions.worktrees(noted.withNotes(queued.annotate(snapshot.projects())))
        },
        nameWorktree: () => current.nameWorktree,
        cleaned: (project, worktree) => {
          const view = noted
            .withNotes(snapshot.projects())
            .flatMap((p) => p.worktrees)
            .find((w) => w.path === worktree.path)
          if (view !== undefined) reactions.cleaned(project, view)
        },
        audit,
        now: clock.now,
      })
      wired()
      placeOnceStarted = dispatch.place
      if (queued.entries.size > 0) void dispatch.serial(control.drain).catch(() => {})
      const handleControl = controlHandler({
        noted,
        control,
        notify,
        projects: snapshot.projects,
        noteChanged: () =>
          reactions.worktrees(noted.withNotes(queued.annotate(snapshot.projects()))),
        shared: () =>
          projects().map((project) => ({
            ...project,
            worktrees: project.worktrees.map((worktree) => {
              const pane = driverRuns.pane(worktree.path)
              return pane === undefined ? worktree : { ...worktree, pane }
            }),
          })),
        pauses: paused,
        feeds: feeds.feeds,
        dispatch,
        after: host.after,
        // The dashboard's form takes a description with the hook, else the branch.
        newWorktree: (project, text, endpoint) => {
          const caller = { identity: "-", endpoint }
          return current.nameWorktree === undefined
            ? changes.create(project, text, undefined, caller)
            : changes.create(project, "", undefined, caller, text)
        },
      })
      // Before the socket opens: a spooled note is older than any sent to it.
      const spoolRefusals = yield* Effect.tryPromise({
        try: () => drainSpool(directory, handleControl("spool")),
        catch: asUiError,
      })
      const socket = yield* Effect.tryPromise({
        try: () => serveSocket(socketPath(directory), handleControl("cli")),
        catch: asUiError,
      })
      closeSocket = socket.close

      const reload = reloadWorkspace({
        file,
        load: () => loadWorkspace(file, command.loadModule),
        watchFile: host.watchFile,
        apply: (next) => {
          const refusal = served.reloadRefusal(next.settings)
          if (refusal !== undefined) throw new Error(refusal)
          current = next.settings
          feeds.replace(next.feeds)
          reactions.replace(builtInReactions(next.reactions))
        },
        reloaded: (failure) => notify.reloaded(basename(file), failure),
      })
      closeReload = reload.close
      const banners = (): readonly Banner[] => {
        const failure = reload.failure()
        return [
          ...(failure !== undefined
            ? [
                {
                  kind: "configError" as const,
                  message: `${basename(file)} not reloaded: ${failure}`,
                },
              ]
            : []),
          ...snapshot.banners(),
          ...served.banners(),
          ...reactions.banners(),
        ]
      }

      // One cache per worktree, outliving the per-request gate handler.
      const rests = new Map<string, ReturnType<typeof humanRestOf>>()
      const restOf = (worktree: string) => {
        const known = rests.get(worktree) ?? humanRestOf(gateHost)
        rests.set(worktree, known)
        return known
      }

      const gatePage: UiHandler = async (request, afterResponse, peer, identity) => {
        const gate = await gateOf(new URL(request.url).pathname, worktrees)
        if (gate === undefined) return new Response("not found\n", { status: 404 })
        const worktree = gate.worktree.path
        return gateHandler({
          root: worktree,
          host: gateHost,
          endpoint: `${gate.base}${TRPC}`,
          ...currentRest(worktree, gateHost, restOf(worktree)),
          // The status a person just changed must not wait for a hint.
          onEdit: () => snapshot.recheckWorktree(worktree),
          proceed: async (commit) => {
            const outcome = await control.press({
              action: "proceed",
              worktree,
              commit,
              ...(identity !== undefined ? { identity } : {}),
              endpoint: `${gate.base}${TRPC}/proceed`,
            })
            return outcome.outcome === "accepted"
              ? { ok: true }
              : { ok: false, message: outcome.message }
          },
        })(request, afterResponse, peer, identity)
      }

      const handler: UiHandler = async (request, afterResponse, peer, identity) => {
        const path = new URL(request.url).pathname
        const caller = { identity: identity ?? "-", endpoint: path }
        if (isGatePath(path)) return gatePage(request, afterResponse, peer, identity)
        if (path === TRPC || path.startsWith(`${TRPC}/`)) {
          return fetchRequestHandler({
            endpoint: TRPC,
            req: request,
            router: workspaceRouter,
            createContext: () => ({
              projects,
              spaces: () => Object.keys(config().spaces ?? {}),
              banners,
              actions,
              feeds,
              focusPane: async (worktree) => {
                const pane = driverRuns.pane(worktree)
                if (pane === undefined) return "gtd knows no pane of this worktree's driver"
                if (terminal.focus === undefined) return `the terminal cannot show pane ${pane}`
                return terminal.focus(pane).then(
                  () => undefined,
                  (error: unknown) => (error instanceof Error ? error.message : String(error)),
                )
              },
              continueWaiting: (worktree, note) => continueWaiting(worktree, note, caller),
              press: (action, input) =>
                control.press({
                  action,
                  ...input,
                  ...(identity !== undefined ? { identity } : {}),
                  endpoint: path,
                }),
              dispatch,
              version: command.version,
              push: {
                publicKey: push.publicKey,
                device: push.device,
                problem: push.problem,
                test: push.test,
                subscribe: (subscription, kinds, platform) =>
                  push.subscribe(caller, subscription, kinds, platform),
                unsubscribe: (endpoint) => push.unsubscribe(caller, endpoint),
              },
              pauses: paused,
              worktreeChanges: changes,
              branchHistory: reads.branchHistory,
              caller,
            }),
          })
        }
        const html = (body: string): Response =>
          new Response(body, {
            headers: { "content-type": "text/html; charset=utf-8" },
          })
        if (path === MANIFEST_PATH) {
          return new Response(dashboardManifest(basename(root)), {
            headers: { "content-type": "application/manifest+json" },
          })
        }
        if (path === SERVICE_WORKER_PATH) {
          return new Response(dashboardServiceWorker(command.version), {
            headers: {
              "content-type": "text/javascript",
              "service-worker-allowed": "/",
            },
          })
        }
        if (path !== "/") return gatePage(request, afterResponse, peer, identity)
        return html(dashboardPage(TRPC, command.version))
      }

      const { url, close } = yield* exposeHandler({
        options: command.flags,
        config: settings.ui,
        handler,
        label: root,
        out,
      }).pipe(
        Effect.mapError((error) =>
          Object.assign(error, { message: `gtd workspace: ${error.message}` }),
        ),
      )
      lock.serving(url)
      const publicUrl = linkBase(settings.ui, url)
      announceUrl(notifications, publicUrl)
      notify.begin(publicUrl, snapshot.projects())
      reactions.begin(noted.withNotes(queued.annotate(snapshot.projects())))
      out.write(`${url}\n`)
      out.write(loopbackLine(publicUrl))
      out.write(yield* Effect.promise(() => push.startLine(publicUrl)))
      out.write(spoolRefusals.map((refusal) => `spool ${refusal}\n`).join(""))
      out.flush()
      feeds.start()
      // A queued press takes a free drive before a held signal does.
      const stopTimeouts = clock.every(TIMEOUT_CHECK_MS, async () => {
        await dispatch.serial(control.drain)
        await signalRunner.tick()
      })
      yield* Effect.never.pipe(
        Effect.ensuring(Effect.sync(feeds.stop)),
        Effect.ensuring(Effect.sync(stopTimeouts)),
        Effect.ensuring(
          Effect.sync(() => {
            actions.stop()
            host.stopActions()
          }),
        ),
        Effect.ensuring(close),
      )
    }).pipe(
      Effect.ensuring(
        Effect.promise(async () => {
          closeReload()
          closeLifecycle()
          closeSnapshot()
          closeSpaces()
          await closeSocket()
          await closeLinks()
          lock.release()
        }),
      ),
    )
  })
