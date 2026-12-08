import {
  isAdapterFailure,
  type Action,
  type ActionField,
  type ActionsAdapter,
  type ActionValues,
  type ExecResult,
  type TerminalAdapter,
  type Worktree,
  type WorktreesAdapter,
} from "../workspace/index.js"
import type { Drivers } from "./Drivers.js"
import type { OpenedPanes } from "./Panes.js"
import type { StatusName, WorktreeStatus } from "./Status.js"

/** The last action gtd ran in a worktree, while this supervisor runs. */
export interface ActionRun {
  readonly id: string
  readonly label: string
  /** The action's exit code, `null` while it runs. */
  readonly exit: number | null
  /** Why the action did not run, or why its exit is unknown. */
  readonly message?: string
  /** What the agent of Triage or Resolve answered. */
  readonly answer?: string
}

export type ActionRefusalReason = "notFound" | "notOffered" | "invalid"

/** A request to run an action that gtd turns down before anything runs. */
export class ActionRefusal extends Error {
  constructor(
    readonly reason: ActionRefusalReason,
    message: string,
  ) {
    super(message)
    this.name = "ActionRefusal"
  }
}

export interface ActionRunsDeps {
  readonly worktrees: WorktreesAdapter
  readonly actions: ActionsAdapter
  readonly terminal: TerminalAdapter
  readonly drivers: Drivers
  readonly panes: Pick<OpenedPanes, "add" | "of">
  /** The worktree's status as of now. */
  readonly status: (worktree: Worktree) => Promise<WorktreeStatus>
  /** Runs Triage and Resolve, which need no pane: their answer is shown on the dashboard. */
  readonly exec: (argv: readonly string[], cwd: string) => Promise<ExecResult>
  /** Reads the worktree's driver again, so the Projects view shows the driver a start action started. */
  readonly refreshDriver?: (worktree: string) => Promise<void>
}

export interface ActionRuns {
  /** The actions offered in the worktree's status now. */
  readonly offered: (
    project: string,
    worktree: string,
  ) => Promise<{ readonly status: StatusName; readonly actions: readonly Action[] }>
  /** Opens a pane running the action; a start action that exits 0 then starts the driver. */
  readonly run: (
    project: string,
    worktree: string,
    id: string,
    values: unknown,
    env?: Readonly<Record<string, string>>,
    /** Told how the action ended, once its exit is known (`exit: null` when it is not). */
    ended?: (run: ActionRun) => void,
  ) => Promise<void>
  /** Opens a pane running the start command `argv`, and follows it as `run` does a start action. */
  readonly launch: (
    project: string,
    worktree: string,
    argv: readonly string[],
    ended: (run: ActionRun) => void,
  ) => Promise<void>
  /** Follows the worktree's `start` pane when it still runs, as `launch` does; whether it does. */
  readonly resume: (
    project: string,
    worktree: string,
    ended: (run: ActionRun) => void,
  ) => Promise<boolean>
  readonly last: (worktree: string) => ActionRun | undefined
  /** Stops waiting for the panes of running actions. */
  readonly stop: () => void
}

// How often a running action's pane is read when the terminal sends no hint.
const POLL_MS = 2_000

const refuse = (reason: ActionRefusalReason, message: string): never => {
  throw new ActionRefusal(reason, message)
}

const isOffered = (action: Action, status: StatusName): boolean =>
  action.status === "any" || action.status === status

const checkFlag = (field: ActionField, value: unknown): true | undefined => {
  if (typeof value !== "boolean" && value !== undefined) {
    refuse("invalid", `${field.name} must be true or false`)
  }
  return value === true ? true : undefined
}

const checkText = (field: ActionField, value: unknown): string | undefined => {
  if (value === undefined || value === "") return undefined
  if (typeof value !== "string") return refuse("invalid", `${field.name} must be a string`)
  const choices = field.choices ?? []
  if (field.type === "select" && !choices.includes(value)) {
    refuse("invalid", `${field.name} must be one of ${choices.join(", ")}`)
  }
  return value
}

const checkField = (field: ActionField, value: unknown): string | true | undefined =>
  field.type === "flag" ? checkFlag(field, value) : checkText(field, value)

