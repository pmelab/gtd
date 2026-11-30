import { Effect, Option, Path } from "effect"
import {
  Narrator,
  GitService,
  Host,
  RepoFiles,
  type AuthorIdent,
  type GitOperations,
  type HostOps,
  type RepoFilesOps,
} from "../platform/index.js"
import {
  ConfigDiscovery,
  ConfigService,
  multilineSetting,
  resolveVars,
  resolveStartVars,
  StartFlags,
  resolveScopeAccess,
  resolveScopeSkills,
  type ConfigFingerprint,
  type ConfigOperations,
  type ResolvedWorkflow,
  type ChangeStatus,
  type PendingChange,
  type StateName,
  type StepDef,
  type WorkflowDefinition,
} from "../workflow/index.js"
import {
  formatFault,
  formatStepId,
  formatSubject,
  isRecordableApproval,
  parseCommitMessage,
  replay,
  type CommitMessage,
  formatCommitMessage,
  scopeRunStart,
  setAsideBy,
  diffTrees,
  treeFromRecord,
  type EpisodeCommit,
  type JudgeVerdict,
  LEGACY_PIN_STATES,
  type PinChange,
  PIN_STATES,
  type ReachedStep,
  type ReplayOutcome,
  type TreeView,
} from "../replay/index.js"
import type { Mark, ScopeAccess, SummaryContext } from "../flows/index.js"
import { answerFindings, formatFinding, parseWidgets, serialize } from "../steering/index.js"
import { personEditNote, steeringPreamble } from "../steering/internal.js"
import {
  failRestScript,
  noteOutcome,
  pinScript,
  recordExitScript,
  unpinScript,
} from "../emit/index.js"
import {
  judgeJson,
  parseSignal,
  PIN_PATH,
  SIGNAL_PATH,
  RUN_FAILED_PATH,
  UNATTRIBUTED_MODEL,
  type ApprovalEntry,
  type ModelCost,
  type StepAccess,
} from "../wire/index.js"

import { GTD_VERSION } from "../install/index.js"
import { keptRef, processHistoryRef, shippedRef } from "../platform/index.js"
import { GTD_BRANCH_PREFIX, startBranchFor, userBranchOf } from "../step/index.js"
import { accessRefusal, type Landing, type RepoSnapshot } from "../step/index.js"

export { UNATTRIBUTED_MODEL }

// git's empty-tree object — the base when a process starts at the repository's
// first commit.
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904"

const ACTORS: ReadonlySet<string> = new Set(["agent", "human", "check", "judge", "signal"])

type History = ReadonlyArray<{
  readonly hash: string
  readonly message: string
  readonly touched: ReadonlyArray<string>
}>

// ── Episodes ────────────────────────────────────────────────────────────────

interface EpisodeLocation {
  /** The workflow pinned on the opening commit; `undefined` for the default. */
  readonly workflow: string | undefined
  /** An opening commit with no `Gtd-Workflow` trailer: written by the removed `gtd --entry`. */
  readonly legacyOpening: boolean
  /** The commit replay starts reading from, or -1 for the empty tree before history. */
  readonly baseIndex: number
  /** The process's first commit — a `gtd start` process's opening commit, else the one after the base. */
  readonly processStart: number
}

const isOpening = ({ parsed, step }: CommitMessage): boolean =>
  parsed !== undefined &&
  step === undefined &&
  parsed.from === undefined &&
  parsed.actor === "human"

// A pin commit's subject may name the first step; it bounds nothing.
const boundsEpisode = (def: WorkflowDefinition, { parsed, pin }: CommitMessage): boolean =>
  pin !== "add" && (parsed === undefined || !ACTORS.has(parsed.actor) || parsed.to === def.initial)

/**
 * Where the episode HEAD belongs to begins, read off subjects alone. Walking
 * back from HEAD: a bare `gtd(human): <step>` commit with no `Gtd-Step` is what
 * `gtd start` writes — no landing ever produces one — and opens an
 * episode as its first commit (its `Gtd-Workflow` trailer names the workflow;
 * a legacy `--entry` opening has none); a commit that is not a gtd step commit, or one
 * entering the flow's first step (a finished episode), bounds the episode
 * from below.
 */
const locateEpisode = (def: WorkflowDefinition, history: History): EpisodeLocation => {
  for (let i = history.length - 1; i >= 0; i--) {
    const message = parseCommitMessage(history[i]!.message)
    if (isOpening(message)) {
      return {
        workflow: message.workflow,
        legacyOpening: message.workflow === undefined,
        baseIndex: i,
        processStart: i,
      }
    }
    if (boundsEpisode(def, message)) {
      return { workflow: undefined, legacyOpening: false, baseIndex: i, processStart: i + 1 }
    }
  }
  return { workflow: undefined, legacyOpening: false, baseIndex: -1, processStart: 0 }
}

// ── The current process run ─────────────────────────────────────────────────

export interface CostEntry {
  readonly cost: number
  readonly model: string
  /** The process commit whose `Gtd-Cost` trailer recorded it. */
  readonly hash: string
}

export interface JudgeVerdictEntry {
  readonly id: string
  readonly answer: string | number | boolean
  readonly p: number
}

/** One process commit: the step it entered (its subject's `<to>`), its hash, and who authored it. */
export interface TraceEntry {
  readonly state: StateName
  readonly hash: string
  readonly actor: string
}

export interface ProcessRun {
  /** The workflow the process's opening commit pinned; `undefined` replays on the default. */
  readonly workflow: string | undefined
  /** Opened by the removed `gtd --entry`: no workflow to replay, only `gtd abandon` applies. */
  readonly legacyOpening: boolean
  /** The process's first commit, or HEAD when none has landed yet. */
  readonly startHash: string
  /** The parent of the process's first commit — the empty tree when that is the root commit. */
  readonly startParentHash: string
  /** The diff base prompts name: `startParentHash`, unless the opening commit fixed a `Gtd-Review-Base`. */
  readonly diffBase: string
  readonly trace: readonly TraceEntry[]
  readonly costEntries: readonly CostEntry[]
  /** Seconds recorded by `Gtd-Duration`, by the actor of the commit that carries it. */
  readonly durationEntries: readonly { readonly actor: string; readonly seconds: number }[]
  readonly judgeVerdicts: readonly JudgeVerdictEntry[]
  /** Whether a pin commit has landed in this process. */
  readonly pinCommitted: boolean
  /** Every process commit's `Gtd-Mark`s, oldest first. */
  readonly marks: readonly Mark[]
  /** Oldest first. */
  readonly approvals: readonly ApprovalEntry[]
  /** The process settings recorded in the process's first commit (empty for a process started before pinning existed). */
  readonly pinnedVars: Record<string, string>
  /** HEAD's own gtd commit, when it is one — `empty` is whether it changed nothing. */
  readonly headTurn:
    | {
        readonly state: StateName
        readonly actor: string
        readonly empty: boolean
        readonly step: boolean
      }
    | undefined
  /** Set by `summaryRun` when HEAD is itself the commit that closed the process. */
  readonly closingHash: string | undefined
  /** The episode's step commits, oldest → newest, and the commit replay starts from. */
  readonly episode: {
    readonly base: string | undefined
    readonly commits: readonly { readonly hash: string; readonly message: string }[]
  }
}

const headTurnOf = (head: History[number] | undefined): ProcessRun["headTurn"] => {
  if (head === undefined) return undefined
  const message = parseCommitMessage(head.message)
  const subject = message.parsed
  if (subject === undefined || !ACTORS.has(subject.actor) || message.pin !== undefined)
    return undefined
  return {
    state: subject.to,
    actor: subject.actor,
    empty: head.touched.length === 0,
    step: message.step !== undefined,
  }
}

const traceEntryOf = (
  hash: string,
  message: ReturnType<typeof parseCommitMessage>,
): TraceEntry => ({
  state: message.parsed?.to ?? "",
  hash,
  actor: message.parsed?.actor ?? "",
})

const costEntriesOf = (hash: string, message: ReturnType<typeof parseCommitMessage>): CostEntry[] =>
  message.cost.map((c) => ({ cost: c.cost, model: c.model ?? UNATTRIBUTED_MODEL, hash }))

const hashAt = (history: History, index: number): string | undefined => history[index]?.hash

// The base is checked too: a foreign subject codec can hide a commit from the
// episode, leaving it as the base. Only a `gtd`-prefixed base counts, so a
// commit gtd never wrote cannot block it by quoting the trailer.
const historyFormatFault = (history: History, location: EpisodeLocation): string | undefined =>
  formatFault(
    history
      .slice(location.baseIndex + 1)
      .concat(
        history[location.baseIndex]?.message.startsWith("gtd")
          ? [history[location.baseIndex]!]
          : [],
      )
      .map((c) => ({ hash: c.hash, format: parseCommitMessage(c.message).format })),
  )

/** Fails on a history in a format this gtd does not read, before anything acts on it. */
const runOf = (
  history: History,
  location: EpisodeLocation,
  closingHash?: string,
): Effect.Effect<ProcessRun, Error> => {
  const fault = historyFormatFault(history, location)
  return fault === undefined
    ? Effect.succeed(buildRun(history, location, closingHash))
    : Effect.fail(new Error(fault))
}

const approvalEntryOf = (
  hash: string,
  message: ReturnType<typeof parseCommitMessage>,
): readonly ApprovalEntry[] =>
  message.approved === undefined
    ? []
    : [
        {
          step: formatStepId(message.approved.step),
          name: message.approved.name,
          email: message.approved.email,
          commit: hash,
        },
      ]

// What an anchor set aside answers no step: it records no mark, approval or
// verdict. An anchor naming no commit is replay's to refuse.
const setAsideIn = (history: History, location: EpisodeLocation): ReadonlySet<string> => {
  const anchored = setAsideBy(
    hashAt(history, location.baseIndex) ?? EMPTY_TREE,
    history
      .slice(location.baseIndex + 1)
      .map((c) => ({ hash: c.hash, parsed: parseCommitMessage(c.message) })),
  )
  return "setAside" in anchored ? anchored.setAside : new Set()
}

