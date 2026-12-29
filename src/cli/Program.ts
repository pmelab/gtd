import { Clock, Effect, Option, Path, Schema } from "effect"
import {
  GtdError,
  GtdUsageError,
  Narrator,
  GitService,
  Host,
  RepoFiles,
  type GitOperations,
  type HostOps,
  HISTORY_REF,
  RESUME_BRANCH_REF,
  processHistoryRef,
  readRetainedHistory,
  restorability,
  loopLogPath,
  boxLegs,
  skillStore,
  liveLeg,
  runLeg,
} from "../platform/index.js"
import {
  WORKFLOW_MODULE,
  ConfigDiscovery,
  EngineCore,
  pin,
  ConfigService,
  readPin,
  evaluateModule,
  formatDiagnostic,
  type PendingChange,
} from "../workflow/index.js"
import {
  resolveSession,
  beatDocument,
  beatKindOf,
  demandOf,
  landFields,
  renderBeatJson,
  DEMAND_BRIEFING,
  renderBeatPlain,
  renderLandJson,
  statusOf,
  type BeatDocument,
  type BeatKind,
  type NextMatch,
  type StatusChange,
  selectPath,
  EXIT_OK,
  LEG_BOX_ENV,
  LEG_ENV,
  LEG_SKILLS_ENV,
  LEG_STACK_ENV,
  SUPERVISOR_ENV,
  PIN_PATH,
  SIGNAL_PATH,
} from "../wire/index.js"
import {
  currentRest,
  signalLanded,
  refuseHugeUntracked,
  repinAnchor,
  startRefusal,
  currentRun,
  renderRest,
  restAt,
  noProcessUnderway,
  restIsIdle,
  reviewBaseFor,
  shipLinked,
  stalledAt,
  type RenderedRest,
} from "../edge/index.js"
import {
  formatCommitMessage,
  handBackMessage,
  leaseMessage,
  parseCommitMessage,
  openingParams,
  PIN_STATES,
  repinTarget,
} from "../replay/index.js"
import {
  GTD_BRANCH_PREFIX,
  userBranchOf,
  planStart,
  land,
  previewLanding,
  type LandOutcome,
  type Turn,
  type GitWrite,
  type LandStep,
} from "../step/index.js"
import { formatFinding, parseWidgets, serialize } from "../steering/internal.js"
import { unpinScript, repinScript } from "../emit/index.js"
import { GTD_VERSION } from "../install/index.js"
import {
  ToolCommands,
  type WorkspaceControlReply,
  type WorkspaceControlRequest,
  type WorkspaceStatus,
} from "./ToolCommands.js"
import { KIT_ENV, type WorktreeFilter } from "../workspace/internal.js"
import {
  SelectorUsageError,
  writeJson,
  performSteps,
  writeSelection,
  refuseUnknownSelector,
  type ArtifactOut,
  type CommandRequirements,
  type JsonMode,
  type SuccessExit,
} from "./Output.js"
export {
  SelectorUsageError,
  type ArtifactOut,
  type CommandRequirements,
  type JsonMode,
  type SuccessExit,
} from "./Output.js"
import { runStraysCommand } from "./Strays.js"
import { runSkillsCommand, skillsPreparation } from "./Skills.js"
import { runHistoryBranchCommand } from "./BranchHistory.js"
import { runHistoryFetchCommand, runHistoryListCommand, runHistoryShowCommand } from "./History.js"

/**
 * `Edge.ts`'s `Rest` is module-private (`.gtd/packages/05-step-core.md`
 * Commit 4) — every command here still needs its shape, so this derives the
 * SAME type structurally off `currentRest`'s own success type rather than
 * importing the name.
 */
type Rest = Effect.Success<typeof currentRest>

export type Command =
  | { readonly kind: "lsp" }
  | {
      readonly kind: "workspace"
      readonly config?: string
      readonly host?: string
      readonly port?: number
      readonly selfSigned: boolean
      readonly http?: boolean
    }
  | {
      readonly kind: "workspaceControl"
      readonly command: "proceed" | "retry"
      readonly worktree: string
      readonly commit: string
      /** Start the drive even when the drive limits would queue it. */
      readonly now?: boolean
      readonly config?: string
    }
  | {
      readonly kind: "workspaceControl"
      readonly command: "note"
      readonly worktree: string
      /** `null` takes the note off. */
      readonly note: {
        readonly message: string
        readonly error: boolean
        /** Also send it as a notification. */
        readonly notify?: boolean
      } | null
      readonly config?: string
    }
  | {
      readonly kind: "workspaceControl"
      readonly command: "now"
      readonly config?: string
      readonly filter: WorktreeFilter
    }
  | {
      readonly kind: "workspaceControl"
      readonly command: "serve"
      readonly config?: string
    }
  | {
      readonly kind: "workspaceControl"
      readonly command: "paused"
      readonly config?: string
    }
  | {
      readonly kind: "workspaceControl"
      readonly command: "status"
      readonly config?: string
    }
  | {
      readonly kind: "workspaceControl"
      readonly command: "new"
      readonly project: string
      readonly text: string
      readonly config?: string
    }
  | {
      readonly kind: "workspaceControl"
      readonly command: "pause" | "resume"
      readonly project?: string
      readonly feed?: string
      readonly wait?: boolean
      readonly config?: string
    }
  | {
      readonly kind: "land"
      readonly cost?: number
      readonly duration?: number
      readonly model?: string
    }
  | {
      readonly kind: "start"
      /** A workflow; absent lists them. */
      readonly name?: string
      readonly args: readonly string[]
      readonly vars: Readonly<Record<string, string>>
    }
  | {
      readonly kind: "signal"
      /** The process's worktree; the live `gtd` has moved into it before this runs. */
      readonly worktree: string
      readonly signalKind: string
      /** A file holding the signal's `data`, as JSON. */
      readonly data?: string
      /** Replaces the default, a hash of the kind and the data. */
      readonly fingerprint?: string
    }
  | {
      readonly kind: "drive"
      readonly action: "run" | "proceed" | "retry" | "quit" | "status"
      /** The commit of a one-shot `proceed`, `retry` or `quit`. */
      readonly commit?: string
      readonly proceed?: string
      readonly retry?: string
      readonly wait: boolean
      readonly working: boolean
    }
  | {
      /** `gtd drive --box`: a leased drive, in a worktree of its own. */
      readonly kind: "leg"
      readonly box: string
      readonly mirror: string
      readonly branch: string
      readonly proceed?: string
      readonly retry?: string
    }
  | {
      readonly kind: "assist"
      readonly task: "triage" | "resolve"
      /** What is stuck or failed; absent: the label of `gtd next`. */
      readonly label?: string
    }
  | { readonly kind: "abandon" }
  | { readonly kind: "restore" }
  | { readonly kind: "repin" }
  | { readonly kind: "next" }
  | {
      readonly kind: "skills"
      readonly action: "install" | "check"
      /** `check`'s worktree, whose `.claude/skills` is compared too. */
      readonly worktree?: string
    }
  | {
      readonly kind: "check"
      readonly file: string
      readonly write?: boolean
    }
  | { readonly kind: "bundle" }
  | { readonly kind: "base" }
  | { readonly kind: "judge" }
  | { readonly kind: "judgeAnswer" }
  | { readonly kind: "historyList" }
  | { readonly kind: "historyBranch" }
  | { readonly kind: "historyShow"; readonly ref: string }
  | { readonly kind: "historyFetch"; readonly remote: string }
  | {
      readonly kind: "strays"
      /** Each side of `<base>..<tip>`; an empty side is `HEAD`, as git reads it. */
      readonly base: string
      readonly tip: string
      readonly globs: readonly string[]
    }