/** The values a person gave, checked against the action's fields; empty ones left out. */
const checkValues = (fields: readonly ActionField[], values: unknown): ActionValues => {
  if (typeof values !== "object" || values === null || Array.isArray(values)) {
    return refuse("invalid", "values must be an object")
  }
  const given = values as Record<string, unknown>
  const unknown = Object.keys(given).filter((name) => !fields.some((f) => f.name === name))
  if (unknown.length > 0) refuse("invalid", `no field ${unknown.join(", ")}`)
  const checked: Record<string, string | true> = {}
  for (const field of fields) {
    const value = checkField(field, given[field.name])
    if (value !== undefined) checked[field.name] = value
    else if (field.required) refuse("invalid", `${field.name} is required`)
  }
  return checked
}

/** What `GTD_WORKSPACE_STATUS` tells an action. */
const statusVariable = (status: WorktreeStatus, worktree: Worktree): string =>
  JSON.stringify({
    status: status.status,
    ...(status.errorKind === undefined ? {} : { errorKind: status.errorKind }),
    ...(status.message === undefined ? {} : { message: status.message }),
    commit: worktree.head,
  })

const messageOf = (error: unknown): string =>
  isAdapterFailure(error) || error instanceof Error ? error.message : String(error)

/** gtd's own actions: a headless agent turn whose answer the dashboard shows. */
interface BuiltIn {
  readonly id: string
  readonly label: string
  readonly offered: (status: WorktreeStatus) => boolean
  readonly argv: (status: WorktreeStatus) => readonly string[]
}

const BUILT_INS: readonly BuiltIn[] = [
  {
    id: "gtd:triage",
    label: "Triage",
    offered: (s) => s.status === "error" || s.status === "needsYou",
    argv: (s) => ["gtd", "triage", s.message === undefined ? s.label : `${s.label}: ${s.message}`],
  },
  {
    // A failed ship is reported as an error note (`gtd workspace note --error`).
    id: "gtd:resolve",
    label: "Resolve",
    offered: (s) => s.status === "error" && s.errorKind === "note",
    argv: (s) => ["gtd", "resolve", s.message ?? s.label],
  },
]

const builtInAction = (b: BuiltIn, status: WorktreeStatus): Action => ({
  id: b.id,
  label: b.label,
  status: status.status === "error" ? "error" : "needsYou",
  fields: [],
})

const firstLine = (text: string): string | undefined =>
  text.trim() === "" ? undefined : text.trim().split("\n")[0]

