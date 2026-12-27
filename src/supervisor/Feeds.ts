import {
  durationMs,
  type ExecResult,
  type Feed,
  type FeedContext,
  type FeedItem,
  type FeedSignal,
  type InboxItem,
  type JobNotice,
  type PriorityRule,
  type WorktreesAdapter,
} from "../workspace/index.js"
import { idOf, isJob, runPoll, type PollOutcome } from "../workspace/internal.js"

export interface FeedView {
  readonly feed: string
  readonly project: string
  readonly every: string
  /** Why the last poll failed (`feedFailing`); absent once a poll succeeds. */
  readonly failing?: string
  /** A job's notices from its last good run. */
  readonly notices?: readonly JobNotice[]
}

export interface FeedRunner {
  /** The items of each feed's last good poll that no worktree claims, ranked by the priority rules, then each feed's poll order, then feed order. */
  readonly items: () => readonly InboxItem[]
  readonly feeds: () => readonly FeedView[]
  /** Polls each feed now, then once per its `every`. */
  readonly start: () => void
  readonly stop: () => void
  /** Polls these feeds from now on, each at once, keeping the last good polls of feeds that stay. */
  readonly replace: (feeds: ReadonlyMap<string, Feed>) => void
  /** Every feed has polled once since it was added: dispatch waits for that at startup. */
  readonly ready: () => boolean
  /** A main item started: only a poll that starts after its claim ends lists it again. */
  readonly taken: (feed: string, key: string) => void
}

export interface FeedDeps {
  readonly feeds: ReadonlyMap<string, Feed>
  readonly root: string
  readonly worktrees: WorktreesAdapter
  /** Whether a space process serves the project: its paths are on that space, not here. */
  readonly onSpace?: (project: string) => boolean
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
  /** The workspace's priority rules now; the Inbox ranks by them. */
  readonly priority?: () => readonly PriorityRule[]
  /** Runs after each poll, also one that failed. */
  readonly afterPoll?: (feed: string) => void
}

const globMatches = (glob: string, text: string): boolean =>
  new RegExp(
    `^${glob
      .replace(/[.+^${}()|[\]\\]/g, "\\$&")
      .replace(/\*/g, ".*")
      .replace(/\?/g, ".")}$`,
  ).test(text)

const matches = (rule: PriorityRule, item: InboxItem): boolean =>
  (rule.project === undefined || rule.project === item.project) &&
  (rule.feed === undefined || globMatches(rule.feed, item.feed)) &&
  (rule.tag === undefined || (item.tags ?? []).includes(rule.tag))

interface Placed {
  readonly item: InboxItem
  /** The item's place in its feed's poll result. */
  readonly poll: number
  /** The feed's place in the config. */
  readonly feed: number
}

/** Sorts by the first matching rule's index (unmatched last), then poll place, then feed order. */
const rank = (items: readonly Placed[], rules: readonly PriorityRule[]): InboxItem[] => {
  const rankOf = (item: InboxItem): number => {
    const at = rules.findIndex((rule) => matches(rule, item))
    return at < 0 ? rules.length : at
  }
  return items
    .map((placed) => ({ ...placed, rank: rankOf(placed.item) }))
    .sort((a, b) => a.rank - b.rank || a.poll - b.poll || a.feed - b.feed)
    .map((entry) => entry.item)
}

/** Polls every feed on its own schedule and keeps each one's last good poll in memory. */
export const feedRunner = (deps: FeedDeps): FeedRunner => {
  let feeds = deps.feeds
  const failing = new Map<string, string>()
  // A failed poll leaves the last good one.
  const good = new Map<string, readonly FeedItem[]>()
  const notices = new Map<string, readonly JobNotice[]>()
  // By name and feed: a reload's new feed polls while the old one's poll runs
  // out, and one feed exported under two names polls under each.
  const polling = new Map<string, Feed>()
  const polled = new Set<string>()

  // The project's main checkout, where a feed's commands run by default. A feed
  // runs here, so a project on a space runs them in the workspace root.
  const projectPath = async (project: string): Promise<string> => {
    if (deps.onSpace?.(project) === true) return deps.root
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

  const apply = async (
    name: string,
    feed: Feed,
    outcome: PollOutcome,
    claimed: ReadonlySet<string>,
  ): Promise<void> => {
    polled.add(name)
    if ("failure" in outcome) {
      if (failing.get(name) !== outcome.failure)
        deps.log(`feed ${name} failing: ${outcome.failure}\n`)
      failing.set(name, outcome.failure)
      // The last feed's first poll may be this one: the other feeds' items still start.
      await deps.polled?.()
      return
    }
    // A main item claims only while its run is underway: a poll that started meanwhile may
    // list work that run has since done.
    good.set(
      name,
      outcome.items.filter((item) => item.main !== true || !claimed.has(idOf(name, item.key))),
    )
    notices.set(name, outcome.notices)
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
    const claimed = deps.claimed()
    try {
      const outcome = await runPoll(feed, await contextOf(name, feed))
      // A reload changed or removed the feed meanwhile: its result is stale.
      if (feeds.get(name) === feed) await apply(name, feed, outcome, claimed)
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
      return rank(
        [...feeds].flatMap(([name, feed], feedAt) =>
          (good.get(name) ?? []).flatMap((item, poll): Placed[] =>
            claimed.has(idOf(name, item.key))
              ? []
              : [
                  {
                    item: { ...item, feed: name, project: feed.project },
                    poll,
                    feed: feedAt,
                  },
                ],
          ),
        ),
        deps.priority?.() ?? [],
      )
    },
    feeds: () =>
      [...feeds].map(([name, feed]) => {
        const failure = failing.get(name)
        const found = notices.get(name) ?? []
        return {
          feed: name,
          project: feed.project,
          every: feed.every,
          ...(failure !== undefined ? { failing: failure } : {}),
          ...(found.length > 0 ? { notices: found } : {}),
        }
      }),
    start,
    stop,
    ready: () => [...feeds.keys()].every((name) => polled.has(name)),
    taken: (name, key) => {
      const items = good.get(name)
      if (items !== undefined)
        good.set(
          name,
          items.filter((item) => item.key !== key),
        )
    },
    replace: (next) => {
      const started = cancels !== undefined
      stop()
      feeds = next
      for (const name of [...good.keys(), ...failing.keys(), ...polled]) {
        if (feeds.has(name)) continue
        good.delete(name)
        notices.delete(name)
        failing.delete(name)
        polled.delete(name)
      }
      if (started) start()
    },
  }
}
