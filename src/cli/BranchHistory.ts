import { Effect, Option } from "effect"
import { GitService, PROCESS_HISTORY_PREFIX, type GitOperations } from "../platform/index.js"
import { parseCommitMessage, processStartAfter, type CostEntry } from "../replay/index.js"
import { parseFootnotes, parseWidgets } from "../steering/index.js"
import { writeJson, type ArtifactOut, type CommandRequirements, type JsonMode } from "./Output.js"

export interface BranchStep {
  readonly hash: string
  readonly actor: string
  readonly from: string | undefined
  readonly to: string
  readonly time: string
  /** Seconds since the previous step of the process; absent for the first. */
  readonly gap: number | undefined
  readonly costs: readonly CostEntry[]
  readonly verdicts: readonly {
    readonly id: string
    readonly answer: string | number | boolean
    readonly p: number
    /** The step it judged had run before: the verdict sent the process back. */
    readonly sentBack: boolean
  }[]
  readonly approvedBy: string | undefined
  readonly committed: { readonly hash: string; readonly subject: string | undefined } | undefined
  readonly exit: number | undefined
  readonly ticked: readonly string[]
  readonly written: readonly string[]
  readonly notes: readonly string[]
  /** The to-do the entry commit added; first step only. */
  readonly todo: string | undefined
}

export interface BranchProcess {
  readonly entry: string
  readonly finished: boolean
  readonly steps: readonly BranchStep[]
  readonly total: number
  readonly byModel: Readonly<Record<string, number>>
}

export interface BranchHistory {
  /** Newest process first; steps inside oldest first. */
  readonly processes: readonly BranchProcess[]
  readonly total: number
  readonly byModel: Readonly<Record<string, number>>
}

type Commit = Effect.Success<ReturnType<GitOperations["commitHistory"]>>[number]

const ENTRY_HASH = /^[0-9a-f]{40}([0-9a-f]{24})?$/
const TODO_LIMIT = 4000
const PAGE = 50

const fileAt = (git: GitOperations, ref: string, path: string) =>
  Effect.orElseSucceed(git.readFileAtRef(ref, path), () => "")

// fallow-ignore-next-line complexity
const inputsOf = (before: string, after: string) => {
  const was = parseWidgets(before).widgets
  const ticked: string[] = []
  const written: string[] = []
  for (const w of parseWidgets(after).widgets) {
    const old = was.find((o) => o.kind === w.kind && o.title === w.title)
    if (w.kind === "boolean") {
      if (w.checked && !(old?.kind === "boolean" && old.checked)) ticked.push(w.label)
    } else if (w.kind === "single-select" || w.kind === "multi-select") {
      const prev = old?.kind === w.kind ? old : undefined
      for (const o of w.options) {
        if (o.checked && !prev?.options.some((p) => p.label === o.label && p.checked))
          ticked.push(o.label)
      }
      if (w.custom !== undefined && w.custom.text !== "" && w.custom.text !== prev?.custom?.text)
        written.push(w.custom.text)
    }
  }
  const notes = parseFootnotes(after).definitions.filter(
    (d) => !parseFootnotes(before).definitions.some((p) => p.name === d.name && p.body === d.body),
  )
  return { ticked, written, notes: notes.map((d) => d.body) }
}

const humanInputs = (git: GitOperations, commit: Commit) =>
  Effect.gen(function* () {
    const ticked: string[] = []
    const written: string[] = []
    const notes: string[] = []
    for (const file of commit.touched.filter((f) => /\.md$/i.test(f) && f.startsWith(".gtd/"))) {
      const read = inputsOf(
        yield* fileAt(git, `${commit.hash}^`, file),
        yield* fileAt(git, commit.hash, file),
      )
      ticked.push(...read.ticked)
      written.push(...read.written)
      notes.push(...read.notes)
    }
    return { ticked, written, notes }
  })

const todoOf = (git: GitOperations, commit: Commit) =>
  Effect.gen(function* () {
    const files = commit.touched.filter((f) => /\.(md|txt)$/i.test(f))
    const texts = yield* Effect.forEach(files, (f) => fileAt(git, commit.hash, f))
    const text = texts.join("\n").trim()
    return text === "" ? undefined : text.slice(0, TODO_LIMIT)
  })

/** A landing's ship: its second parent, or the trailer an older gtd wrote. */
const shippedOf = (git: GitOperations, hash: string, trailer: string | undefined) =>
  Effect.gen(function* () {
    const ship = Option.getOrUndefined(yield* git.readRefOption(`${hash}^2`)) ?? trailer
    if (ship === undefined) return undefined
    const subject = yield* Effect.option(git.lastCommitSubject(ship))
    return { hash: ship, subject: Option.getOrUndefined(subject) || undefined }
  })

const addTo = (into: Record<string, number>, costs: readonly CostEntry[]): number => {
  let sum = 0
  for (const c of costs) {
    into[c.model ?? "unknown"] = (into[c.model ?? "unknown"] ?? 0) + c.cost
    sum += c.cost
  }
  return sum
}

