import { durationMs } from "./config.js"
import type {
  Duration,
  Feed,
  FeedContext,
  FeedItem,
  FeedSignal,
  FeedSpec,
  JobNotice,
  JobSpec,
} from "./api.js"

// A registered symbol: the config module may load its own copy of this file.
const FEED = Symbol.for("@pmelab/gtd/workspace/feed")

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v)

const isText = (v: unknown): v is string => typeof v === "string" && v !== ""

type Check = readonly [(v: unknown) => boolean, string, boolean]

const SPEC_CHECKS = {
  project: [isText, "must be a non-empty string", true],
  every: [
    (v) => typeof v === "string" && /^\d+(ms|s|m|h)$/.test(v) && durationMs(v as Duration) > 0,
    'must be a positive duration like "30s", "5m" or "1h"',
    true,
  ],
  poll: [(v) => typeof v === "function", "must be a function", true],
} satisfies Record<keyof FeedSpec, Check>

const checkFields = (
  value: Record<string, unknown>,
  checks: Readonly<Record<string, Check>>,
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
  return { ...spec, [FEED]: true } as unknown as Feed
}

const JOB_CHECKS = {
  project: SPEC_CHECKS.project,
  every: SPEC_CHECKS.every,
  run: [(v) => typeof v === "function", "must be a function", true],
} satisfies Record<keyof JobSpec, Check>

// A job is a feed whose poll returns notices, never items: it never reaches the inbox or dispatch.
const JOB = Symbol.for("@pmelab/gtd/workspace/job")

/** A named `job()` export of `gtd.workspace.ts` runs scheduled work that starts nothing. */
export const job = (spec: JobSpec): Feed => {
  const problems = isRecord(spec) ? checkFields(spec, JOB_CHECKS) : ["must be an object"]
  if (problems.length > 0) throw new Error(problems.map((p) => `job.${p}`).join("; "))
  return {
    project: spec.project,
    every: spec.every,
    poll: async (ctx: FeedContext) => (await spec.run(ctx)) ?? [],
    [FEED]: true,
    [JOB]: true,
  } as unknown as Feed
}

/** A pause of the job's project holds it. */
export const isJob = (value: Feed): boolean =>
  (value as unknown as Record<symbol, unknown>)[JOB] === true

export const isFeed = (value: unknown): value is Feed =>
  isRecord(value) && (value as Record<symbol, unknown>)[FEED] === true

const ITEM_CHECKS = {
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
  main: [(v) => typeof v === "boolean", "must be a boolean", false],
  tags: [(v) => Array.isArray(v) && v.every(isText), "must be an array of strings", false],
} satisfies Record<keyof FeedItem, Check>

const SIGNAL_CHECKS = {
  kind: [isText, "must be a non-empty string", true],
  branch: [isText, "must be a non-empty string", true],
  fingerprint: [isText, "must be a non-empty string", true],
  data: [() => true, "", false],
} satisfies Record<keyof FeedSignal, Check>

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

const NOTICE_CHECKS = {
  title: [isText, "must be a non-empty string", true],
  url: [isText, "must be a non-empty string", true],
  reason: [isText, "must be a non-empty string", true],
} satisfies Record<keyof JobNotice, Check>

const noticeProblems = (result: unknown): readonly string[] =>
  Array.isArray(result)
    ? result.flatMap((notice: unknown, index) =>
        isRecord(notice)
          ? checkFields(notice, NOTICE_CHECKS).map((p) => `notice ${index}: ${p}`)
          : [`notice ${index}: must be an object`],
      )
    : ["run must return an array of notices"]

export type PollOutcome =
  | {
      readonly items: readonly FeedItem[]
      readonly signals: readonly FeedSignal[]
      readonly notices: readonly JobNotice[]
    }
  | { readonly failure: string }

/** One poll: its items, or why the feed fails (`feedFailing`) — a throw or a malformed result. */
export const runPoll = async (feed: FeedSpec, ctx: FeedContext): Promise<PollOutcome> => {
  let result: unknown
  try {
    result = await feed.poll(ctx)
  } catch (error) {
    return { failure: error instanceof Error ? error.message : String(error) }
  }
  if (isJob(feed as Feed)) {
    const problems = noticeProblems(result)
    return problems.length > 0
      ? { failure: problems.join("; ") }
      : { items: [], signals: [], notices: result as readonly JobNotice[] }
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
        notices: [],
      }
}
