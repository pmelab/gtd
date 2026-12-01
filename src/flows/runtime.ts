// The authoring surface of a gtd workflow. Every function here is a thin
// facade over the replay context the engine installs on `globalThis` — keyed by
// a registered symbol, not a module-local variable, so a copy of this file
// a user's `gtd.config.ts` brings along and the copy bundled into the
// gtd binary drive the same replay.

interface SteeringCommon {
  /** Display name for drivers and viewers. */
  readonly label?: string | undefined
  /** The commit this step reviews changes since — what `gtd base` prints while it rests here. */
  readonly base?: string | undefined
  /** Land this step with no git hooks: its commit runs with `--no-verify`. */
  readonly noHooks?: boolean | undefined
}

/** A step's steering file, read as widgets. */
type SteeringFile = {
  /** The steering file — a repository path under `.gtd/`. */
  readonly file?: string | undefined
}

/** A steering-file declaration shared by the steps that rest on one. */
export type SteeringOptions = SteeringCommon & SteeringFile

/** What a validator is told about the work so far. */
export interface ValidateTurn {
  /** Every change since before the first try, minus the files the validator's own steps wrote. */
  readonly changes: Changes
  /** 1 for the first turn, 2 for the retry at `<step>#2`, and so on. */
  readonly attempt: number
  /** A steering step's own findings for this turn (its file and its one-file rule); empty otherwise. They retry unless the validator returns `stop`. */
  readonly steering: readonly string[]
}

/** A validator's verdict that no retry will help: the step resolves with these errors. */
export interface Stop {
  readonly stop: readonly string[]
}

/** Resolve the step with `errors` instead of retrying it. */
export const stop = (errors: string | readonly string[]): Stop => ({
  stop: typeof errors === "string" ? [errors] : errors,
})

const isStop = (result: ValidateResult): result is Stop =>
  typeof result === "object" && result !== null && "stop" in result

export type ValidateResult = string | readonly string[] | Stop | undefined

/** Runs after each landed turn; errors it returns become the retry at `<step>#<n>`, `stop(errors)` resolves the step. Only `check`, `run` and `judge` may run inside. */
type Validate = (turn: ValidateTurn) => Promise<ValidateResult>

interface AgentCommon {
  /** With `file`: the widget kinds the steering file may hold. Static content is always allowed. */
  readonly widgets?: readonly WidgetKind[] | undefined
  readonly validate?: Validate | undefined
  /** The retry's `content`, instead of the default lead-in plus the errors. */
  readonly correction?: ((errors: readonly string[]) => string) | undefined
}

export type AgentOptions = SteeringOptions & AgentCommon

interface HumanCommon {
  readonly message?: string | undefined
  /** Runs after each landed turn; errors it returns rest at `<step>#<n>`, shown as the message. */
  readonly validate?: Validate | undefined
  /**
   * A landing that changes nothing completes the gate — accepting as-is.
   * Without this a clean landing is a no-op: the gate waits for a change.
   */
  readonly acceptClean?: boolean | undefined
}

export type HumanOptions = HumanCommon &
  (
    | (SteeringOptions & { readonly approve?: false | undefined })
    | (SteeringCommon & {
        /**
         * A sign-off gate: only a clean landing completes it, and that commit
         * carries `Gtd-Approved: {"step":"<step>#<n>","name":"<name>","email":"<email>"}`.
         * A dirty landing is refused. Implies `acceptClean`. Excludes `file`:
         * an approval records exactly the judged tree.
         */
        readonly approve: true
        readonly file?: undefined
      })
  )

/** A step that rests on no steering file. */
type NoSteeringFile = { readonly file?: undefined }

export type RunOptions = SteeringCommon & NoSteeringFile

/** What a step's landing recorded. `cost` and `seconds` are absent when unknown, never zero. */
export interface Landing {
  /** The landing commit; empty while the turn is still pending. */
  readonly commit: string
  /** The actor the landing is attributed to. */
  readonly author: string
  /** Summed from the landing's `Gtd-Cost:` trailers. */
  readonly cost?: number
  /** The driver's recorded duration of the turn. */
  readonly seconds?: number
}

/** Every step's result carries its landing. */
export interface Landed {
  readonly landing: Landing
}

/** What a run step resolves to: the body's exit status and its stdout and stderr, merged in order, colour codes stripped. */
export interface RunResult extends Landed {
  readonly exit: number
  readonly output: string
}

/** What an agent or human step resolves to: the changes the turn made. */
export interface TurnResult extends Landed {
  readonly changes: Changes
  /** Set when the validator stopped the step: the errors it gave. */
  readonly errors?: readonly string[]
}

/** What a commit step resolves to: the commit it put on the user's branch, `undefined` when nothing was committed. */
export interface CommitResult extends Landed {
  readonly shipped: string | undefined
}