const buildRun = (
  history: History,
  location: EpisodeLocation,
  closingHash: string | undefined,
): ProcessRun => {
  const allProcessCommits = history.slice(location.processStart)
  const allParsed = allProcessCommits.map((c) => parseCommitMessage(c.message))
  // A pin commit is no turn; the unpin commit stays, as the one that closes the process.
  const processCommits = allProcessCommits.filter((_, i) => allParsed[i]!.pin !== "add")
  const parsed = allParsed.filter((m) => m.pin !== "add")
  const setAside = setAsideIn(history, location)
  const answering = parsed.filter((_, i) => !setAside.has(processCommits[i]!.hash))
  const answeringCommits = processCommits.filter((c) => !setAside.has(c.hash))
  const first = parsed[0]
  const startParentHash = hashAt(history, location.processStart - 1) ?? EMPTY_TREE
  const head = history[history.length - 1]
  return {
    workflow: location.workflow,
    legacyOpening: location.legacyOpening,
    startHash: hashAt(history, location.processStart) ?? head?.hash ?? EMPTY_TREE,
    startParentHash,
    diffBase: first?.reviewBase ?? startParentHash,
    trace: processCommits.map((c, i) => traceEntryOf(c.hash, parsed[i]!)),
    costEntries: parsed.flatMap((m, i) => costEntriesOf(processCommits[i]!.hash, m)),
    durationEntries: parsed.flatMap((m) =>
      m.duration !== undefined && m.parsed !== undefined
        ? [{ actor: m.parsed.actor, seconds: m.duration }]
        : [],
    ),
    judgeVerdicts: answering.flatMap((m) => m.judge),
    pinCommitted: allParsed.some((m) => m.pin === "add"),
    marks: answering.flatMap((m) => m.marks),
    approvals: answeringCommits.flatMap((c, i) => approvalEntryOf(c.hash, answering[i]!)),
    pinnedVars: { ...first?.vars },
    headTurn: headTurnOf(head),
    closingHash,
    episode: {
      base: hashAt(history, location.baseIndex),
      commits: history.slice(location.baseIndex + 1),
    },
  }
}

// The page sizes `findBoundaryBase` doubles through before giving up and
// reading the whole repository — chosen so an ordinary episode (a handful of
// commits) resolves at the very first tier.
const PAGE_TIERS: ReadonlyArray<number> = [32, 128, 512, Infinity]

/**
 * `locateEpisode`'s own boundary test, subject-only: a commit that isn't a
 * gtd step commit, or one landing the flow's initial state, bounds an
 * episode from below — EXCEPT a bare `gtd(human): <x>` subject (no `→`),
 * which is NEVER a boundary here, whatever `<x>` is. That bare shape is
 * `locateEpisode`'s own `opening` branch (a started episode's first commit),
 * which takes priority there over the initial-state check no matter what the
 * workflow's first step is named — including one named after `def.initial`
 * itself, where the two branches would otherwise disagree. A bare human commit can
 * also be a self-loop step landing rather than a real opening (this
 * subject-only pass can't read the `Gtd-Step` trailer that would tell them
 * apart), so ruling it out here can only make `findBoundaryBase` walk a FEW
 * commits further back than strictly needed — never stop short of the
 * boundary `locateEpisode` would find once it has full commit bodies in
 * hand. That asymmetry is the only direction this approximation may err in;
 * it must never call a real boundary "not yet found".
 */
const subjectIsBoundary = (def: WorkflowDefinition, subject: string): boolean => {
  const parsed = parseCommitMessage(subject).parsed
  if (parsed === undefined || !ACTORS.has(parsed.actor)) return true
  if (parsed.actor === "human" && parsed.from === undefined) return false
  // A pin commit's subject can name the first step; it bounds nothing. The
  // subject alone carries no format, so either spelling counts.
  if (
    parsed.actor === "check" &&
    (parsed.from === PIN_STATES.add || parsed.from === LEGACY_PIN_STATES.add)
  ) {
    return false
  }
  return parsed.to === def.initial
}

/** The last page index (walking newest→oldest, same direction as `locateEpisode`) whose subject is a boundary, or `undefined` if none in `page`. */
const boundaryIndexIn = (
  def: WorkflowDefinition,
  page: ReadonlyArray<{ readonly subject: string }>,
): number | undefined => {
  for (let i = page.length - 1; i >= 0; i--) {
    if (subjectIsBoundary(def, page[i]!.subject)) return i
  }
  return undefined
}

/**
 * `findBoundaryBase`'s result: `base` is the hash to pass `commitHistory` so
 * a `git.commitHistory(base, head)` call reads exactly the episode ending at
 * `head`, plus whatever a subject-only read couldn't rule out — never the
 * whole repository. `base` is deliberately the boundary commit's PARENT, not
 * the boundary commit itself: `commitHistory`'s range excludes `base`, and
 * `runOf` needs the boundary commit present in the read history
 * (`episode.base`, `startParentHash`). `base: undefined` means "read from the
 * repository root" — an empty repository, an unresolvable `head`, or an
 * episode that reaches the root commit, none of which cost anything extra
 * since that IS the whole history in those cases.
 *
 * `head` is the CONCRETE hash the literal `head` argument resolved to on this
 * call's first read — `undefined` only when it never resolved (an empty
 * repository, or an unresolvable ref). The caller must hand this hash, not
 * the original `head` argument, to its own `commitHistory` call: resolving a
 * symbolic ref (literal `HEAD`, most callers' default) a second time risks
 * reading a DIFFERENT commit than this function paged through, if something
 * moves HEAD in between — pinning both reads to one resolved hash is what
 * keeps the two-read split from disagreeing with itself.
 */
const findBoundaryBase = (
  git: GitOperations,
  def: WorkflowDefinition,
  head: string | undefined,
): Effect.Effect<{ readonly base: string | undefined; readonly head: string | undefined }, Error> =>
  Effect.gen(function* () {
    let pinnedHead = head
    for (const pageSize of PAGE_TIERS) {
      const page = yield* git.subjectHistory(pageSize, 0, pinnedHead)
      // The newest entry of the very first page IS whatever `head` resolved
      // to — pin it now so every further page in this call, and the caller's
      // own `commitHistory`, all read through this same concrete hash rather
      // than re-resolving a moving literal `HEAD`.
      if (pinnedHead === undefined) pinnedHead = page[page.length - 1]?.hash
      const wholeHistory = !Number.isFinite(pageSize) || page.length < pageSize
      const boundaryIdx = boundaryIndexIn(def, page)
      // No room in this page for the boundary commit's own parent — either
      // no boundary was found at all, or it sits at the page's own oldest
      // slot. Either way, grow the page and look again, unless the page
      // already IS the whole history (nothing earlier to find).
      if (boundaryIdx === undefined || boundaryIdx === 0) {
        if (wholeHistory) return { base: undefined, head: pinnedHead }
        continue
      }
      return { base: page[boundaryIdx - 1]!.hash, head: pinnedHead }
    }
    return { base: undefined, head: pinnedHead }
  })

const historyUpTo = (
  git: GitOperations,
  def: WorkflowDefinition,
  head: string | undefined,
): Effect.Effect<History, Error> =>
  Effect.flatMap(findBoundaryBase(git, def, head), ({ base, head: resolvedHead }) =>
    git.commitHistory(base, resolvedHead),
  )

const computeProcessRun = (
  git: GitOperations,
  def: WorkflowDefinition,
  head?: string,
): Effect.Effect<ProcessRun, Error> =>
  Effect.flatMap(historyUpTo(git, def, head), (history) =>
    runOf(history, locateEpisode(def, history)),
  )

type ConfigRequirements =
  | GitService
  | ConfigService
  | ConfigDiscovery
  | Narrator
  | RepoFiles
  | Host
  | Path.Path

/** The run alone, never replaying — `gtd abandon` must work even when replay would refuse, short of a history it cannot read. */
export const currentRun: Effect.Effect<ProcessRun, Error, ConfigRequirements> = Effect.gen(
  function* () {
    const git = yield* GitService
    const config = yield* (yield* ConfigService).load
    return yield* computeProcessRun(git, config.workflow)
  },
)

// `tip` is resolved to a hash once: every read below is pinned to it, so a
// moving HEAD cannot split one run across two commits.
const runAtTip = (
  git: GitOperations,
  def: WorkflowDefinition,
  tip: { readonly hash: string; readonly subject: string } | undefined,
): Effect.Effect<ProcessRun, Error> =>
  Effect.gen(function* () {
    if (tip === undefined) {
      // No commits at all — `historyUpTo` folds an empty repository to an
      // empty run on its own; there is no hash yet to pin anything to.
      const history = yield* historyUpTo(git, def, undefined)
      return yield* runOf(history, locateEpisode(def, history))
    }
    const closes = parseCommitMessage(tip.subject).parsed?.to === def.initial
    if (!closes) {
      const history = yield* historyUpTo(git, def, tip.hash)
      return yield* runOf(history, locateEpisode(def, history))
    }
    // The tip itself closes the process: its own subject would otherwise read
    // as a boundary to `findBoundaryBase` (landing the initial state), stopping
    // the page one commit too soon. Search for the PRIOR episode's boundary
    // from its parent instead, then read the closing commit separately —
    // `commitHistory` falls back to the whole history when that parent ref
    // doesn't resolve (the tip is the repository's root commit).
    const parentRef = `${tip.hash}~1`
    const before = yield* historyUpTo(git, def, parentRef)
    const location = locateEpisode(def, before)
    let closing = yield* git.commitHistory(parentRef, tip.hash)
    if (closing.length === 0) closing = yield* git.commitHistory(undefined, tip.hash)
    return yield* runOf([...before, ...closing], { ...location }, tip.hash)
  })

/**
 * The process HEAD closes or sits inside — `gtd summary`'s run. On `<b>`, where
 * a finished process leaves HEAD, it is the one `gtd/<b>`'s tip closes, while
 * `<b>` holds nothing since: its start, or its last ship.
 */
export const summaryRun: Effect.Effect<ProcessRun, Error, ConfigRequirements> = Effect.gen(
  function* () {
    const git = yield* GitService
    const def = (yield* (yield* ConfigService).load).workflow
    const head = (yield* git.subjectHistory(1, 0))[0]
    const left = head === undefined ? undefined : yield* leftProcessTip(git, head)
    return yield* runAtTip(git, def, left ?? head)
  },
)

/**
 * Whether `tip` contains the ship `commit`: git ancestry, since a ship landing
 * merges the ship. A ship an older gtd made links only through its `Gtd-Tip`
 * trailer or the `refs/gtd/shipped/` ref.
 */
