import { Effect, Option } from "effect"
import {
  decidePendingShip,
  noProcessUnderway,
  replayPendingTurn,
  restIsIdle,
  type currentRest,
  type RestRequirements,
} from "../edge/index.js"
import { GTD_VERSION } from "../install/index.js"
import {
  CommandRunner,
  GitService,
  processHistoryRef,
  RepoFiles,
  userBranchOf,
  type AuthorIdent,
  type GitOperations,
} from "../platform/index.js"
import {
  formatCommitMessage,
  isRecordableApproval,
  PIN_STATES,
  type CommitSpec,
  type JudgeVerdict,
  type PinChange,
  type ReplayOutcome,
  boundsEpisode,
} from "../replay/index.js"
import { formatFinding, landingFindings, serialize } from "../steering/index.js"
import { noopText, parseSignal, PIN_PATH, SIGNAL_PATH } from "../wire/index.js"
import { ConfigService, multilineSetting, type StateName, type StepDef } from "../workflow/index.js"
import type { GitWrite, LandStep, Outcome, ShipSpec } from "./LandStep.js"
import { startBranchFor } from "./startBranch.js"

type Rest = Effect.Success<typeof currentRest>

/** What landing the pending turn does. */
type Landing =
  | { readonly kind: "refusal"; readonly message: string }
  /** Nothing to land. `settled` when re-running the rest cannot change that. */
  | { readonly kind: "noop"; readonly settled: boolean }
  | {
      readonly kind: "commit"
      readonly to: StateName
      readonly spec: CommitSpec
      /** The full history ref a finishing landing points at its own commit. */
      readonly keepHistory?: string
      /** The `gtd/<b>` branch a starting landing switches to before it commits. */
      readonly startBranch?: string
      /** The user's branch `<b>` a finishing landing switches back to, after its history ref. */
      readonly leaveBranch?: string
      /** A remote the closing or shipping landing force-pushes its history ref to, after the commit. */
      readonly pushHistory?: string
      /** A ship step's squash onto the user's branch, made ahead of the landing commit. */
      readonly ship?: ShipSpec
      /** The history ref of a landing that only records an earlier ship (`ship` is unset). */
      readonly recordedHistory?: string
      /** The steering file of the step the landing rests at: it lands in its canonical form too. */
      readonly nextFile?: string
      /** Printed after the landing: why a ship step shipped nothing. */
      readonly note?: string
      /** The one path this landing commits; every other pending change stays pending. */
      readonly only?: string
    }

/** What `gtd land` and `gtd judge answer` record for the turn. */
export interface Turn {
  readonly cost?: number
  readonly model?: string
  readonly duration?: number
  readonly judge?: readonly JudgeVerdict[]
}

/** How landing a turn ended. `report` is what it printed. */
export type LandOutcome =
  | { readonly kind: "refused"; readonly reason: string }
  | {
      readonly kind: "landed"
      readonly target: StateName
      /** Nothing landed, and re-running the rest cannot change that. */
      readonly settled: boolean
      readonly idle: boolean
      /** `null` when nothing landed. */
      readonly subject: string | null
      readonly report: string
    }
  /** A turn recorded at the step the process stays at. */
  | {
      readonly kind: "attempt"
      readonly target: StateName
      readonly idle: boolean
      readonly subject: string
      readonly report: string
    }

/** The landing a clean tree decides before any replay, if it decides one. */
const cleanLanding = (rest: Rest): Landing | undefined => {
  if (rest.changes.length > 0) return undefined
  if (rest.actor === "signal") return { kind: "noop", settled: false }
  // Idle: a clean landing has no process to complete and starts none.
  if (rest.actor === "human" && restIsIdle(rest)) return { kind: "noop", settled: false }
  return undefined
}

const isWidgetStep = (def: StepDef): def is StepDef & { readonly file: string } =>
  def.file !== undefined

const canonical = (content: string | undefined): string | undefined =>
  content === undefined ? undefined : serialize(content)

/** A turn that only rewraps the steering file changed nothing. */
const formattingOnly = (rest: Rest): boolean => {
  const def = rest.stepDef
  if (!isWidgetStep(def) || rest.changes.some((c) => c.path !== def.file)) return false
  // A change to the file means it exists on one side at least, so both are never undefined.
  return (
    canonical(rest.setup.repoFiles.readSync(def.file)) ===
    canonical(rest.setup.repoFiles.readCommittedSync(def.file))
  )
}

