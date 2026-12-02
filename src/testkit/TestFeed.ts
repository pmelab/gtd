import type { ExecResult, Feed, FeedContext, FeedItem, FeedSignal } from "../workspace/index.js"
import { runPoll } from "../workspace/internal.js"

export interface TestFeedOptions {
  /** Answers `ctx.exec`; without it, any exec fails the poll. */
  readonly exec?: (
    argv: readonly string[],
    options?: { readonly cwd?: string },
  ) => ExecResult | Promise<ExecResult>
  /** Answers `ctx.fetch`; without it, any fetch fails the poll. */
  readonly fetch?: typeof globalThis.fetch
  /** The time of each poll, which an item's `firstSeen` records. Default: the epoch. */
  readonly clock?: () => Date
  /** The feed's export name, which each item carries as `feed`. Default: `"feed"`. */
  readonly name?: string
  /** The waiting processes `ctx.waiting` lists. Default: none. */
  readonly waiting?: FeedContext["waiting"]
}

export interface FeedPollResult {
  /** The items of the last good poll, in the order the feed returned them. */
  readonly items: readonly FeedItem[]
  /** The signals this poll returned, as the supervisor would deliver them. */
  readonly signals: readonly FeedSignal[]
  /** Why the poll failed; `items` then stay those of the last good poll. */
  readonly failure?: string
  /** What the poll passed to `ctx.log`. */
  readonly logs: readonly string[]
}

export interface TestFeed {
  /** Polls once and keeps the result as the supervisor does: a failed poll keeps the last good one. */
  readonly poll: () => Promise<FeedPollResult>
}

const urlOf = (input: string | URL | Request): string =>
  typeof input === "string" ? input : input instanceof URL ? input.href : input.url

/** Runs a feed against scripted `exec`, `fetch` and clock, and a last good poll of its own. */
export const testFeed = (feed: Feed, options: TestFeedOptions = {}): TestFeed => {
  let good: readonly FeedItem[] = []
  let logs: string[] = []
  const ctx: FeedContext = {
    exec: async (argv, execOptions) => {
      if (options.exec === undefined)
        throw new Error(`testFeed: no exec given for ${argv.join(" ")}`)
      return options.exec(argv, execOptions)
    },
    fetch: async (input, init) => {
      if (options.fetch === undefined)
        throw new Error(`testFeed: no fetch given for ${urlOf(input)}`)
      return options.fetch(input, init)
    },
    log: (message) => void logs.push(message),
    waiting: options.waiting ?? [],
  }
  return {
    poll: async () => {
      logs = []
      const outcome = await runPoll(feed, ctx)
      if ("failure" in outcome) return { items: good, signals: [], failure: outcome.failure, logs }
      good = outcome.items
      return { items: good, signals: outcome.signals, logs }
    },
  }
}
