import {
  durationMs,
  type ExecResult,
  type Feed,
  type FeedContext,
  type FeedItem,
  type FeedSignal,
  type InboxItem,
  type WorktreesAdapter,
} from "../workspace/index.js"
import { idOf, isJob, runPoll, type PollOutcome } from "../workspace/internal.js"

export interface FeedView {
  readonly feed: string
  readonly project: string
  readonly every: string
  /** Why the last poll failed (`feedFailing`); absent once a poll succeeds. */
  readonly failing?: string
}

export interface FeedRunner {
  /** The items of each feed's last good poll that no worktree claims, feeds in config order, each in the order it returned. */
  readonly items: () => readonly InboxItem[]
  readonly feeds: () => readonly FeedView[]
  /** Polls each feed now, then once per its `every`. */
  readonly start: () => void
  readonly stop: () => void
  /** Polls these feeds from now on, each at once, keeping the last good polls of feeds that stay. */
  readonly replace: (feeds: ReadonlyMap<string, Feed>) => void
  /** Every feed has polled once since it was added: dispatch waits for that at startup. */
  readonly ready: () => boolean
}

export interface FeedDeps {
  readonly feeds: ReadonlyMap<string, Feed>
  readonly root: string
  readonly worktrees: WorktreesAdapter
  readonly exec: (argv: readonly string[], cwd: string) => Promise<ExecResult>
  readonly fetch: typeof globalThis.fetch
  readonly every: (ms: number, task: () => Promise<void>) => () => void
  /** The ids (`<feed>/<key>`) of the items a worktree claims or that are starting now. */
  readonly claimed: () => ReadonlySet<string>
  /** Why a pause holds this job; `undefined` when it may run. */
  readonly holds?: (project: string, feed: string) => string | undefined
  readonly log: (line: string) => void
  /** Runs with the signals a poll returned, before the poll ends. */
  readonly signaled?: (
    feed: string,
    project: string,
    signals: readonly FeedSignal[],
  ) => Promise<void>
  /** Runs after each successful poll; the poll ends when it returns. */
  readonly polled?: () => Promise<void>
  /** The project's processes resting at a wait step, for a poll's `ctx.waiting`. */
  readonly waiting?: (project: string) => FeedContext["waiting"]
  /** Runs after each poll, also one that failed. */
  readonly afterPoll?: (feed: string) => void
}

/** Polls every feed on its own schedule and keeps each one's last good poll in memory. */
export const feedRunner = (deps: FeedDeps): FeedRunner => {
  let feeds = deps.feeds
  const failing = new Map<string, string>()
  // A failed poll leaves the last good one.
  const good = new Map<string, readonly FeedItem[]>()
  // By name and feed: a reload's new feed polls while the old one's poll runs
  // out, and one feed exported under two names polls under each.
  const polling = new Map<string, Feed>()
  const polled = new Set<string>()

  // The project's main checkout, where a feed's commands run by default.
  const projectPath = async (project: string): Promise<string> => {
    try {
      return (await deps.worktrees.projects()).find((p) => p.id === project)?.path ?? deps.root
    } catch {
      return deps.root
    }
  }

  const contextOf = async (name: string, feed: Feed): Promise<FeedContext> => {
    const cwd = await projectPath(feed.project)
    return {
      exec: (argv, options) => deps.exec(argv, options?.cwd ?? cwd),
      fetch: deps.fetch,
      log: (message) => deps.log(`feed ${name}: ${message}\n`),
      waiting: deps.waiting?.(feed.project) ?? [],
    }
  }

  const apply = async (name: string, feed: Feed, outcome: PollOutcome): Promise<void> => {
    polled.add(name)
    if ("failure" in outcome) {
      if (failing.get(name) !== outcome.failure)
        deps.log(`feed ${name} failing: ${outcome.failure}\n`)
      failing.set(name, outcome.failure)
      // The last feed's first poll may be this one: the other feeds' items still start.
      await deps.polled?.()
      return
    }
    good.set(name, outcome.items)
    failing.delete(name)
    await deps.signaled?.(name, feed.project, outcome.signals)
    await deps.polled?.()
  }

  // Whether this poll must not start; a held job still counts as polled.
  const skipPoll = (name: string, feed: Feed): boolean => {
    // A slow poll is not stacked on itself.
    if (polling.get(name) === feed) return true
    if (!isJob(feed)) return false
    // A reload makes new feed objects: a job still running must not start twice.
    if (polling.has(name)) return true
    if (deps.holds?.(feed.project, name) === undefined) return false
    polled.add(name)
    return true
  }

  const poll = async (name: string, feed: Feed): Promise<void> => {
    if (skipPoll(name, feed)) return
    polling.set(name, feed)
    try {
      const outcome = await runPoll(feed, await contextOf(name, feed))
      // A reload changed or removed the feed meanwhile: its result is stale.
      if (feeds.get(name) === feed) await apply(name, feed, outcome)
    } finally {
      if (feeds.get(name) === feed) deps.afterPoll?.(name)
      if (polling.get(name) === feed) polling.delete(name)
    }
  }

  let cancels: (() => void)[] | undefined
  const start = (): void => {
    cancels = [...feeds].map(([name, feed]) =>
      deps.every(durationMs(feed.every), () => poll(name, feed)),
    )
  }
  const stop = (): void => {
    for (const cancel of cancels ?? []) cancel()
    cancels = undefined
  }

  return {
    items: () => {
      const claimed = deps.claimed()
      return [...feeds].flatMap(([name, feed]) =>
        (good.get(name) ?? [])
          .filter((item) => !claimed.has(idOf(name, item.key)))
          .map((item): InboxItem => ({ ...item, feed: name, project: feed.project })),
      )
    },
    feeds: () =>
      [...feeds].map(([name, feed]) => {
        const failure = failing.get(name)
        return {
          feed: name,
          project: feed.project,
          every: feed.every,
          ...(failure !== undefined ? { failing: failure } : {}),
        }
      }),
    start,
    stop,
    ready: () => [...feeds.keys()].every((name) => polled.has(name)),
    replace: (next) => {
      const started = cancels !== undefined
      stop()
      feeds = next
      for (const name of [...good.keys(), ...failing.keys(), ...polled]) {
        if (feeds.has(name)) continue
        good.delete(name)
        failing.delete(name)
        polled.delete(name)
      }
      if (started) start()
    },
  }
}