/** A person's landing on a widget file: a missing file, broken widgets, then unanswered required ones, refuse it. */
const humanWidgetRefusal = (rest: Rest): Landing | undefined => {
  const def = rest.stepDef
  if (rest.actor !== "human" || !isWidgetStep(def)) return undefined
  const pending = rest.setup.repoFiles.readSync(def.file)
  if (pending === undefined)
    return {
      kind: "refusal",
      message: `gtd land: ${def.file} is missing; restore it before landing.`,
    }
  const findings = landingFindings(pending, rest.setup.repoFiles.readCommittedSync(def.file))
  if (findings.length === 0) return undefined
  return {
    kind: "refusal",
    message: `gtd land: ${def.file} is not ready to land:\n${findings.map((f) => formatFinding(def.file, f)).join("\n")}`,
  }
}

/** A wait step lands only a delivered signal of a kind it accepts. */
const signalRefusal = (rest: Rest): Landing | undefined => {
  const kinds = rest.stepDef.signal?.kinds
  if (rest.actor !== "signal" || kinds === undefined) return undefined
  const refuse = (why: string): Landing => ({
    kind: "refusal",
    message: `gtd land: ${rest.step.name} waits for a signal (${kinds.join(", ")}): ${why} — deliver one with \`gtd signal\``,
  })
  if (!rest.changes.some((c) => c.path === SIGNAL_PATH && c.status !== "D"))
    return refuse(`${SIGNAL_PATH} is not written`)
  const kind = parseSignal(rest.setup.repoFiles.readSync(SIGNAL_PATH))?.kind
  return kind !== undefined && kinds.includes(kind)
    ? undefined
    : refuse(`${SIGNAL_PATH} holds no signal of those kinds`)
}

const multilineRefusal = (vars: Record<string, string>): Landing | undefined => {
  const multiline = multilineSetting(vars)
  return multiline === undefined
    ? undefined
    : {
        kind: "refusal",
        message: `gtd: process setting "${multiline}" spans several lines — a process setting is pinned in a commit trailer and must be a single line`,
      }
}

const landingTarget = (
  outcome: ReplayOutcome,
  rest: Rest,
): Effect.Effect<StateName | Landing, Error> => {
  if (outcome.kind === "divergence" || outcome.kind === "failed") {
    return Effect.fail(new Error(outcome.message))
  }
  if (outcome.kind !== "rest") return Effect.succeed(rest.def.initial)
  const reserved = initialStepRefusal(rest, outcome.rest.name)
  return Effect.succeed(reserved === undefined ? outcome.rest.name : reserved)
}

/**
 * A step commit entering the default's first step is what ends an episode, so
 * a named workflow landing there would read back as finished. Its opening
 * commit may name that step: a bare opening is never read as a boundary.
 */
const initialStepRefusal = (rest: Rest, step: StateName): Landing | undefined =>
  rest.run.workflow !== undefined &&
  boundsEpisode(rest.def.initial, {
    parsed: { actor: rest.actor, to: step },
    pin: undefined,
    leg: undefined,
  })
    ? {
        kind: "refusal",
        message: `gtd: workflow "${rest.run.workflow}" reaches step "${step}", the default workflow's first step — that is where a finished process waits, so a started process must never land there; rename the step`,
      }
    : undefined

const closingTrailers = (branch: Option.Option<string>) => ({
  version: GTD_VERSION,
  ...(Option.isSome(branch) ? { branch: branch.value } : {}),
})

const isSettledNoop = (rest: Rest, to: StateName): boolean =>
  rest.changes.length === 0 && rest.stepDef.kind === "script" && to === rest.state

const approvedTrailer = (rest: Rest, approver: Option.Option<AuthorIdent>) =>
  Option.isSome(approver) && isRecordableApproval({ step: rest.step.id, ...approver.value })
    ? { approved: { step: rest.step.id, ...approver.value } }
    : {}