/** News a feed delivered to a process resting at a wait step. */
export interface Signal {
  readonly kind: string
  readonly fingerprint: string
  /** When the feed saw it, as an ISO timestamp. */
  readonly at: string
  /** The feed's and the workflow's own; gtd never reads it. */
  readonly data: unknown
}

export type WaitOptions = SteeringCommon &
  NoSteeringFile & {
    /** The signal kinds this wait accepts. */
    readonly kinds: readonly string[]
    /** gtd itself delivers a `timeout` signal once the wait has rested this long, like `"30s"`, `"5m"`, `"1h"` or `"2d"`. */
    readonly timeout?: string | undefined
  }

/** A commit step rests on no steering file. */
export type CommitOptions = SteeringCommon & NoSteeringFile

export type JudgePrimitive = "noul" | "choice" | "score"

export interface JudgeQuestion {
  readonly id: string
  readonly primitive: JudgePrimitive
  readonly instructions: string
  readonly criteria: string
}

/** A question as `judge()` takes it: `"yesno"` is another name for `"noul"`. */
export interface JudgeQuestionInput<Id extends string = string> extends Omit<
  JudgeQuestion,
  "id" | "primitive"
> {
  readonly id: Id
  readonly primitive: JudgePrimitive | "yesno"
}

export type JudgeSpec<Q extends readonly JudgeQuestionInput[] = readonly JudgeQuestion[]> =
  SteeringCommon &
    NoSteeringFile & {
      readonly questions: Q
      /** What the judge sees. The `judgeBudgetBytes` budget is split evenly across the keys; a value over its share keeps its end. */
      readonly evidence: Readonly<Record<string, string>>
      /** The human-facing message a driver unaware of judge gates shows. */
      readonly message?: string | undefined
      /** The repository file this judgment is about — `gtd next --json`'s `judgeFile`. Not a steering file. */
      readonly judgeFile?: string | undefined
    }

/** One recorded answer. A `noul`'s boolean reads as `"yes"`/`"no"`, a `score` as its decimal string. */
export interface JudgeAnswer {
  readonly answer: string
  readonly p: number
}

export interface Judgment<Id extends string = string> extends Landed {
  /**
   * Every question's answer, `undefined` when the turn landed without a verdict for it.
   * Keyed by the question ids: literal ids allow only themselves, a computed id reads as any string.
   */
  readonly answers: Readonly<Record<Id, JudgeAnswer | undefined>>
  /** The evidence keys the budget cut. */
  readonly truncated: readonly string[]
}

/** One path the last step changed. */
export interface Change {
  readonly path: string
  readonly status: "added" | "modified" | "deleted"
  /** The content before the step, `undefined` when the step added the path or it could not be read. */
  readonly before: string | undefined
  /** The content the step left, `undefined` when the step deleted the path or it could not be read. */
  readonly after: string | undefined
}

export interface Changes extends ReadonlyArray<Change> {
  readonly paths: readonly string[]
  readonly get: (path: string) => Change | undefined
}

/** Settings as flow code reads them; `K` narrows to the names a workflow declares. */
export type Settings<K extends string = string> = Readonly<Record<K, string>>

export interface ScopeOptions {
  /** Prefixes every step name inside, and so names their memory scope. */
  readonly name?: string | undefined
  /** The model every agent step inside runs with. */
  readonly model?: string | undefined
  /** The system prompt every agent step inside runs with. */
  readonly system?: string | undefined
  /** The skills every agent step inside runs with; the environment provides them. */
  readonly skills?: readonly string[] | undefined
}

/** What the engine hands an agent step: its own options plus its scope's conversation identity. */
export type AgentRequestOptions = AgentOptions & Pick<ScopeOptions, "model" | "system" | "skills">

export type StepRequest =
  | {
      readonly kind: "agent"
      readonly name: string
      readonly prompt: string
      readonly options: AgentRequestOptions
      /** On a validator retry: the step's original prompt (`prompt` is then the correction). */
      readonly original?: string
    }
  | {
      readonly kind: "human"
      readonly name: string
      readonly options: HumanOptions
    }
  | {
      readonly kind: "run"
      readonly name: string
      readonly body: string
      readonly options: RunOptions
    }
  | {
      readonly kind: "wait"
      readonly name: string
      readonly options: WaitOptions
    }
  | {
      readonly kind: "commit"
      readonly name: string
      readonly message: string
      readonly options: CommitOptions
    }
  | {
      readonly kind: "judge"
      readonly name: string
      readonly questions: readonly JudgeQuestion[]
      readonly evidence: Readonly<Record<string, string>>
      readonly options: SteeringCommon &
        NoSteeringFile & {
          readonly message?: string | undefined
          readonly judgeFile?: string | undefined
        }
    }
  | { readonly kind: "restart" }

