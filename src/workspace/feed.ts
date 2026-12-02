import { durationMs, type Duration } from "./config.js"

/** What a feed's poll returns for one piece of work. */
export interface FeedItem {
  /** Unique for the feed. */
  readonly key: string
  readonly title: string
  readonly url?: string
  /** The workflow `gtd start` begins. */
  readonly workflow: string
  /** Flat strings, passed as `--param name=value` to `gtd start <workflow>`. */
  readonly params: Readonly<Record<string, string>>
  /** The branch the work happens on; an existing clean, idle worktree on it is adopted. */
  readonly branch?: string
  readonly tags?: readonly string[]
}

/**
 * What a feed's poll returns for news about a branch: delivered to the process
 * resting at a wait step that accepts the kind. Return it on every poll while
 * it holds; gtd drops one whose fingerprint the process landed already, at any wait.
 */
export interface FeedSignal {
  /** The signal kind, as a wait step's `kinds` names it. */
  readonly kind: string
  /** The branch whose process the news is for. */
  readonly branch: string
  /** Changes when the news does, such as a review's id. */
  readonly fingerprint: string
  /** Any JSON; the workflow reads it, gtd never does. */
  readonly data?: unknown
}

export interface ExecResult {
  readonly status: number
  readonly stdout: string
  readonly stderr: string
}

/** A process resting at a wait step of the feed's project; a signal feed asks its source about these. */
export interface WaitingProcess {
  /** The branch, as `FeedSignal.branch` names it. */
  readonly branch: string
  readonly worktree: string
  /** The signal kinds the wait accepts. */
  readonly kinds: readonly string[]
  /** The wait's `timeout`, when it has one. */
  readonly timeout?: string
}

export interface FeedContext {
  /** The project's processes now resting at a wait step. */
  readonly waiting: readonly WaitingProcess[]
  /** Runs argv without a shell, in the project's main checkout unless `cwd` says otherwise. A non-zero exit does not throw. */
  readonly exec: (
    argv: readonly string[],
    options?: { readonly cwd?: string },
  ) => Promise<ExecResult>
  readonly fetch: typeof globalThis.fetch
  readonly log: (message: string) => void
}

export interface FeedSpec {
  /** The project id. */
  readonly project: string
  /** How often `poll` runs. */
  readonly every: Duration
  /** Every item that matches now, most important first; leave out work that is blocked. */
  readonly poll: (
    ctx: FeedContext,
  ) => Promise<readonly (FeedItem | FeedSignal)[]> | readonly (FeedItem | FeedSignal)[]
}

// A registered symbol: the config module may load its own copy of this file.
const FEED = Symbol.for("@pmelab/gtd/workspace/feed")

export type Feed = FeedSpec & { readonly [FEED]: true }

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v)

const isText = (v: unknown): v is string => typeof v === "string" && v !== ""

const SPEC_CHECKS: Readonly<Record<string, readonly [(v: unknown) => boolean, string, boolean]>> = {
  project: [isText, "must be a non-empty string", true],
  every: [
    (v) => typeof v === "string" && /^\d+(ms|s|m|h)$/.test(v) && durationMs(v as Duration) > 0,
    'must be a positive duration like "30s", "5m" or "1h"',
    true,
  ],
  poll: [(v) => typeof v === "function", "must be a function", true],
}

const checkFields = (
  value: Record<string, unknown>,
  checks: Readonly<Record<string, readonly [(v: unknown) => boolean, string, boolean]>>,
): string[] => [
  ...Object.keys(value)
    .filter((key) => !Object.hasOwn(checks, key))
    .map((key) => `${key}: is not a known key`),
  ...Object.entries(checks).flatMap(([key, [ok, message, required]]) =>
    value[key] === undefined
      ? required
        ? [`${key}: is required`]
        : []
      : ok(value[key])
        ? []
        : [`${key}: ${message}`],
  ),
]

/** A named `feed()` export of `gtd.workspace.ts` offers items for gtd to start. */
export const feed = (spec: FeedSpec): Feed => {
  const problems = isRecord(spec) ? checkFields(spec, SPEC_CHECKS) : ["must be an object"]
  if (problems.length > 0) throw new Error(problems.map((p) => `feed.${p}`).join("; "))
  return { ...spec, [FEED]: true }
}