const landingTo = (
  rest: Rest,
  to: StateName,
  branch: Option.Option<string>,
  approver: Option.Option<AuthorIdent>,
): Landing => {
  if (isSettledNoop(rest, to)) return { kind: "noop", settled: true }
  // The landing that leaves the flow's first step starts the process: it
  // pins the process settings every later invocation reads back.
  const underway = !noProcessUnderway(rest)
  const starts = !underway && to !== rest.def.initial
  const refused = starts ? multilineRefusal(rest.vars) : undefined
  if (refused !== undefined) return refused
  // Landing on the first step while a process is underway ends it (flow
  // return and `restart()` alike); the script then points the history ref at
  // that very commit. A pinned process ends one beat later, at the unpin.
  const { finishes, landsAt } = endingOf(rest, to, underway)
  return {
    kind: "commit",
    to: landsAt,
    spec: {
      actor: rest.actor,
      from: rest.state,
      to: landsAt,
      step: rest.step.id,
      ...approvedTrailer(rest, approver),
      ...startTrailers(rest, starts),
      ...(finishes ? closingTrailers(branch) : {}),
    },
    ...(finishes ? { keepHistory: processHistoryRef(rest.run.startHash) } : {}),
  }
}

const endingOf = (rest: Rest, to: StateName, underway: boolean) => {
  const ends = underway && to === rest.def.initial
  return {
    finishes: ends && !rest.pinned,
    landsAt: ends && rest.pinned ? PIN_STATES.remove : to,
  }
}

/** A pin or unpin commit carries the pin alone; the unpin commit closes the process. */
const pinLanding = (rest: Rest, pin: PinChange, branch: Option.Option<string>): Landing => {
  const change = rest.changes.find((c) => c.path === PIN_PATH)?.status
  return pin === "add" ? pinCommit(rest, change) : unpinCommit(rest, change, branch)
}

const pinCommit = (rest: Rest, change: string | undefined): Landing => {
  if (change === undefined || change === "D") return pinRefusal("add")
  const to = rest.step.name
  return {
    kind: "commit",
    to,
    spec: { actor: rest.actor, from: rest.state, to, pin: "add" },
    only: PIN_PATH,
  }
}

const unpinCommit = (
  rest: Rest,
  change: string | undefined,
  branch: Option.Option<string>,
): Landing => {
  if (change !== "D" && rest.pinned) return pinRefusal("remove")
  const to = rest.def.initial
  return {
    kind: "commit",
    to,
    spec: {
      actor: rest.actor,
      from: rest.state,
      to,
      pin: "remove",
      ...closingTrailers(branch),
    },
    keepHistory: processHistoryRef(rest.run.startHash),
    // A turn already deleted the pin: the closing commit has no path of its own.
    ...(rest.pinned ? { only: PIN_PATH } : {}),
  }
}

const pinRefusal = (pin: PinChange): Landing => ({
  kind: "refusal",
  message:
    pin === "add"
      ? `gtd land: ${PIN_PATH} is missing — run the pin beat's script (\`gtd next --json=content\`); if its \`gtd bundle\` fails, fix what it reports, or run \`gtd abandon\``
      : `gtd land: ${PIN_PATH} is still there — run the unpin beat's script (\`gtd next --json=content\`), then land`,
})

const startTrailers = (rest: Rest, starts: boolean) => (starts ? { vars: rest.vars } : {})

/** What `gtd land --cost --duration` records for the turn. */
interface TurnMetrics {
  readonly cost?: number
  readonly seconds?: number
}

/**
 * What landing the pending turn at `rest` does — a pure decision from a
 * replay with the working tree as the pending turn. The target step is
 * computed by replaying, never matched.
 */
const decideLanding = (
  rest: Rest,
  verdicts: readonly JudgeVerdict[] | undefined,
  branch: Option.Option<string>,
  approver: Option.Option<AuthorIdent>,
  shipped?: string,
  turn: TurnMetrics = {},
): Effect.Effect<Landing, Error> =>
  // fallow-ignore-next-line complexity
  Effect.gen(function* () {
    if (rest.pin !== undefined) return pinLanding(rest, rest.pin, branch)
    const early = cleanLanding(rest)
    if (early !== undefined) return early
    const unchanged = formattingOnly(rest) ? cleanLanding({ ...rest, changes: [] }) : undefined
    if (unchanged !== undefined) return unchanged
    const unready = humanWidgetRefusal(rest)
    if (unready !== undefined) return unready
    const unsignalled = signalRefusal(rest)
    if (unsignalled !== undefined) return unsignalled
    const outcome = yield* replayPendingTurn(rest, {
      ...(isWidgetStep(rest.stepDef) ? { serialized: rest.stepDef.file } : {}),
      ...(verdicts !== undefined ? { verdicts } : {}),
      ...(shipped !== undefined ? { shipped } : {}),
      ...(turn.cost !== undefined ? { cost: turn.cost } : {}),
      ...(turn.seconds !== undefined ? { seconds: turn.seconds } : {}),
    })
    const to = yield* landingTarget(outcome, rest)
    if (typeof to !== "string") return to
    const landing = landingTo(rest, to, branch, approver)
    const nextFile = outcome.kind === "rest" ? outcome.rest.request.options.file : undefined
    // Stryker disable next-line ConditionalExpression: only a commit landing reads nextFile
    return landing.kind === "commit" && nextFile !== undefined ? { ...landing, nextFile } : landing
  })