/** The engine side of the facade — see `installContext`. */
export interface FlowContext {
  readonly step: (request: StepRequest) => Promise<unknown>
  readonly refuse: (message: string) => never
  readonly pushScope: (scope: ScopeOptions) => void
  readonly popScope: () => void
  readonly read: (path: string) => string | undefined
  readonly glob: (pattern: string) => readonly string[]
  /** The changes from `since` (default: the last step's start) to `to` (default: the tree replay stands on), content read on demand. Throws when a hash names no commit on the branch. */
  readonly changes: (range: { readonly since?: string; readonly to?: string }) => readonly Change[]
  readonly matches: (path: string, pattern: string) => boolean
  readonly sections: (text: string) => readonly string[]
  readonly sectionBodies: (text: string) => readonly Section[]
  readonly widgets: (text: string) => readonly Widget[]
  /** Absent on an engine older than `changedRanges`. */
  readonly lineRanges?: (
    before: string,
    after: string,
  ) => readonly { readonly start: number; readonly end: number }[]
  /** Everything a steering step's turn must still fix in `file`, as `file:line: message` lines. */
  readonly steeringFindings: (file: string, options: SteeringCheck) => readonly string[]
  readonly vars: Readonly<Record<string, string>>
  readonly head: () => string
  readonly start: () => string
}

/**
 * Bump only when the installed `FlowContext` object changes shape or semantics;
 * type-only authoring-API changes don't count. A bump past 1 must keep v1
 * members working or move the context to a new symbol key — pre-handshake
 * facades never read the protocol.
 */
export const FLOWS_PROTOCOL = 2

export class FlowsProtocolError extends Error {
  constructor(engine: number, flows: number) {
    const upgrade =
      engine < flows
        ? "upgrade the gtd that runs it"
        : "upgrade the @pmelab/gtd the workflow imports"
    super(
      `gtd: the workflow speaks flows protocol ${flows}, but the engine installed protocol ${engine} — ${upgrade}`,
    )
    this.name = "FlowsProtocolError"
  }
}

const CONTEXT_KEY = Symbol.for("@pmelab/gtd/flow-context")
// Separate from the context so a facade older than the protocol still reads
// the context it expects.
const PROTOCOL_KEY = Symbol.for("@pmelab/gtd/flow-protocol")
// The first mismatch, kept for the engine: workflow code may catch what ctx()
// throws, and the refusal must still win.
const MISMATCH_KEY = Symbol.for("@pmelab/gtd/flow-protocol-mismatch")

type ContextHolder = {
  [CONTEXT_KEY]?: FlowContext | undefined
  [PROTOCOL_KEY]?: number | undefined
  [MISMATCH_KEY]?: Error | undefined
}

/** Engine-only. */
export const installContext = (context: FlowContext | undefined): void => {
  const holder = globalThis as ContextHolder
  holder[CONTEXT_KEY] = context
  holder[PROTOCOL_KEY] = FLOWS_PROTOCOL
  holder[MISMATCH_KEY] = undefined
}

/** Engine-only: the mismatch a facade copy hit during this replay, if any. */
export const protocolMismatch = (): Error | undefined => (globalThis as ContextHolder)[MISMATCH_KEY]

const ctx = (): FlowContext => {
  const holder = globalThis as ContextHolder
  const context = holder[CONTEXT_KEY]
  if (context === undefined) {
    throw new Error("gtd: a workflow step or helper was called outside a gtd replay")
  }
  // An engine older than the handshake installs no number but the context
  // protocol 1 describes.
  const protocol = holder[PROTOCOL_KEY] ?? 1
  if (protocol !== FLOWS_PROTOCOL) {
    const error = new FlowsProtocolError(protocol, FLOWS_PROTOCOL)
    holder[MISMATCH_KEY] ??= error
    throw error
  }
  return context
}

// ── Derived step names ──────────────────────────────────────────────────────

// A step called without a literal name is named for the function that calls it, its kind and the
// call order: the n-th call of a kind inside one function and scope is `fn:kind`, `fn:kind-2`, …
// File and line never enter, so an edit elsewhere in the file keeps every name.
const FRAME = /^\s*at (?:async )?(?:new )?(?:(\S+) )?\(?([^()]*?)(?::\d+){2}\)?$/
const scopeStack = new WeakMap<FlowContext, string[]>()
const callCounts = new WeakMap<FlowContext, Map<string, number>>()

// `from` is the public step being called: its frame and everything above it are cut, so the first
// frame left is the caller, whatever file or bundle the runtime lives in.
const enclosingFunction = (from: Function): string => {
  const holder: { stack?: string } = {}
  Error.captureStackTrace(holder, from)
  const frames = (holder.stack ?? "").split("\n").slice(1)
  for (const frame of frames) {
    const match = FRAME.exec(frame)
    if (match === null) continue
    const fn = (match[1] ?? "").replace(/^.*\./, "")
    return fn === "" || fn.startsWith("<") ? "step" : fn
  }
  return "step"
}