const processOf = (git: GitOperations, commits: readonly Commit[]) =>
  // fallow-ignore-next-line complexity
  Effect.gen(function* () {
    const visited = new Set<string>()
    const steps: BranchStep[] = []
    const byModel: Record<string, number> = {}
    let total = 0
    let previous: number | undefined
    let finished = false
    for (const [index, commit] of commits.entries()) {
      const m = parseCommitMessage(commit.message)
      // The closing unpin carries `Gtd-Branch` too.
      if (m.branch !== undefined) finished = true
      if (m.parsed === undefined || m.pin !== undefined) continue
      const { actor, to, from } = m.parsed
      const time = Date.parse(commit.date)
      const sentBack = visited.has(to)
      const inputs =
        actor === "human" ? yield* humanInputs(git, commit) : { ticked: [], written: [], notes: [] }
      total += addTo(byModel, m.cost)
      steps.push({
        hash: commit.hash,
        actor,
        from,
        to,
        time: commit.date,
        gap: previous === undefined ? undefined : Math.max(0, Math.round((time - previous) / 1000)),
        costs: m.cost,
        verdicts: m.judge.map(({ id, answer, p }) => ({ id, answer, p, sentBack })),
        approvedBy: m.approved?.name,
        committed: yield* shippedOf(git, commit.hash, m.shipped),
        exit: m.exit,
        ...inputs,
        todo: index === 0 ? yield* todoOf(git, commit) : undefined,
      })
      if (from !== undefined) visited.add(from)
      visited.add(to)
      previous = time
    }
    const first = commits[0]
    return first === undefined || steps.length === 0
      ? undefined
      : { entry: first.hash, finished, steps, total, byModel }
  })

/** Where the last process in `commits` starts, if they hold its start. */
const startIn = (commits: readonly Commit[]): number | undefined => {
  for (let i = commits.length - 1; i >= 0; i--) {
    const m = parseCommitMessage(commits[i]!.message)
    if (m.parsed?.from === undefined && m.parsed?.actor === "human") return i
    if (m.parsed === undefined || m.branch !== undefined) return processStartAfter(commits, i)
  }
  return undefined
}

/**
 * The live process at HEAD: it starts at a bare `gtd(human)` opening, or right
 * after a commit that is not a step commit or that finished an earlier
 * process (`Gtd-Branch`) and that process's hand-back. Pages grow until one holds that start.
 */
const liveCommits = (git: GitOperations) =>
  Effect.gen(function* () {
    let head: string | undefined
    for (let size = PAGE; ; size *= 4) {
      const page = yield* git.subjectHistory(size, 0, head)
      head ??= page.at(-1)?.hash
      if (head === undefined) return []
      const whole = page.length < size
      const commits = yield* git.commitHistory(whole ? undefined : page[0]!.hash, head)
      const start = startIn(commits)
      if (start !== undefined) return commits.slice(start)
      if (whole) return commits
    }
  })

/** The commits of a kept process from its entry to `tip`; none when the entry is not in its history. */
const keptCommits = (git: GitOperations, tip: string, entry: string) =>
  Effect.gen(function* () {
    if (Option.isNone(yield* git.readRefOption(`${entry}^{commit}`))) return []
    const parent = yield* git.readRefOption(`${entry}^`)
    const commits = yield* git.commitHistory(Option.isSome(parent) ? parent.value : undefined, tip)
    return commits[0]?.hash === entry ? commits : []
  })

/** The kept processes that belong on `branch`. */
const keptProcesses = (git: GitOperations, branch: string) =>
  Effect.gen(function* () {
    const user = branch.replace(/^gtd\//, "")
    const refs = (yield* git.listRefs(PROCESS_HISTORY_PREFIX)).filter(({ ref }) =>
      ENTRY_HASH.test(ref.slice(PROCESS_HISTORY_PREFIX.length)),
    )
    const kept: BranchProcess[] = []
    for (const { ref, hash: tip } of refs) {
      const message = yield* Effect.orElseSucceed(git.lastCommitMessage(tip), () => "")
      // A finished tip names the user's branch; a stopped one has no landing, so
      // it belongs here when it is an ancestor of HEAD.
      if (parseCommitMessage(message).branch !== user && !(yield* git.isAncestor(tip, "HEAD")))
        continue
      const process = yield* processOf(
        git,
        yield* keptCommits(git, tip, ref.slice(PROCESS_HISTORY_PREFIX.length)),
      )
      if (process !== undefined) kept.push(process)
    }
    return kept
  })

/** Every process on the current branch: the live one at HEAD and the kept ones that belong here. */
export const branchHistory: Effect.Effect<BranchHistory, Error, GitService> = Effect.gen(
  function* () {
    const git = yield* GitService
    const live = yield* processOf(git, yield* liveCommits(git))
    const branch = Option.getOrUndefined(yield* git.currentBranch())
    const kept = branch === undefined ? [] : yield* keptProcesses(git, branch)
    const processes: BranchProcess[] = live === undefined ? [] : [live]
    for (const p of kept) if (!processes.some((q) => q.entry === p.entry)) processes.push(p)
    processes.sort((a, b) => Date.parse(b.steps[0]!.time) - Date.parse(a.steps[0]!.time))
    const byModel: Record<string, number> = {}
    const total = processes.reduce((sum, p) => sum + addTo(byModel, costsOf(p)), 0)
    return { processes, total, byModel }
  },
)

const costsOf = (p: BranchProcess): CostEntry[] =>
  Object.entries(p.byModel).map(([model, cost]) => ({ cost, model }))

const seven = (hash: string): string => hash.slice(0, 7)

export const runHistoryBranchCommand = (
  json: JsonMode,
  out: ArtifactOut,
): Effect.Effect<void, Error, CommandRequirements> =>
  Effect.gen(function* () {
    const history = yield* branchHistory
    if (yield* writeJson(json, out, history)) return
    if (history.processes.length === 0) {
      out.write("no process on this branch\n")
      return
    }
    out.write(
      history.processes
        .map(
          (p) =>
            `${seven(p.entry)} ${p.finished ? "finished" : "underway"} ${p.steps.length} steps ${p.steps[0]!.time}${p.total > 0 ? ` $${p.total}` : ""}\n`,
        )
        .join(""),
    )
  })
