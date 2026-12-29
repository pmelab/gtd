import { initTRPC, TRPCError } from "@trpc/server"
import { ActionRefusal, type ActionRuns } from "./Actions.js"
import type { SpawnOutcome } from "../ui/index.js"
import type { PushSubscription } from "../workspace/index.js"
import type { PressAction, PressOutcome } from "./Controls.js"
import type { Dispatcher } from "./Dispatch.js"
import type { FeedRunner } from "./Feeds.js"
import { pauseScope, type Pauses, type PauseScope } from "./Pauses.js"
import type { ProjectView } from "./Scan.js"
import type { Banner } from "./Snapshot.js"
import { WorktreeRefusal, type Caller, type WorktreeChanges } from "./WorktreeChanges.js"

interface WorkspaceRouterContext {
  /** Every project with its worktrees and their statuses, as of now. */
  readonly projects: () => readonly ProjectView[]
  /** The names of the configured spaces. */
  readonly spaces: () => readonly string[]
  /** Problems with the workspace itself. */
  readonly banners: () => readonly Banner[]
  readonly actions: ActionRuns
  readonly feeds: FeedRunner
  /** Proceed or Retry, as the identity that sent the request. */
  readonly press: (
    action: PressAction,
    input: { readonly worktree: string; readonly commit: string; readonly now?: boolean },
  ) => Promise<PressOutcome>
  /** Sends a `person` signal to the worktree's wait; the refusal, if any. */
  readonly continueWaiting: (
    worktree: string,
    note: string | undefined,
  ) => Promise<string | undefined>
  /** Shows the worktree's driver pane in its terminal; why it cannot, if so. */
  readonly focusPane: (worktree: string) => Promise<string | undefined>
  readonly dispatch: Dispatcher
  readonly pauses: Pauses
  readonly worktreeChanges: WorktreeChanges
  /** `gtd history branch --json`, run in the worktree. */
  readonly branchHistory: (worktree: string) => Promise<SpawnOutcome>
  /** Who sent the request, and where, for the audit log. */
  readonly caller: Caller
  /** The supervisor's gtd version. */
  readonly version: string
  /** The notifications adapter's devices, behind the tailnet check and the audit log. */
  readonly push: {
    readonly publicKey: () => Promise<string>
    readonly device: (endpoint: string) => Promise<
      | {
          readonly kinds: readonly string[]
          readonly platform?: string
          readonly failure?: {
            readonly host: string
            readonly status: number | null
            readonly message: string
            readonly since: string
          }
          readonly broken?: boolean
        }
      | undefined
    >
    /** Why the adapter cannot send, or `null`. */
    readonly problem: () => Promise<string | null>
    readonly test: (endpoint: string) => Promise<{ ok: true } | { ok: false; message: string }>
    readonly subscribe: (
      subscription: PushSubscription,
      kinds: readonly string[],
      platform?: string,
    ) => Promise<void>
    readonly unsubscribe: (endpoint: string) => Promise<void>
  }
}

const t = initTRPC.context<WorkspaceRouterContext>().create()

const pauseInput = (value: unknown): PauseScope => {
  const scope = pauseScope(value ?? {})
  if (scope === undefined)
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "expected { project?, feed? }",
    })
  return scope
}

const setPause = (ctx: WorkspaceRouterContext, scope: PauseScope, paused: boolean): void => {
  const refusal = ctx.pauses.set(scope, paused, ctx.caller)
  if (refusal !== undefined) throw new TRPCError({ code: "NOT_FOUND", message: refusal })
}

const text = (value: unknown, key: string): string => {
  const field = (value as Record<string, unknown> | null | undefined)?.[key]
  if (typeof field !== "string" || field === "") {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: `${key} must be a non-empty string`,
    })
  }
  return field
}

const worktreeInput = (value: unknown) => ({
  project: text(value, "project"),
  /** The worktree's path, as the `projects` query reports it. */
  worktree: text(value, "worktree"),
})