/** Engine-only. `:` joins function and kind: only `.` separates scopes, so a derived name keeps its scope's conversation. */
export const deriveName = (kind: string, from: Function): string => {
  const context = ctx()
  const base = `${enclosingFunction(from)}:${kind}`
  const key = `${(scopeStack.get(context) ?? []).join("/")}\u0000${base}`
  const counts = callCounts.get(context) ?? new Map<string, number>()
  callCounts.set(context, counts)
  const n = (counts.get(key) ?? 0) + 1
  counts.set(key, n)
  return n === 1 ? base : `${base}-${n}`
}

// ── Steps ───────────────────────────────────────────────────────────────────

// While a validator runs: its step's name, and the paths its own steps changed. Keyed by the
// replay's context: a validator suspended at a rest never unwinds, so a global would leak.
type Validating = { readonly name: string; readonly paths: Set<string> }
const validatingBy = new WeakMap<FlowContext, Validating>()

const noValidatorStep = (kind: string, name: string): void => {
  const validating = validatingBy.get(ctx())
  if (validating !== undefined) {
    throw new Error(
      `gtd: step "${name}": ${kind}() cannot run inside the validator of "${validating.name}" — a validator may only run check, run and judge steps`,
    )
  }
}

const noteValidatorPaths = (): void => {
  const validating = validatingBy.get(ctx())
  if (validating !== undefined) for (const c of ctx().changes({})) validating.paths.add(c.path)
}

const errorList = (result: ValidateResult): readonly string[] =>
  result === undefined
    ? []
    : typeof result === "string"
      ? [result]
      : isStop(result)
        ? result.stop
        : result

/**
 * A steering step's own validator, in front of the workflow's: the file must
 * exist and hold valid widgets, and the turn may change nothing else.
 */
const withSteeringCheck = (options: AgentOptions): AgentOptions["validate"] => {
  const { file, validate } = options
  if (file === undefined) return validate
  return async (given) => {
    const others = given.changes.paths.filter((path) => path !== file)
    const errors = [
      ...ctx().steeringFindings(file, {
        widgets: options.widgets,
      }),
      ...(others.length === 0
        ? []
        : [
            `this step writes only ${file}; undo your changes to ${others.join(", ")} — say what should change in ${file} instead`,
          ]),
    ]
    const turn: ValidateTurn = {
      attempt: given.attempt,
      get changes() {
        return given.changes
      },
      steering: errors,
    }
    const verdict = validate === undefined ? undefined : await validate(turn)
    if (isStop(verdict)) return verdict
    return [...errors, ...errorList(verdict)]
  }
}

const refuseScopeOptions = (name: string, options: object): void => {
  for (const key of ["model", "system", "skills"]) {
    if (key in options) {
      throw new Error(
        `gtd: step "${name}": agent() takes no \`${key}\` — set it on the enclosing scope({ ${key} }, ...)`,
      )
    }
  }
}

// The engine answers a turn with its landing; the changes are read at once, before a validator moves on.
const turnOf = (reply: unknown): TurnResult => ({
  ...(reply as Landed),
  changes: toChanges(ctx().changes({})),
})

const sumOptional = (a: number | undefined, b: number | undefined): number | undefined =>
  a === undefined ? b : b === undefined ? a : a + b

/** `later` is the latest turn; cost and seconds add up, absent only when both are absent. */
const addTurn = (total: TurnResult, later: TurnResult): TurnResult => {
  const cost = sumOptional(total.landing.cost, later.landing.cost)
  const seconds = sumOptional(total.landing.seconds, later.landing.seconds)
  return {
    ...later,
    landing: {
      ...later.landing,
      ...(cost !== undefined ? { cost } : {}),
      ...(seconds !== undefined ? { seconds } : {}),
    },
  }
}

export interface Agent {
  (prompt: string, options?: AgentOptions): Promise<TurnResult>
  (name: string, prompt: string, options?: AgentOptions): Promise<TurnResult>
}

// `agent(prompt, options?)` derives its name; `agent(name, prompt, options?)` is the literal form.
const agentArgs = (
  first: string,
  second: string | AgentOptions | undefined,
  third: AgentOptions,
): { name: string; prompt: string; options: AgentOptions } =>
  typeof second === "string"
    ? { name: first, prompt: second, options: third }
    : {
        name: deriveName("agent", agent),
        prompt: first,
        options: second ?? {},
      }