export const actionRuns = (deps: ActionRunsDeps): ActionRuns => {
  const runs = new Map<string, ActionRun>()
  const waiting = new Map<string, Set<() => void>>()
  let hints: AsyncIterator<string> | undefined
  let stopped = false

  const listen = (): void => {
    if (hints !== undefined || deps.terminal.watch === undefined) return
    const iterator = deps.terminal.watch()[Symbol.asyncIterator]()
    hints = iterator
    void (async () => {
      for (;;) {
        const hint = await iterator.next()
        if (hint.done === true) break
        for (const wake of waiting.get(hint.value) ?? []) wake()
      }
    })()
      .catch(() => {})
      .finally(() => {
        if (hints === iterator) hints = undefined
      })
  }

  // Resolves on a hint for the pane, after POLL_MS, or when the runs stop.
  const wake = (handle: string): Promise<void> =>
    new Promise((resolve) => {
      const set = waiting.get(handle) ?? new Set()
      waiting.set(handle, set)
      const done = (): void => {
        clearTimeout(timer)
        set.delete(done)
        if (set.size === 0) waiting.delete(handle)
        resolve()
      }
      const timer = setTimeout(done, POLL_MS)
      set.add(done)
    })

  const exitOf = async (handle: string): Promise<number | undefined> => {
    listen()
    while (!stopped) {
      const pane = await deps.terminal.status(handle)
      if (pane === undefined) return undefined
      if (pane.exit !== null) return pane.exit.code
      await wake(handle)
    }
    return undefined
  }

  const worktreeOf = async (project: string, path: string): Promise<Worktree> => {
    const listed = await deps.worktrees.list(project).catch(() => [])
    return (
      listed.find((w) => w.path === path) ?? refuse("notFound", `no worktree ${path} in ${project}`)
    )
  }

  const offered = async (worktree: Worktree) => {
    const path = worktree.path
    const status = await deps.status(worktree)
    const actions = [
      ...BUILT_INS.filter((b) => b.offered(status)).map((b) => builtInAction(b, status)),
      ...(await deps.actions.list(path)).filter((a) => isOffered(a, status.status)),
    ]
    return { status, actions }
  }

  const runBuiltIn = (
    path: string,
    builtIn: BuiltIn,
    status: WorktreeStatus,
    ended: (run: ActionRun) => void,
  ): void => {
    const running = runs.get(path)
    if (running?.id === builtIn.id && running.exit === null)
      refuse("notOffered", `${builtIn.label} already runs in this worktree`)
    const set = (run: Omit<ActionRun, "id" | "label">): void => {
      const full = { id: builtIn.id, label: builtIn.label, ...run }
      runs.set(path, full)
      if (run.exit !== null || run.message !== undefined) ended(full)
    }
    set({ exit: null })
    void deps.exec(builtIn.argv(status), path).then(
      (result) => {
        const answer = result.stdout.trim()
        const message = result.status === 0 ? undefined : firstLine(result.stderr)
        set({
          exit: result.status,
          ...(answer !== "" ? { answer } : {}),
          ...(message !== undefined ? { message } : {}),
        })
      },
      (error: unknown) => set({ exit: null, message: messageOf(error) }),
    )
  }

  const follow = async (
    project: string,
    path: string,
    action: Pick<Action, "id" | "label" | "status">,
    handle: string,
    env: Readonly<Record<string, string>>,
    ended: (run: ActionRun) => void,
  ): Promise<void> => {
    const set = (fields: Omit<ActionRun, "id" | "label">): void => {
      const run = { id: action.id, label: action.label, ...fields }
      runs.set(path, run)
      ended(run)
    }
    try {
      const code = await exitOf(handle)
      if (code === undefined) {
        if (!stopped) set({ exit: null, message: "the action's pane is gone" })
        return
      }
      if (code === 0 && action.status === "idle") {
        // The person asked for the start: the new driver lands the gate it finds at this commit.
        const head = (await deps.worktrees.list(project)).find((w) => w.path === path)?.head
        await deps.drivers.start(
          project,
          path,
          head === undefined ? ["--wait"] : ["--proceed", head],
          env,
        )
        await deps.refreshDriver?.(path)
      }
      set({ exit: code })
    } catch (error) {
      set({ exit: null, message: messageOf(error) })
    }
  }

  return {
    offered: async (project, path) => {
      const { status, actions } = await offered(await worktreeOf(project, path))
      return { status: status.status, actions }
    },
    run: async (project, path, id, values, env = {}, ended = () => {}) => {
      const worktree = await worktreeOf(project, path)
      const { status, actions } = await offered(worktree)
      const action =
        actions.find((a) => a.id === id) ??
        refuse("notOffered", `${id} is not offered while the worktree is ${status.status}`)
      const checked = checkValues(action.fields, values)
      const builtIn = BUILT_INS.find((b) => b.id === id)
      if (builtIn !== undefined) return runBuiltIn(path, builtIn, status, ended)
      try {
        const argv = await deps.actions.argv(path, id, checked)
        const handle = await deps.terminal.run(project, path, argv, {
          GTD_WORKSPACE_STATUS: statusVariable(status, worktree),
          ...env,
        })
        deps.panes.add(path, {
          handle,
          action: { id, label: action.label, status: action.status },
        })
        runs.set(path, { id, label: action.label, exit: null })
        void follow(project, path, action, handle, env, ended)
      } catch (error) {
        runs.set(path, { id, label: action.label, exit: null, message: messageOf(error) })
        throw error
      }
    },
    launch: async (project, path, argv, ended) => {
      const worktree = await worktreeOf(project, path)
      const status = await deps.status(worktree)
      const action = { id: "start", label: argv.join(" "), status: "idle" } as const
      const handle = await deps.terminal.run(project, path, argv, {
        GTD_WORKSPACE_STATUS: statusVariable(status, worktree),
      })
      deps.panes.add(path, { handle, action })
      runs.set(path, { id: action.id, label: action.label, exit: null })
      void follow(project, path, action, handle, {}, ended)
    },
    resume: async (project, path, ended) => {
      let followed = false
      for (const pane of deps.panes.of(path)) {
        if (pane.action?.id !== "start") continue
        if ((await deps.terminal.status(pane.handle).catch(() => undefined))?.exit !== null)
          continue
        runs.set(path, { id: pane.action.id, label: pane.action.label, exit: null })
        void follow(project, path, pane.action, pane.handle, {}, ended)
        followed = true
      }
      return followed
    },
    last: (path) => runs.get(path),
    stop: () => {
      stopped = true
      for (const set of waiting.values()) for (const wake of set) wake()
      void hints?.return?.()
    },
  }
}