/**
 * What a command kind needs before it may run. `pure`/`removed` never reach
 * `io.layers()` at all (they resolve to `output`/`usage` plans). `state`
 * marks the six kinds sharing the repo-root guard and the at-least-one-commit
 * guard — a repository with no commits has no HEAD to derive workflow state
 * from.
 */
export type Needs = "pure" | "removed" | "none" | "fs" | "state"

/** `needs: "none"` skips the repo-root guard — the server is keyed on file name, not workflow state. */
const runLspCommand = (): Effect.Effect<void, Error, ToolCommands | Host> =>
  Effect.gen(function* () {
    const { self } = yield* Host
    return yield* (yield* ToolCommands).lsp(self)
  })

/** `gtd drive`: the configured agent (else `claude()`) goes to the loop the composition root runs. */
const runDriveCommand = (
  command: Extract<Command, { kind: "drive" }>,
  json: JsonMode,
  out: ArtifactOut,
): Effect.Effect<SuccessExit, Error, CommandRequirements> =>
  Effect.gen(function* () {
    const host = yield* Host
    const tools = yield* ToolCommands
    const agent = command.action === "run" ? (yield* (yield* ConfigService).load).agent : undefined
    const prepare = command.action === "run" ? yield* skillsPreparation : undefined
    const { [LEG_BOX_ENV]: box, [LEG_ENV]: id } = host.env
    const outcome = yield* Effect.tryPromise({
      try: () =>
        tools.drive({
          action: command.action,
          ...(command.commit !== undefined ? { commit: command.commit } : {}),
          ...(command.proceed !== undefined ? { proceed: command.proceed } : {}),
          ...(command.retry !== undefined ? { retry: command.retry } : {}),
          wait: command.wait,
          working: command.working,
          json: json.kind !== "off",
          ...(agent !== undefined ? { agent } : {}),
          ...(prepare !== undefined ? { prepare } : {}),
          ...(command.action === "run" && box !== undefined && id !== undefined
            ? {
                leg: () =>
                  liveLeg({
                    cwd: host.root,
                    env: host.env,
                    box,
                    handBackMessage: (last) => handBackMessage(last, id),
                  }),
              }
            : {}),
          cwd: host.root,
          env: host.env,
        }),
      catch: (e) => (e instanceof Error ? e : new Error(String(e))),
    })
    out.write(outcome.stdout)
    if (outcome.stderr !== undefined) yield* (yield* Narrator).warn(`gtd drive: ${outcome.stderr}`)
    return outcome.code
  })

// The id names the leg's worktree directory, so no path may pass.
const LEG_ID = /^(?!\.+$)[A-Za-z0-9._@-]+$/

const runLegCommand = (
  command: Extract<Command, { kind: "leg" }>,
): Effect.Effect<SuccessExit, Error, Host | ToolCommands> =>
  Effect.gen(function* () {
    const host = yield* Host
    const tools = yield* ToolCommands
    const id = host.env[LEG_ENV] ?? ""
    if (!LEG_ID.test(id)) {
      return yield* Effect.fail(
        new GtdError(`gtd drive: --box needs ${LEG_ENV}, the id of the leg that holds the lease`),
      )
    }
    // The box does not know this machine's home, so it writes paths below it as `~/…`.
    const atHome = (path: string): string => path.replace(/^~(?=\/)/, () => host.home)
    const paths = [SUPERVISOR_ENV, LEG_SKILLS_ENV, KIT_ENV].flatMap((name) => {
      const path = host.env[name]
      return path === undefined ? [] : [[name, atHome(path)] as const]
    })
    const env = { ...host.env, ...Object.fromEntries(paths) }
    const settings = env[LEG_STACK_ENV]
    const stack =
      settings === undefined
        ? undefined
        : yield* Effect.tryPromise({
            try: () => tools.legStack(settings, env[KIT_ENV]),
            catch: (e) => (e instanceof Error ? e : new Error(String(e))),
          })
    return yield* runLeg({
      id,
      box: command.box,
      mirror: atHome(command.mirror),
      branch: command.branch,
      // Never a bare drive: that would land the opening gate for the person.
      args:
        command.proceed !== undefined
          ? ["--proceed", command.proceed]
          : command.retry !== undefined
            ? ["--retry", command.retry]
            : ["--wait"],
      cwd: host.root,
      env,
      self: host.self,
      ...(stack !== undefined ? { stack } : {}),
    })
  })

/** `gtd triage` and `gtd resolve`: prints the agent's answer. */
const runAssistCommand = (
  command: Extract<Command, { kind: "assist" }>,
  out: ArtifactOut,
): Effect.Effect<void, Error, CommandRequirements> =>
  Effect.gen(function* () {
    const host = yield* Host
    const tools = yield* ToolCommands
    const { agent } = yield* (yield* ConfigService).load
    const label =
      command.label ??
      (yield* Effect.gen(function* () {
        const rest = yield* currentRest
        const fields = yield* gatherBeatDocument(rest, yield* renderRest(rest))
        return fields.label ?? fields.state
      }))
    const outcome = yield* Effect.tryPromise({
      try: () =>
        tools.assist({
          task: command.task,
          label,
          ...(agent !== undefined ? { agent } : {}),
          cwd: host.root,
        }),
      catch: (e) => (e instanceof Error ? e : new Error(String(e))),
    })
    if (!outcome.ok)
      return yield* Effect.fail(
        new GtdError(
          `gtd ${command.task}: the agent turn failed — ${outcome.failure ?? "no reason given"}`,
        ),
      )
    if (outcome.answer === "")
      return yield* Effect.fail(new GtdError(`gtd ${command.task}: the agent wrote no answer`))
    out.write(`${outcome.answer}\n`)
  })

/** Loads the workflow first, so a pin is never made of one gtd would refuse. */
const runBundleCommand = (
  out: ArtifactOut,
): Effect.Effect<
  void,
  Error,
  ConfigService | ConfigDiscovery | EngineCore | Host | Path.Path | Narrator | RepoFiles
> =>
  Effect.gen(function* () {
    yield* (yield* ConfigService).load
    const host = yield* Host
    const module = yield* (yield* ConfigDiscovery).workflowModule(host.root, host.home)
    // Inside a pin, load read the pinned workflow, not a config on disk.
    if (module === undefined) {
      return yield* Effect.fail(new GtdError(`gtd bundle: no ${WORKFLOW_MODULE} here or above`))
    }
    out.write(yield* pin(module, host.root, GTD_VERSION))
  })