/** An agent turn: `prompt` is emitted, the driver lands the diff. */
export const agent: Agent = async (
  first: string,
  second?: string | AgentOptions,
  third: AgentOptions = {},
): Promise<TurnResult> => {
  const { name, prompt, options } = agentArgs(first, second, third)
  noValidatorStep("agent", name)
  refuseScopeOptions(name, options)
  const context = ctx()
  const { correction } = options
  const validate = withSteeringCheck(options)
  const base = typeof validate === "function" ? context.head() : ""
  const result = turnOf(await context.step({ kind: "agent", name, prompt, options }))
  if (typeof validate !== "function") return result
  return settle(name, validate, base, result, async (errors) =>
    turnOf(
      await context.step({
        kind: "agent",
        name,
        prompt:
          correction !== undefined
            ? correction(errors)
            : `The result did not pass validation. Fix these errors:\n\n${errors.join("\n")}\n`,
        options,
        original: prompt,
      }),
    ),
  )
}

/** Runs `validate` on each landed turn; on errors `retry` lands the next turn, until it passes or stops. */
const settle = async (
  name: string,
  validate: Validate,
  base: string,
  first: TurnResult,
  retry: (errors: readonly string[]) => Promise<TurnResult>,
): Promise<TurnResult> => {
  const context = ctx()
  const own = new Set<string>()
  // Paths an agent turn or a person changed. Whatever changed since the last validator returned
  // is theirs — even on a path a validator `run` (lint --fix) wrote in an earlier round.
  const actorPaths = new Set<string>()
  let validated = base
  const validateNow = async (attempt: number): Promise<ValidateResult> => {
    for (const c of context.changes({ since: validated })) actorPaths.add(c.path)
    const turn: ValidateTurn = {
      attempt,
      steering: [],
      get changes() {
        return toChanges(
          context
            .changes({ since: base })
            .filter((c) => !own.has(c.path) || actorPaths.has(c.path)),
        )
      },
    }
    validatingBy.set(context, { name, paths: own })
    try {
      return await inScope(`${name}.validate`, () => validate(turn))
    } finally {
      validatingBy.delete(context)
      validated = context.head()
    }
  }

  let result = first
  for (let attempt = 1; ; attempt++) {
    const verdict = await validateNow(attempt)
    const errors = errorList(verdict)
    const settled = (): TurnResult => ({
      ...result,
      changes: toChanges(context.changes({ since: base })),
    })
    if (isStop(verdict)) return { ...settled(), errors }
    if (errors.length === 0) return settled()
    result = addTurn(result, await retry(errors))
  }
}

// `Omit` over a union collapses it; this keeps each member's own rules.
type OmitEach<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never

export interface Human {
  /** `message` is what the person sees, so `options` take none. */
  (name: string, message: string, options?: OmitEach<HumanOptions, "message">): Promise<TurnResult>
  (name: string, options?: HumanOptions): Promise<TurnResult>
  /** Derived name. */
  (options?: HumanOptions): Promise<TurnResult>
}

/** A human gate: the process rests until a person lands a turn. */
export const human: Human = async (
  first?: string | HumanOptions,
  messageOrOptions?: string | HumanOptions,
  options?: OmitEach<HumanOptions, "message">,
): Promise<TurnResult> => {
  const literal = typeof first === "string"
  const name = literal ? first : deriveName("human", human)
  if (!literal) messageOrOptions = first
  noValidatorStep("human", name)
  const context = ctx()
  const resolved: HumanOptions =
    typeof messageOrOptions === "string"
      ? { ...options, message: messageOrOptions }
      : (messageOrOptions ?? {})
  const { validate } = resolved
  const base = typeof validate === "function" ? context.head() : ""
  const result = turnOf(await context.step({ kind: "human", name, options: resolved }))
  if (typeof validate !== "function") return result
  return settle(name, validate, base, result, async (errors) =>
    turnOf(
      await context.step({
        kind: "human",
        name,
        options: { ...resolved, message: errors.join("\n") },
      }),
    ),
  )
}

interface Wait {
  (options: WaitOptions): Promise<Signal>
  (name: string, options: WaitOptions): Promise<Signal>
}

/** A wait step: the process rests until a signal of one of `options.kinds` arrives, and resolves to it. */
const wait: Wait = (
  first: string | WaitOptions,
  second?: WaitOptions,
): Promise<Signal & Landed> => {
  const name = typeof first === "string" ? first : deriveName("wait", wait)
  const options = typeof first === "string" ? second! : first
  noValidatorStep("wait", name)
  return ctx().step({ kind: "wait", name, options }) as Promise<Signal & Landed>
}

export interface Run {
  (body: string, options?: RunOptions): Promise<RunResult>
  (name: string, body: string, options?: RunOptions): Promise<RunResult>
}

