import {
  installContext,
  rootSteps,
  protocolMismatch,
  type FlowContext,
  type Change,
  type JudgeAnswer,
  type JudgeQuestion,
  type ScopeOptions,
  type StepRequest,
  type Flow,
  type RunResult,
  type Landing,
} from "../flows/internal.js"
import { sectionBodies, sections } from "../steering/index.js"
import { changedRanges, steeringStepFindings } from "../steering/internal.js"
import { flowWidgets } from "./FlowWidgets.js"
import { globMatches, PIN_PATH, runLogPath, RUN_LOG_PREFIX, SIGNAL_PATH } from "../wire/index.js"
import { diffTrees, isEmptyDiff, withoutPaths, type TreeView } from "./Tree.js"
import {
  formatStepId,
  parseCommitMessage,
  type CommitMessage,
  type JudgeVerdict,
  type StepId,
  ENGINE_PREFIX,
  pinStateIn,
} from "./Trailers.js"

const namesUnpin = (commit: ParsedCommit): boolean => {
  const unpin = pinStateIn(commit.parsed.format, "remove")
  return unpin !== undefined && commit.parsed.parsed?.to === unpin
}

export interface EpisodeCommit {
  readonly hash: string
  readonly message: string
  readonly tree: TreeView
  /** The commit's second parent: the ship a format 6 ship landing merges. */
  readonly mergeParent?: string
}

/**
 * The commits one episode consists of. `base` is where the first step starts
 * reading from: the commit before the episode, or an entered process's opening
 * commit — which completes no step and so is never in `commits`.
 */
export interface Episode {
  readonly base: { readonly hash: string; readonly tree: TreeView }
  readonly commits: readonly EpisodeCommit[]
}

/** The turn a landing is about to commit, completing the step the episode rests at. */
export interface PendingTurn {
  readonly tree: TreeView
  readonly verdicts?: readonly JudgeVerdict[]
  /** What a pending ship step resolves to: a stand-in hash when it will ship, the real one exists only once it landed. */
  readonly shipped?: string
  /** The turn's recorded cost and duration, as the land options carry them: the landing commit must replay to the same landing. */
  readonly cost?: number
  readonly seconds?: number
}

export interface ReplayInput {
  readonly flow: Flow
  readonly episode: Episode
  /** Process settings: flow code may branch on these. */
  readonly vars: Readonly<Record<string, string>>
  /** The process's diff base — what `start()` returns. */
  readonly start: string
  /** `start`'s tree, for a diff base outside the episode (an entered process's review base predates its opening commit). */
  readonly startTree?: TreeView
  /** The tree of any commit on the branch, for a `changes({ since })` older than the episode; `undefined` when it names none. */
  readonly treeAt?: (hash: string) => TreeView | undefined
  readonly budgetBytes: number
  readonly pending?: PendingTurn
}

export type StepKind = Exclude<StepRequest["kind"], "restart">

type Actor = "agent" | "human" | "check" | "commit" | "judge" | "signal"

const actorOfKind = (kind: StepKind): Actor =>
  kind === "run"
    ? "check"
    : kind === "commit"
      ? "commit"
      : kind === "agent"
        ? "agent"
        : kind === "human"
          ? "human"
          : kind === "wait"
            ? "signal"
            : "judge"

/** One step replay reached, completed or not. */
export interface ReachedStep {
  readonly id: StepId
  /** The scoped name — the step's node id and subject name. */
  readonly name: string
  readonly kind: StepKind
  readonly actor: Actor
  readonly request: Exclude<StepRequest, { kind: "restart" }>
  /** Everything before the name's last `.` — `""` at the root. */
  readonly memoryScope: string
  /** The commit replay stood on when it reached this step. */
  readonly enteredAt: string
  /** Whether the judge budget cut this step's evidence. */
  readonly truncated: boolean
  /** The named `scope()` calls enclosing the step, outermost first: each call's prefix and its own id. */
  readonly scopeCalls: readonly {
    readonly prefix: string
    readonly call: number
  }[]
}