/** `head` only keys the client's cache: a new HEAD reloads the tab. */
const retrospectiveInput = (value: unknown) => ({
  ...worktreeInput(value),
  head: ((value as Record<string, unknown>)["head"] ?? "") as string,
})

const runActionInput = (value: unknown) => ({
  ...worktreeInput(value),
  action: text(value, "action"),
  values: (value as Record<string, unknown>)["values"] ?? {},
})

const REFUSAL_CODES = {
  notFound: "NOT_FOUND",
  notOffered: "CONFLICT",
  invalid: "BAD_REQUEST",
  protected: "CONFLICT",
  unsupported: "PRECONDITION_FAILED",
} as const

const optionalText = (value: unknown, key: string): string | undefined => {
  const field = (value as Record<string, unknown> | null | undefined)?.[key]
  if (field !== undefined && typeof field !== "string") {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: `${key} must be a string`,
    })
  }
  return field
}

const createWorktreeInput = (value: unknown) => {
  const branch = optionalText(value, "branch")
  const base = optionalText(value, "base")
  const description = optionalText(value, "description")
  if (branch === undefined && description === undefined) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "expected { project, branch, base? } or { project, description }",
    })
  }
  return {
    project: text(value, "project"),
    branch: branch ?? "",
    ...(description !== undefined ? { description } : {}),
    ...(base !== undefined ? { base } : {}),
  }
}

const removeWorktreeInput = (value: unknown) => ({
  ...worktreeInput(value),
  confirmed: (value as Record<string, unknown>)["confirmed"] === true,
})

const takeBackInput = (value: unknown) => ({
  ...removeWorktreeInput(value),
  /** The id of the leg the person saw. */
  leg: text(value, "leg"),
})

const holdServicesInput = (value: unknown) => {
  const { held } = (value ?? {}) as Record<string, unknown>
  if (typeof held !== "boolean")
    throw new TRPCError({ code: "BAD_REQUEST", message: "expected { project, worktree, held }" })
  return { ...worktreeInput(value), held }
}

const refusals = async <A>(body: () => Promise<A>): Promise<A> => {
  try {
    return await body()
  } catch (error) {
    if (error instanceof ActionRefusal || error instanceof WorktreeRefusal) {
      throw new TRPCError({
        code: REFUSAL_CODES[error.reason],
        message: error.message,
      })
    }
    throw error
  }
}

const pressInput = (input: unknown): { worktree: string; commit: string; now?: boolean } => {
  const { worktree, commit, now } = (input ?? {}) as Record<string, unknown>
  if (
    typeof worktree !== "string" ||
    typeof commit !== "string" ||
    (now !== undefined && typeof now !== "boolean")
  )
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "expected { worktree, commit, now? }",
    })
  return { worktree, commit, ...(now === true ? { now } : {}) }
}

const pressed = async (outcome: Promise<PressOutcome>): Promise<void> => {
  const result = await outcome
  if (result.outcome === "accepted") return
  throw new TRPCError({
    code: result.outcome === "unknown" ? "NOT_FOUND" : "CONFLICT",
    message: result.message,
  })
}

export interface RetroCost {
  readonly cost: number
  readonly model: string | undefined
}

export interface RetroVerdict {
  readonly id: string
  readonly answer: string | number | boolean
  readonly p: number
  readonly sentBack: boolean
}

export interface RetroStep {
  readonly hash: string
  readonly actor: string
  readonly from: string | undefined
  readonly to: string
  readonly time: string
  /** Seconds since the previous step of the process; `undefined` for the first. */
  readonly gap: number | undefined
  readonly costs: readonly RetroCost[]
  readonly verdicts: readonly RetroVerdict[]
  readonly approvedBy: string | undefined
  /** The ship a ship step put on the user's branch; no subject when that commit is gone. */
  readonly committed: { readonly hash: string; readonly subject: string | undefined } | undefined
  /** A check step's exit code; `undefined` when the commit has none. */
  readonly exit: number | undefined
  readonly ticked: readonly string[]
  readonly written: readonly string[]
  readonly notes: readonly string[]
  /** The to-do the entry commit added; first step only. */
  readonly todo: string | undefined
}