/** A check: `body` runs at the edge and its effect on the tree is committed. */
export const run: Run = async (
  first: string,
  second?: string | RunOptions,
  third: RunOptions = {},
): Promise<RunResult> => {
  const literal = typeof second === "string"
  const name = literal ? first : deriveName("run", run)
  const body = literal ? second : first
  const options = literal ? third : (second ?? {})
  const result = (await ctx().step({
    kind: "run",
    name,
    body,
    options,
  })) as RunResult
  noteValidatorPaths()
  return result
}

interface Commit {
  (message: string, options?: CommitOptions): Promise<CommitResult>
  (name: string, message: string, options?: CommitOptions): Promise<CommitResult>
}

/**
 * Squashes HEAD's tree, with `.gtd/` as the user's branch has it, into one commit on the user's branch
 * with `message`, and moves that branch there; HEAD stays on `gtd/<b>`.
 * Resolves to the new commit's hash as `shipped` — `undefined` when nothing was committed — and its landing.
 */
const commit: Commit = (
  first: string,
  second?: string | CommitOptions,
  third: CommitOptions = {},
): Promise<CommitResult> => {
  const literal = typeof second === "string"
  const name = literal ? first : deriveName("commit", commit)
  const message = literal ? second : first
  const options = literal ? third : (second ?? {})
  noValidatorStep("commit", name)
  return ctx().step({
    kind: "commit",
    name,
    message,
    options,
  }) as Promise<CommitResult>
}

export interface Judge {
  <const Q extends readonly JudgeQuestionInput[] = readonly JudgeQuestion[]>(
    spec: JudgeSpec<Q>,
  ): Promise<Judgment<Q[number]["id"]>>
  <const Q extends readonly JudgeQuestionInput[] = readonly JudgeQuestion[]>(
    name: string,
    spec: JudgeSpec<Q>,
  ): Promise<Judgment<Q[number]["id"]>>
}

/** A judge gate: resolves to what the judge answered, for the flow to decide on. */
export const judge: Judge = (
  first: string | JudgeSpec<readonly JudgeQuestionInput[]>,
  second?: JudgeSpec<readonly JudgeQuestionInput[]>,
): Promise<Judgment<string>> => {
  const name = typeof first === "string" ? first : deriveName("judge", judge)
  const spec = typeof first === "string" ? second! : first
  const { questions, evidence, ...options } = spec
  // Normalized here, so the engine and every driver only ever see `noul`.
  const canonical = questions.map((q) =>
    q.primitive === "yesno" ? { ...q, primitive: "noul" as const } : (q as JudgeQuestion),
  )
  return ctx()
    .step({
      kind: "judge",
      name,
      questions: canonical,
      evidence,
      options,
    })
    .then((judgment) => {
      noteValidatorPaths()
      return judgment as Judgment<string>
    })
}

/** End the episode from any depth. The next episode starts the flow afresh. */
export const restart = (): Promise<never> => {
  noValidatorStep("restart", "restart")
  return ctx().step({ kind: "restart" }) as Promise<never>
}

/** Refuse the pending turn: nothing lands, the process stays where it rests. */
export const refuse = (message: string): never => ctx().refuse(message)

// ── Composition ─────────────────────────────────────────────────────────────

const SCOPE_KEYS = ["name", "model", "system", "skills"]

const inScope = async <T>(scope: string | ScopeOptions, fn: () => Promise<T>): Promise<T> => {
  const context = ctx()
  if (typeof scope !== "string") {
    for (const key of Object.keys(scope)) {
      if (SCOPE_KEYS.includes(key)) continue
      throw new Error(
        key === "access"
          ? "gtd: scope(): `access` was removed — gtd enforces no access control; see docs/adr/0025-gtd-enforces-no-access-control.md"
          : `gtd: scope(): \`${key}\` is not a known option — scope() takes name, model, system and skills`,
      )
    }
  }
  const stack = scopeStack.get(context) ?? []
  scopeStack.set(context, stack)
  stack.push(typeof scope === "string" ? scope : (scope.name ?? ""))
  context.pushScope(typeof scope === "string" ? { name: scope } : scope)
  try {
    return await fn()
  } finally {
    context.popScope()
    stack.pop()
  }
}

/** The steps of one conversation: reusable flow code takes these as an argument. */
export interface Steps {
  readonly agent: Agent
  readonly human: Human
  readonly wait: typeof wait
  readonly run: typeof run
  readonly commit: typeof commit
  readonly judge: typeof judge
  /**
   * Run `fn` in a conversation of its own: `scope("build", fn)` prefixes every step name
   * with `build.` (also their memory scope); an object may add the model, system prompt and
   * skills its agent steps run with. One call is one conversation — put it outside a loop
   * to keep a conversation across iterations.
   */
  readonly scope: <T>(scope: string | ScopeOptions, fn: (steps: Steps) => Promise<T>) => Promise<T>
}