export type ReplayOutcome =
  | {
      readonly kind: "rest"
      readonly rest: ReachedStep
      readonly trace: readonly ReachedStep[]
      /** The step the pending turn completed, when one was supplied. */
      readonly landed: ReachedStep | undefined
    }
  | {
      readonly kind: "ended"
      readonly via: "return" | "restart"
      readonly trace: readonly ReachedStep[]
      readonly landed: ReachedStep | undefined
    }
  | {
      readonly kind: "divergence"
      readonly message: string
      /** The commit replay last stood on — where a repin anchors. */
      readonly at: string
      /** The step replay reached there; `undefined` when the flow ended instead. */
      readonly reached: string | undefined
    }
  | { readonly kind: "refused"; readonly message: string }
  | { readonly kind: "failed"; readonly message: string }

const memoryScopeOf = (name: string): string => {
  const dot = name.lastIndexOf(".")
  return dot === -1 ? "" : name.slice(0, dot)
}

/** Is `name` inside `scope`'s subtree? The root scope `""` holds everything. */
const inScope = (name: string, scope: string): boolean =>
  scope === "" || name === scope || name.startsWith(`${scope}.`)

/**
 * Where the current unbroken run of rests inside `scope`'s subtree began —
 * a dip into a descendant scope does not break it, a sibling or ancestor
 * does, and so does a fresh `scope()` call of the same scope.
 */
export const scopeRunStart = (trace: readonly ReachedStep[], scope: string): number => {
  let start = -1
  for (let k = 0; k < trace.length; k++) {
    if (!inScope(trace[k]!.memoryScope, scope)) continue
    const previous = trace[k - 1]
    const unbroken =
      previous !== undefined &&
      inScope(previous.memoryScope, scope) &&
      scopeCallOf(previous, scope) === scopeCallOf(trace[k]!, scope)
    if (!unbroken) start = k
  }
  return start
}

/** The `scope()` call that owns `scope`'s run at `step` — a new call is a new conversation. */
export const scopeCallOf = (step: ReachedStep, scope: string): number | undefined => {
  let call: number | undefined
  let depth = -1
  // An unnamed child shares its parent's prefix; the outermost call of the deepest prefix owns the run.
  for (const entry of step.scopeCalls)
    if (inScope(scope, entry.prefix) && entry.prefix.length > depth) {
      call = entry.call
      depth = entry.prefix.length
    }
  return call
}

/** The innermost `scope()` call of `step`, named or not. */
export const innermostCallOf = (step: ReachedStep): number | undefined =>
  step.scopeCalls[step.scopeCalls.length - 1]?.call

class Stop extends Error {}

const short = (hash: string): string => hash.slice(0, 7)

/** One step's changes; content is read only when a flow asks for it. */
const changesBetween = (before: TreeView, after: TreeView): readonly Change[] => {
  const diff = diffTrees(before, after)
  const change = (path: string, status: Change["status"]): Change => ({
    path,
    status,
    get before() {
      return status === "added" ? undefined : before.read(path)
    },
    get after() {
      return status === "deleted" ? undefined : after.read(path)
    },
  })
  return [
    ...diff.added.map((path) => change(path, "added")),
    ...diff.modified.map((path) => change(path, "modified")),
    ...diff.deleted.map((path) => change(path, "deleted")),
  ].sort((a, b) => a.path.localeCompare(b.path))
}

const normalizeAnswer = (answer: string | number | boolean): string =>
  typeof answer === "boolean" ? (answer ? "yes" : "no") : String(answer)

const answersFrom = (
  verdicts: readonly JudgeVerdict[],
  questions: readonly JudgeQuestion[],
): Readonly<Record<string, JudgeAnswer | undefined>> => {
  const answers: Record<string, JudgeAnswer | undefined> = {}
  for (const question of questions) answers[question.id] = undefined
  for (const verdict of verdicts) {
    if (!(verdict.id in answers)) continue
    answers[verdict.id] = {
      answer: normalizeAnswer(verdict.answer),
      p: verdict.p,
    }
  }
  return answers
}

/** The last `allowedBytes` bytes of `content`, from the first whole line on. */
const tailOf = (content: string, allowedBytes: number): string => {
  const buf = Buffer.from(content, "utf8")
  if (buf.length <= allowedBytes) return content
  const tail = buf.subarray(buf.length - allowedBytes).toString("utf8")
  const newline = tail.indexOf("\n")
  return newline === -1 ? "" : tail.slice(newline + 1)
}