export const shipLinked = (
  git: GitOperations,
  commit: string,
  tip: string,
): Effect.Effect<boolean, Error> =>
  Effect.gen(function* () {
    if (yield* git.isAncestor(commit, tip)) return true
    const legacy =
      parseCommitMessage(yield* git.lastCommitMessage(commit)).tip ??
      Option.getOrUndefined(yield* git.readRefOption(shippedRef(commit)))
    return legacy !== undefined && (yield* git.isAncestor(legacy, tip))
  })

const leftProcessTip = (
  git: GitOperations,
  head: { readonly hash: string; readonly subject: string },
) =>
  Effect.gen(function* () {
    if (parseCommitMessage(head.subject).parsed !== undefined) return undefined
    const current = yield* git.currentBranch()
    if (Option.isNone(current) || userBranchOf(current.value) !== undefined) return undefined
    const tip = yield* git.readRefOption(`refs/heads/${GTD_BRANCH_PREFIX}${current.value}`)
    if (Option.isNone(tip)) return undefined
    const message = yield* git.lastCommitMessage(tip.value)
    if (parseCommitMessage(message).parsed?.to === undefined) return undefined
    if (!(yield* shipLinked(git, head.hash, tip.value))) return undefined
    return { hash: tip.value, subject: message.split("\n")[0]! }
  })

// ── Trees ───────────────────────────────────────────────────────────────────

const commitTree = (repoFiles: RepoFilesOps, hash: string): TreeView => {
  let entries: ReadonlyMap<string, string> | undefined
  const list = () => (entries ??= repoFiles.treeSync(hash))
  // Sorted once per commit, not per call: `RepoFiles.episodeTrees` has
  // already materialized `list()` before this is ever read, so the sort
  // itself is the only remaining per-call cost `paths()` used to pay.
  let sortedPaths: readonly string[] | undefined
  const contents = new Map<string, string | undefined>()
  return {
    paths: () => (sortedPaths ??= [...list().keys()].sort()),
    read: (path) => {
      if (!list().has(path)) return undefined
      if (!contents.has(path)) contents.set(path, repoFiles.readCommittedSync(path, hash))
      return contents.get(path)
    },
    id: (path) => list().get(path),
  }
}

/** A content rewrite the landing script applies to one path before it commits. */
interface Rewrite {
  readonly path: string
  readonly apply: (content: string) => string
}

/**
 * The tree a landing would commit: the working tree, with any rewrite the
 * landing script applies first. `entries` is `setup.pendingWorktree()` —
 * already memoized — never a fresh `repoFiles.worktreeSync()` call; see that
 * field's own comment for why the memo lives there and not on `RepoFiles`.
 */
const pendingTree = (
  repoFiles: RepoFilesOps,
  entries: ReadonlyMap<string, string | undefined>,
  rewrite: Rewrite | undefined,
): TreeView => {
  const paths = [...entries.keys()]
  const readWorktree = (path: string): string | undefined => {
    try {
      return repoFiles.readSync(path)
    } catch {
      // A submodule or another non-file entry has no content to read.
      return undefined
    }
  }
  return {
    paths: () => paths,
    read: (path) => {
      if (!entries.has(path)) return undefined
      const content = readWorktree(path)
      return content === undefined || rewrite?.path !== path ? content : rewrite.apply(content)
    },
    // The rewritten path's blob id is not the working tree's: compare its contents.
    id: (path) => (rewrite?.path === path ? undefined : entries.get(path)),
  }
}

// ── Variables ───────────────────────────────────────────────────────────────

/**
 * The one resolver of both setting kinds. Process settings: the recorded
 * (pinned) value wins per name, anything unrecorded resolves live — the
 * fallback for a process started before pinning existed. Environment settings
 * are always live. `startOverrides` are `--var` values, passed only while a
 * process is being started.
 */
const settingsFor = (
  workflow: Pick<ResolvedWorkflow, "vars" | "env">,
  pinnedVars: Readonly<Record<string, string>>,
  hostEnv: Readonly<Record<string, string | undefined>>,
  startOverrides: Readonly<Record<string, string>> = {},
  /** The live flags a STARTING process pins; a running one passes `{}` and replays its pins. */
  startFlags: Readonly<Record<string, string>>,
): { readonly vars: Record<string, string>; readonly env: Record<string, string> } => ({
  vars: {
    ...resolveStartVars(workflow.vars, startFlags, startOverrides, hostEnv),
    ...pinnedVars,
  },
  env: resolveVars(workflow.env, {}, hostEnv),
})

/** The workflow a run replays on: its pinned one, else the default. */
const workflowOf = (
  config: ConfigOperations,
  run: ProcessRun,
): Effect.Effect<ResolvedWorkflow, Error> => {
  if (run.legacyOpening) {
    return Effect.fail(
      new Error(
        "gtd: this process was opened by `gtd --entry`, which no longer exists — run `gtd abandon` to start over",
      ),
    )
  }
  if (run.workflow === undefined) return Effect.succeed(config.defaultWorkflow)
  const named = config.workflowNamed(run.workflow)
  if (named !== undefined) return Effect.succeed(named)
  return Effect.fail(
    new Error(
      `gtd: this process runs workflow "${run.workflow}", which gtd.config.ts no longer defines — run \`gtd abandon\` to start over`,
    ),
  )
}

/**
 * `judgeBudgetBytes` is the one var that refuses rather than disabling its
 * mechanism when blanked: without a bound the judge payload is rejected
 * anyway. Absent falls back to a conservative default.
 */
const DEFAULT_JUDGE_BUDGET_BYTES = 32768
const judgeBudgetBytes = (vars: Record<string, string>): number => {
  const raw = vars.judgeBudgetBytes
  if (raw === undefined) return DEFAULT_JUDGE_BUDGET_BYTES
  const n = Number(raw)
  if (raw.trim() === "" || !Number.isInteger(n) || n <= 0) {
    throw new Error(
      `"judgeBudgetBytes" must be a positive integer — got ${JSON.stringify(raw)} (blanking this var disables the payload bound rather than the mechanism it guards, so it is refused rather than defaulted)`,
    )
  }
  return n
}

// ── Replay ──────────────────────────────────────────────────────────────────

interface ReplaySetup {
  readonly def: WorkflowDefinition
  readonly run: ProcessRun
  readonly vars: Record<string, string>
  readonly env: Record<string, string>
  readonly budget: number
  readonly skills: Record<string, readonly string[]>
  readonly access: Record<string, ScopeAccess>
  readonly repoFiles: RepoFilesOps
  /**
   * The episode's base tree and every commit's, built ONCE — after
   * `RepoFiles.episodeTrees` has already materialized every one of them —
   * and reused by both replays one `gtd` command runs (`restAt`'s own, then
   * `decideLanding`'s). Rebuilding these per `replayFor` call bought nothing
   * once the underlying `treeSync`/`readCommittedSync` reads are themselves
   * cached, but still allocated a fresh `TreeView` (and its own `contents`
   * memo) per replay for no reason.
   */
  readonly base: { readonly hash: string; readonly tree: TreeView }
  readonly episode: readonly EpisodeCommit[]
  /**
   * The working tree `git add -A` would commit, read at most once — memoized
   * HERE, per `ReplaySetup` (built fresh every `restAt` call), rather than on
   * `RepoFiles` itself: a long-lived runtime reusing one `RepoFiles` across
   * requests would otherwise keep serving the FIRST request's working tree
   * forever. A new
   * `ReplaySetup` per `restAt` call is what makes each request see the
   * working tree as it stands right then, while still reading it only once
   * across that one request's `decideLanding`/`startRefusal` replay.
   */
  readonly pendingWorktree: () => ReadonlyMap<string, string | undefined>
}

const replayFor = (
  setup: ReplaySetup,
  pending?: {
    readonly tree: TreeView
    readonly verdicts?: readonly JudgeVerdict[]
    readonly shipped?: string
  },
): Promise<ReplayOutcome> =>
  replay({
    flow: setup.def.flow,
    episode: { base: setup.base, commits: setup.episode },
    vars: setup.vars,
    env: setup.env,
    start: setup.run.diffBase,
    startTree:
      setup.run.diffBase === EMPTY_TREE
        ? treeFromRecord({})
        : commitTree(setup.repoFiles, setup.run.diffBase),
    treeAt: (hash) => {
      try {
        setup.repoFiles.confirmedTreeSync(hash)
        return commitTree(setup.repoFiles, hash)
      } catch {
        return undefined
      }
    },
    budgetBytes: setup.budget,
    skills: setup.skills,
    configuredSkills: setup.def.configuredSkills,
    access: setup.access,
    configuredAccess: setup.def.configuredAccess,
    ...(pending !== undefined ? { pending } : {}),
  })

const replayError = (outcome: ReplayOutcome): Error | undefined => {
  if (outcome.kind === "divergence" || outcome.kind === "failed") return new Error(outcome.message)
  if (outcome.kind === "refused") return new Error(`gtd: ${outcome.message}`)
  if (outcome.kind === "ended") {
    return new Error(
      "gtd: history ends the episode, but HEAD does not enter the default workflow's first step — the workflow changed under this process; run `gtd abandon` to start over",
    )
  }
  return undefined
}

// ── The rest ────────────────────────────────────────────────────────────────

const judgeDocument = (step: ReachedStep): string | undefined =>
  step.request.kind === "judge"
    ? judgeJson(step.request.evidence, step.request.questions)
    : undefined

/**
 * The fixed sentence appended to a judge gate's message when a bounded read
 * dropped bytes to fit `judgeBudgetBytes` — a constant, so no workflow can
 * reword or drop it.
 */
export const TRUNCATION_NOTICE =
  "Note: some evidence above was truncated to fit the judge's payload budget."

const DEFAULT_JUDGE_MESSAGE =
  "A judgment is pending. Run `gtd judge answer` and pipe a verdict, or land to take the conservative default with no verdict recorded."

const optional = <K extends string, V>(key: K, value: V | undefined): { [P in K]?: V } =>
  (value === undefined ? {} : { [key]: value }) as { [P in K]?: V }

type StepCommon = Pick<StepDef, "actor" | "label" | "file" | "noHooks">

const commonOf = (step: ReachedStep): StepCommon => {
  const options = step.request.options
  return {
    actor: step.actor,
    ...optional("label", options.label),
    ...optional("file", options.file),
    ...optional("noHooks", options.noHooks),
  }
}

