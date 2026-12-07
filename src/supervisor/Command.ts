import { execFile } from "node:child_process"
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
import { controls, type Controls } from "./Controls.js"
import { dispatcher, type Dispatcher } from "./Dispatch.js"
import { driverPanes, drivers } from "./Drivers.js"
import { gateOf, isGatePath } from "./Gate.js"
import { acquireLock, stateDirectory } from "./Lock.js"
import { feedRunner } from "./Feeds.js"
import { SupervisorClock, SupervisorHost, UserlandTools } from "./Ports.js"
import { announceUrl, linkBase, loopbackLine, pushRoutes, startNotifications } from "./Push.js"
import { openStore } from "./Store.js"
import { branchOf, signals } from "./Signals.js"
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
import type { Reaction } from "../workspace/index.js"

// `gtd next` costs a process and a replay each: two at a time per workspace.
const NEXT_CAP = 2
// How often waits are checked for a timeout.
const TIMEOUT_CHECK_MS = 30_000

export interface WorkspaceCommand {
  readonly flags: ExposeOptions & { readonly config?: string }
  readonly cwd: string
  readonly stateHome: string
  readonly version: string
  readonly loadModule: (path: string) => Promise<Readonly<Record<string, unknown>>>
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
    if (request.command === "note") return noteRequest(deps, request, endpoint)
    if (isPause(request)) return pauseRequest(deps, request, endpoint)
    if (request.command === "new") {
      return { ok: true, ...(await deps.newWorktree(request.project, request.text, endpoint)) }
    }
    const { control } = deps
    const outcome = await control.press({
      action: request.command,
      worktree: request.worktree,
      commit: request.commit,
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
const gitIn = (cwd: string, args: readonly string[]): Promise<string> =>
  new Promise((resolve, reject) => {
    execFile(
      "git",
      [...args],
      {
        cwd,
        maxBuffer: 256 * 1024 * 1024,
        env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
      },
      (error, stdout) => {
        if (error === null) resolve(stdout)
        else reject(error)
      },
    )
  })

/** A process is underway: it works, waits, or needs you mid-run (not at a human rest). */
const runsProcess = (w: { readonly status: string; readonly humanRest?: boolean }): boolean =>
  w.status === "working" ||
  w.status === "waiting" ||
  (w.status === "needsYou" && w.humanRest !== true)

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
    let stopLogRuns = (): void => {}
    let closeReload = (): void => {}
    let closeSocket = async (): Promise<void> => {}
    yield* Effect.gen(function* () {
      const loaded = yield* Effect.tryPromise({
        try: () => loadWorkspace(file, command.loadModule),
        catch: asUiError,
      })
      // Adapters and `ui` are built here once: a reload changes the rest.
      const { settings } = loaded
      let current = settings
      const config = () => current
      const worktrees = settings.adapters?.worktrees ?? host.defaultWorktrees(root)
      const terminal = settings.adapters?.terminal ?? host.defaultTerminal()
      const services = settings.adapters?.services ?? host.defaultServices()
      const panes = driverPanes(directory)
      const opened = openedPanes(directory)
      const driverRuns = drivers(terminal, panes)
      const store = openStore(directory)
      const audit = auditLog(directory)
      const log = (line: string): void => {
        out.write(line)
        out.flush()
      }
      // One cap and one counter for every `gtd next` the supervisor starts.
      let nextActive = 0
      let nextRuns = 0
      const nextWaiting: (() => void)[] = []
      const next: typeof host.next = async (worktree) => {
        while (nextActive >= NEXT_CAP)
          await new Promise<void>((resolve) => nextWaiting.push(resolve))
        nextActive++
        nextRuns++
        try {
          return await host.next(worktree)
        } finally {
          nextActive--
          nextWaiting.shift()?.()
        }
      }
      const logRuns = (): void => {
        stopLogRuns = host.after(60_000, () => {
          log(`gtd next: ${nextRuns} runs in the last minute\n`)
          nextRuns = 0
          logRuns()
        })
      }
      logRuns()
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
      const actions = actionRuns({
        worktrees,
        actions: settings.adapters?.actions ?? host.defaultActions(),
        terminal,
        drivers: driverRuns,
        panes: opened,
        exec: tools.exec,
        status: async (worktree) =>
          noted.withNote(
            worktree,
            worktreeStatus(await next(worktree), await driverRuns.state(worktree)),
          ),
      })
      const builtInReactions = (named: ReadonlyMap<string, Reaction>) =>
        new Map([...named, ["gtd:autotriage", autotriage(() => current.autotriage, store)]])
      const reactions = reactionRunner({
        reactions: builtInReactions(loaded.reactions),
        store,
        exec: tools.exec,
        fetch: tools.fetch,
        action: (project, worktree, id, values) => actions.run(project, worktree, id, values),
        // Reactions run only once the supervisor serves, after `control` exists.
        press: (press) => control.press(press),
        notify: ({ worktree, ...message }) =>
          notify.message({ ...message, link: detailLink(worktree) }),
        now: clock.now,
        log,
      })
      // `changes` is built after the snapshot, which may report a change while it starts.
      let endProcess: (project: string, worktree: string) => Promise<void> = async () => {}
      const ending = new Set<string>()
      const underway = new Set<string>()
      const driven = new Set<string>()
      // The end of a drive: the services adapter may stop the worktree's services.
      const drivesEnded = (): void => {
        const drives = snapshot.drives()
        const listed = new Set<string>()
        for (const project of snapshot.projects()) {
          for (const w of project.worktrees.filter((w) => !w.main)) {
            listed.add(w.path)
            if (drives.has(w.path)) driven.add(w.path)
            else if (driven.delete(w.path)) idle(project.id, w.path)
          }
        }
        for (const path of driven) if (!listed.has(path)) driven.delete(path)
      }
      const idle = (project: string, path: string): void =>
        void services.idle?.(project, path).catch((error: unknown) => {
          log(`idle ${path}: ${error instanceof Error ? error.message : String(error)}\n`)
        })
      const ended = async (project: string, path: string): Promise<void> => {
        if (ending.has(path)) return
        ending.add(path)
        try {
          await endProcess(project, path)
        } catch (error) {
          log(`end ${project}: ${error instanceof Error ? error.message : String(error)}\n`)
        } finally {
          ending.delete(path)
        }
      }
      const snapshot = liveSnapshot({
        worktrees,
        next,
        settings: config,
        configName: basename(file),
        drivers: driverRuns,
        fingerprint: host.fingerprint,
        readFile: host.readFile,
        committedAt: async (worktree) => {
          const out = await tools.exec(["git", "log", "-1", "--format=%ct"], worktree)
          const at = Number(out.stdout.trim()) * 1000
          return out.status === 0 && Number.isFinite(at) ? at : undefined
        },
        services,
        lastAction: actions.last,
        after: host.after,
        changed: () => {
          // Notes notify only when sent with --notify: the raw statuses, without them.
          notify.worktrees(snapshot.projects())
          reactions.worktrees(noted.withNotes(snapshot.projects()))
          // The end of a process: an owned worktree that ran one and no longer does.
          // `end` checks that the process is over; a worktree no process ever ran in stays.
          const listed = new Set<string>()
          for (const project of snapshot.projects()) {
            for (const w of project.worktrees) {
              listed.add(w.path)
              if (w.owned !== true) continue
              if (runsProcess(w)) underway.add(w.path)
              else if (underway.has(w.path)) void ended(project.id, w.path)
            }
          }
          for (const path of underway) if (!listed.has(path)) underway.delete(path)
          drivesEnded()
        },
      })
      closeSnapshot = snapshot.close
      yield* Effect.tryPromise({ try: snapshot.start, catch: asUiError })
      const control = controls({
        worktrees,
        drivers: driverRuns,
        projects: () => noted.withNotes(snapshot.projects()),
        discover: snapshot.discover,
        oneShot: host.oneShot,
        after: host.after,
        refreshDriver: snapshot.refreshDriver,
        audit,
        now: clock.now,
      })
      const projects = () => noted.withNotes(control.withRefusals(snapshot.projects()))
      const feeds = feedRunner({
        feeds: loaded.feeds,
        root,
        worktrees,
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
      const dispatch = dispatcher({
        feeds,
        worktrees,
        services,
        actions,
        drivers: driverRuns,
        next,
        projects: snapshot.projects,
        driving: snapshot.driving,
        refresh: snapshot.refresh,
        settings: config,
        paused: (item) => paused.holds(item),
        nameWorktree: () => current.nameWorktree,
        note: (path, message) => {
          noted.note(path, { message, error: true }, "dispatch")
          reactions.worktrees(noted.withNotes(snapshot.projects()))
        },
        log,
      })
      const paused = pausesOf({
        store,
        projects: () => snapshot.projects().map((project) => project.id),
        feeds: feeds.feeds,
        audit,
        now: clock.now,
      })
      const signalRunner = signals({
        exec: tools.exec,
        drivers: driverRuns,
        projects: () => snapshot.projects(),
        refreshDriver: snapshot.refreshDriver,
        holds: (scope) => paused.holds(scope),
        limited: (project) => dispatch.limited(project),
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
        services,
        terminal,
        drivers: driverRuns,
        next,
        panes: opened,
        starting: dispatch.starting,
        refresh: snapshot.refresh,
        refreshServices: snapshot.refreshServices,
        errorNote: noted.errorNote,
        noteError: (path, message) => {
          noted.note(path, { message, error: true }, "end")
          reactions.worktrees(noted.withNotes(snapshot.projects()))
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
      endProcess = changes.end
      const handleControl = controlHandler({
        noted,
        control,
        notify,
        projects: snapshot.projects,
        noteChanged: () => reactions.worktrees(noted.withNotes(snapshot.projects())),
        shared: () =>
          projects().map((project) => ({
            ...project,
            worktrees: project.worktrees.map((worktree) => {
              const pane = driverRuns.pane(worktree.path)
              return pane === undefined ? worktree : { ...worktree, pane }
            }),
          })),
        pauses: paused,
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
          ...reactions.banners(),
        ]
      }

      // One cache per worktree, outliving the per-request gate handler.
      const rests = new Map<string, ReturnType<typeof humanRestOf>>()
      const restOf = (worktree: string) => {
        const known = rests.get(worktree) ?? humanRestOf(uiHost)
        rests.set(worktree, known)
        return known
      }

      const gatePage: UiHandler = async (request, afterResponse, peer, identity) => {
        const gate = await gateOf(new URL(request.url).pathname, worktrees)
        if (gate === undefined) return new Response("not found\n", { status: 404 })
        const worktree = gate.worktree.path
        return gateHandler({
          root: worktree,
          host: uiHost,
          endpoint: `${gate.base}${TRPC}`,
          ...currentRest(worktree, uiHost, restOf(worktree)),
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
              banners,
              actions,
              feeds,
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
              git: gitIn,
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
      reactions.begin(noted.withNotes(snapshot.projects()))
      out.write(`${url}\n`)
      out.write(loopbackLine(publicUrl))
      out.write(yield* Effect.promise(() => push.startLine(publicUrl)))
      out.write(spoolRefusals.map((refusal) => `spool ${refusal}\n`).join(""))
      out.flush()
      yield* Effect.promise(() => dispatch.resume())
      feeds.start()
      const stopTimeouts = clock.every(TIMEOUT_CHECK_MS, () => signalRunner.tick())
      yield* Effect.never.pipe(
        Effect.ensuring(Effect.sync(feeds.stop)),
        Effect.ensuring(Effect.sync(stopTimeouts)),
        Effect.ensuring(Effect.sync(() => actions.stop())),
        Effect.ensuring(close),
      )
    }).pipe(
      Effect.ensuring(
        Effect.promise(async () => {
          closeReload()
          stopLogRuns()
          closeSnapshot()
          await closeSocket()
          lock.release()
        }),
      ),
    )
  })
