import { basename } from "node:path"
import type {
  NotificationKind,
  NotificationPriority,
  NotificationsAdapter,
  NotifySettings,
  WorkspaceSettings,
} from "../workspace/index.js"
import type { FeedView } from "./Feeds.js"
import type { ProjectView, WorktreeView } from "./Scan.js"
import type { Store } from "./Store.js"

type Kind = keyof NotifySettings | "notice"

export interface NotifierDeps {
  readonly adapter: NotificationsAdapter
  readonly store: Store
  readonly settings: () => WorkspaceSettings
  readonly now: () => number
  /** A publish that failed; it is not sent again. The same failure is logged once, then at its 10th, 100th, … time. */
  readonly log: (line: string) => void
}

export interface Notifier {
  /**
   * Starts sending, with the workspace's URL. Without a store, what is true
   * now is the silent baseline; else what changed while gtd was down is sent.
   */
  readonly begin: (url: string, projects: readonly ProjectView[]) => void
  /** The worktree statuses as of now. */
  readonly worktrees: (projects: readonly ProjectView[]) => void
  /** A feed's poll ended, with the inbox and the feeds as of now. */
  readonly polled: (feed: string, feeds: readonly FeedView[]) => void
  /** The config reloaded: `failure` is why it was not, or `undefined`. */
  readonly reloaded: (file: string, failure: string | undefined) => void
  /** The project's main checkout refreshed: `reason` is why it is stale, or `undefined`. */
  readonly mainStale: (project: string, reason: string | undefined) => void
  /**
   * The space went offline with `drives` running on it, or came online
   * (`undefined`). One push per drop with a drive running.
   */
  readonly space: (space: string, drives: number | undefined) => void
  /** A note sent with `--notify`, on the worktree at `path`. */
  readonly note: (
    projects: readonly ProjectView[],
    path: string,
    note: { readonly message: string; readonly error: boolean },
  ) => void
  /** A notification a reaction sends; `link` is a path on the dashboard. */
  readonly message: (message: {
    readonly key: string
    readonly title: string
    readonly body: string
    readonly link: string
    readonly priority: NotificationPriority
  }) => void
}

// The sent keys are kept for restarts; the oldest go first.
const MAX_KEPT = 2_000

const nameOf = (w: WorktreeView): string => w.branch ?? basename(w.path)

// A driver reports what it waits for, or why it failed, on the commit it is at;
// gtd's own status is the same for as long as the commit is.
const reportedByDriver = (w: WorktreeView): boolean =>
  w.kind !== undefined || w.errorKind === "driver" || w.errorKind === "crashed"

// A gate is the same while its rest is: gtd's own commits there push nothing new.
const gateKey = (where: string, w: WorktreeView): string =>
  ["needsYou", where, w.state ?? "", w.label, ...(w.kind === undefined ? [] : [w.kind])].join(":")

const PRIORITY: Readonly<Record<Kind | "note", NotificationPriority>> = {
  needsYou: "high",
  error: "high",
  feedFailing: "low",
  configError: "default",
  mainStale: "default",
  notice: "default",
  note: "default",
}

interface Pending {
  readonly kind: Kind
  readonly project: string | undefined
  readonly key: string
  readonly title: string
  readonly body: string
  /** A path on the dashboard. */
  readonly link: string
}