type RequestOf<K extends ReachedStep["request"]["kind"]> = Extract<
  ReachedStep["request"],
  { kind: K }
>

const promptDef = (
  common: StepCommon,
  request: RequestOf<"agent">,
  skills: readonly string[] | undefined,
  access: StepAccess | undefined,
): StepDef => ({
  ...common,
  kind: "prompt",
  content: request.prompt,
  ...optional("model", request.options.model),
  ...optional("system", request.options.system),
  ...optional("allowEmpty", request.options.allowEmpty),
  ...optional("keep", request.options.keep),
  ...optional("original", request.original),
  ...optional("skills", skills),
  ...optional("access", access),
})

const scriptDef = (common: StepCommon, request: RequestOf<"run">): StepDef => ({
  ...common,
  kind: "script",
  content:
    request.options.onFail === "rest"
      ? failRestScript(request.body, RUN_FAILED_PATH)
      : recordExitScript(request.body),
  ...optional("onFail", request.options.onFail),
})

const SHIP_CONTENT = noteOutcome("gtd: landing this step ships the process onto your branch")

const shipDef = (common: StepCommon): StepDef => ({
  ...common,
  kind: "script",
  content: SHIP_CONTENT,
})

const judgeDef = (common: StepCommon, request: RequestOf<"judge">, step: ReachedStep): StepDef => {
  const message = request.options.message ?? DEFAULT_JUDGE_MESSAGE
  return {
    ...common,
    kind: "message",
    content: step.truncated ? `${message}\n\n${TRUNCATION_NOTICE}` : message,
    ...optional("judge", judgeDocument(step)),
    ...optional("judgeFile", request.options.judgeFile),
  }
}

const waitDef = (common: StepCommon, request: RequestOf<"wait">, step: ReachedStep): StepDef => ({
  ...common,
  kind: "message",
  content: `Waiting for a signal (${request.options.kinds.join(", ")}) at ${step.name}`,
  signal: {
    // The native timeout is a kind the wait accepts, so the flow can branch on it.
    kinds:
      request.options.timeout === undefined || request.options.kinds.includes("timeout")
        ? request.options.kinds
        : [...request.options.kinds, "timeout"],
    ...optional("timeout", request.options.timeout),
  },
})

const messageDef = (
  common: StepCommon,
  request: RequestOf<"human">,
  step: ReachedStep,
): StepDef => ({
  ...common,
  kind: "message",
  content: request.options.message ?? request.options.label ?? step.name,
  ...optional("acceptClean", request.options.approve === true || request.options.acceptClean),
  ...optional("approve", request.options.approve),
})

const stepDefOf = (step: ReachedStep): StepDef => {
  const request = step.request
  const common = commonOf(step)
  switch (request.kind) {
    case "agent":
      return promptDef(common, request, step.skills, step.access)
    case "run":
      return scriptDef(common, request)
    case "commit":
      return shipDef(common)
    case "judge":
      return judgeDef(common, request, step)
    case "human":
      return messageDef(common, request, step)
    case "wait":
      return waitDef(common, request, step)
  }
}

// Shown for the root scope, which has no name of its own.
const ROOT_MEMORY_SCOPE_NAME = "root"

/**
 * An agent rest's memory key, `<scope>#<hash7>`: the hash is the commit the
 * current unbroken run into the scope started FROM, so the same run always
 * re-derives the same key. `resumed` is whether an agent turn in that run
 * already landed.
 */
const memoryOf = (
  trace: readonly ReachedStep[],
  run: ProcessRun,
): { readonly key: string | undefined; readonly resumed: boolean } => {
  const rest = trace[trace.length - 1]
  if (rest === undefined || rest.kind !== "agent") return { key: undefined, resumed: false }
  const start = scopeRunStart(trace, rest.memoryScope)
  const token = start <= 0 ? run.startParentHash : trace[start - 1]!.enteredAt
  // A child scope's turns keep the run unbroken but are their own conversation.
  const resumed = trace
    .slice(Math.max(start, 0), trace.length - 1)
    .some((s) => s.kind === "agent" && s.memoryScope === rest.memoryScope)
  return { key: `${rest.memoryScope || ROOT_MEMORY_SCOPE_NAME}#${token.slice(0, 7)}`, resumed }
}

/**
 * A rest's hints, as the wire carries them. Optional keys are omitted, never
 * `undefined`. Not strings-only: `skills` carries an array, already split —
 * the wire does no parsing of its own.
 */
export interface RestHints {
  readonly model?: string
  readonly label?: string
  readonly file?: string
  readonly judge?: string
  readonly judgeFile?: string
  readonly signal?: NonNullable<StepDef["signal"]>
  readonly system?: string
  readonly skills?: readonly string[]
  readonly access?: StepAccess
}

const hintsOf = (def: StepDef): RestHints => ({
  ...optional("model", def.model),
  ...optional("label", def.label),
  ...optional("file", def.file),
  ...optional("judge", def.judge),
  ...optional("judgeFile", def.judgeFile),
  ...optional("signal", def.signal),
  ...optional("system", def.system),
  ...optional("skills", def.skills),
  ...optional("access", def.access),
})

const normalizeStatus = (raw: string): ChangeStatus => (raw === "A" ? "A" : raw === "D" ? "D" : "M")

/** The currently rested step and its description — enough for the viewer and the LSP. */
interface ResolvedRest {
  readonly def: WorkflowDefinition
  /** The workflow the process runs: its pinned name, or the default's display name. */
  readonly workflowName: string
  readonly state: StateName
  readonly stepDef: StepDef
  readonly actor: string
}

/**
 * Where the process rests right now, fully resolved. ONE SNAPSHOT, taken
 * before any mutation.
 */
interface Rest extends ResolvedRest {
  /** Set at a pin or unpin beat; `step` is then the step the flow reached around it. */
  readonly pin: PinChange | undefined
  /** Whether HEAD's tree carries the pin. */
  readonly pinned: boolean
  readonly step: ReachedStep
  readonly trace: readonly ReachedStep[]
  readonly run: ProcessRun
  readonly vars: Record<string, string>
  readonly env: Record<string, string>
  readonly changes: readonly PendingChange[]
  readonly memory: string | undefined
  readonly memoryResumed: boolean
  readonly hints: RestHints
  /** Total recorded cost of the process, and its per-model breakdown. */
  readonly cost: { readonly total: number; readonly byModel: readonly ModelCost[] }
  readonly setup: ReplaySetup
  /** At a ship step on a clean tree: why landing it would be refused. */
  readonly shipBlocked?: string
}

/** Per-model token totals, highest-cost first (ties broken by model name). */
const costByModel = (entries: readonly CostEntry[]): ModelCost[] => {
  const byModel = new Map<string, number>()
  for (const entry of entries)
    byModel.set(entry.model, (byModel.get(entry.model) ?? 0) + entry.cost)
  return [...byModel.entries()]
    .map(([model, cost]) => ({ model, cost }))
    .sort((a, b) => b.cost - a.cost || a.model.localeCompare(b.model))
}

const costTotals = (entries: readonly CostEntry[]): Rest["cost"] => ({
  total: entries.reduce((sum, entry) => sum + entry.cost, 0),
  byModel: costByModel(entries),
})

export type RestRequirements = ConfigRequirements

const setupFor = (
  config: ConfigOperations,
  run: ProcessRun,
  repoFiles: RepoFilesOps,
  host: HostOps,
  startOverrides: Readonly<Record<string, string>> = {},
) =>
  Effect.gen(function* () {
    const resolved = yield* workflowOf(config, run)
    const def = resolved.def
    const startFlags = run.trace.length === 0 ? yield* StartFlags : {}
    const { vars, env } = settingsFor(
      resolved,
      run.pinnedVars,
      host.env,
      startOverrides,
      startFlags,
    )
    const skills = yield* resolveScopeSkills(def, vars)
    const access = yield* resolveScopeAccess(def, skills, vars)
    const budget = yield* Effect.try({
      try: () => judgeBudgetBytes(vars),
      catch: (e) => (e instanceof Error ? e : new Error(String(e))),
    })
    // One bulk fetch materializes the base's and every commit's tree — via
    // `RepoFiles`'s own cache, at most two subprocesses regardless of the
    // episode's length — BEFORE `commitTree` below ever calls `treeSync`/
    // `readCommittedSync` per commit, so those calls always hit the cache
    // this just warmed.
    yield* repoFiles.episodeTrees(
      run.episode.base,
      run.episode.commits.map((c) => c.hash),
    )
    const base =
      run.episode.base === undefined
        ? { hash: EMPTY_TREE, tree: treeFromRecord({}) }
        : { hash: run.episode.base, tree: commitTree(repoFiles, run.episode.base) }
    const git = yield* GitService
    const episode: EpisodeCommit[] = []
    for (const c of run.episode.commits) {
      const tip = parseCommitMessage(c.message).kept
      // A plain `rev-parse --verify` of a missing 40-hex object succeeds; `^{commit}` does not.
      const exists = tip !== undefined && Option.isSome(yield* git.readRefOption(`${tip}^{commit}`))
      const merged = yield* git.readRefOption(`${c.hash}^2`)
      episode.push({
        hash: c.hash,
        message: c.message,
        ...(Option.isSome(merged) ? { mergeParent: merged.value } : {}),
        tree: commitTree(repoFiles, c.hash),
        ...(exists ? { kept: { hash: tip, tree: commitTree(repoFiles, tip) } } : {}),
      })
    }
    let pendingMemo: ReadonlyMap<string, string | undefined> | undefined
    const setup: ReplaySetup = {
      def,
      run,
      vars,
      env,
      budget,
      skills,
      access,
      repoFiles,
      base,
      episode,
      pendingWorktree: () => (pendingMemo ??= repoFiles.worktreeSync()),
    }
    return { resolved, def, vars, env, setup }
  })

const UNTRACKED_LIMIT = 1000