/** Cut each evidence value to an even share of the judge budget; which keys were cut. */
const budgeted = (
  evidence: Readonly<Record<string, string>>,
  budgetBytes: number,
): {
  readonly evidence: Readonly<Record<string, string>>
  readonly truncated: readonly string[]
} => {
  const keys = Object.keys(evidence)
  const share = Math.floor(budgetBytes / Math.max(keys.length, 1))
  const bounded: Record<string, string> = {}
  const truncated: string[] = []
  for (const key of keys) {
    const value = evidence[key]!
    bounded[key] = tailOf(value, share)
    if (bounded[key] !== value) truncated.push(key)
  }
  return { evidence: bounded, truncated }
}

interface Position {
  readonly hash: string
  readonly tree: TreeView
}

interface ParsedCommit extends EpisodeCommit {
  readonly parsed: CommitMessage
}

const anchorOf = (parsed: CommitMessage): string | undefined =>
  parsed.pin === "add" ? parsed.anchor : undefined

const isAnchor = (commit: ParsedCommit): boolean => anchorOf(commit.parsed) !== undefined

/**
 * The commits every anchor sets aside — those between the commit it names and
 * itself — or a fault for an anchor naming no commit still read.
 */
export const setAsideBy = (
  base: string,
  all: readonly { readonly hash: string; readonly parsed: CommitMessage }[],
): { readonly setAside: ReadonlySet<string> } | { readonly fault: string } => {
  const setAside = new Set<string>()
  if (all.every((c) => anchorOf(c.parsed) === undefined)) return { setAside }
  let kept: string[] = []
  for (const commit of all) {
    const anchor = anchorOf(commit.parsed)
    if (anchor !== undefined) {
      const at = anchor === base ? -1 : kept.indexOf(anchor)
      if (anchor !== base && at === -1) {
        return {
          fault: `gtd: commit ${short(commit.hash)} anchors the process at ${short(anchor)}, which is no commit replay reads in this episode`,
        }
      }
      for (const hash of kept.splice(at + 1)) setAside.add(hash)
    }
    kept.push(commit.hash)
  }
  return { setAside }
}

/**
 * Replay one episode: run its entry flow, answering each step from the
 * episode's commits in order, until a step has no commit left — the rest.
 * Pure over its input: the same episode always yields the same outcome, and
 * the only reads are through `TreeView`s.
 */
const STEERING_OPTIONS = ["file", "label", "base", "noHooks"]
// The option keys each step accepts. A gtd.config.ts is evaluated without a
// type check, so a misspelt key would otherwise be silently ignored.
const KNOWN_OPTIONS: Readonly<Record<StepKind, ReadonlySet<string>>> = {
  agent: new Set([
    ...STEERING_OPTIONS,
    "model",
    "system",
    "skills",
    "allowEmpty",
    "validate",
    "cap",
    "exhausted",
    "correction",
    "widgets",
  ]),
  human: new Set([...STEERING_OPTIONS, "message", "acceptClean", "approve"]),
  run: new Set(["label", "base", "noHooks"]),
  commit: new Set(["label", "base"]),
  judge: new Set(["label", "base", "message", "judgeFile", "noHooks"]),
  wait: new Set(["label", "base", "kinds", "timeout", "noHooks"]),
}

const validatorOptionFault = (
  name: string,
  options: Extract<StepRequest, { kind: "agent" }>["options"],
): string | undefined => {
  const { validate, cap, exhausted, correction } = options
  const prefix = `gtd: step "${name}": `
  const notFunction = Object.entries({ validate, exhausted, correction }).find(
    ([, value]) => value !== undefined && typeof value !== "function",
  )
  if (notFunction !== undefined)
    return `${prefix}${notFunction[0]} must be a function in agent() options`
  if (cap !== undefined && !(Number.isInteger(cap) && cap > 0)) {
    return `${prefix}cap must be a positive integer in agent() options`
  }
  return undefined
}