// git's empty-tree object — recognizes a process starting at the repository's
// very first commit (no earlier commit to rewind to).
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904"

/** `gtd land`'s flags; `judge` is `gtd judge answer`'s, which lands through the same path. */
type LandOptions = Turn

/**
 * Lands the pending turn: `gtd land`, or with `verdict` (a judge's answer as
 * JSON) `gtd judge answer`. The bundled driver calls this in-process.
 */
export const landBeat = (
  opts: LandOptions,
  verdict?: string,
  beforeWrite?: (outcome: LandOutcome) => Effect.Effect<void, Error>,
): Effect.Effect<LandOutcome, Error, CommandRequirements> =>
  Effect.gen(function* () {
    if (verdict === undefined) yield* refuseHugeUntracked
    const rest = yield* currentRest
    if (verdict === undefined) return yield* land(rest, opts, beforeWrite)
    const judge = yield* decodeVerdict(rest, verdict)
    yield* refuseHugeUntracked
    return yield* land(rest, { ...opts, judge }, beforeWrite)
  })

/** Lands the pending turn and reports it: its outcome lines, or the `--json` fields. A refusal fails with its reason. */
const landTurn = (
  opts: LandOptions,
  json: JsonMode,
  out: ArtifactOut,
  verdict?: string,
): Effect.Effect<void, Error, CommandRequirements> =>
  Effect.gen(function* () {
    const fieldsOf = (outcome: Exclude<LandOutcome, { kind: "refused" }>) =>
      landFields({
        state: outcome.target,
        subject: outcome.subject,
        cost: outcome.subject === null ? null : (opts.cost ?? null),
        model: outcome.subject === null ? null : (opts.model ?? null),
        settled: outcome.kind === "landed" && outcome.settled,
        idle: outcome.idle,
      })
    const outcome = yield* landBeat(opts, verdict, (planned) =>
      planned.kind === "refused" ? Effect.void : refuseUnknownSelector(json, fieldsOf(planned)),
    )
    if (outcome.kind === "refused") return yield* Effect.fail(new Error(outcome.reason))
    if (json.kind === "document") out.write(renderLandJson(fieldsOf(outcome)))
    else if (json.kind === "select") yield* writeSelection(out, fieldsOf(outcome), json.path)
    else out.write(outcome.report)
  })

/** Prints the review anchor hash bare, so an external tool can be pointed at the range under review. Nothing is written. Refuses when the run has no commits, where the hash would name a range with no review. */
const runBaseCommand = (out: ArtifactOut): Effect.Effect<void, Error, CommandRequirements> =>
  Effect.gen(function* () {
    const rest = yield* currentRest
    if (rest.run.trace.length === 0) {
      return yield* Effect.fail(new Error("gtd base: refused — no process is underway at HEAD"))
    }
    const base = reviewBaseFor(rest)
    out.write(`${base}\n`)
  })

/** A read-only peek at the pending judgment — the same document `gtd next --json` carries. Refuses when the rest is not a judge step. `--json`'s three shapes match `gtd next`/`gtd land`. */
const runJudgeCommand = (
  json: JsonMode,
  out: ArtifactOut,
): Effect.Effect<void, Error, CommandRequirements> =>
  Effect.gen(function* () {
    const rest = yield* currentRest
    const rendered = yield* renderRest(rest)
    if (rendered.judge === undefined) {
      return yield* Effect.fail(
        new Error(`gtd judge: refused — the resolved rest ("${rest.state}") declares no "judge:"`),
      )
    }
    const document = rendered.judge.endsWith("\n") ? rendered.judge : `${rendered.judge}\n`
    if (json.kind === "select") {
      const parsed = yield* Effect.try({
        try: () => JSON.parse(rendered.judge!) as unknown,
        catch: () =>
          new SelectorUsageError(
            'gtd judge: the resolved rest\'s "judge:" template did not render valid JSON',
          ),
      })
      const selection = selectPath(parsed, json.path)
      if (selection.kind === "value") {
        out.write(`${selection.text}\n`)
      } else if (selection.kind === "unknown") {
        return yield* Effect.fail(
          new SelectorUsageError(
            `gtd: unknown --json selector "${selection.path}" — see \`gtd --help\``,
          ),
        )
      }
      return
    }
    out.write(document)
  })

/** `gtd judge`'s own rendered document shape — only the `id` of each question is read here, to build the verdict's own Effect Schema. */
interface JudgeQuestion {
  readonly id: string
}
interface JudgeDocument {
  readonly questions: readonly JudgeQuestion[]
}

const parseJudgeDocument = (rendered: string): Effect.Effect<JudgeDocument, Error> =>
  Effect.try({
    try: () => JSON.parse(rendered) as JudgeDocument,
    catch: () =>
      new Error(
        'gtd judge answer: the resolved rest\'s "judge:" template did not render valid JSON',
      ),
  })

/** A verdict's own `answer` shape covers every `judge:` primitive (`noul` → boolean, `choice` → string, `score` → number) without gtd itself interpreting which one applies — that's a driver/judge-model concern, not this decode's. */
const VerdictAnswer = Schema.Union([Schema.String, Schema.Number, Schema.Boolean])

/**
 * One `gtd judge answer` verdict entry per pending question, `{ id, answer,
 * p }` — `id` constrained to the pending state's OWN question ids (never a
 * bare string), so a verdict naming a question this rest never asked fails
 * to decode rather than silently being ignored. `ids.length === 0` (a
 * `judge:` that rendered no questions) constrains `id` to `Schema.Never`,
 * accepting only the empty array — there is nothing to answer.
 */
const verdictSchemaFor = (ids: readonly string[]) =>
  Schema.Array(
    Schema.Struct({
      id: ids.length > 0 ? Schema.Literals(ids) : Schema.Never,
      answer: VerdictAnswer,
      // Bounded [0, 1] — every OTHER bound in the routes: matching path fails
      // CLOSED (a non-finite rendered minP/maxP never matches); an
      // unvalidated p wouldn't: a driver bug or a miscalibrated model
      // sending p > 1 would clear every minP a workflow declares,
      // unconditionally forcing the judged route on a live gate.
      p: Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 1 })),
    }),
  )

/**
 * Decodes a verdict off stdin against the pending judgment's question ids,
 * then lands through the SAME `landTurn` path `gtd land` uses, so the two
 * can never drift on the script contract, `settled`/`idle`, or the
 * `Gtd-Judge:` trailer. `--json` emits the same `LandFields`.
 */
const runJudgeAnswerCommand = (
  json: JsonMode,
  out: ArtifactOut,
): Effect.Effect<void, Error, CommandRequirements> =>
  Effect.gen(function* () {
    yield* landTurn({}, json, out, yield* (yield* Host).stdin)
  })