/** What a flow receives: the steps of the root conversation, which has no `agent`. */
export type RootSteps = Omit<Steps, "agent">

const steps: Steps = {
  agent,
  human,
  wait,
  run,
  commit,
  judge,
  scope: (scope, fn) => inScope(scope, () => fn(steps)),
}

/** The steps the engine hands a flow. */
export const rootSteps: RootSteps = (({ agent: _agent, ...root }) => root)(steps)

// ── Reads of the commit replay stands on ────────────────────────────────────

export const read = (path: string): string | undefined => ctx().read(path)

/** Every path in the tree matching `pattern` (`*` stays within a segment, `**` crosses them). */
export const glob = (pattern: string): readonly string[] => ctx().glob(pattern)

const toChanges = (list: readonly Change[]): Changes =>
  Object.freeze(
    Object.assign([...list], {
      paths: list.map((c) => c.path),
      get: (path: string) => list.find((c) => c.path === path),
    }),
  )

/** Whether `path` matches `pattern` in the `glob()`/`changes()` dialect. */
export const matches = (path: string, pattern: string): boolean => ctx().matches(path, pattern)

/** What `changes()` reads: from `since` to `to`, only the paths matching `paths`. */
export interface ChangesOptions {
  /** Defaults to the commit the last landed step started from; any ancestor of the episode base. */
  readonly since?: string
  /** Defaults to the current commit; must be on the branch. */
  readonly to?: string
  /** One glob or a list; a path matching any is kept. */
  readonly paths?: string | readonly string[]
}

/** What changed between `since` and `to` — by default, what the last step changed. */
export const changes = (options: ChangesOptions = {}): Changes => {
  const context = ctx()
  const all = context.changes({
    ...(options.since !== undefined ? { since: options.since } : {}),
    ...(options.to !== undefined ? { to: options.to } : {}),
  })
  const globs = options.paths === undefined ? undefined : [options.paths].flat()
  return toChanges(
    globs === undefined ? all : all.filter((c) => globs.some((g) => context.matches(c.path, g))),
  )
}

/** One changed line range of a path: post-image lines, 1-based and inclusive. */
export interface ChangedRange {
  readonly path: string
  readonly start: number
  readonly end: number
}

/**
 * The post-image line ranges `changes` touched, per path in order. Added and
 * changed lines give their lines; a pure deletion gives the line it left
 * behind. A deleted path has no post-image and gives none.
 */
export const changedRanges = (changes: readonly Change[]): readonly ChangedRange[] => {
  const context = ctx()
  if (typeof context.lineRanges !== "function") {
    throw new Error("gtd: changedRanges() needs a newer gtd — upgrade the gtd that runs it")
  }
  const lineRanges = context.lineRanges
  return changes
    .filter((c) => c.after !== undefined)
    .flatMap((c) =>
      lineRanges(c.before ?? "", c.after ?? "").map((range) => ({
        path: c.path,
        ...range,
      })),
    )
}

/** The commit the process stands on at this point of the flow. */
export const head = (): string => ctx().head()

/** The process's diff base: the commit before it began. */
export const start = (): string => ctx().start()

const settingsProxy = (
  read: () => Readonly<Record<string, string>>,
): Readonly<Record<string, string>> =>
  new Proxy(
    {},
    {
      get: (_target, key) => (typeof key === "string" ? read()[key] : undefined),
      has: (_target, key) => typeof key === "string" && key in read(),
      ownKeys: () => Object.keys(read()),
      getOwnPropertyDescriptor: (_target, key) =>
        typeof key === "string" && key in read()
          ? { enumerable: true, configurable: true, value: read()[key] }
          : undefined,
    },
  )

/** The parameters: pinned at process start, so flow code may branch on them. */
export const params: Settings = settingsProxy(() => ctx().vars)

/**
 * `params`, typed by the names `declared` holds — pass the workflow's
 * `params`. Every declared name resolves to a string, so none reads as
 * possibly `undefined`, and a misspelled one is a type error.
 */
export const paramsOf = <D extends Readonly<Record<string, string>>>(
  _declared: D,
): Settings<keyof D & string> => params as Settings<keyof D & string>

// ── Text utilities ──────────────────────────────────────────────────────────

/** The top-level `## ` heading texts of markdown `text`. */
export const sections = (text: string): readonly string[] => ctx().sections(text)

export interface Section {
  readonly title: string
  /** The section's own markdown, its heading line included. */
  readonly body: string
}

/** The top-level `## ` sections of markdown `text`, each with its own markdown. */
export const sectionBodies = (text: string): readonly Section[] => ctx().sectionBodies(text)

export type WidgetKind =
  | "review-checklist"
  | "single-select"
  | "multi-select"
  | "boolean"
  | "static"