const unknownOptions = (step: ReachedStep): string | undefined => {
  const unknown = Object.keys(step.request.options).filter(
    (key) => !KNOWN_OPTIONS[step.kind].has(key),
  )
  if (unknown.length === 0) return undefined
  return `gtd: step "${step.name}": unknown key(s) ${unknown.join(", ")} in ${step.kind}() options`
}

const approveConflict = (step: ReachedStep): string | undefined => {
  const request = step.request
  if (request.kind !== "human" || request.options.approve !== true) return undefined
  if (request.options.file === undefined) return undefined
  return `gtd: step "${step.name}": approve cannot be combined with file in human() options — an approval records exactly the judged tree, and a steering file is rewritten on landing`
}

const WIDGET_KINDS = new Set([
  "review-checklist",
  "single-select",
  "multi-select",
  "boolean",
  "static",
])

const isWidgetList = (value: unknown): boolean =>
  Array.isArray(value) && value.every((kind) => WIDGET_KINDS.has(kind as string))

const widgetShapeFault = (widgets: unknown): string | undefined =>
  widgets !== undefined && !isWidgetList(widgets)
    ? `widgets must list widget kinds (${[...WIDGET_KINDS].join(", ")}) in agent() options`
    : undefined

// `widgets` narrows what a steering file may hold; with no file it means nothing.
const widgetOptionsFault = (step: ReachedStep): string | undefined => {
  if (step.request.kind !== "agent") return undefined
  const { widgets, file } = step.request.options
  if (widgets === undefined) return undefined
  const fault =
    file === undefined ? "widgets requires file in agent() options" : widgetShapeFault(widgets)
  return fault === undefined ? undefined : `gtd: step "${step.name}": ${fault}`
}

const coverageFault = (step: ReachedStep): string | undefined =>
  step.request.kind === "agent" && "coverage" in step.request.options
    ? `gtd: step "${step.name}": the coverage option is gone from agent() options — add reviewCoverage(file, base) from @pmelab/gtd/workflow-kit to validate instead`
    : undefined

// The pin and the run logs are the engine's, not the process's: flow code never
// sees them, so a pin commit is an empty diff replay can step over.
// eslint-disable-next-line no-control-regex
const ANSI = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[@-Z\\-_])/g

const runResult = (
  exit: number | undefined,
  log: string | undefined,
): Omit<RunResult, "landing"> => ({
  exit: exit === undefined || Number.isNaN(exit) ? 0 : exit,
  output: (log ?? "").replace(ANSI, ""),
})

const isEngineFile = (path: string): boolean => path === PIN_PATH || path.startsWith(RUN_LOG_PREFIX)

const withoutPin = (input: ReplayInput): ReplayInput => {
  const hide = (tree: TreeView): TreeView => withoutPaths(tree, isEngineFile)
  return {
    ...input,
    episode: {
      base: { ...input.episode.base, tree: hide(input.episode.base.tree) },
      commits: input.episode.commits.map((c) => ({
        ...c,
        tree: hide(c.tree),
      })),
    },
    ...(input.startTree !== undefined ? { startTree: hide(input.startTree) } : {}),
    ...(input.pending !== undefined
      ? { pending: { ...input.pending, tree: hide(input.pending.tree) } }
      : {}),
  }
}

