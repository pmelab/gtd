// The authoring surface of a gtd workflow. Every function here is a thin
// facade over the replay context the engine installs on `globalThis` — keyed by
// a registered symbol, not a module-local variable, so a copy of this file
// a user's `gtd.config.ts` brings along and the copy bundled into the
// gtd binary drive the same replay.

import type {
  Agent,
  AgentOptions,
  Change,
  ChangedRange,
  Changes,
  ChangesOptions,
  Commit,
  CommitOptions,
  CommitResult,
  Flow,
  HumanOptions,
  Human,
  Judge,
  Judgment,
  JudgeQuestion,
  JudgeQuestionInput,
  JudgeSpec,
  Landed,
  Resolved,
  ReviseOptions,
  RootSteps,
  Run,
  RunOptions,
  RunResult,
  ScopeOptions,
  Schema,
  Settings,
  Signal,
  Steps,
  SteeringDocument,
  Stop,
  StepRequest,
  TurnResult,
  Validate,
  ValidateResult,
  ValidateTurn,
  Wait,
  WaitOptions,
  Widget,
  WorkflowOptions,
} from "./api.js"
import { onlyAnswers } from "./answers.js"
import { documentOf, isSchema, schemaFindings } from "./schema.js"

/** Resolve the step with `errors` instead of retrying it. */
export const stop = (errors: string | readonly string[]): Stop => ({
  stop: typeof errors === "string" ? [errors] : errors,
})

const isStop = (result: ValidateResult): result is Stop =>
  typeof result === "object" && result !== null && "stop" in result

const resolved = <O extends { readonly file?: Schema | string | undefined }>(
  options: O,
): Resolved<O> =>
  (isSchema(options.file)
    ? { ...options, file: options.file.steeringFile, schema: options.file }
    : options) as unknown as Resolved<O>