/** The user's branch: `<b>` for a process on `gtd/<b>` while `<b>` still exists; any other branch as is. */
const userBranch = (git: GitOperations): Effect.Effect<Option.Option<string>, Error> =>
  Effect.gen(function* () {
    const current = yield* git.currentBranch()
    const name = Option.isSome(current) ? userBranchOf(current.value) : undefined
    if (name === undefined) return current
    const there = yield* git.readRefOption(`refs/heads/${name}`)
    return Option.isSome(there) ? Option.some(name) : current
  })

/** `<b>` for a process on `gtd/<b>` while `<b>` exists: where a finishing landing leaves HEAD. */
const returnBranch = Effect.gen(function* () {
  const git = yield* GitService
  const current = yield* git.currentBranch()
  const name = Option.isSome(current) ? userBranchOf(current.value) : undefined
  if (name === undefined) return undefined
  return Option.isSome(yield* git.readRefOption(`refs/heads/${name}`)) ? name : undefined
})

/** A starting landing moves onto `gtd/<b>` first. */
const withBranchAndPush = (landing: Landing) =>
  Effect.gen(function* () {
    if (landing.kind !== "commit") return landing
    let out = landing
    if (landing.spec.vars !== undefined) {
      const start = yield* startBranchFor("gtd land")
      if (start.kind === "refusal") return { kind: "refusal", message: start.message } as Landing
      if (start.kind === "switch") out = { ...out, startBranch: start.branch }
    }
    return yield* withHistory(out)
  })

/** A closing landing switches back to `<b>`; it and a shipping one push their history ref. */
const withHistory = (landing: Landing & { kind: "commit" }) =>
  Effect.gen(function* () {
    let out = landing
    const back = landing.keepHistory === undefined ? undefined : yield* returnBranch
    if (back !== undefined) out = { ...out, leaveBranch: back }
    if (
      landing.keepHistory === undefined &&
      landing.ship === undefined &&
      landing.recordedHistory === undefined
    ) {
      return out
    }
    const remote = (yield* (yield* ConfigService).load).historyRemote
    return remote === undefined ? out : { ...out, pushHistory: remote }
  })

/** Where landing the pending turn would leave the process, or `undefined` when it would land nothing. */
export const previewLanding = (rest: Rest): Effect.Effect<StateName | undefined> =>
  decideLanding(
    rest,
    undefined,
    Option.none(),
    Option.none(),
    // Assumes the ship ships: deciding that needs git, and a preview reads none.
    rest.step.request.kind === "commit" ? SHIPPED_STAND_IN : undefined,
  ).pipe(
    Effect.map((landing) => (landing.kind === "commit" ? landing.to : undefined)),
    Effect.catch(() => Effect.succeed(undefined)),
  )

// The squash's hash exists only once the landing script ran; the flow deciding
// the landing's target sees this instead, and every later replay the real one.
const SHIPPED_STAND_IN = "0".repeat(40)

const shipLanding = (
  rest: Rest,
  message: string,
  verdicts: readonly JudgeVerdict[] | undefined,
  branch: Option.Option<string>,
  approver: Option.Option<AuthorIdent>,
  turn: TurnMetrics,
) =>
  Effect.gen(function* () {
    const decision = yield* decidePendingShip(rest)
    if (decision.kind === "blocked")
      return { kind: "refusal", message: decision.message } as Landing
    const shipping = decision.kind === "ship"
    const decided = yield* decideLanding(
      rest,
      verdicts,
      branch,
      approver,
      decision.kind === "recorded" ? decision.hash : shipping ? SHIPPED_STAND_IN : undefined,
      turn,
    )
    if (decided.kind !== "commit") return decided
    if (decision.kind === "recorded") {
      return yield* withBranchAndPush({
        ...decided,
        recordedHistory: processHistoryRef(rest.run.startHash),
      })
    }
    const landing: Landing = shipping
      ? {
          ...decided,
          ship: {
            branch: decision.branch,
            parent: decision.parent,
            shipMessage: message,
            historyRef: processHistoryRef(rest.run.startHash),
          },
        }
      : { ...decided, note: decision.note }
    return yield* withBranchAndPush(landing)
  })