export const replay = async (raw: ReplayInput): Promise<ReplayOutcome> => {
  const input = withoutPin(raw)
  const rawTrees = new Map(raw.episode.commits.map((c) => [c.hash, c.tree]))
  const all: readonly ParsedCommit[] = input.episode.commits.map((c) => ({
    ...c,
    parsed: parseCommitMessage(c.message),
  }))
  const resolved = setAsideBy(input.episode.base.hash, all)
  if ("fault" in resolved) return { kind: "failed", message: resolved.fault }
  const setAside = resolved.setAside
  const commits = all.filter((c) => !setAside.has(c.hash))
  const pinned = (raw.episode.commits.at(-1)?.tree ?? raw.episode.base.tree)
    .paths()
    .includes(PIN_PATH)

  // Every replay re-derives base, commits and head() from whatever history
  // exists right now, so a hash a flow reads this same run (head()/start())
  // always names a commit `treeAt` can find here. Only a hash a flow gets from
  // somewhere else — stored state, another branch, a fabricated value — can
  // miss.
  const treeAt = (hash: string): TreeView | undefined =>
    hash === input.episode.base.hash
      ? input.episode.base.tree
      : (commits.find((c) => c.hash === hash)?.tree ??
        (hash === input.start ? input.startTree : undefined))

  let cursor = 0
  let pendingUsed = false
  let position: Position = input.episode.base
  // Never stands on a pin commit: `head()` names the turn, so a flow
  // reverting it reverts the turn, not the pin. An anchor is the exception:
  // replay stands on it for HEAD's tree, so the flow code leading to the step
  // it names, and that step's actor, see the set-aside work in place.
  // `changes()` keeps the previous position: the set-aside range counts as
  // part of the last step replay read.
  const skipPins = (): void => {
    while (cursor < commits.length && commits[cursor]!.parsed.pin !== undefined) {
      const commit = commits[cursor]!
      cursor++
      if (!isAnchor(commit)) continue
      position = commit
      const to = commit.parsed.parsed?.to
      expectedNext =
        to === undefined || namesUnpin(commit) ? undefined : { name: to, hash: commit.hash }
      anchorPending = expectedNext !== undefined
    }
  }
  let previousPosition: Position = input.episode.base
  let expectedNext: { readonly name: string; readonly hash: string } | undefined
  // Whether `expectedNext` is an anchor's, which a flow that ends contradicts.
  let anchorPending = false
  const occurrences = new Map<string, number>()
  const scopes: ScopeOptions[] = []
  // Numbers each scope() call in replay order, so two calls in a row are two conversations.
  const scopeCallIds: number[] = []
  let scopeCallCount = 0
  const trace: ReachedStep[] = []
  let landed: ReachedStep | undefined
  let outcome: ReplayOutcome | undefined
  let signal: (() => void) | undefined
  const settled = new Promise<void>((resolve) => {
    signal = resolve
  })

  const finish = (result: ReplayOutcome): Promise<never> => {
    outcome ??= result
    signal?.()
    throw new Stop()
  }

  const namedScopeCalls = (): { prefix: string; call: number }[] => {
    const calls: { prefix: string; call: number }[] = []
    const names: string[] = []
    scopes.forEach((s, i) => {
      if (s.name !== undefined) names.push(s.name)
      calls.push({ prefix: names.join("."), call: scopeCallIds[i]! })
    })
    return calls
  }

  const scoped = (name: string): string =>
    [...scopes.flatMap((s) => (s.name === undefined ? [] : [s.name])), name].join(".")

  const isAttemptAt = (commit: ParsedCommit, step: ReachedStep): boolean =>
    commit.parsed.step === undefined &&
    commit.parsed.parsed !== undefined &&
    commit.parsed.parsed.from === undefined &&
    commit.parsed.parsed.to === step.name &&
    isEmptyDiff(diffTrees(position.tree, commit.tree))

  const advance = (next: Position): void => {
    previousPosition = position
    position = next
  }

  const signalOf = (): unknown => {
    const text = position.tree.read(SIGNAL_PATH)
    try {
      return text === undefined ? undefined : JSON.parse(text)
    } catch {
      return undefined
    }
  }

  const replyFor = (
    step: ReachedStep,
    landing: Landing,
    verdicts: readonly JudgeVerdict[],
    shipped: string | undefined,
    result?: Omit<RunResult, "landing">,
  ): unknown => {
    const request = step.request
    return request.kind === "run"
      ? { ...result, landing }
      : request.kind === "wait"
        ? { ...(signalOf() as object | undefined), landing }
        : request.kind === "judge"
          ? {
              answers: answersFrom(verdicts, request.questions),
              truncated: judgeCuts.get(request) ?? [],
              landing,
            }
          : request.kind === "commit"
            ? { shipped, landing }
            : { landing }
  }

  const judgeCuts = new WeakMap<object, readonly string[]>()

  const resolve = (
    request: Exclude<StepRequest, { kind: "restart" }>,
  ): Exclude<StepRequest, { kind: "restart" }> => {
    if (request.kind === "agent") {
      const persona: {
        model?: string
        system?: string
        skills?: readonly string[]
      } = {}
      for (const s of scopes) {
        if (s.model !== undefined) persona.model = s.model
        if (s.system !== undefined) persona.system = s.system
        if (s.skills !== undefined) persona.skills = s.skills
      }
      return { ...request, options: { ...persona, ...request.options } }
    }
    if (request.kind === "judge") {
      const { evidence, truncated } = budgeted(request.evidence, input.budgetBytes)
      const bounded = { ...request, evidence }
      judgeCuts.set(bounded, truncated)
      return bounded
    }
    return request
  }

  const reach = (request: Exclude<StepRequest, { kind: "restart" }>): ReachedStep => {
    const name = scoped(request.name)
    const occurrence = (occurrences.get(name) ?? 0) + 1
    occurrences.set(name, occurrence)
    const resolved = resolve(request)
    const reached: ReachedStep = {
      id: { name, occurrence },
      name,
      kind: resolved.kind,
      actor: actorOfKind(resolved.kind),
      request: resolved,
      memoryScope: memoryScopeOf(name),
      enteredAt: position.hash,
      truncated: (judgeCuts.get(resolved) ?? []).length > 0,
      scopeCalls: namedScopeCalls(),
    }
    trace.push(reached)
    return reached
  }

  const DIVERGED = pinned
    ? "the workflow changed under this process; run `gtd repin` to continue under it from there, or `gtd abandon` to start over"
    : "the workflow changed under this process; run `gtd abandon` to start over"

  const diverged = (message: string, reached: ReachedStep | undefined): ReplayOutcome => ({
    kind: "divergence",
    message: `${message} — ${DIVERGED}`,
    at: position.hash,
    reached: reached?.name,
  })

  // Checks a reached step against what the previous commit's subject promised
  // and against the persona of its scope — the reasons replay cannot go on.
  const blockerAt = (step: ReachedStep): ReplayOutcome | undefined => {
    const expected = expectedNext
    expectedNext = undefined
    anchorPending = false
    if (expected !== undefined && expected.name !== step.name) {
      return diverged(
        `gtd: commit ${short(expected.hash)} names "${expected.name}" as the next step, but replay reached "${step.name}"`,
        step,
      )
    }
    const error =
      coverageFault(step) ??
      unknownOptions(step) ??
      approveConflict(step) ??
      widgetOptionsFault(step)
    return error === undefined ? undefined : { kind: "failed", message: error }
  }

  const missingApproval = (step: ReachedStep, commit: ParsedCommit, expected: string) => {
    if (step.request.kind !== "human" || step.request.options.approve !== true) return undefined
    const approved = commit.parsed.approved
    if (approved !== undefined && formatStepId(approved.step) === expected) return undefined
    return diverged(
      `gtd: commit ${short(commit.hash)} completes approval gate "${expected}" but records no Gtd-Approved for it`,
      step,
    )
  }

  const consumeCommit = (step: ReachedStep, commit: ParsedCommit): unknown => {
    const recorded = commit.parsed.step
    const expected = formatStepId(step.id)
    if (recorded === undefined || formatStepId(recorded) !== expected) {
      const what =
        recorded === undefined ? "records no step" : `records step "${formatStepId(recorded)}"`
      return finish(
        diverged(
          `gtd: commit ${short(commit.hash)} ${what}, but replay expected "${expected}"`,
          step,
        ),
      )
    }
    const unapproved = missingApproval(step, commit, expected)
    if (unapproved !== undefined) return finish(unapproved)
    cursor++
    advance(commit)
    expectNextOf(commit)
    skipPins()
    return replyFor(
      step,
      {
        commit: commit.hash,
        author: step.actor,
        ...(commit.parsed.cost.length > 0
          ? { cost: commit.parsed.cost.reduce((sum, c) => sum + c.cost, 0) }
          : {}),
        ...(commit.parsed.duration !== undefined ? { seconds: commit.parsed.duration } : {}),
      },
      commit.parsed.judge,
      commit.parsed.format >= 6 ? commit.mergeParent : commit.parsed.shipped,
      step.request.kind === "run"
        ? runResult(commit.parsed.exit, rawTrees.get(commit.hash)?.read(runLogPath(step.id)))
        : undefined,
    )
  }

  // A turn that ends a pinned process names the unpin, which is no step.
  const expectNextOf = (commit: ParsedCommit): void => {
    const to = commit.parsed.parsed?.to
    if (to !== undefined && !namesUnpin(commit)) expectedNext = { name: to, hash: commit.hash }
  }

  const landPending = (step: ReachedStep, pending: NonNullable<typeof input.pending>): unknown => {
    pendingUsed = true
    landed = step
    advance({ hash: "", tree: pending.tree })
    return replyFor(
      step,
      {
        commit: "",
        author: step.actor,
        ...(pending.cost !== undefined ? { cost: pending.cost } : {}),
        ...(pending.seconds !== undefined ? { seconds: pending.seconds } : {}),
      },
      pending.verdicts ?? [],
      pending.shipped,
      step.request.kind === "run"
        ? runResult(
            Number(raw.pending?.tree.read(`${runLogPath(step.id)}.exit`)),
            raw.pending?.tree.read(runLogPath(step.id)),
          )
        : undefined,
    )
  }

  const answer = (step: ReachedStep): unknown => {
    while (cursor < commits.length && isAttemptAt(commits[cursor]!, step)) {
      cursor++
      skipPins()
    }
    const commit = commits[cursor]
    if (commit !== undefined) return consumeCommit(step, commit)
    if (input.pending === undefined || pendingUsed) {
      return finish({
        kind: "rest",
        rest: step,
        trace,
        landed,
      })
    }
    return landPending(step, input.pending)
  }

  const bodyFault = (request: Exclude<StepRequest, { kind: "restart" | "agent" }>) => {
    if (
      request.kind === "commit" &&
      (typeof request.message !== "string" || request.message.trim() === "")
    ) {
      return `gtd: step "${scoped(request.name)}": a commit() message is a non-empty commit message`
    }
    if (request.kind === "run" && typeof request.body !== "string") {
      return `gtd: step "${scoped(request.name)}": a run() body is a shell script string — decide in flow code, then render the script (see checkScript and friends)`
    }
    return request.kind === "wait" ? waitFault(request) : undefined
  }

  const waitFault = (request: Extract<StepRequest, { kind: "wait" }>) => {
    const { kinds, timeout } = request.options
    if (
      !Array.isArray(kinds) ||
      kinds.length === 0 ||
      kinds.some((k) => typeof k !== "string" || k === "")
    ) {
      return `gtd: step "${scoped(request.name)}": a wait() needs kinds, a non-empty list of signal kinds`
    }
    if (timeout !== undefined && !/^\d+(ms|s|m|h|d)$/.test(String(timeout))) {
      return `gtd: step "${scoped(request.name)}": a wait() timeout is a duration like "30s", "5m", "1h" or "2d"`
    }
    return undefined
  }

  // gtd.config.ts is loaded without a type check.
  const requestFault = (request: Exclude<StepRequest, { kind: "restart" }>): string | undefined => {
    if (scoped(request.name).startsWith(ENGINE_PREFIX)) {
      return `gtd: step "${scoped(request.name)}": the "${ENGINE_PREFIX}" prefix is reserved for gtd's own beats — rename the step`
    }
    if (request.kind !== "agent") return bodyFault(request)
    const name = scoped(request.name)
    const optionFault = validatorOptionFault(name, request.options)
    if (optionFault !== undefined) return optionFault
    return undefined
  }

  const handleStep = async (received: StepRequest): Promise<unknown> => {
    if (outcome !== undefined) throw new Stop()
    // A bundled older copy of gtd still sends the step kind "commit" as "ship".
    const request =
      (received.kind as string) === "ship"
        ? ({ ...received, kind: "commit" } as StepRequest)
        : received
    if (request.kind === "restart") return finish(endOfFlow("restart"))
    if (typeof request.name !== "string" || request.name === "") {
      return finish({
        kind: "failed",
        message: "gtd: a step was called without a name",
      })
    }
    const fault = requestFault(request)
    if (fault !== undefined) return finish({ kind: "failed", message: fault })
    const step = reach(request)
    const blocker = blockerAt(step)
    return blocker === undefined ? answer(step) : finish(blocker)
  }

  const endOfFlow = (via: "return" | "restart"): ReplayOutcome => {
    skipPins()
    if (anchorPending && cursor === commits.length) {
      return diverged(
        `gtd: the flow ended, but commit ${short(expectedNext!.hash)} continues the process at "${expectedNext!.name}"`,
        undefined,
      )
    }
    return cursor < commits.length
      ? diverged(
          `gtd: the flow ended, but commit ${short(commits[cursor]!.hash)} continues the episode`,
          undefined,
        )
      : { kind: "ended", via, trace, landed }
  }

  const treeOfHash = (hash: string, what: string): TreeView => {
    if (setAside.has(hash)) {
      throw new Error(
        `gtd: changes(${what}: ${hash}): a repin set ${short(hash)} aside — pass a hash this run read from head() or start()`,
      )
    }
    const tree = treeAt(hash) ?? input.treeAt?.(hash)
    if (tree === undefined) {
      throw new Error(
        `gtd: changes(${what}: ${hash}): ${hash} is not a commit on this branch — pass a hash this run read from head() or start(), or an ancestor of the episode base`,
      )
    }
    return tree
  }

  const changesIn = (range: { readonly since?: string; readonly to?: string }) =>
    changesBetween(
      range.since === undefined ? previousPosition.tree : treeOfHash(range.since, "since"),
      range.to === undefined ? position.tree : treeOfHash(range.to, "to"),
    )

  const context: FlowContext = {
    step: handleStep,
    refuse: (message) => {
      outcome ??= { kind: "refused", message }
      signal?.()
      throw new Stop()
    },
    pushScope: (scope) => {
      scopes.push(scope)
      scopeCallIds.push(scopeCallCount++)
    },
    popScope: () => {
      scopes.pop()
      scopeCallIds.pop()
    },
    read: (path) => position.tree.read(path),
    glob: (pattern) => position.tree.paths().filter((path) => globMatches(path, pattern)),
    changes: changesIn,
    matches: globMatches,
    sections,
    sectionBodies,
    widgets: flowWidgets,
    lineRanges: changedRanges,
    steeringFindings: (file, options) =>
      steeringStepFindings(file, position.tree.read(file), options),
    vars: input.vars,
    start: () => input.start,
    // At the rest, trailing attempts sit above the last step commit: the head a
    // prompt names is the commit the process actually stands on.
    head: () => {
      const rest = commits.slice(cursor).filter((c) => c.parsed.pin === undefined)
      return rest.length > 0 && rest.every((c) => c.parsed.step === undefined)
        ? rest[rest.length - 1]!.hash
        : position.hash
    },
  }

  skipPins()
  installContext(context)
  try {
    // A pre-upgrade flow destructuring `{ entry }` reads `undefined` (an
    // ordinary start) instead of crashing.
    const flowDone = input.flow(rootSteps).then(
      () => {
        if (outcome === undefined && trace.length === 0) {
          outcome = {
            kind: "failed",
            message: "gtd: the flow returned without reaching any step",
          }
        }
        outcome ??= endOfFlow("return")
      },
      (error: unknown) => {
        if (error instanceof Stop) return
        outcome ??= {
          kind: "failed",
          // By name, not instanceof: a workflow loading its own copy of the
          // flows facade throws that copy's class.
          message:
            error instanceof Error && error.name === "FlowsProtocolError"
              ? error.message
              : `gtd: the workflow threw: ${error instanceof Error ? error.message : String(error)}`,
        }
      },
    )
    // Replay runs on microtasks alone: a flow still unsettled once a macrotask
    // fires awaited something other than a step.
    const stuck = new Promise<void>((resolve) => setImmediate(resolve))
    await Promise.race([flowDone, settled, stuck])
    const mismatch = protocolMismatch()
    if (mismatch !== undefined) return { kind: "failed", message: mismatch.message }
  } finally {
    installContext(undefined)
  }
  return (
    outcome ?? {
      kind: "failed",
      message:
        "gtd: the flow awaited something that is not a step — flow code may suspend only at steps",
    }
  )
}