const decodeVerdict = (rest: Rest, raw: string) =>
  Effect.gen(function* () {
    const rendered = yield* renderRest(rest)
    if (rendered.judge === undefined) {
      return yield* Effect.fail(
        new Error(
          `gtd judge answer: refused — the resolved rest ("${rest.state}") declares no "judge:"`,
        ),
      )
    }
    const document = yield* parseJudgeDocument(rendered.judge)
    const ids = document.questions.map((q) => q.id)
    const parsed = yield* Effect.try({
      try: () => JSON.parse(raw) as unknown,
      catch: () => new SelectorUsageError("gtd judge answer: stdin is not valid JSON"),
    })
    return yield* Schema.decodeUnknownEffect(verdictSchemaFor(ids))(parsed).pipe(
      Effect.mapError(
        (e) =>
          new SelectorUsageError(
            `gtd judge answer: the verdict on stdin does not match the pending questions — ${e.message}`,
          ),
      ),
    )
  })

/**
 * Lands whatever the tree shows at the resolved rest. Plain output is prose
 * and never the script; `--json` carries it, so that stays the machine path a
 * driver pipes to `sh`. Exit code is uniformly `EXIT_OK` on success — whose
 * turn is next lives in the following `gtd next --json`'s `kind`.
 */
const runLandCommand = (
  opts: LandOptions,
  json: JsonMode,
  out: ArtifactOut,
): Effect.Effect<void, Error, CommandRequirements> =>
  Effect.gen(function* () {
    yield* landTurn(opts, json, out)
  })

/**
 * Starts a brand new process on `<workflow>`, always as `"human"`. Captures
 * whatever the working tree carries at the start, like an ordinary land,
 * rather than demanding a clean tree.
 *
 * An unknown name is a usage error. Refused when a process is already
 * underway, the workflow reaches no step, a `--param` name is undeclared, or
 * `base` renders to something that is not an ancestor of (and differs from)
 * HEAD.
 */
const startWorkflow = (
  workflow: string,
  varOverrides: Record<string, string>,
  json: JsonMode,
  out: ArtifactOut,
  commandLabel: string,
): Effect.Effect<void, Error, CommandRequirements> =>
  Effect.gen(function* () {
    const config = yield* (yield* ConfigService).load
    const resolved = config.workflowNamed(workflow)
    if (resolved === undefined) {
      const startable =
        config.workflowNames.length > 0
          ? `startable: ${config.workflowNames.join(", ")}`
          : "this config exports no workflow besides its default, which an ordinary start runs"
      return yield* Effect.fail(
        new GtdUsageError(`${commandLabel}: unknown workflow "${workflow}" — ${startable}`),
      )
    }
    yield* refuseHugeUntracked
    const rest = yield* restAt(undefined, varOverrides)
    const started = yield* startRefusal(rest, resolved, varOverrides)
    const plan = yield* planStart(
      {
        state: rest.state,
        idle: noProcessUnderway(rest),
      },
      "human",
      {
        workflow: resolved,
        first: started,
        commandLabel,
        vars: varOverrides,
      },
    )
    if (plan.kind === "refusal") {
      return yield* Effect.fail(new Error(plan.message))
    }
    yield* performSteps(json, out, plan.steps)
  })

/** `gtd start <name> [--param k=v]`: a workflow, which takes no positional args. No name lists them. */
const runStartCommand = (
  command: Extract<Command, { kind: "start" }>,
  json: JsonMode,
  out: ArtifactOut,
): Effect.Effect<void, Error, CommandRequirements> =>
  Effect.gen(function* () {
    const { name, args, vars } = command
    if (name === undefined) return yield* runStartListCommand(json, out)
    const label = `gtd start ${name}`
    const config = yield* (yield* ConfigService).load
    if (config.workflowNamed(name) === undefined) {
      return yield* Effect.fail(
        new GtdUsageError(
          `${label}: no workflow is named "${name}" — run \`gtd start\` to list them`,
        ),
      )
    }
    if (args.length > 0) {
      return yield* Effect.fail(
        new GtdUsageError(
          `${label}: too many arguments — a workflow takes none — pass settings with --param <name>=<value>; got: ${args.join(", ")}`,
        ),
      )
    }
    yield* startWorkflow(name, { ...vars }, json, out, label)
  })

/** Bare `gtd start`: every workflow startable by name — plain lines, or one JSON array. */
const runStartListCommand = (
  json: JsonMode,
  out: ArtifactOut,
): Effect.Effect<void, Error, CommandRequirements> =>
  Effect.gen(function* () {
    const config = yield* (yield* ConfigService).load
    const workflows = [...config.workflowNames].sort()
    const document = workflows.map((name) => ({ kind: "workflow", name }))
    if (yield* writeJson(json, out, document)) return
    if (document.length === 0) {
      yield* (yield* Narrator).warn(
        "gtd start: this config exports no workflow besides its default, which an ordinary start runs",
      )
    }
    out.write(workflows.map((name) => `workflow ${name}\n`).join(""))
  })

/**
 * Back on `<b>` when the process ran on `gtd/<b>` and `<b>` moved only by its
 * ships (whose process tip the tip descends from): the rewind stops at the last
 * ship, so the uncommitted changes are what it left unshipped.
 */
const abandonTarget = (current: Option.Option<string>, tip: string, startParent: string) =>
  Effect.gen(function* () {
    const git = yield* GitService
    const userBranch = Option.isSome(current) ? userBranchOf(current.value) : undefined
    const userTip =
      userBranch === undefined
        ? Option.none<string>()
        : yield* git.readRefOption(`refs/heads/${userBranch}`)
    if (userBranch === undefined || Option.isNone(userTip)) {
      return { leaves: undefined, rewindTo: startParent }
    }
    if (userTip.value === startParent) return { leaves: userBranch, rewindTo: startParent }
    return (yield* shipLinked(git, userTip.value, tip))
      ? { leaves: userBranch, rewindTo: userTip.value }
      : { leaves: undefined, rewindTo: startParent }
  })

const write = (w: GitWrite): LandStep => ({ kind: "gitWrite", write: w })
const note = (text: string): LandStep => ({ kind: "outcome", outcome: { kind: "note", text } })

/** `<short hash> ("<subject>")` of a commit. */
const commitLine = (git: GitOperations, hash: string): Effect.Effect<string, Error> =>
  Effect.map(git.lastCommitSubject(hash), (subject) => `${hash.slice(0, 7)} ("${subject}")`)

/**
 * Ends the process underway without completing it. Nothing is discarded: a
 * `git reset --mixed` to the process's start commit leaves every turn
 * commit's content in the working tree.
 *
 * Reads state off the trace rather than `resolveRest`, which refuses when HEAD
 * names a state the current workflow no longer declares — exactly the
 * situation this command must still work in, and why the read-side checks
 * stay direct `GitService` reads.
 *
 * Idempotent at the initial state. The one refusal is a process whose first
 * commit is the repository's root commit: nothing earlier to rewind to.
 */