/** The landing of the pending turn at `rest`, with every git fact it needs read once, before any write. */
const decide = (
  rest: Rest,
  turn: Turn,
): Effect.Effect<Landing, Error, RepoFiles | GitService | RestRequirements> =>
  Effect.gen(function* () {
    const git = yield* GitService
    const branch = yield* userBranch(git)
    const approver = rest.actor === "human" ? yield* git.authorIdent() : Option.none()
    const metrics: TurnMetrics = {
      ...(turn.cost !== undefined ? { cost: turn.cost } : {}),
      ...(turn.duration !== undefined ? { seconds: turn.duration } : {}),
    }
    const request = rest.step.request
    if (rest.pin === undefined && request.kind === "commit") {
      return yield* shipLanding(rest, request.message, turn.judge, branch, approver, metrics)
    }
    const decided = yield* decideLanding(rest, turn.judge, branch, approver, undefined, metrics)
    return yield* withBranchAndPush(decided)
  })

// ── Writing ─────────────────────────────────────────────────────────────────

const noHooksOf = (stepDef: { readonly noHooks?: boolean }): { readonly noHooks?: true } =>
  stepDef.noHooks === true ? { noHooks: true } : {}

/** The steering files a landing writes in canonical form: the rest's own and the next step's. */
const steeringFiles = (rest: Rest, landing: Committed): readonly string[] => [
  ...new Set([rest.hints.file, landing.nextFile].filter((f) => f !== undefined)),
]

/** A clean tree's steering files in canonical form: rewriting one already canonical changes nothing. */
const rewrites = (rest: Rest, landing: Committed) =>
  steeringFiles(rest, landing).flatMap((path) => {
    const content = canonical(rest.setup.repoFiles.readSync(path))
    return content === undefined ? [] : [{ path, content }]
  })

/** A clean commit writes its own rewrites: a format step ahead of it would dirty the tree it checks. */
const formatSteps = (rest: Rest, landing: Committed, write: GitWrite): readonly LandStep[] =>
  write.kind === "commitClean"
    ? []
    : steeringFiles(rest, landing).map((file) => ({ kind: "format", file }) as const)

const writeIf = (value: string | undefined, write: (value: string) => GitWrite): LandStep[] =>
  value === undefined ? [] : [{ kind: "gitWrite", write: write(value) }]

const commitWrite = (rest: Rest, landing: Committed, message: string): GitWrite => {
  if (landing.ship !== undefined) return { kind: "ship", message, ...landing.ship }
  if (landing.only !== undefined) return { kind: "commitPath", path: landing.only, message }
  if (landing.spec.approved !== undefined && rest.changes.length === 0) {
    return { kind: "commitClean", message, files: rewrites(rest, landing) }
  }
  const exit = landing.spec.actor === "check" ? { exit: true as const } : {}
  return { kind: "commitAll", message, ...exit, ...noHooksOf(rest.stepDef) }
}

type CostPart = {
  readonly cost?: { readonly cost: number; readonly model?: string }
  readonly duration?: number
}
type Committed = Extract<Landing, { kind: "commit" }>

const costOf = (turn: Turn): CostPart => ({
  ...(turn.cost === undefined
    ? {}
    : {
        cost: {
          cost: turn.cost,
          ...(turn.model !== undefined ? { model: turn.model } : {}),
        },
      }),
  ...(turn.duration !== undefined ? { duration: turn.duration } : {}),
})