export interface RetroProcess {
  readonly entry: string
  readonly finished: boolean
  readonly steps: readonly RetroStep[]
  readonly total: number
  readonly byModel: Readonly<Record<string, number>>
}

export interface Retrospective {
  /** Newest process first; steps inside oldest first. */
  readonly processes: readonly RetroProcess[]
  readonly total: number
  readonly byModel: Readonly<Record<string, number>>
}

const NO_PROCESSES: Retrospective = { processes: [], total: 0, byModel: {} }

// The tab has no error state: a failed read shows no processes.
const retrospective = async (outcome: Promise<SpawnOutcome>): Promise<Retrospective> => {
  const { status, stdout } = await outcome
  if (status !== 0) return NO_PROCESSES
  try {
    return JSON.parse(stdout) as Retrospective
  } catch {
    return NO_PROCESSES
  }
}

/** The dashboard's API, served under `/trpc`. */
const endpointInput = (value: unknown) => ({
  endpoint: text(value, "endpoint"),
})

const isText = (v: unknown): v is string => typeof v === "string"

const isSubscription = (v: unknown): v is PushSubscription => {
  const sub = v as { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } } | undefined
  return isText(sub?.endpoint) && isText(sub.keys?.p256dh) && isText(sub.keys.auth)
}

const subscribeInput = (value: unknown) => {
  const { subscription, kinds, platform } = (value ?? {}) as Record<string, unknown>
  if (!isSubscription(subscription) || !Array.isArray(kinds) || !kinds.every(isText)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "expected { subscription, kinds }",
    })
  }
  return {
    subscription,
    kinds: kinds as string[],
    platform: isText(platform) ? platform.slice(0, 40) : undefined,
  }
}