const runAbandonCommand = (
  json: JsonMode,
  out: ArtifactOut,
): Effect.Effect<void, Error, CommandRequirements> =>
  // fallow-ignore-next-line complexity
  Effect.gen(function* () {
    const git = yield* GitService
    const config = yield* (yield* ConfigService).load
    const def = config.workflow
    const initial = def.initial
    const run = yield* currentRun
    if (run.trace.length === 0) {
      return yield* performSteps(json, out, [
        note(`no gtd process is underway (resting at "${initial}") — nothing to abandon`),
      ])
    }
    const restState = run.trace[run.trace.length - 1]!.state

    if (run.startParentHash === EMPTY_TREE) {
      return yield* Effect.fail(
        new Error(
          `gtd abandon: the process underway (resting at "${restState}") starts at the ` +
            "repository's first commit — there is no earlier commit to rewind to",
        ),
      )
    }

    const tip = yield* git.resolveRef("HEAD")
    const historyRef = processHistoryRef(run.startHash)

    const current = yield* git.currentBranch()
    const { leaves, rewindTo } = yield* abandonTarget(current, tip, run.startParentHash)
    const remote = config.historyRemote

    const at = yield* commitLine(git, rewindTo)
    const steps: LandStep[] = [
      write({ kind: "updateRef", ref: HISTORY_REF, target: tip }),
      write({ kind: "updateRef", ref: historyRef, target: tip }),
      write({ kind: "mixedReset", ref: rewindTo }),
      { kind: "shell", script: unpinScript(PIN_PATH) },
      ...(leaves !== undefined
        ? [
            write({ kind: "switchTo", branch: leaves }),
            write({ kind: "deleteBranch", branch: Option.getOrThrow(current) }),
            write({ kind: "updateRef", ref: RESUME_BRANCH_REF, target: tip }),
          ]
        : [write({ kind: "deleteRef", ref: RESUME_BRANCH_REF })]),
      note(
        `abandoned the process resting at "${restState}" — HEAD is back at ${at}, resting at "${initial}".\n` +
          "Everything the process produced is kept as uncommitted changes (`git status`); " +
          "discard them with `git checkout -- . && git clean -fd .gtd` for a clean tree.",
      ),
      ...(remote !== undefined ? [write({ kind: "pushRef", remote, ref: historyRef })] : []),
    ]
    yield* performSteps(json, out, steps)
  })

/**
 * `gtd/<b>` when the abandon left it for `<b>` and HEAD is still on `<b>`. A
 * `gtd/<b>` made since is reset only when the retained tip contains it — the
 * `-C` switch would orphan anything else.
 */
const resumeBranch = (git: GitOperations, tip: string): Effect.Effect<string | undefined, Error> =>
  Effect.gen(function* () {
    if (Option.isNone(yield* git.readRefOption(RESUME_BRANCH_REF))) return undefined
    const current = yield* git.currentBranch()
    if (Option.isNone(current) || current.value.startsWith(GTD_BRANCH_PREFIX)) return undefined
    const branch = `${GTD_BRANCH_PREFIX}${current.value}`
    const existing = yield* git.readRefOption(`refs/heads/${branch}`)
    if (Option.isSome(existing) && !(yield* git.isAncestor(existing.value, tip))) {
      return yield* Effect.fail(
        new Error(
          `gtd restore: branch ${branch} holds commits the retained tip ${tip.slice(0, 7)} does not — merge or delete it first`,
        ),
      )
    }
    return branch
  })

/**
 * `gtd restore`: hard-reset HEAD back to the tip `gtd abandon` retained.
 *
 * Guarded by `restorability` so it never discards work it didn't create:
 * refuses on a dirty working tree, no retained history, or HEAD having
 * advanced past the retained tip with commits that would be lost.
 */
const runRestoreCommand = (
  json: JsonMode,
  out: ArtifactOut,
): Effect.Effect<void, Error, CommandRequirements> =>
  Effect.gen(function* () {
    const git = yield* GitService

    // Reading rest.changes off currentRest (not pendingChanges directly)
    // means the renamed-state refusal wins over the dirty-tree message when
    // both apply.
    const before = yield* currentRest
    if (before.changes.length > 0) {
      return yield* Effect.fail(
        new Error(
          "gtd restore: refuses on a dirty working tree — commit, stash, or discard your changes first.",
        ),
      )
    }

    const retained = yield* readRetainedHistory(git)
    if (Option.isNone(retained)) {
      return yield* Effect.fail(new Error("gtd restore: no retained history to restore."))
    }
    const tip = retained.value

    const headHash = yield* git.resolveRef("HEAD")
    // Abandon after a ship leaves HEAD on `<b>` at the bare ship commit: its process tip is on the retained tip.
    const atShip = yield* shipLinked(git, headHash, tip)
    const check = atShip ? { ok: true as const } : yield* restorability(git, headHash, tip)
    if (!check.ok) {
      return yield* Effect.fail(
        new Error(
          `gtd restore: ${check.reason} — HEAD ${headHash.slice(0, 7)} is ahead of the ` +
            `retained tip ${tip.slice(0, 7)}.`,
        ),
      )
    }

    // A preview of the resulting state, resolved at tip directly since no reset has happened yet.
    const after = yield* restAt(tip)

    const resumeOn = yield* resumeBranch(git, tip)
    const at = yield* commitLine(git, tip)
    yield* performSteps(json, out, [
      write(
        resumeOn === undefined
          ? { kind: "hardReset", ref: tip }
          : { kind: "switchBranch", branch: resumeOn, start: tip },
      ),
      write({ kind: "deleteRef", ref: HISTORY_REF }),
      write({ kind: "deleteRef", ref: RESUME_BRANCH_REF }),
      note(
        `restored the retained history — HEAD is back at ${at}, resting at "${after.state}". Resume ` +
          "with the loop, or `git reset` to any earlier turn to restart from there.",
      ),
    ])
  })

/**
 * `gtd repin`: the pin beat's script and landing, on demand. It runs live: a
 * pinned process the live workflow no longer replays is anchored where it
 * diverged, and any other failure to read the rest refuses before any pin is
 * written.
 */
const runRepinCommand = (
  json: JsonMode,
  out: ArtifactOut,
): Effect.Effect<void, Error, CommandRequirements> =>
  Effect.gen(function* () {
    const anchor = yield* repinAnchor
    const target =
      anchor ??
      (yield* Effect.map(currentRest, (rest) => repinTarget(rest, !noProcessUnderway(rest))))
    if ("refusal" in target) return yield* Effect.fail(new Error(`gtd repin: ${target.refusal}`))
    const { to } = target
    const message = formatCommitMessage({
      actor: "check",
      from: PIN_STATES.add,
      to,
      pin: "add",
      ...(anchor !== undefined ? { anchor: anchor.at } : {}),
    })
    yield* performSteps(json, out, [
      { kind: "shell", script: repinScript(PIN_PATH) },
      write({ kind: "commitPath", path: PIN_PATH, message }),
      { kind: "outcome", outcome: { kind: "transition", from: PIN_STATES.add, to } },
    ])
  })

/** The driver-facing `BeatKind` for a currently-resolved rest, the one computation `gatherBeatDocument` reads — so a driver's `kind` field can never drift from what it assembled. */
const restBeatKind = (rest: Rest): BeatKind =>
  beatKindOf({
    contentKind: rest.stepDef.kind,
    dirty: rest.changes.length > 0,
    stalled: stalledAt(rest),
  })