const commitSteps = (rest: Rest, landing: Committed, message: string): readonly LandStep[] => {
  const subject = message.split("\n")[0]!
  const write = commitWrite(rest, landing, message)
  const historyRef = landing.keepHistory ?? landing.ship?.historyRef ?? landing.recordedHistory
  const outcome: Outcome =
    landing.to === rest.state
      ? { kind: "commit", subject }
      : { kind: "transition", from: rest.state, to: landing.to }
  return [
    ...writeIf(landing.startBranch, (branch) => ({
      kind: "switchBranch",
      branch,
    })),
    ...formatSteps(rest, landing, write),
    { kind: "gitWrite", write },
    ...writeIf(historyRef, (ref) => ({
      kind: "updateRef",
      ref,
      target: "HEAD",
    })),
    ...writeIf(landing.leaveBranch, (branch) => ({
      kind: "switchBack",
      branch,
    })),
    { kind: "outcome", outcome },
    ...(landing.note !== undefined
      ? [
          {
            kind: "outcome",
            outcome: { kind: "note", text: landing.note },
          } as const,
        ]
      : []),
    ...writeIf(historyRef !== undefined ? landing.pushHistory : undefined, (remote) => ({
      kind: "pushRef",
      remote,
      ref: historyRef!,
    })),
  ]
}

const outcomeText = (outcome: Outcome): string => {
  switch (outcome.kind) {
    case "transition":
      return `-> ${outcome.from} → ${outcome.to}\n`
    case "commit":
      return `[commit] ${outcome.subject}\n`
    case "note":
      return outcome.text.endsWith("\n") ? outcome.text : `${outcome.text}\n`
  }
}

/** Rewrites `file` in its canonical form; a file it cannot read or format stays as it is. */
const formatFile = (file: string): Effect.Effect<void, never, RepoFiles> =>
  Effect.gen(function* () {
    const repoFiles = yield* RepoFiles
    const content = repoFiles.atPath(file)
    if (content === undefined) return
    const canonical = yield* Effect.try(() => serialize(content))
    if (canonical !== content) yield* repoFiles.writeAtPath(file, canonical)
  }).pipe(Effect.ignore)

/**
 * The git port makes each git write, a pin script runs in the shell, and an
 * outcome is printed. Returns what was printed; a failing step fails with it,
 * and later steps never run.
 */
export const applySteps = (
  steps: ReadonlyArray<LandStep>,
): Effect.Effect<string, Error, GitService | CommandRunner | RepoFiles> =>
  Effect.gen(function* () {
    let output = ""
    const failed = (text: string) => new Error(`${output}${text}`.trim())
    for (const step of steps) {
      if (step.kind === "gitWrite") {
        const git = yield* GitService
        output += yield* git
          .applyWrites([step.write])
          .pipe(Effect.mapError((e) => failed(e.message)))
      } else if (step.kind === "format") {
        yield* formatFile(step.file)
      } else if (step.kind === "shell") {
        const result = yield* (yield* CommandRunner).bash(step.script)
        if (result.status !== 0) {
          return yield* Effect.fail(
            failed(result.output.trim() || `gtd: the script exited with status ${result.status}`),
          )
        }
        output += result.output
      } else {
        output += outcomeText(step.outcome)
      }
    }
    return output
  })

/**
 * Lands the pending turn at `rest`: decides it, then makes its writes through
 * the git port. A refusal writes nothing. `beforeWrite` sees the outcome
 * before anything is written and may still fail the landing.
 */
export const land = (
  rest: Rest,
  turn: Turn = {},
  beforeWrite: (outcome: LandOutcome) => Effect.Effect<void, Error> = () => Effect.void,
): Effect.Effect<LandOutcome, Error, RepoFiles | GitService | CommandRunner | RestRequirements> =>
  Effect.gen(function* () {
    const landing = yield* decide(rest, turn)
    const initial = rest.def.initial
    if (landing.kind === "refusal") return { kind: "refused", reason: landing.message } as const
    if (landing.kind === "noop") {
      const outcome: LandOutcome = {
        kind: "landed",
        target: rest.state,
        settled: landing.settled,
        idle: rest.state === initial,
        subject: null,
        report: noopText(rest.state),
      }
      yield* beforeWrite(outcome)
      return outcome
    }
    const message = formatCommitMessage({
      ...landing.spec,
      ...costOf(turn),
      ...(turn.judge !== undefined && turn.judge.length > 0 ? { judge: turn.judge } : {}),
    })
    const subject = message.split("\n")[0]!
    const planned: LandOutcome =
      landing.to === rest.state
        ? { kind: "attempt", target: landing.to, idle: landing.to === initial, subject, report: "" }
        : {
            kind: "landed",
            target: landing.to,
            settled: false,
            idle: landing.to === initial,
            subject,
            report: "",
          }
    yield* beforeWrite(planned)
    return {
      ...planned,
      report: yield* applySteps(commitSteps(rest, landing, message)),
    }
  })