export const workspaceRouter = t.router({
  version: t.procedure.query(({ ctx }) => ctx.version),
  pushKey: t.procedure.query(({ ctx }) => ctx.push.publicKey()),
  pushDevice: t.procedure
    .input(endpointInput)
    .query(async ({ ctx, input }) => (await ctx.push.device(input.endpoint)) ?? null),
  pushProblem: t.procedure.query(({ ctx }) => ctx.push.problem()),
  pushTest: t.procedure
    .input(endpointInput)
    .mutation(async ({ ctx, input }) => ctx.push.test(input.endpoint)),
  pushSubscribe: t.procedure.input(subscribeInput).mutation(async ({ ctx, input }) => {
    await ctx.push.subscribe(input.subscription, input.kinds, input.platform)
    return { ok: true as const }
  }),
  pushUnsubscribe: t.procedure.input(endpointInput).mutation(async ({ ctx, input }) => {
    await ctx.push.unsubscribe(input.endpoint)
    return { ok: true as const }
  }),
  projects: t.procedure.query(({ ctx }) => ctx.projects()),
  spaces: t.procedure.query(({ ctx }) => ctx.spaces()),
  banners: t.procedure.query(({ ctx }) => ctx.banners()),
  /** The action picker: the actions offered in the worktree's status now, with their fields. */
  actions: t.procedure
    .input(worktreeInput)
    .query(({ ctx, input }) => refusals(() => ctx.actions.offered(input.project, input.worktree))),
  /** Every process on the worktree's branch, as gtd reads it. */
  // fallow-ignore-next-line complexity
  retrospective: t.procedure.input(retrospectiveInput).query(({ ctx, input }) => {
    const found = ctx
      .projects()
      .find((p) => p.id === input.project)
      ?.worktrees.find((w) => w.path === input.worktree)
    if (found === undefined)
      throw new TRPCError({
        code: "NOT_FOUND",
        message: `no worktree ${input.project}/${input.worktree}`,
      })
    return retrospective(ctx.branchHistory(found.path))
  }),
  runAction: t.procedure.input(runActionInput).mutation(({ ctx, input }) =>
    refusals(async () => {
      await ctx.actions.run(input.project, input.worktree, input.action, input.values)
      return { ok: true as const }
    }),
  ),
  proceed: t.procedure
    .input(pressInput)
    .mutation(({ ctx, input }) => pressed(ctx.press("proceed", input))),
  retry: t.procedure
    .input(pressInput)
    .mutation(({ ctx, input }) => pressed(ctx.press("retry", input))),
  continueWaiting: t.procedure
    .input((input: unknown): { worktree: string; note?: string } => {
      const { worktree, note } = (input ?? {}) as Record<string, unknown>
      if (typeof worktree !== "string" || (note !== undefined && typeof note !== "string"))
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "expected { worktree, note? }",
        })
      return { worktree, ...(note !== undefined ? { note } : {}) }
    })
    .mutation(async ({ ctx, input }) => {
      const refusal = await ctx.continueWaiting(input.worktree, input.note)
      if (refusal !== undefined) throw new TRPCError({ code: "CONFLICT", message: refusal })
    }),
  /** Shows the worktree's driver pane in its terminal, also on the machine of a leg. */
  focusPane: t.procedure
    .input((input: unknown) => ({ worktree: text(input, "worktree") }))
    .mutation(async ({ ctx, input }) => {
      const refusal = await ctx.focusPane(input.worktree)
      if (refusal !== undefined) throw new TRPCError({ code: "CONFLICT", message: refusal })
    }),
  /** New worktree: `failure` says why its services did not start. */
  createWorktree: t.procedure
    .input(createWorktreeInput)
    .mutation(({ ctx, input }) =>
      refusals(() =>
        ctx.worktreeChanges.create(
          input.project,
          input.branch,
          input.base,
          ctx.caller,
          input.description,
        ),
      ),
    ),
  /** Remove: `{ confirm }` lists what a person must confirm first; `{ removed: true }` once it is gone. */
  removeWorktree: t.procedure
    .input(removeWorktreeInput)
    .mutation(({ ctx, input }) =>
      refusals(() =>
        ctx.worktreeChanges.remove(input.project, input.worktree, input.confirmed, ctx.caller),
      ),
    ),
  /** Restart: `{ confirm }` asks once; `{ removed: true }` once the worktree is gone and its item may start again. */
  restartWorktree: t.procedure
    .input(removeWorktreeInput)
    .mutation(({ ctx, input }) =>
      refusals(() =>
        ctx.worktreeChanges.restart(input.project, input.worktree, input.confirmed, ctx.caller),
      ),
    ),
  /** Take back: `{ confirm }` asks once; `{ takenBack: true }` once the leg's lease is closed on the box. */
  takeBack: t.procedure
    .input(takeBackInput)
    .mutation(({ ctx, input }) =>
      refusals(() =>
        ctx.worktreeChanges.takeBack(
          input.project,
          input.worktree,
          input.leg,
          input.confirmed,
          ctx.caller,
        ),
      ),
    ),
  /** Holds a worktree's services up, or releases the hold. */
  holdServices: t.procedure.input(holdServicesInput).mutation(({ ctx, input }) =>
    refusals(async () => {
      await ctx.worktreeChanges.hold(input.project, input.worktree, input.held, ctx.caller)
      return { ok: true as const }
    }),
  ),
  inbox: t.procedure.query(({ ctx }) => ({
    items: ctx.dispatch.items(),
    feeds: ctx.feeds.feeds(),
    drives: ctx.dispatch.drives(),
    paused: ctx.pauses.list(),
  })),
  /** Pauses dispatch in the workspace (`{}`), a project, or a feed of a project. */
  pause: t.procedure.input(pauseInput).mutation(({ ctx, input }) => setPause(ctx, input, true)),
  /** Takes off the pause of exactly that scope, and starts what can start now. */
  resume: t.procedure.input(pauseInput).mutation(({ ctx, input }) => {
    setPause(ctx, input, false)
    // What can start now starts after the answer.
    void ctx.dispatch.pass().catch(() => {})
  }),
})

export type WorkspaceRouter = typeof workspaceRouter