// `git add -A` would commit every untracked file, so a huge tree is refused —
// only by the commands that land (next, land, judge answer, start). Read-only
// rest readers never refuse.
export const refuseHugeUntracked = Effect.gen(function* () {
  const paths = yield* (yield* GitService).untrackedPaths()
  if (paths.length <= UNTRACKED_LIMIT) return
  const dirs = new Map<string, number>()
  for (const p of paths) {
    const i = p.lastIndexOf("/")
    const d = i === -1 ? "." : p.slice(0, i)
    dirs.set(d, (dirs.get(d) ?? 0) + 1)
  }
  const top = [...dirs].sort((a, b) => b[1] - a[1]).slice(0, 3)
  return yield* Effect.fail(
    new Error(
      `gtd: ${paths.length} untracked files (limit ${UNTRACKED_LIMIT}); largest untracked directories: ${top.map(([d, n]) => `${d} (${n})`).join(", ")}. Add them to .gitignore or delete them.`,
    ),
  )
})

// Only an approval gate counts an index-only edit (one staged, then reverted
// in the worktree): its approval must cover exactly the judged diff. Every
// other rest keeps the worktree's view, so a net-zero turn stays an attempt.
const pendingChanges = (git: GitOperations, withIndex: boolean) =>
  Effect.gen(function* () {
    const worktree = yield* git.changedPaths()
    if (!withIndex) return worktree
    const seen = new Set(worktree.map((e) => e.path))
    return [...worktree, ...(yield* git.stagedPaths()).filter((e) => !seen.has(e.path))]
  })

/** Resolve the rest at `ref`, or at HEAD when `ref` is `undefined`. */
export const restAt = (
  ref: string | undefined,
  startOverrides: Readonly<Record<string, string>> = {},
): Effect.Effect<Rest, Error, RestRequirements> =>
  Effect.gen(function* () {
    const git = yield* GitService
    const config = yield* (yield* ConfigService).load
    const repoFiles = yield* RepoFiles
    const host = yield* Host
    const run = yield* computeProcessRun(git, config.workflow, ref)
    const { resolved, def, vars, env, setup } = yield* setupFor(
      config,
      run,
      repoFiles,
      host,
      startOverrides,
    )
    // No `pending` tree: `restAt` resolves the LANDED process only, never a
    // pending working-tree edit (that's `decideLanding`'s own `replayFor`
    // call, below, deciding what landing right now WOULD do). `gtd lsp` caches
    // `gtd next --json`'s `state`/`file` per HEAD and depends on this
    // staying true; passing a pending tree here would make it serve a stale
    // steering file on every cache hit.
    const outcome = yield* Effect.promise(() => replayFor(setup))
    const pinned = headHasPin(repoFiles, run)
    const pin = pinBeatAt(outcome, run, def, pinned)
    const resting = restingOn(outcome, pin)
    if (resting === undefined) {
      return yield* Effect.fail(replayError(outcome) ?? new Error("gtd: replay found no rest"))
    }
    const { reached, step } = resting
    const { stepDef, state, memory } = restFacts(pin, step, reached.trace, run)
    yield* (yield* Narrator).narrate(`rest resolved: ${state} (awaits ${stepDef.actor})`)
    const changes =
      ref === undefined
        ? (yield* pendingChanges(git, stepDef.approve === true)).map((e) => ({
            status: normalizeStatus(e.status),
            path: e.path,
          }))
        : []
    // Only the current rest notices, so a command must read it once — a
    // second read notices twice. An earlier ref (restore's tip) is not the
    // process the command acts on.
    if (ref === undefined && config.drift.length > 0)
      yield* (yield* Narrator).warn(
        `gtd: notice: the live config differs from the pinned one (${config.drift.join(", ")}); \`gtd repin\` to switch`,
      )
    const shipBlocked =
      ref === undefined ? yield* shipBlockedAt(setup, pin, step, changes) : undefined
    return {
      def,
      workflowName: resolved.name,
      state,
      stepDef,
      actor: stepDef.actor,
      pin,
      pinned,
      step,
      trace: reached.trace,
      run,
      vars,
      env,
      changes,
      memory: memory.key,
      memoryResumed: memory.resumed,
      hints: hintsOf(stepDef),
      cost: costTotals(run.costEntries),
      setup,
      ...(shipBlocked !== undefined ? { shipBlocked } : {}),
    }
  })

export const currentRest: Effect.Effect<Rest, Error, RestRequirements> = restAt(undefined)

/**
 * Where `gtd repin` anchors a pinned process the live workflow no longer
 * replays: the commit replay last stood on, and the step the live workflow
 * reaches from there on HEAD's tree — the unpin when the flow ends instead.
 * `undefined` when there is nothing to anchor: no divergence, or no pin.
 */
export const repinAnchor: Effect.Effect<
  { readonly at: string; readonly to: string } | undefined,
  Error,
  RestRequirements
> = Effect.gen(function* () {
  const git = yield* GitService
  const config = yield* (yield* ConfigService).load
  const repoFiles = yield* RepoFiles
  const run = yield* computeProcessRun(git, config.workflow)
  const { def, setup } = yield* setupFor(config, run, repoFiles, yield* Host)
  const diverged = yield* Effect.promise(() => replayFor(setup))
  if (diverged.kind !== "divergence" || !headHasPin(repoFiles, run)) return undefined
  // A trial anchor naming the reserved pin state diverges at whatever step the
  // flow reaches once it stands on HEAD's tree.
  const trial: EpisodeCommit = {
    hash: "",
    message: formatCommitMessage({
      actor: "check",
      from: PIN_STATES.add,
      to: PIN_STATES.add,
      pin: "add",
      anchor: diverged.at,
    }),
    tree: setup.episode.at(-1)?.tree ?? setup.base.tree,
  }
  const outcome = yield* Effect.promise(() =>
    replayFor({ ...setup, episode: [...setup.episode, trial] }),
  )
  if (outcome.kind !== "divergence") {
    return yield* Effect.fail(replayError(outcome) ?? new Error("gtd repin: replay found no step"))
  }
  const to = outcome.reached ?? PIN_STATES.remove
  if (run.workflow === undefined && to === def.initial) {
    return yield* Effect.fail(
      new Error(
        `gtd repin: the live workflow continues this process at "${to}", the default workflow's first step, where a finished process waits — run \`gtd abandon\` to start over`,
      ),
    )
  }
  return { at: diverged.at, to }
})

/** The step the process rests at and the trace that reached it — at an unpin, the flow's last step. */
const restingOn = (outcome: ReplayOutcome, pin: PinChange | undefined) => {
  if (outcome.kind === "rest") return { reached: outcome, step: outcome.rest }
  if (outcome.kind !== "ended" || pin !== "remove") return undefined
  const step = outcome.trace.at(-1)
  return step === undefined ? undefined : { reached: outcome, step }
}

/** A pin or unpin beat has its own script, no step's, and no agent memory. */
const restFacts = (
  pin: PinChange | undefined,
  step: ReachedStep,
  trace: readonly ReachedStep[],
  run: ProcessRun,
) =>
  pin === undefined
    ? { stepDef: stepDefOf(step), state: step.name, memory: memoryOf(trace, run) }
    : {
        stepDef: pinStepDef(pin),
        state: PIN_STATES[pin],
        memory: { key: undefined, resumed: false },
      }

const headHasPin = (repoFiles: RepoFilesOps, run: ProcessRun): boolean => {
  const head = run.episode.commits.at(-1)?.hash ?? run.episode.base
  return head !== undefined && repoFiles.treeSync(head).has(PIN_PATH)
}

const underwayAt = (run: ProcessRun, step: ReachedStep, def: WorkflowDefinition): boolean =>
  run.workflow !== undefined || step.name !== def.initial || step.id.occurrence !== 1

/**
 * A started process pins first — again, should a turn have deleted the pin;
 * a pinned flow that ended unpins before the closing commit.
 */
const pinBeatAt = (
  outcome: ReplayOutcome,
  run: ProcessRun,
  def: WorkflowDefinition,
  pinned: boolean,
): PinChange | undefined => {
  if (flowEnded(outcome, run, def)) return pinned || run.pinCommitted ? "remove" : undefined
  if (outcome.kind !== "rest" || pinned) return undefined
  return underwayAt(run, outcome.rest, def) ? "add" : undefined
}

// A default-workflow process back at the first step has ended, as a returned flow has.
const flowEnded = (outcome: ReplayOutcome, run: ProcessRun, def: WorkflowDefinition): boolean =>
  outcome.kind === "ended" ||
  (outcome.kind === "rest" &&
    run.workflow === undefined &&
    outcome.rest.name === def.initial &&
    underwayAt(run, outcome.rest, def))

const pinStepDef = (pin: PinChange): StepDef => ({
  actor: "check",
  kind: "script",
  content: pin === "add" ? pinScript(PIN_PATH) : unpinScript(PIN_PATH),
})

type EndedOutcome = Extract<ReplayOutcome, { kind: "ended" }>
type UnendedOutcome = Exclude<ReplayOutcome, { kind: "ended" }>

/**
 * Whether `gtd start <name>` can start a process here: the workflow must
 * reach a step from the tree the opening commit would capture. That step is
 * what the opening commit's subject names.
 */
export const startRefusal = (
  rest: Rest,
  resolved: ResolvedWorkflow,
  startVars: Record<string, string>,
): Effect.Effect<
  { readonly firstStep: string } | { readonly refusal: string },
  Error,
  ConfigRequirements
> =>
  Effect.gen(function* () {
    const host = yield* Host
    const { vars, env } = settingsFor(resolved, {}, host.env, startVars, yield* StartFlags)
    const skills = yield* resolveScopeSkills(resolved.def, vars)
    const access = yield* resolveScopeAccess(resolved.def, skills, vars)
    const repoFiles = rest.setup.repoFiles
    const outcome = yield* Effect.promise(() =>
      replay({
        flow: resolved.def.flow,
        episode: {
          base: { hash: "", tree: pendingTree(repoFiles, rest.setup.pendingWorktree(), undefined) },
          commits: [],
        },
        vars,
        env,
        start: "",
        budgetBytes: rest.setup.budget,
        skills,
        configuredSkills: resolved.def.configuredSkills,
        access,
        configuredAccess: resolved.def.configuredAccess,
      }),
    )
    if (outcome.kind === "rest") return { firstStep: outcome.rest.name }
    if (outcome.kind === "refused") return { refusal: outcome.message }
    const why = outcome.kind === "ended" ? "the flow reaches no step" : outcome.message
    return { refusal: `workflow "${resolved.name}" cannot start — ${why}` }
  })

/** The review window's diff base at the rest. */
export const reviewBaseFor = (rest: Rest): string =>
  rest.step.request.options.base ?? rest.run.diffBase