/** The beat `gtd next` describes. The bundled driver calls this in-process. */
export const nextBeat: Effect.Effect<BeatDocument, Error, CommandRequirements> = Effect.gen(
  function* () {
    yield* refuseHugeUntracked
    const rest = yield* currentRest
    return yield* gatherBeatDocument(rest, yield* renderRest(rest))
  },
)

/**
 * `gtd next`: pure emitter of the resolved rest's beat, in two encodings —
 * `--json` and plain (the default). No mutation: nothing is written,
 * so a peek and a would-be dispatch are the same call. Exit code is
 * `EXIT_OK` unconditionally — whose turn is next lives in the beat
 * document's own `kind` field, never the exit code.
 */
const runNextCommand = (
  json: JsonMode,
  out: ArtifactOut,
): Effect.Effect<void, Error, CommandRequirements> =>
  Effect.gen(function* () {
    const fields = yield* nextBeat
    const narrator = yield* Narrator
    for (const change of fields.changes) {
      yield* narrator.narrate(`pending: ${change.status} ${change.path}`)
    }
    if (json.kind === "document") {
      out.write(renderBeatJson(fields))
    } else if (json.kind === "select") {
      yield* writeSelection(out, fields, json.path)
    } else {
      if (DEMAND_BRIEFING[fields.kind].suppressHeader) {
        // A prompt's stdout is the agent's input, so its header goes to stderr;
        // rendered as a header-showing kind to reuse the one header layout.
        const shown = renderBeatPlain({ ...fields, kind: "message" })
        yield* narrator.warn(shown.slice(0, shown.indexOf("\n\n")))
      }
      out.write(renderBeatPlain(fields))
    }
  })

/** A hash of text, the default fingerprint of a signal that names none. */
const fingerprintOf = (text: string): string => {
  let h = 0xcbf29ce484222325n
  for (const byte of new TextEncoder().encode(text)) {
    h = ((h ^ BigInt(byte)) * 0x100000001b3n) & 0xffffffffffffffffn
  }
  return h.toString(16).padStart(16, "0")
}

/**
 * `gtd signal`: writes `.gtd/SIGNAL.json` when the process rests at a wait that
 * accepts the kind and the fingerprint is new to it. Lands nothing: the driver
 * lands the signal as the wait step's turn.
 */
const readSignalData = (path: string | undefined) =>
  Effect.gen(function* () {
    if (path === undefined) return null
    const text = (yield* RepoFiles).atPath(path)
    if (text === undefined) {
      return yield* Effect.fail(new GtdError(`gtd signal: no such file: ${path}`))
    }
    try {
      return JSON.parse(text) as unknown
    } catch {
      return yield* Effect.fail(new GtdError(`gtd signal: ${path} is not valid JSON`))
    }
  })

const runSignalCommand = (
  command: Extract<Command, { kind: "signal" }>,
  out: ArtifactOut,
): Effect.Effect<void, Error, CommandRequirements> =>
  Effect.gen(function* () {
    const rest = yield* currentRest
    const accepts = rest.stepDef.signal?.kinds
    if (accepts === undefined) {
      return yield* Effect.fail(
        new GtdError(`gtd signal: the process rests at "${rest.state}", which is no wait step`),
      )
    }
    if (!accepts.includes(command.signalKind)) {
      return yield* Effect.fail(
        new GtdError(
          `gtd signal: "${rest.state}" accepts ${accepts.join(", ")}, not ${command.signalKind}`,
        ),
      )
    }
    const repoFiles = yield* RepoFiles
    const data = yield* readSignalData(command.data)
    const fingerprint =
      command.fingerprint ?? fingerprintOf(`${command.signalKind}\n${JSON.stringify(data)}`)
    if (signalLanded(rest, fingerprint)) {
      out.write(`gtd signal: ${command.signalKind} was delivered to "${rest.state}" already\n`)
      return
    }
    if (rest.changes.some((c) => c.path === SIGNAL_PATH && c.status !== "D")) {
      return yield* Effect.fail(
        new GtdError(
          `gtd signal: a signal is pending at "${rest.state}"; the driver lands it first`,
        ),
      )
    }
    const at = new Date(yield* Clock.currentTimeMillis).toISOString()
    const document = { kind: command.signalKind, fingerprint, at, data }
    yield* repoFiles.writeAtPath(SIGNAL_PATH, `${JSON.stringify(document, null, 2)}\n`)
    out.write(`gtd signal: ${command.signalKind} written to ${SIGNAL_PATH}\n`)
  })

/**
 * `gtd check <file>`: the widget format's structural findings; `--write`
 * first rewrites the file in its canonical form (landing scripts call this).
 */
const runWidgetCheckCommand = (
  file: string,
  write: boolean,
): Effect.Effect<void, Error, RepoFiles> =>
  Effect.gen(function* () {
    const repoFiles = yield* RepoFiles
    const content = yield* existingFile(file)
    const canonical = write ? serialize(content) : content
    if (canonical !== content) yield* repoFiles.writeAtPath(file, canonical)
    const errors = parseWidgets(canonical).findings.map((finding) => formatFinding(file, finding))
    if (errors.length === 0) return
    return yield* Effect.fail(
      new Error(`gtd check: ${file} has ${errors.length} finding(s):\n` + errors.join("\n")),
    )
  })

const existingFile = (file: string): Effect.Effect<string, Error, RepoFiles> =>
  Effect.flatMap(RepoFiles, (repoFiles) => {
    const content = repoFiles.atPath(file)
    return content === undefined
      ? Effect.fail(new Error(`gtd check: no such file: ${file}`))
      : Effect.succeed(content)
  })

/** The pending changes, as the beat reports them. */
const computeStatusChanges = (changes: readonly PendingChange[]): readonly StatusChange[] =>
  changes.map((change) => ({ status: change.status, path: change.path }))

/** The step the pending change would land the process at. */
const computeNextMatch = (rest: Rest): Effect.Effect<NextMatch | null> =>
  Effect.map(
    rest.changes.length === 0 ? Effect.succeed(undefined) : previewLanding(rest),
    (target) => (target === undefined ? null : { target }),
  )

/** A validator retry's content is the correction; a session that cannot resume needs the original prompt too, and one that can hands a driver that loses it `fresh`. */
const retryContent = (
  kind: BeatKind,
  rendered: RenderedRest,
  resumes: boolean,
): { readonly rendered: RenderedRest; readonly fresh?: string } => {
  if (kind !== "prompt" || rendered.original === undefined) return { rendered }
  const joined = `${rendered.original}\n\n${rendered.content}`
  return resumes ? { rendered, fresh: joined } : { rendered: { ...rendered, content: joined } }
}