export const notifier = (deps: NotifierDeps): Notifier => {
  const stored = deps.store.notified()
  const sent = new Set(stored ?? [])
  // With no store, what is true at startup is the baseline: each feed's first poll too.
  const baseline = stored === undefined
  let url: string | undefined
  const polledOnce = new Set<string>()
  // Notes sent before the URL is known: the spool is read before the server listens.
  const waiting: (() => void)[] = []
  // How often each failure message repeated since the last publish that went through.
  const failures = new Map<string, number>()

  const save = (): void => {
    for (const key of [...sent].slice(0, Math.max(0, sent.size - MAX_KEPT))) sent.delete(key)
    deps.store.saveNotified([...sent])
  }

  const enabled = (kind: Kind, project: string | undefined): boolean => {
    if (kind === "notice") return true
    const settings = deps.settings()
    const own = project === undefined ? undefined : settings.projects?.[project]?.notify?.[kind]
    return own ?? settings.notify?.[kind] ?? true
  }

  const publish = (
    kind: NotificationKind,
    key: string,
    title: string,
    body: string,
    link: string,
    priority: NotificationPriority,
  ): void => {
    // The start line and the dashboard already say why the adapter cannot send.
    if (deps.adapter.problem?.() !== undefined) return
    deps.adapter.publish({ key, kind, title, body, url: new URL(link, url).href, priority }).then(
      () => failures.clear(),
      (error: unknown) => {
        const message =
          typeof error === "object" && error !== null && "message" in error
            ? String(error.message)
            : String(error)
        const count = (failures.get(message) ?? 0) + 1
        failures.set(message, count)
        if (count === 1) deps.log(`notification ${key} not sent: ${message}\n`)
        else if (/^10+$/.test(String(count)))
          deps.log(`notification ${key} not sent, ${count} times since the first: ${message}\n`)
      },
    )
  }

  /** Each key once: a switched-off kind counts as sent, so switching it on sends no old news. */
  const send = (found: readonly Pending[], quiet: boolean): void => {
    const fresh = found.filter((p) => !sent.has(p.key))
    if (fresh.length === 0) return
    for (const p of fresh) sent.add(p.key)
    save()
    if (quiet) return
    for (const p of fresh) {
      if (enabled(p.kind, p.project))
        publish(p.kind, p.key, p.title, p.body, p.link, PRIORITY[p.kind])
    }
  }

  /** A condition that ended may notify again when it comes back. */
  const forget = (keep: (key: string) => boolean): void => {
    const gone = [...sent].filter((key) => !keep(key))
    if (gone.length === 0) return
    for (const key of gone) sent.delete(key)
    save()
  }

  const worktreeNews = (projects: readonly ProjectView[]): Pending[] =>
    projects.flatMap((project) =>
      project.worktrees.flatMap((w): Pending[] => {
        if (w.status !== "needsYou" && w.status !== "error") return []
        const where = `${project.id}/${nameOf(w)}`
        const label = w.status === "error" ? (w.message ?? w.label) : w.label
        const key =
          w.status === "needsYou"
            ? gateKey(where, w)
            : `error:${where}:${w.head}${reportedByDriver(w) ? `:${label}` : ""}`
        return [
          w.status === "needsYou"
            ? {
                kind: "needsYou",
                project: project.id,
                key,
                title: `${where} needs you`,
                body: label,
                link: detailLink(w.path),
              }
            : {
                kind: "error",
                project: project.id,
                key,
                title: `${where}: error`,
                body: label,
                link: detailLink(w.path),
              },
        ]
      }),
    )

  return {
    begin: (base, projects) => {
      url = base
      send(worktreeNews(projects), baseline)
      if (baseline) save()
      for (const run of waiting.splice(0)) run()
    },
    worktrees: (projects) => {
      if (url === undefined) return
      const news = worktreeNews(projects)
      const gates = new Set(news.map((p) => p.key))
      forget((key) => !key.startsWith("needsYou:") || gates.has(key))
      send(news, false)
    },
    polled: (feed, feeds) => {
      if (url === undefined) return
      const quiet = baseline && !polledOnce.has(feed)
      polledOnce.add(feed)
      const view = feeds.find((f) => f.feed === feed)
      if (view?.failing === undefined) forget((key) => key !== `feedFailing:${feed}`)
      const notices = noticeNews(feed, view)
      const current = new Set(notices.map((n) => n.key))
      forget((key) => !key.startsWith(`notice:${feed}:`) || current.has(key))
      send([...feedNews(feed, view), ...notices], quiet)
    },
    reloaded: (file, failure) => {
      if (failure === undefined) {
        forget((key) => !key.startsWith("configError:"))
        return
      }
      if (url === undefined) return
      send(
        [
          {
            kind: "configError",
            project: undefined,
            key: `configError:${failure}`,
            title: `${file} not reloaded`,
            body: failure,
            link: "/",
          },
        ],
        false,
      )
    },
    mainStale: (project, reason) => {
      const key = `mainStale:${project}`
      if (reason === undefined) {
        forget((sentKey) => sentKey !== key)
        return
      }
      if (url === undefined) return
      send(
        [
          {
            kind: "mainStale",
            project,
            key,
            title: `${project}: the main checkout is stale`,
            body: reason,
            link: "/",
          },
        ],
        false,
      )
    },
    space: (space, drives) => {
      const key = `spaceOffline:${space}`
      if (drives === undefined) {
        forget((sentKey) => sentKey !== key)
        return
      }
      // Stryker disable next-line ConditionalExpression: only a space that drops while startup reads before the server listens gets here, and no test can step in there
      if (url === undefined || drives === 0) return
      send(
        [
          {
            kind: "notice",
            project: undefined,
            key,
            title: `${space} is offline: ${drives} ${drives === 1 ? "drive" : "drives"} running`,
            body: "gtd picks them up again when the space is back",
            link: "/",
          },
        ],
        false,
      )
    },
    note: (projects, path, note) => {
      for (const project of projects) {
        const w = project.worktrees.find((v) => v.path === path)
        if (w === undefined) continue
        const where = `${project.id}/${nameOf(w)}`
        const deliver = (): void =>
          publish(
            "note",
            `note:${where}:${deps.now()}`,
            note.error ? `${where}: error note` : `${where}: note`,
            note.message,
            detailLink(path),
            note.error ? "high" : PRIORITY.note,
          )
        if (url === undefined) waiting.push(deliver)
        else deliver()
        return
      }
    },
    message: (m) => {
      const deliver = (): void => publish("reaction", m.key, m.title, m.body, m.link, m.priority)
      if (url === undefined) waiting.push(deliver)
      else deliver()
    },
  }
}

const feedNews = (feed: string, view: FeedView | undefined): Pending[] =>
  view?.failing === undefined
    ? []
    : [
        {
          kind: "feedFailing",
          project: view.project,
          key: `feedFailing:${feed}`,
          title: `feed ${feed} failing`,
          body: view.failing,
          link: "/",
        },
      ]

// A notice is the same while its title and link are: a changed reason does not push again.
const noticeNews = (feed: string, view: FeedView | undefined): Pending[] =>
  (view?.notices ?? []).map((n) => ({
    kind: "notice",
    project: view?.project,
    key: `notice:${feed}:${n.url}:${n.title}`,
    title: n.title,
    body: n.reason,
    link: n.url,
  }))

/** The dashboard, with the worktree's detail open. */
export const detailLink = (path: string): string => `/?worktree=${encodeURIComponent(path)}`