// ── Rendering ───────────────────────────────────────────────────────────────

export interface RenderedRest extends RestHints {
  readonly state: StateName
  readonly actor: string
  readonly kind: StepDef["kind"]
  readonly content: string
  readonly memory?: string
  readonly memoryResumed: boolean
  readonly original?: string
  readonly pin?: PinChange
  readonly failure?: string
  readonly blocked?: string
}

/** The person's last turn on `file`, as the note the next steering step reads. */
const personEdit = (rest: Rest, file: string): string | undefined => {
  const trace = rest.run.trace
  const index = trace.findLastIndex((entry) => entry.actor === "human")
  const turn = trace[index]
  if (turn === undefined) return undefined
  const parent = trace[index - 1]?.hash ?? rest.run.startParentHash
  const read = (hash: string): string => rest.setup.repoFiles.readCommittedSync(file, hash) ?? ""
  return personEditNote(file, read(parent), read(turn.hash))
}

/** A steering step's prompt opens with gtd's own rules and what the person last changed in the file. */
const steeringPrompt = (rest: Rest): { readonly content: string; readonly original?: string } => {
  const def = rest.stepDef
  const plain =
    def.original === undefined
      ? { content: def.content }
      : { content: def.content, original: def.original }
  if (def.kind !== "prompt" || !isWidgetStep(def)) return plain
  const lead = [steeringPreamble(def.file), personEdit(rest, def.file)]
    .filter((part) => part !== undefined)
    .join("\n\n")
  return def.original === undefined
    ? { content: `${lead}\n\n${def.content}` }
    : { content: def.content, original: `${lead}\n\n${def.original}` }
}

export const renderRest = (rest: Rest): Effect.Effect<RenderedRest, Error> =>
  Effect.succeed({
    state: rest.state,
    actor: rest.actor,
    kind: rest.stepDef.kind,
    ...steeringPrompt(rest),
    ...rest.hints,
    ...(failedRunStalled(rest)
      ? { failure: rest.setup.repoFiles.readSync(RUN_FAILED_PATH) ?? "" }
      : {}),
    ...(rest.shipBlocked !== undefined ? { blocked: rest.shipBlocked } : {}),
    ...(rest.memory !== undefined ? { memory: rest.memory } : {}),
    memoryResumed: rest.memoryResumed,
    ...(rest.pin !== undefined ? { pin: rest.pin } : {}),
  })

/**
 * Derived, restart-proof stall detection: the tree is clean, HEAD is an empty
 * attempt at this very agent rest, and another dispatch would repeat it.
 */
export const stalledAt = (rest: Rest): boolean =>
  failedRunStalled(rest) ||
  rest.shipBlocked !== undefined ||
  ((rest.changes.length === 0 || carriedOnly(rest) !== undefined) &&
    rest.stepDef.kind === "prompt" &&
    rest.stepDef.allowEmpty !== true &&
    rest.run.headTurn?.state === rest.state &&
    rest.run.headTurn.actor === rest.actor &&
    !rest.run.headTurn.step &&
    rest.run.headTurn.empty)

/** A `run(…, { onFail: "rest" })` step whose last turn recorded a failure, on a clean tree. */
const failedRunStalled = (rest: Rest): boolean =>
  rest.changes.length === 0 &&
  rest.stepDef.onFail === "rest" &&
  rest.run.headTurn?.state === rest.state &&
  !rest.run.headTurn.step &&
  // Read from the (clean) tree, not the commit's touched paths: a retry that
  // fails with identical output touches nothing yet must still stall.
  rest.setup.repoFiles.readSync(RUN_FAILED_PATH) !== undefined

/** No process is underway: the default workflow's first step, first visit — a dirty tree there is a turn not yet landed, not a process. */
export const noProcessUnderway = (rest: Rest): boolean =>
  rest.pin === undefined && !underwayAt(rest.run, rest.step, rest.def)

/** `idle` means exactly one thing: no process underway, clean tree. */
export const restIsIdle = (rest: Rest): boolean =>
  noProcessUnderway(rest) && rest.changes.length === 0

// ── Landing ─────────────────────────────────────────────────────────────────

// An approval covers exactly the judged diff, so any edit refuses it; the
// approver is read only at such a rest, and must be a name a trailer can carry.
const approvalRefusal = (rest: Rest, approver: Option.Option<AuthorIdent>): Landing | undefined => {
  if (rest.stepDef.approve !== true) return undefined
  const id = rest.step.id
  if (rest.changes.length > 0) {
    return {
      kind: "refusal",
      message: `gtd land: approval-gate: ${formatStepId(id)} approves exactly the judged diff — revert your edits and run \`gtd land\` on a clean tree to approve, or run \`gtd abandon\``,
    }
  }
  if (Option.isNone(approver)) {
    return {
      kind: "refusal",
      message: `gtd land: approval-gate: ${formatStepId(id)} records who approved it, but git has no author identity — set user.name and user.email`,
    }
  }
  if (!isRecordableApproval({ step: id, ...approver.value })) {
    return {
      kind: "refusal",
      message: `gtd land: approval-gate: ${formatStepId(id)} cannot record ${approver.value.name} <${approver.value.email}> as approver — it would not read back unchanged from its Gtd-Approved trailer (a control character, for example)`,
    }
  }
  return undefined
}

/**
 * The carried tip of a keep step whose tree still equals the carried pass: the
 * turn added nothing, so it is as empty as one on a clean tree.
 */
const carriedOnly = (rest: Rest): string | undefined => {
  const request = rest.step.request
  const carry =
    request.kind === "agent" && request.options.keep === true ? request.options.carry : undefined
  if (carry === undefined || carry.hash === "" || carry.changes.length === 0) return undefined
  if (rest.changes.length !== carry.changes.length) return undefined
  const files = rest.setup.repoFiles
  const same = carry.changes.every(
    (c) =>
      rest.changes.some((p) => p.path === c.path) &&
      files.readSync(c.path) === files.readCommittedSync(c.path, carry.hash),
  )
  return same ? carry.hash : undefined
}

/** The landing a clean tree decides before any replay, if it decides one. */
const cleanLanding = (rest: Rest): Landing | undefined => {
  const discard = carriedOnly(rest)
  if (rest.changes.length > 0 && discard === undefined) return undefined
  const def = rest.stepDef
  if (def.kind === "prompt" && def.allowEmpty !== true) {
    return {
      kind: "attempt",
      subject: formatSubject(rest.actor, rest.state),
      ...(discard === undefined ? {} : { discard }),
    }
  }
  if (rest.actor === "human" && def.acceptClean !== true) return { kind: "noop", settled: false }
  if (rest.actor === "signal") return { kind: "noop", settled: false }
  return undefined
}

const isWidgetStep = (def: StepDef): def is StepDef & { readonly file: string } =>
  def.file !== undefined

/** A steering file lands serialized. */
const landingRewrite = (def: StepDef): Rewrite | undefined =>
  isWidgetStep(def) ? { path: def.file, apply: serialize } : undefined

/** A turn whose only change to the steering file is what serializing it undoes changed nothing. */
const formattingOnly = (rest: Rest): boolean => {
  const def = rest.stepDef
  if (!isWidgetStep(def) || rest.changes.some((c) => c.path !== def.file)) return false
  const pending = rest.setup.repoFiles.readSync(def.file)
  const committed = rest.setup.repoFiles.readCommittedSync(def.file)
  return pending !== undefined && committed !== undefined && serialize(pending) === committed
}

/** A person's landing on a widget file: broken widgets, then unanswered required ones, refuse it. */
const humanWidgetRefusal = (rest: Rest): Landing | undefined => {
  const def = rest.stepDef
  if (rest.actor !== "human" || !isWidgetStep(def)) return undefined
  const pending = rest.setup.repoFiles.readSync(def.file)
  if (pending === undefined) return undefined
  const doc = parseWidgets(serialize(pending))
  const findings = doc.findings.length > 0 ? doc.findings : answerFindings(doc)
  if (findings.length === 0) return undefined
  return {
    kind: "refusal",
    message: `gtd land: ${def.file} is not ready to land:\n${findings.map((f) => formatFinding(def.file, f)).join("\n")}`,
  }
}

/** The fingerprint of the signal last landed at this rest's wait step, read from history. */
export const lastSignalFingerprint = (rest: Rest): string | undefined => {
  for (const { hash, message } of [...rest.run.episode.commits].reverse()) {
    const parsed = parseCommitMessage(message).parsed
    if (parsed?.actor !== "signal" || (parsed.from ?? parsed.to) !== rest.state) continue
    return parseSignal(rest.setup.repoFiles.readCommittedSync(SIGNAL_PATH, hash))?.fingerprint
  }
  return undefined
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
  if (outcome.kind === "refused")
    return Effect.succeed({ kind: "refusal", message: outcome.message })
  if (outcome.kind === "divergence" || outcome.kind === "failed") {
    return Effect.fail(new Error(outcome.message))
  }
  if (outcome.kind !== "rest") return Effect.succeed(rest.def.initial)
  const reserved = initialStepRefusal(rest.run.workflow, outcome.rest.name, rest.def.initial)
  return Effect.succeed(reserved === undefined ? outcome.rest.name : reserved)
}

/**
 * A step commit entering the default's first step is what ends an episode, so
 * a named workflow landing there would read back as finished. Its opening
 * commit may name that step: a bare opening is never read as a boundary.
 */
const initialStepRefusal = (
  workflow: string | undefined,
  step: StateName,
  initial: StateName,
): Landing | undefined =>
  workflow !== undefined && step === initial
    ? {
        kind: "refusal",
        message: `gtd: workflow "${workflow}" reaches step "${step}", the default workflow's first step — that is where a finished process waits, so a started process must never land there; rename the step`,
      }
    : undefined

const closingTrailers = (branch: Option.Option<string>) => ({
  version: GTD_VERSION,
  ...(Option.isSome(branch) ? { branch: branch.value } : {}),
})

const isSettledNoop = (rest: Rest, to: StateName): boolean =>
  rest.changes.length === 0 && rest.stepDef.kind === "script" && to === rest.state

// A clean tree has nothing to set aside (an allowEmpty keep step lands as an ordinary empty commit).
const keptTurn = (rest: Rest) =>
  rest.stepDef.keep === true && rest.changes.length > 0
    ? { keepTurn: keptRef(rest.run.startHash, rest.state) }
    : {}