/** Everything one beat needs beyond the resolved rest itself, gathered once so plain/`--json` can never describe different rests for the same beat — built as `wire`'s `Demand` (what to do) and `BeatStatus` (what no driver branches on), then flattened by `beatDocument` into the one wire-shaped object plain/`--json` both render from. */
const gatherBeatDocument = (
  rest: Rest,
  rendered: RenderedRest,
): Effect.Effect<BeatDocument, Error, CommandRequirements> =>
  Effect.gen(function* () {
    const kind = restBeatKind(rest)
    const session =
      kind === "prompt" ? resolveSession(rendered.memory, rendered.memoryResumed) : undefined
    const log = yield* loopLogPath
    const retry = retryContent(kind, rendered, session?.resume === true)
    const demand = demandOf({
      rendered: retry.rendered,
      kind,
      ...(retry.fresh !== undefined ? { fresh: retry.fresh } : {}),
      ...(session !== undefined
        ? { session: { id: session.sessionId, resume: session.resume } }
        : {}),
    })
    const status = statusOf({
      rendered,
      idle: restIsIdle(rest),
      initial: noProcessUnderway(rest),
      workflow: rest.workflowName,
      log,
      changes: computeStatusChanges(rest.changes),
      next: yield* computeNextMatch(rest),
      cost: rest.cost.total,
      costByModel: rest.cost.byModel,
      approvals: rest.run.approvals,
      env: rest.envDefaults,
      params: openingParams(rest),
      lease: rest.run.lease,
    })
    return beatDocument(demand, status)
  })

/**
 * `gtd workspace` runs outside any repository: its config is
 * `gtd.workspace.ts`, found from the invoking directory up.
 */
const runWorkspaceCliCommand = (
  command: Extract<Command, { kind: "workspace" }>,
  out: ArtifactOut,
): Effect.Effect<void, Error, ToolCommands | Host | Path.Path> =>
  Effect.gen(function* () {
    const host = yield* Host
    const paths = yield* Path.Path
    const { kind: _, ...flags } = command
    yield* (yield* ToolCommands).workspace(
      {
        flags,
        cwd: host.root,
        stateHome: stateHomeOf(host, paths),
        version: GTD_VERSION,
        loadModule: (file) => evaluateModule(paths, file),
        legs: boxLegs({
          env: host.env,
          home: host.home,
          store: skillStore(host.env, host.home),
          self: host.self,
          workflowModule: WORKFLOW_MODULE,
          pinState: PIN_STATES.add,
          pinSource: (bytes) => readPin(bytes).source,
          machineIn: (message) => parseCommitMessage(message).leg?.machine,
          leaseMessage,
          handBackMessage,
        }),
      },
      out,
    )
  })

const stateHomeOf = (host: HostOps, paths: Path.Path): string =>
  host.env["XDG_STATE_HOME"] || paths.join(host.home, ".local", "state")

type ControlCommand = Extract<Command, { kind: "workspaceControl" }>

const controlRequestOf = (
  command: Exclude<ControlCommand, { command: "now" | "paused" | "status" | "serve" }>,
): WorkspaceControlRequest["request"] => {
  switch (command.command) {
    case "note":
      return {
        command: "note",
        worktree: command.worktree,
        note: command.note,
      }
    case "new":
    case "pause":
    case "resume": {
      const { kind: _kind, config: _config, ...request } = command
      return request
    }
    default:
      return {
        command: command.command,
        worktree: command.worktree,
        commit: command.commit,
        ...(command.now === true ? { now: true } : {}),
      }
  }
}

/** `gtd workspace proceed|retry|note|new|pause|resume`: handed to the running supervisor. */
const runWorkspaceControlCliCommand = (
  command: Extract<Command, { kind: "workspaceControl" }>,
  json: JsonMode,
  out: ArtifactOut,
): Effect.Effect<void, Error, ToolCommands | Host | Path.Path | Narrator> =>
  Effect.gen(function* () {
    const host = yield* Host
    const paths = yield* Path.Path
    const where = {
      ...(command.config !== undefined ? { config: command.config } : {}),
      cwd: host.root,
      stateHome: stateHomeOf(host, paths),
    }
    const tools = yield* ToolCommands
    if (command.command === "serve") {
      yield* tools.workspaceServe()
      return
    }
    if (command.command === "now") {
      yield* tools.workspaceNow({
        ...where,
        filter: command.filter,
        loadModule: (file) => evaluateModule(paths, file),
      })
      return
    }
    if (command.command === "paused" || command.command === "status") {
      yield* printListing(
        command.command,
        yield* tools.workspaceControl({ request: { command: command.command }, ...where }),
        json,
        out,
      )
      return
    }
    const reply = yield* tools.workspaceControl({ request: controlRequestOf(command), ...where })
    if (command.command === "new") yield* printNewWorktree(reply, out)
  })

/** `gtd workspace paused|status`: the document under --json, else plain lines. */
const printListing = (
  command: "paused" | "status",
  reply: WorkspaceControlReply | undefined,
  json: JsonMode,
  out: ArtifactOut,
): Effect.Effect<void, Error> =>
  Effect.gen(function* () {
    const document = command === "paused" ? reply?.paused : reply?.status
    if (yield* writeJson(json, out, document)) return
    out.write(command === "paused" ? pausedLines(reply?.paused) : statusTable(reply?.status))
  })

const pausedLines = (paused: WorkspaceControlReply["paused"]): string =>
  (paused ?? [])
    .map(({ project, feed }) => `${[project ?? "workspace", feed].filter(Boolean).join(" ")}\n`)
    .join("")

/** `gtd workspace status`: one line per worktree, then each failing feed. */
const statusTable = (status: WorkspaceStatus | undefined): string => {
  const rows = (status?.projects ?? []).flatMap((project) =>
    project.worktrees.map((w) => [
      project.id,
      w.branch ?? w.path,
      w.status,
      w.workflow ?? "-",
      w.label,
    ]),
  )
  const widths = [0, 1, 2, 3].map((i) => Math.max(0, ...rows.map((row) => row[i]?.length ?? 0)))
  const lines = rows.map((row) =>
    row
      .map((cell, i) => (i < widths.length ? cell.padEnd(widths[i] ?? 0) : cell))
      .join("  ")
      .trimEnd(),
  )
  const feeds = (status?.feeds ?? []).flatMap(({ feed, project, failing }) =>
    failing === undefined ? [] : [`feed ${project} ${feed} failing: ${failing}`],
  )
  return [...lines, ...feeds].map((line) => `${line}\n`).join("")
}

/** `gtd workspace new`: only the path on stdout, so a script can capture it. */
const printNewWorktree = (
  reply: { readonly path?: string; readonly failure?: string } | undefined,
  out: ArtifactOut,
): Effect.Effect<void, never, Narrator> =>
  Effect.gen(function* () {
    if (reply?.failure !== undefined) {
      yield* (yield* Narrator).warn(`gtd workspace new: services did not start: ${reply.failure}`)
    }
    out.write(`${reply?.path ?? ""}\n`)
  })

/**
 * Everything gtd derives is resolved against the process cwd, so running
 * from anywhere but the repository root would silently mis-derive state.
 * Refuses with a clear error instead. Real paths are compared so symlinked
 * cwds (e.g. macOS /tmp → /private/tmp) match.
 */