export interface JobSpec {
  /** The project id. */
  readonly project: string
  /** How often `run` runs. */
  readonly every: Duration
  /** Work that starts nothing; a throw fails the job like a failing feed. */
  readonly run: (ctx: FeedContext) => unknown
}

const JOB_CHECKS: Readonly<Record<string, readonly [(v: unknown) => boolean, string, boolean]>> = {
  project: SPEC_CHECKS["project"]!,
  every: SPEC_CHECKS["every"]!,
  run: [(v) => typeof v === "function", "must be a function", true],
}

// A job is a feed that returns nothing, so it never reaches the inbox or dispatch.
const JOB = Symbol.for("@pmelab/gtd/workspace/job")

/** A named `job()` export of `gtd.workspace.ts` runs scheduled work that starts nothing. */
export const job = (spec: JobSpec): Feed => {
  const problems = isRecord(spec) ? checkFields(spec, JOB_CHECKS) : ["must be an object"]
  if (problems.length > 0) throw new Error(problems.map((p) => `job.${p}`).join("; "))
  return {
    project: spec.project,
    every: spec.every,
    poll: async (ctx) => {
      await spec.run(ctx)
      return []
    },
    [FEED]: true,
    [JOB]: true,
  } as Feed
}

/** A pause of the job's project holds it. */
export const isJob = (value: Feed): boolean =>
  (value as unknown as Record<symbol, unknown>)[JOB] === true

export const isFeed = (value: unknown): value is Feed =>
  isRecord(value) && (value as Partial<Feed>)[FEED] === true

const ITEM_CHECKS: Readonly<Record<string, readonly [(v: unknown) => boolean, string, boolean]>> = {
  key: [isText, "must be a non-empty string", true],
  title: [isText, "must be a non-empty string", true],
  url: [(v) => typeof v === "string", "must be a string", false],
  workflow: [isText, "must be a non-empty string", true],
  params: [
    (v) => isRecord(v) && Object.values(v).every((x) => typeof x === "string"),
    "must be an object of strings",
    true,
  ],
  branch: [isText, "must be a non-empty string", false],
  tags: [(v) => Array.isArray(v) && v.every(isText), "must be an array of strings", false],
}

const SIGNAL_CHECKS: Readonly<Record<string, readonly [(v: unknown) => boolean, string, boolean]>> =
  {
    kind: [isText, "must be a non-empty string", true],
    branch: [isText, "must be a non-empty string", true],
    fingerprint: [isText, "must be a non-empty string", true],
    data: [() => true, "", false],
  }

// A signal has a kind and no key; an item has a key.
const isSignal = (item: Record<string, unknown>): boolean =>
  item["kind"] !== undefined && item["key"] === undefined

/** Every way a poll result is not a list of items with unique keys and signals. */
const pollProblems = (result: unknown): readonly string[] => {
  if (!Array.isArray(result)) return ["poll must return an array of items and signals"]
  const seen = new Set<string>()
  return result.flatMap((item: unknown, index) => {
    if (!isRecord(item)) return [`item ${index}: must be an object`]
    if (isSignal(item)) return checkFields(item, SIGNAL_CHECKS).map((p) => `signal ${index}: ${p}`)
    const problems = checkFields(item, ITEM_CHECKS).map((p) => `item ${index}: ${p}`)
    if (typeof item["key"] === "string") {
      if (seen.has(item["key"]))
        problems.push(`item ${index}: key: "${item["key"]}" is returned twice`)
      seen.add(item["key"])
    }
    return problems
  })
}

export type PollOutcome =
  | { readonly items: readonly FeedItem[]; readonly signals: readonly FeedSignal[] }
  | { readonly failure: string }

/** One poll: its items, or why the feed fails (`feedFailing`) — a throw or a malformed result. */
export const runPoll = async (feed: FeedSpec, ctx: FeedContext): Promise<PollOutcome> => {
  let result: unknown
  try {
    result = await feed.poll(ctx)
  } catch (error) {
    return { failure: error instanceof Error ? error.message : String(error) }
  }
  const problems = pollProblems(result)
  return problems.length > 0
    ? { failure: problems.join("; ") }
    : {
        items: (result as readonly Record<string, unknown>[]).filter(
          (r) => !isSignal(r),
        ) as unknown as readonly FeedItem[],
        signals: (result as readonly Record<string, unknown>[]).filter(
          isSignal,
        ) as unknown as readonly FeedSignal[],
      }
}