/** The engine side of the facade — see `installContext`. */
export interface FlowContext {
  readonly step: (request: StepRequest) => Promise<unknown>
  readonly pushScope: (scope: ScopeOptions) => void
  readonly popScope: () => void
  readonly read: (path: string) => string | undefined
  readonly glob: (pattern: string) => readonly string[]
  /** The changes from `since` (default: the last step's start) to `to` (default: the tree replay stands on), content read on demand. Throws when a hash names no commit on the branch. */
  readonly changes: (range: { readonly since?: string; readonly to?: string }) => readonly Change[]
  readonly matches: (path: string, pattern: string) => boolean
  readonly widgets: (text: string) => readonly Widget[]
  /** Absent on an engine older than `changedRanges`. */
  readonly lineRanges?: (
    before: string,
    after: string,
  ) => readonly { readonly start: number; readonly end: number }[]
  /** Everything a steering step's turn must still fix in `file`, as `file:line: message` lines. */
  readonly steeringFindings: (file: string) => readonly string[]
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
const deriveName = (kind: string, from: Function): string => {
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

/** The schema's findings for the file as it stands, with the review ranges checked against `since`. */
const schemaErrors = (
  schema: Schema | undefined,
  options: { readonly ranges: boolean } = { ranges: true },
): readonly string[] => {
  if (schema === undefined) return []
  const text = ctx().read(schema.steeringFile)
  if (text === undefined) return []
  const ranges = options.ranges
    ? (since: string) => changedRanges(ctx().changes({ since }))
    : undefined
  return schemaFindings(schema, ctx().widgets(text), ranges).map(
    (finding) => `${schema.steeringFile}: ${finding}`,
  )
}

/** Puts `errors` in front of the workflow's own verdict; `stop` stays a stop. */
const withErrors = async (
  validate: Validate | undefined,
  given: ValidateTurn,
  errors: readonly string[],
): Promise<ValidateResult> => {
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

/**
 * A steering step's own validator, in front of the workflow's: the file must
 * exist and hold valid widgets that fit its schema, and the turn may change
 * nothing else.
 */
const withSteeringCheck = (options: Resolved<AgentOptions>): Resolved<AgentOptions>["validate"] => {
  const { file, validate, schema } = options
  if (file === undefined) return validate
  return async (given) => {
    const others = given.changes.paths.filter((path) => path !== file)
    const errors = [
      ...ctx().steeringFindings(file),
      ...schemaErrors(schema),
      ...(others.length === 0
        ? []
        : [
            `this step writes only ${file}; undo your changes to ${others.join(", ")} — say what should change in ${file} instead`,
          ]),
    ]
    return withErrors(validate, given, errors)
  }
}

/** A person's turn on a schema file: the schema's findings retry at the gate. */
const withSchemaCheck = (options: Resolved<HumanOptions>): Resolved<HumanOptions>["validate"] => {
  const { validate, schema } = options
  if (schema === undefined) return validate
  return async (given) => withErrors(validate, given, schemaErrors(schema, { ranges: false }))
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
  const args = agentArgs(first, second, third)
  const { name, prompt } = args
  const options = resolved(args.options)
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

/** A human gate: the process rests until a person lands a turn. */
export const human: Human = async (
  first?: string | HumanOptions,
  messageOrOptions?: string | HumanOptions,
  options?: HumanOptions,
): Promise<TurnResult> => {
  const literal = typeof first === "string"
  const name = literal ? first : deriveName("human", human)
  if (!literal) messageOrOptions = first
  noValidatorStep("human", name)
  const message = typeof messageOrOptions === "string" ? messageOrOptions : undefined
  const given = (typeof messageOrOptions === "string" ? options : messageOrOptions) ?? {}
  // The facade runs the revise loop, so the engine never sees `revise`.
  const { revise, ...opts } = resolved(given)
  if (opts.file === undefined || revise === false) return gate(name, message, opts)
  return revised(name, message, opts, opts.file, given.file!, revise ?? {})
}

/** A gate that loops through `<name>:revise` until the person lands only widget answers. */
const revised = async (
  name: string,
  message: string | undefined,
  opts: Resolved<HumanOptions>,
  path: string,
  file: Schema | string,
  { context: extra, rounds, ...persona }: ReviseOptions,
): Promise<TurnResult> => {
  const prompt = revisePrompt(path) + (extra === undefined ? "" : `\n\n${extra}`)
  let shown = message
  for (let round = 0; ;) {
    const result = await gate(name, shown, opts)
    if (onlyAnswers(ctx().widgets, result.changes.get(path))) return result
    if (round >= (rounds ?? Infinity)) {
      shown = `This gate's ${rounds} revise turns are used up, and your last landing changed more than answers in ${path}. Edit it yourself, then land it unchanged to move on.`
      continue
    }
    round++
    await inScope(persona, () => agent(`${name}:revise`, prompt, { file }))
    shown = message
  }
}

const revisePrompt = (file: string): string =>
  `The person edited \`${file}\` at the gate. Work each of their prose edits and what each footnote ([^1]) says into the document, then remove every footnote marker and its note. Keep their answers (ticked boxes, selections, own answers after ✏️) as they are.`

/** One gate: the person's landing, retried at the gate while its validator returns errors. */
const gate = async (
  name: string,
  message: string | undefined,
  opts: Resolved<HumanOptions>,
): Promise<TurnResult> => {
  const context = ctx()
  const validate = withSchemaCheck(opts)
  const base = typeof validate === "function" ? context.head() : ""
  const result = turnOf(
    await context.step({
      kind: "human",
      name,
      ...(message === undefined ? {} : { message }),
      options: opts,
    }),
  )
  if (typeof validate !== "function") return result
  return settle(name, validate, base, result, async (errors) =>
    turnOf(
      await context.step({
        kind: "human",
        name,
        message: errors.join("\n"),
        options: opts,
      }),
    ),
  )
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

/** A check: `body` runs at the edge and its effect on the tree is committed. */
const run: Run = async (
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

export function read(schema: Schema): SteeringDocument | undefined
export function read(path: string): string | undefined
/** A file's text, or a schema's file as a typed document; `undefined` when it does not exist. */
export function read(target: string | Schema): string | SteeringDocument | undefined {
  if (!isSchema(target)) return ctx().read(target)
  const text = ctx().read(target.steeringFile)
  return text === undefined ? undefined : documentOf(target, ctx().widgets(text))
}

/** Every path in the tree matching `pattern` (`*` stays within a segment, `**` crosses them). */
export const glob = (pattern: string): readonly string[] => ctx().glob(pattern)

const toChanges = (list: readonly Change[]): Changes =>
  Object.freeze(
    Object.assign([...list], {
      paths: list.map((c) => c.path),
      get: (path: string) => list.find((c) => c.path === path),
    }),
  )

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

// ── The workflow ────────────────────────────────────────────────────────────

// Registered, like the replay context: any copy of this file marks for the engine's.
const MARKED = Symbol.for("@pmelab/gtd/workflow")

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