const assertRunningFromRepoRoot = (git: GitOperations, host: HostOps): Effect.Effect<void, Error> =>
  Effect.gen(function* () {
    const topLevel = yield* git
      .topLevel()
      .pipe(
        Effect.mapError((e) =>
          /not a git repository/.test(e.message)
            ? new Error("gtd: not a git repository — run gtd inside one (`git init` makes one)")
            : e,
        ),
      )
    const topReal = yield* host.realPath(topLevel)
    const cwdReal = yield* host.realPath(host.root)
    if (topReal !== cwdReal) {
      return yield* Effect.fail(
        new Error(
          `gtd: run gtd from the repository root — cd ${shellWord(topLevel)} ` +
            `(the current directory is ${host.root})`,
        ),
      )
    }
  })

const shellWord = (path: string): string =>
  /^[\w@%+=:,./-]+$/.test(path) ? path : `'${path.replace(/'/g, "'\\''")}'`

/** A command that derives workflow state needs at least one commit too — a commitless repository has no HEAD to resolve a `Rest` at. */
const assertRepositoryHasCommits = (git: GitOperations): Effect.Effect<void, Error> =>
  Effect.gen(function* () {
    const hasCommits = yield* git.hasCommits()
    if (!hasCommits) {
      return yield* Effect.fail(
        new Error(
          "gtd: the repository has no commits yet — make an initial commit, then run gtd again",
        ),
      )
    }
  })

/**
 * What a command kind needs before it may run. Defined here, not in
 * `Cli.ts`, to avoid a circular value dependency (`Cli.ts` already depends
 * on this module for `runCommand`). `"state"` means the kind derives
 * workflow state, so it needs a repository root and at least one commit —
 * both guards run in `runCommand` before dispatch.
 */
export const needsOf = (kind: Command["kind"]): Needs => {
  switch (kind) {
    case "leg":
    case "lsp":
    case "strays":
    case "workspace":
    case "workspaceControl":
      return "none"
    case "skills":
      return "none"
    case "check":
      return "fs"
    default:
      return "state"
  }
}

/** The kinds that never touch the repo-root guard — pinned so a new standalone kind can't be added silently. */
export const standaloneKinds = (): readonly Command["kind"][] => [
  "leg",
  "lsp",
  "check",
  "skills",
  "strays",
  "workspace",
  "workspaceControl",
]

/**
 * Dispatches to the named `run*Command` handler for every `Command.kind` —
 * the counterpart of `Cli.ts`'s `parseArgv`, which has already validated
 * every field a handler receives. Only `strays` chooses its exit code; every
 * other branch returns `Effect<void>` and resolves to `EXIT_OK`.
 */
const dispatchCommand = (
  command: Command,
  json: JsonMode,
  out: ArtifactOut,
): Effect.Effect<SuccessExit, Error, CommandRequirements> => {
  if (command.kind === "strays") return runStraysCommand(command, json, out)
  if (command.kind === "drive") return runDriveCommand(command, json, out)
  if (command.kind === "leg") return runLegCommand(command)
  return Effect.as(dispatchVoidCommand(command, json, out), EXIT_OK)
}

// fallow-ignore-next-line complexity
const dispatchVoidCommand = (
  command: Exclude<Command, { kind: "strays" | "drive" | "leg" }>,
  json: JsonMode,
  out: ArtifactOut,
): Effect.Effect<void, Error, CommandRequirements> => {
  switch (command.kind) {
    case "lsp":
      return runLspCommand()
    case "workspace":
      return runWorkspaceCliCommand(command, out)
    case "workspaceControl":
      return runWorkspaceControlCliCommand(command, json, out)
    case "land":
      return runLandCommand(
        {
          ...(command.cost !== undefined ? { cost: command.cost } : {}),
          ...(command.duration !== undefined ? { duration: command.duration } : {}),
          ...(command.model !== undefined ? { model: command.model } : {}),
        },
        json,
        out,
      )
    case "start":
      return runStartCommand(command, json, out)
    case "signal":
      return runSignalCommand(command, out)
    case "assist":
      return runAssistCommand(command, out)
    case "abandon":
      return runAbandonCommand(json, out)
    case "restore":
      return runRestoreCommand(json, out)
    case "repin":
      return runRepinCommand(json, out)
    case "next":
      return runNextCommand(json, out)
    case "skills":
      return runSkillsCommand(command, out)
    case "check":
      return runWidgetCheckCommand(command.file, command.write ?? false)
    case "bundle":
      return runBundleCommand(out)
    case "base":
      return runBaseCommand(out)
    case "judge":
      return runJudgeCommand(json, out)
    case "judgeAnswer":
      return runJudgeAnswerCommand(json, out)
    case "historyList":
      return runHistoryListCommand(json, out)
    case "historyBranch":
      return runHistoryBranchCommand(json, out)
    case "historyShow":
      return runHistoryShowCommand(command.ref, json, out)
    case "historyFetch":
      return runHistoryFetchCommand(command.remote, json, out)
  }
}

/**
 * The one entry point `Cli.ts`'s `runCli` calls for a resolved `Command`:
 * dispatches to the matching `run*Command` handler, wrapped in the
 * repo-root-and-commit guard exactly when `needsOf(command.kind) === "state"`
 * (the `standaloneKinds` run bare). Both guard checks run before `dispatch`,
 * so a refusal writes nothing and emits no script by construction.
 */
export const runCommand = (
  command: Command,
  json: JsonMode,
  out: ArtifactOut,
): Effect.Effect<SuccessExit, Error, CommandRequirements> => {
  const dispatch = dispatchCommand(command, json, out)
  if (needsOf(command.kind) !== "state") return dispatch
  return inRepository(
    Effect.gen(function* () {
      // One extra load here, own to this block, just to read `.warnings` ahead
      // of `dispatch`'s own (unrelated) load(s) — `ConfigService.load` isn't
      // memoized, and `load` (`src/workflow/load.ts`) narrates a "config: module ..."
      // line on EVERY call, so a second bare load under --verbose
      // would double that output. Silence narration on this one call only (a
      // scoped Narrator override, never touching the outer context `dispatch`
      // runs under) — this load exists purely to surface `.warnings`, not to
      // narrate again.
      const narrator = yield* Narrator
      const config = yield* (yield* ConfigService).load.pipe(
        Effect.provideService(Narrator, {
          narrate: () => Effect.void,
          warn: () => Effect.void,
        }),
      )
      for (const warning of config.warnings) {
        yield* narrator.warn(`gtd: warning: ${formatDiagnostic(warning)}`)
      }
      return yield* dispatch
    }),
  )
}

/** Refuses outside a repository's root, or in one with no commits: a command that derives workflow state needs both. */
export const inRepository = <A, R>(
  effect: Effect.Effect<A, Error, R>,
): Effect.Effect<A, Error, R | GitService | Host> =>
  Effect.gen(function* () {
    const git = yield* GitService
    const host = yield* Host
    yield* assertRunningFromRepoRoot(git, host)
    yield* assertRepositoryHasCommits(git)
    return yield* effect
  })