const approvedTrailer = (rest: Rest, approver: Option.Option<AuthorIdent>) =>
  Option.isSome(approver) ? { approved: { step: rest.step.id, ...approver.value } } : {}

const landingTo = (
  rest: Rest,
  to: StateName,
  branch: Option.Option<string>,
  approver: Option.Option<AuthorIdent>,
  marks: readonly Mark[],
  carry?: string,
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
      ...(marks.length > 0 && { marks }),
      ...approvedTrailer(rest, approver),
      ...startTrailers(rest, starts),
      ...(finishes ? closingTrailers(branch) : {}),
    },
    ...(finishes ? { keepHistory: processHistoryRef(rest.run.startHash) } : {}),
    ...keptTurn(rest),
    ...(carry === undefined ? {} : { carryPass: carry }),
  }
}

const endingOf = (rest: Rest, to: StateName, underway: boolean) => {
  const ends = underway && to === rest.def.initial
  return { finishes: ends && !rest.pinned, landsAt: ends && rest.pinned ? PIN_STATES.remove : to }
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
    spec: { actor: rest.actor, from: rest.state, to, pin: "remove", ...closingTrailers(branch) },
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

const outcomeMarks = (outcome: ReplayOutcome): readonly Mark[] =>
  outcome.kind === "rest" || outcome.kind === "ended" ? outcome.marks : []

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
): Effect.Effect<Landing, Error> =>
  // fallow-ignore-next-line complexity
  Effect.gen(function* () {
    if (rest.pin !== undefined) return pinLanding(rest, rest.pin, branch)
    const unapproved = approvalRefusal(rest, approver)
    if (unapproved !== undefined) return unapproved
    const early = cleanLanding(rest)
    if (early !== undefined) return early
    const unchanged = formattingOnly(rest) ? cleanLanding({ ...rest, changes: [] }) : undefined
    if (unchanged !== undefined) return unchanged
    const unready = humanWidgetRefusal(rest)
    if (unready !== undefined) return unready
    const unsignalled = signalRefusal(rest)
    if (unsignalled !== undefined) return unsignalled
    if (rest.stepDef.kind === "prompt" && rest.stepDef.access?.write != null) {
      const message = accessRefusal(rest.changes, rest.stepDef.access.write)
      if (message !== undefined) return { kind: "refusal", message }
    }
    const landing = pendingTree(
      rest.setup.repoFiles,
      rest.setup.pendingWorktree(),
      landingRewrite(rest.stepDef),
    )
    // A recorded failure lands as an attempt: the process stays at the step.
    if (rest.stepDef.onFail === "rest" && landing.read(RUN_FAILED_PATH) !== undefined) {
      return { kind: "attempt", subject: formatSubject(rest.actor, rest.state) }
    }
    const outcome = yield* Effect.promise(() =>
      replayFor(rest.setup, {
        tree: landing,
        ...(verdicts !== undefined ? { verdicts } : {}),
        ...(shipped !== undefined ? { shipped } : {}),
      }),
    )
    const to = yield* landingTarget(outcome, rest)
    if (typeof to !== "string") return to
    const next = outcome.kind === "rest" ? outcome.rest.request : undefined
    const carry =
      next?.kind === "agent" && next.options.keep === true ? next.options.carry?.hash : undefined
    // The carried tip is this very landing's kept pass: it has no commit to carry yet.
    if (carry === "" && outcome.kind === "rest") {
      return {
        kind: "refusal",
        message: `gtd land: ${outcome.rest.name} carries the kept pass of ${rest.step.name}, which this landing sets aside — a carry needs an earlier landing; run \`gtd abandon\` or change the workflow`,
      }
    }
    return landingTo(rest, to, branch, approver, outcomeMarks(outcome), carry)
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

const snapshotOf = (rest: Rest, landing: Landing): RepoSnapshot => ({
  stepDef: rest.stepDef,
  state: rest.state,
  actor: rest.actor,
  changes: rest.changes,
  file: rest.hints.file,
  landing,
})

const refusedSnapshot = (rest: Rest, message: string): RepoSnapshot =>
  snapshotOf(rest, { kind: "refusal", message })

// The squash's hash exists only once the landing script ran; the flow deciding
// the landing's target sees this instead, and every later replay the real one.
const SHIPPED_STAND_IN = "0".repeat(40)

const SHIP_EXCLUDED = ".gtd/"

type ShipDecision =
  | { readonly kind: "ship"; readonly branch: string; readonly parent: string }
  | { readonly kind: "recorded"; readonly hash: string }
  | { readonly kind: "skip"; readonly note: string }
  | { readonly kind: "blocked"; readonly message: string }

/** `tree` with file modes read from `ref` (the working tree when `undefined`), for the ship decision only: reading them costs a git call. */
const withModes = (repoFiles: RepoFilesOps, tree: TreeView, ref: string | undefined): TreeView => {
  let modes: ReadonlyMap<string, string> | undefined
  return { ...tree, mode: (path) => (modes ??= repoFiles.modeSync(ref)).get(path) }
}

const shippedPaths = (before: TreeView, after: TreeView): readonly string[] => {
  const diff = diffTrees(before, after)
  return [...diff.added, ...diff.modified, ...diff.deleted].filter(
    (path) => !path.startsWith(SHIP_EXCLUDED),
  )
}

const noTarget = (why: string): ShipDecision => ({
  kind: "skip",
  note: `gtd: no branch to ship to: ${why}`,
})

/** `<b>` and its tip, for a process on `gtd/<b>`; why there is none otherwise. */
const shipTarget = (git: GitOperations) =>
  Effect.gen(function* () {
    const current = yield* git.currentBranch()
    if (Option.isNone(current)) return noTarget("HEAD is detached")
    const branch = userBranchOf(current.value)
    if (branch === undefined) return noTarget(`${current.value} is no gtd/ branch`)
    if (userBranchOf(branch) !== undefined) {
      return noTarget(`${current.value} records no user branch`)
    }
    const parent = yield* git.readRefOption(`refs/heads/${branch}`)
    if (Option.isNone(parent)) return noTarget(`${branch} does not exist`)
    return { kind: "ship", branch, parent: parent.value } as const
  })

/**
 * The paths `<b>` changed outside this process that shipping `tree` would
 * revert. A path the working tree changed since HEAD counts as brought in:
 * whether it carries `<b>`'s change is the person's call, not a merge gtd redoes.
 */
const revertedPaths = (
  git: GitOperations,
  repoFiles: RepoFilesOps,
  parent: string,
  tree: TreeView,
  changed: ReadonlySet<string>,
  treeRef: string | undefined,
) =>
  Effect.gen(function* () {
    const head = yield* git.resolveRef("HEAD")
    if (yield* shipLinked(git, parent, head)) return []
    const fork = yield* git.mergeBase(parent, head)
    const foreign = Option.isNone(fork)
      ? [...changed]
      : shippedPaths(
          withModes(repoFiles, commitTree(repoFiles, fork.value), fork.value),
          withModes(repoFiles, commitTree(repoFiles, parent), parent),
        )
    const committed = withModes(repoFiles, commitTree(repoFiles, head), head)
    const moded = withModes(repoFiles, tree, treeRef)
    return foreign.filter(
      (path) =>
        changed.has(path) &&
        moded.read(path) === committed.read(path) &&
        moded.mode!(path) === committed.mode!(path),
    )
  })

/** Whether `ship` is one this HEAD made whose landing did not commit: git still holds it as the merge in progress. */
const pendingShip = (git: GitOperations, ship: string) =>
  Effect.gen(function* () {
    const merging = yield* git.readRefOption("MERGE_HEAD")
    return Option.isSome(merging) && merging.value === ship
  })

/**
 * Whether landing a ship step with `tree` would ship, and onto what. The squash
 * replaces the user's branch's tree with `tree`, so it is blocked while that
 * branch carries a change `tree` would revert: one made since the last ship
 * (whose process tip HEAD descends from), or since it forked from HEAD.
 */
const decideShip = (
  repoFiles: RepoFilesOps,
  tree: TreeView,
  /** The commit `tree` is of; `undefined` for the working tree. */
  treeRef: string | undefined,
): Effect.Effect<ShipDecision, Error, GitService> =>
  Effect.gen(function* () {
    const git = yield* GitService
    const target = yield* shipTarget(git)
    if (target.kind !== "ship") return target
    const { branch, parent } = target
    const changed = new Set(
      shippedPaths(
        withModes(repoFiles, commitTree(repoFiles, parent), parent),
        withModes(repoFiles, tree, treeRef),
      ),
    )
    // A landing whose hook rejected after the ship moved `<b>`: its tip is a ship of this very HEAD.
    // An edit since (say, to satisfy that hook) ships again rather than reusing the stale ship.
    if (changed.size === 0 && (yield* pendingShip(git, parent))) {
      return { kind: "recorded", hash: parent }
    }
    const reverted = yield* revertedPaths(git, repoFiles, parent, tree, changed, treeRef)
    if (reverted.length > 0) {
      return {
        kind: "blocked",
        message: `gtd: ${branch} changed outside this process, and shipping would revert ${reverted.join(", ")} — bring those changes into the working tree (\`git merge --squash --no-commit ${branch}\`, or by hand) and land`,
      }
    }
    return changed.size === 0
      ? { kind: "skip", note: `gtd: nothing to ship: ${branch} already has this tree` }
      : target
  })

const shipBlockedAt = (
  setup: ReplaySetup,
  pin: PinChange | undefined,
  step: ReachedStep,
  changes: readonly PendingChange[],
) =>
  Effect.gen(function* () {
    if (pin !== undefined || step.request.kind !== "commit" || changes.length > 0) return undefined
    const head = yield* (yield* GitService).resolveRef("HEAD")
    const decision = yield* decideShip(setup.repoFiles, commitTree(setup.repoFiles, head), head)
    return decision.kind === "blocked" ? decision.message : undefined
  })

const shipSnapshot = (
  rest: Rest,
  message: string,
  verdicts: readonly JudgeVerdict[] | undefined,
  branch: Option.Option<string>,
  approver: Option.Option<AuthorIdent>,
) =>
  Effect.gen(function* () {
    const tree = pendingTree(rest.setup.repoFiles, rest.setup.pendingWorktree(), undefined)
    const decision = yield* decideShip(rest.setup.repoFiles, tree, undefined)
    if (decision.kind === "blocked") return refusedSnapshot(rest, decision.message)
    const shipping = decision.kind === "ship"
    const decided = yield* decideLanding(
      rest,
      verdicts,
      branch,
      approver,
      decision.kind === "recorded" ? decision.hash : shipping ? SHIPPED_STAND_IN : undefined,
    )
    if (decided.kind !== "commit") return snapshotOf(rest, decided)
    if (decision.kind === "recorded") {
      const recorded = {
        ...decided,
        recordedHistory: processHistoryRef(rest.run.startHash),
      }
      return snapshotOf(rest, yield* withBranchAndPush(recorded))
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
    return snapshotOf(rest, yield* withBranchAndPush(landing))
  })

/** Every fact the pure landing planner needs, read once: the rest, its steering file, and the landing decision. */
export const snapshotFromRest = (
  rest: Rest,
  verdicts?: readonly JudgeVerdict[],
): Effect.Effect<RepoSnapshot, Error, RepoFiles | GitService | RestRequirements> =>
  Effect.gen(function* () {
    const git = yield* GitService
    const branch = yield* userBranch(git)
    const approver = rest.stepDef.approve === true ? yield* git.authorIdent() : Option.none()
    const request = rest.step.request
    if (rest.pin === undefined && request.kind === "commit") {
      return yield* shipSnapshot(rest, request.message, verdicts, branch, approver)
    }
    const decided = yield* decideLanding(rest, verdicts, branch, approver)
    return snapshotOf(rest, yield* withBranchAndPush(decided))
  })

// ── Summary ─────────────────────────────────────────────────────────────────

interface SummaryResult {
  readonly prompt: string | undefined
}

const humanCommitsOf = (
  trace: ProcessRun["trace"],
  entryCommit: string,
): { hash: string; state: StateName }[] =>
  trace
    .filter((entry) => entry.actor === "human" && entry.hash !== entryCommit)
    .map((entry) => ({ hash: entry.hash, state: entry.state }))

const secondsOf = (run: ProcessRun, pick: (actor: string) => boolean): number =>
  run.durationEntries.filter((d) => pick(d.actor)).reduce((sum, d) => sum + d.seconds, 0)

const summaryInput = (
  run: ProcessRun,
  settings: Pick<SummaryContext, "vars" | "env">,
): SummaryContext => {
  const entryCommit = run.trace[0]!.hash
  const { total, byModel } = costTotals(run.costEntries)
  return {
    entryCommit,
    processBase: run.startParentHash,
    processTip: run.trace[run.trace.length - 1]!.hash,
    humanCommits: humanCommitsOf(run.trace, entryCommit),
    processCost: total,
    processCostByModel: byModel,
    processCheckSeconds: secondsOf(run, (actor) => actor === "check"),
    processPromptSeconds: secondsOf(run, (actor) => actor !== "check"),
    marks: run.marks,
    ...settings,
  }
}

export const summaryFor = (
  run: ProcessRun,
): Effect.Effect<SummaryResult, Error, RestRequirements> =>
  Effect.gen(function* () {
    const config = yield* (yield* ConfigService).load
    const host = yield* Host
    const resolved = yield* workflowOf(config, run)
    const summary = resolved.def.summary
    if (summary === undefined || run.trace.length === 0) return { prompt: undefined }
    return {
      prompt: summary(summaryInput(run, settingsFor(resolved, run.pinnedVars, host.env, {}, {}))),
    }
  })

export interface HistoryStep {
  readonly hash: string
  readonly subject: string
  readonly actor: string
  readonly from: StateName | undefined
  readonly to: StateName
  readonly verdicts: readonly JudgeVerdict[]
  readonly approval?: ApprovalEntry
  /** The commit this commit step put on the user's branch; no `subject` when that commit is gone. */
  readonly committed?: { readonly hash: string; readonly subject?: string }
}

export interface HistoryTrail {
  readonly tip: string
  readonly steps: readonly HistoryStep[]
  readonly ended: "return" | "restart"
  readonly version: {
    readonly recorded: string | undefined
    readonly running: string
  }
  /** Set when recorded !== running (a missing recorded version counts as different). */
  readonly versionWarning?: string
}

/**
 * Repository-relative paths of today's config files; one outside the
 * repository cannot be read at a ref, so it is left out. A file only the old
 * config read needs no check: whichever file imported it differs too.
 */
const inRepoConfigPaths = (
  path: Path.Path,
  root: string,
  files: readonly string[],
): readonly string[] => {
  const found = new Set<string>()
  for (const file of files) {
    found.add(path.relative(root, path.resolve(root, file)).split(path.sep).join("/"))
  }
  return [...found].filter((p) => p !== "" && !p.startsWith("..") && !path.isAbsolute(p)).sort()
}

const configRefusal = (
  command: string,
  tip: string,
  paths: readonly string[],
  reason = "A history ref replays under today's config, so it is unreadable after the config changes",
): Error =>
  new Error(
    `${command}: refused — config differs at ${tip.slice(0, 7)}: ${paths.join(", ")}. ${reason}`,
  )

const differingConfigPaths = (
  git: GitService["Service"],
  repoFiles: RepoFiles["Service"],
  root: string,
  config: { readonly fingerprint: ConfigFingerprint },
  hash: string,
) =>
  Effect.gen(function* () {
    const differing: string[] = []
    const configPaths = inRepoConfigPaths(yield* Path.Path, root, Object.keys(config.fingerprint))
    for (const path of configPaths) {
      const atTip = yield* Effect.orElseSucceed(git.readFileAtRef(hash, path), () => undefined)
      if (atTip !== repoFiles.readSync(path)) differing.push(path)
    }
    return differing
  })

const notClosedError = (hash: string, outcome: UnendedOutcome): Error =>
  outcome.kind === "rest"
    ? new Error(`gtd history: ${hash.slice(0, 7)} does not close a process under today's config`)
    : (replayError(outcome) ?? new Error("gtd history: replay failed"))

/** The ship a step's landing links: its second parent, or the trailer of a landing an older gtd wrote. */
const shippedOf = (
  git: GitOperations,
  hash: string,
  message: ReturnType<typeof parseCommitMessage>,
) =>
  Effect.gen(function* () {
    const merged = yield* git.readRefOption(`${hash}^2`)
    const ship = Option.isSome(merged) ? merged.value : message.shipped
    if (ship === undefined) return undefined
    const subject = yield* Effect.option(git.lastCommitSubject(ship))
    return Option.isSome(subject) ? { hash: ship, subject: subject.value } : { hash: ship }
  })

const historySteps = (git: GitOperations, run: ProcessRun) =>
  Effect.gen(function* () {
    const messages = new Map(run.episode.commits.map((c) => [c.hash, c.message]))
    const steps: HistoryStep[] = []
    for (const entry of run.trace) {
      const message = parseCommitMessage(messages.get(entry.hash) ?? "")
      steps.push({
        hash: entry.hash,
        subject: (messages.get(entry.hash) ?? "").split("\n")[0] ?? "",
        actor: entry.actor,
        from: message.parsed?.from,
        to: entry.state,
        verdicts: message.judge,
        ...optional("approval", approvalEntryOf(entry.hash, message)[0]),
        ...optional("committed", yield* shippedOf(git, entry.hash, message)),
      })
    }
    return steps as readonly HistoryStep[]
  })

const versionWarningFor = (recorded: string | undefined): string | undefined =>
  recorded === GTD_VERSION
    ? undefined
    : `gtd: warning: this history was recorded by ${recorded === undefined ? "an unknown gtd version" : `gtd ${recorded}`} and is replayed by gtd ${GTD_VERSION} — the engine the workflow runs on may have changed since`

/**
 * Replays the closed run at `tip` under today's config. The workflow is not
 * fingerprinted for a version change: the engine under it moves with every
 * upgrade, and the version warning is the only signal.
 */
export const historyTrail = (tip: string): Effect.Effect<HistoryTrail, Error, RestRequirements> =>
  Effect.gen(function* () {
    const git = yield* GitService
    const config = yield* (yield* ConfigService).load
    const hash = yield* git.resolveRef(tip)
    const subject = yield* git.lastCommitSubject(hash)
    const run = yield* runAtTip(git, config.workflow, { hash, subject })
    const { outcome, recorded, versionWarning } = yield* replayFinishedProcess(config, run, hash, {
      command: "gtd history",
      notEnded: (o) => notClosedError(hash, o),
    })
    return {
      tip: hash,
      steps: yield* historySteps(git, run),
      ended: outcome.via,
      version: { recorded, running: GTD_VERSION },
      ...(versionWarning !== undefined ? { versionWarning } : {}),
    }
  })

interface FinishedReplay {
  readonly outcome: EndedOutcome
  readonly recorded: string | undefined
  readonly versionWarning?: string
}

/** Refuses on config drift before replaying, so a stale config never runs the flow. */
const replayFinishedProcess = (
  config: ConfigOperations,
  run: ProcessRun,
  hash: string,
  how: {
    readonly command: string
    readonly configReason?: string
    readonly notEnded: (outcome: UnendedOutcome) => Error
  },
): Effect.Effect<FinishedReplay, Error, RestRequirements> =>
  Effect.gen(function* () {
    const git = yield* GitService
    const repoFiles = yield* RepoFiles
    const host = yield* Host
    const recorded = parseCommitMessage(
      run.episode.commits.find((c) => c.hash === hash)?.message ?? "",
    ).version
    const versionWarning = versionWarningFor(recorded)
    // A refusal is often caused by the version change, so it carries the warning.
    const withWarning = (err: Error): Error =>
      versionWarning === undefined ? err : new Error(`${err.message}\n${versionWarning}`)
    const differing = yield* differingConfigPaths(git, repoFiles, host.root, config, hash)
    if (differing.length > 0)
      return yield* Effect.fail(
        withWarning(configRefusal(how.command, hash, differing, how.configReason)),
      )
    const { setup } = yield* setupFor(config, run, repoFiles, host)
    const outcome = yield* Effect.promise(() => replayFor(setup))
    if (outcome.kind !== "ended") return yield* Effect.fail(withWarning(how.notEnded(outcome)))
    return { outcome, recorded, ...(versionWarning !== undefined ? { versionWarning } : {}) }
  })