interface WidgetBase {
  readonly title: string
  /** The 1-based line the widget starts on. */
  readonly line: number
  /** Labels of the annotations whose markers sit in the widget. */
  readonly annotations: readonly string[]
  /** `false` only for a single select with no answer and a review checklist with an unticked hunk. */
  readonly answered: boolean
}

interface InputWidgetBase extends WidgetBase {
  /** The markdown between the widget's heading and its checkboxes. */
  readonly description: string
}

export interface WidgetChoice {
  readonly label: string
  readonly checked: boolean
}

export interface WidgetCustomAnswer {
  readonly text: string
  readonly checked: boolean
}

export interface WidgetHunk {
  readonly pointer: string
  readonly path: string
  readonly start: number
  readonly end: number
  readonly note: string
  readonly checked: boolean
}

export type Widget =
  | (InputWidgetBase & {
      readonly kind: "single-select" | "multi-select"
      readonly options: readonly WidgetChoice[]
      readonly custom?: WidgetCustomAnswer
    })
  | (InputWidgetBase & {
      readonly kind: "boolean"
      readonly label: string
      readonly checked: boolean
    })
  | (InputWidgetBase & {
      readonly kind: "review-checklist"
      readonly hunks: readonly WidgetHunk[]
    })
  | (WidgetBase & { readonly kind: "static"; readonly markdown: string })

export interface SteeringCheck {
  readonly widgets?: readonly WidgetKind[] | undefined
}

/** The widgets of steering file `file` in file order; none when it does not exist. */
export const widgets = (file: string): readonly Widget[] => {
  const text = ctx().read(file)
  return text === undefined ? [] : ctx().widgets(text)
}

/** The widgets a person still has to answer: a single select, a review checklist with an unticked hunk. */
export const unanswered = (list: readonly Widget[]): readonly Widget[] =>
  list.filter((w) => !w.answered)

/** The labels of every annotation marker in the widgets. */
export const annotations = (list: readonly Widget[]): readonly string[] =>
  list.flatMap((w) => w.annotations)

// ── The workflow ────────────────────────────────────────────────────────────

/** A workflow's one flow. */
export type Flow = (steps: RootSteps) => Promise<unknown>

// Registered, like the replay context: any copy of this file marks for the engine's.
const MARKED = Symbol.for("@pmelab/gtd/workflow")

/** What `workflow(flow, options)` takes. */
export interface WorkflowOptions {
  /** Parameters this workflow declares: each a string a `gtd start` may override with `--param`. */
  readonly params?: Readonly<Record<string, string>> | undefined
  /** Parameters that `gtd start` refuses to leave empty. */
  readonly required?: readonly string[] | undefined
  /** Per-parameter check at `gtd start`: the allowed values, or `"number"`. */
  readonly checks?: Readonly<Record<string, "number" | readonly string[]>> | undefined
  /** Environment variables this workflow names, with defaults: scripts read `GTD_<NAME>`, prompts say `{{env.<name>}}`. */
  readonly env?: Readonly<Record<string, string>> | undefined
  /** `gtd summary`'s prompt for this workflow. */
  readonly summary?: Summary | undefined
}

/**
 * Make `flow` a workflow: exported from `gtd.config.ts`, it is startable by its
 * export name. An exported function not passed through this is a plain helper.
 * Returns a new function that runs `flow`, leaving `flow` itself untouched, so
 * an already-marked flow can be wrapped again: like a build, the options given
 * are the whole set — the wrapped flow's own are not inherited.
 */
export const workflow = (flow: Flow, options: WorkflowOptions = {}): Flow => {
  const marked: Flow = (steps) => flow(steps)
  Object.defineProperty(marked, "name", { value: flow.name })
  Object.defineProperty(marked, MARKED, { value: { ...options } })
  return marked
}

/** The options `value` was marked with, or `undefined` when it went through no `workflow()`. */
export const markedOptions = (value: unknown): Readonly<Record<string, unknown>> | undefined =>
  typeof value === "function" && MARKED in value
    ? (value as unknown as Record<symbol, Readonly<Record<string, unknown>>>)[MARKED]
    : undefined

export interface SummaryContext {
  readonly entryCommit: string
  readonly processBase: string
  readonly processTip: string
  readonly humanCommits: readonly {
    readonly hash: string
    readonly state: string
  }[]
  readonly processCost: number
  readonly processCostByModel: readonly {
    readonly model: string
    readonly cost: number
  }[]
  /** Seconds recorded by `gtd land --duration` on check turns. */
  readonly processCheckSeconds: number
  /** Seconds recorded by `gtd land --duration` on every other turn. */
  readonly processPromptSeconds: number
  readonly vars: Readonly<Record<string, string>>
}

/** `gtd summary`'s prompt — a workflow's optional `summary` option. */
export type Summary = (context: SummaryContext) => string
