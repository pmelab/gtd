// The authoring surface of `@pmelab/gtd/workspace`: every type a
// `gtd.workspace.ts`, a feed, a job, a reaction or an adapter can name, receive
// or return. Types only; the runtime imports from here, never the reverse.

// ── Settings ────────────────────────────────────────────────────────────────

/** A duration such as `"30s"`, `"5m"` or `"1h"`. */
export type Duration = `${number}${"ms" | "s" | "m" | "h"}`

/** Which conditions send a notification. */
export interface NotifySettings {
  /** A worktree needs you. */
  readonly needsYou?: boolean
  /** A worktree's driver failed. */
  readonly error?: boolean
  /** A feed or job fails. */
  readonly feedFailing?: boolean
  /** `gtd.workspace.ts` or a project's config is invalid. */
  readonly configError?: boolean
  /** A main checkout could not be brought up to date. */
  readonly mainStale?: boolean
}

/** The settings of one project. */
export interface ProjectSettings {
  /** Shown on the dashboard instead of the project id. */
  readonly name?: string
  /** The most worktrees of this project that run at once. */
  readonly wip?: number
  /**
   * The key of `spaces` that serves the project: its drives count against
   * that space's and its machine's `maxDrives`, and its panes open on the
   * machine's rex server. Without it, a space process on the box serves it.
   */
  readonly space?: string
  /** Which conditions of this project send a notification. */
  readonly notify?: NotifySettings
  /**
   * The capabilities a machine must have to drive this project's processes.
   * Absent: the box's name, so they drive on the box. `[]`: any machine.
   */
  readonly needs?: readonly string[]
  /** Settings of this project's processes, by the workflow they run. */
  readonly workflows?: Readonly<Record<string, ProjectWorkflowSettings>>
  /**
   * Gives each worktree of the project its own pitchfork service stack: `up`
   * attaches it and starts nothing, the end of a drive stops what is not held.
   */
  readonly services?: ProjectServices
  /**
   * The directory with the project's stack template and, in its `mise.toml`,
   * the setup and teardown tasks: an absolute path, or one that starts with
   * `~/`, on the machine of the project's space. The template and the tasks
   * get its path as `GTD_KIT`. A leg on another machine gets a copy.
   */
  readonly kit?: string
}

/** How one workflow's processes of a project run. */
export interface ProjectWorkflowSettings {
  /** Capabilities these processes need in addition to the project's `needs`. */
  readonly needs?: readonly string[]
}

/** A project's service stack. */
export interface ProjectServices {
  /**
   * A pitchfork config outside the repository, attached to each worktree in
   * place of its own: an absolute path, or one that starts with `~/`, on the
   * machine of the project's space.
   */
  readonly template?: string
}

/** The service options of every space process. */
export interface WorkspaceServices {
  /** Replaces the port of every service URL that has one (the scheme's default port drops). */
  readonly publicPort?: number
  /** The mise task run after a worktree's stack attaches, when the project defines it. Default `bench:setup`. */
  readonly setupTask?: string
  /** The mise task run before a worktree's stack detaches, when the project defines it. Default `bench:teardown`. */
  readonly teardownTask?: string
}

/** A machine that spaces run on, or that drives the processes of spaces on other machines. */
export interface MachineSettings {
  /**
   * The ssh target that reaches the machine, such as `user@mbp`. Without it
   * or `command`, the machine holds no space process: it is the box when
   * `box` names it (or, without `box`, when it is the first such machine),
   * else it only drives processes whose worktrees are on the box.
   */
  readonly ssh?: string
  /**
   * The argv whose stdin and stdout are `gtd workspace serve` on the machine,
   * such as `["socat", "-", "UNIX-CONNECT:/run/gtd/mbp.sock"]`: instead of
   * `ssh`, for a machine that a tunnel reaches. It runs once per space on the
   * machine. Set `ssh` or `command`, not both.
   */
  readonly command?: readonly string[]
  /** The machine's rex server, as `rex -S` takes it. */
  readonly rex: string
  /** The most drivers that run at once in the projects of all spaces on this machine. */
  readonly maxDrives?: number
  /**
   * What the machine offers, such as `xcode`, matched against the needs of
   * projects and workflows. The machine's own name is one too.
   */
  readonly capabilities?: readonly string[]
  /** Where a driver of a process on the box finds its channels and files on this machine. */
  readonly leg?: MachineLegSettings
}

/**
 * The paths on a machine other than the box that a driver of a box process
 * uses there. Each is absolute or starts with `~/`.
 */
export interface MachineLegSettings {
  /** The box's git socket, forwarded to the machine. Default `~/.local/state/gtd/git.sock`. */
  readonly gitSocket?: string
  /** The supervisor's socket, forwarded to the machine. Default `~/.local/state/gtd/supervisor.sock`. */
  readonly supervisorSocket?: string
  /**
   * The directory of the project mirrors (`mirrors/<project>.git`), the driver
   * worktrees (`mirrors/<project>.git.legs/<leg>`) and the skills (`skills/<key>`).
   * Default `~/.local/share/gtd`.
   */
  readonly root?: string
}

/** A group of projects that one `gtd workspace serve` process serves. */
export interface SpaceSettings {
  /** The key of `machines` the space process runs on. */
  readonly machine: string
  /**
   * Where the space's projects are, as the bundled worktrees adapter takes
   * its `roots` (on the machine). Default: the workspace root's `*`.
   */
  readonly roots?: readonly string[]
  /** The space's rex server, as `rex -S` takes it. Default: its machine's `rex`. */
  readonly rex?: string
  /** The most drivers that run at once in this space's projects. */
  readonly maxDrives?: number
}

/** The space of a project, as a pane opens on it. */
export interface PaneSpace {
  /** The key of `spaces`. */
  readonly name: string
  /** The key of `machines`. */
  readonly machine: string
  /** The space's rex server, else its machine's, as `rex -S` takes it. */
  readonly rex: string
}

/** How the dashboard shows one workflow. */
export interface WorkflowSettings {
  /** Shown on the dashboard instead of the workflow name. */
  readonly label?: string
  /** The badge colour: any CSS colour. */
  readonly color?: string
  /** A free-text category, such as "own" or "review", the dashboard shows and filters by. */
  readonly kind?: string
}

/** How the dashboard is served. */
export interface WorkspaceUiSettings {
  /** The port to listen on. */
  readonly port?: number
  /** The host to bind. */
  readonly host?: string
  /** The TLS certificate file. */
  readonly cert?: string
  /** The TLS key file. */
  readonly key?: string
  /** The tailnet logins allowed to use the dashboard; the node owner when absent. */
  readonly users?: readonly string[]
  /** The URL people open the dashboard at, behind a proxy; links sent out of the dashboard start with it. */
  readonly publicUrl?: string
}

/**
 * The adapters of the supervisor a workspace plugs in; each slot has a
 * default. The worktrees, services and actions of a project are always the
 * bundled ones, run by its space process.
 */
export interface WorkspaceAdapters {
  /** The panes that run commands. */
  readonly terminal?: TerminalAdapter
  /** Delivery of notifications. */
  readonly notifications?: NotificationsAdapter
}

/** Matches an item by every key it sets; `feed` is a glob (`*`, `?`). */
export interface PriorityRule {
  /** A project id. */
  readonly project?: string
  /** A feed name, as a glob. */
  readonly feed?: string
  /** One of the item's `tags`. */
  readonly tag?: string
}

/** What `gtd.workspace.ts` exports as `workspace`. */
export interface WorkspaceSettings {
  /** The adapters to use instead of the defaults. */
  readonly adapters?: WorkspaceAdapters
  /** Caps on parallel work. */
  readonly limits?: {
    /** The most drivers that run at once. */
    readonly maxDrives?: number
    /** The most worktrees per project that run at once. */
    readonly wip?: number
  }
  /** How often gtd reads the snapshot when an adapter offers no watch. */
  readonly pollEvery?: Duration
  /** Ranks the Inbox: the first rule an item matches sets its rank; items that match none come last. */
  readonly priority?: readonly PriorityRule[]
  /** The machines spaces run on, by name; `spaces.<s>.machine` names one. */
  readonly machines?: Readonly<Record<string, MachineSettings>>
  /**
   * The key of `machines` the supervisor runs on. Absent: the first machine
   * without `ssh` or `command`, else a box named `gtd:box`.
   */
  readonly box?: string
  /** The groups of projects, by name, each served by one space process; `projects.<p>.space` names one. */
  readonly spaces?: Readonly<Record<string, SpaceSettings>>
  /** Settings per project id. */
  readonly projects?: Readonly<Record<string, ProjectSettings>>
  /** The service options of every space process; `projects.<p>.services` gives a project its stack. */
  readonly services?: WorkspaceServices
  /** Which conditions send a notification, for every project. */
  readonly notify?: NotifySettings
  /** How the dashboard shows each workflow, by the name a process was started with. */
  readonly workflows?: Readonly<Record<string, WorkflowSettings>>
  /** How the dashboard is served. */
  readonly ui?: WorkspaceUiSettings
  /**
   * Triage a worktree when it goes into error, at most this many times per
   * worktree; going idle resets the count. Absent: never on its own.
   */
  readonly autotriage?: number
  /** Names a worktree from a person's description; the New worktree form then asks for one. */
  readonly nameWorktree?: (
    text: string,
    context: { readonly project: string },
  ) => Promise<{ readonly branch: string; readonly description: string }>
}

/** One way a `workspace` export is not `WorkspaceSettings`. */
export interface WorkspaceProblem {
  /** Where the problem is, from the root of the settings. */
  readonly path: readonly string[]
  /** What is wrong. */
  readonly message: string
}

// ── Feeds and jobs ──────────────────────────────────────────────────────────

/** What a feed's poll returns for one piece of work. */
export interface FeedItem {
  /** Unique for the feed. */
  readonly key: string
  /** What the item is called in the Inbox. */
  readonly title: string
  /** Where to read more about it. */
  readonly url?: string
  /** The workflow `gtd start` begins. */
  readonly workflow: string
  /** Flat strings, passed as `--param name=value` to `gtd start <workflow>`. */
  readonly params: Readonly<Record<string, string>>
  /** The branch the work happens on; an existing clean, idle worktree on it is adopted. */
  readonly branch?: string
  /**
   * Starts the workflow in the project's main checkout, once it is clean and no
   * process is underway there; `branch` is ignored. The claim ends with the process.
   */
  readonly main?: boolean
  /** Labels a `priority` rule can match. */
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

/** What a command run by `exec` ended with. */
export interface ExecResult {
  /** The exit status. */
  readonly status: number
  /** What the command wrote to stdout. */
  readonly stdout: string
  /** What the command wrote to stderr. */
  readonly stderr: string
}

/** Runs argv without a shell. A non-zero exit does not throw. */
export type Exec = (
  argv: readonly string[],
  options?: {
    /** The directory to run in. */
    readonly cwd?: string
  },
) => Promise<ExecResult>

/** A process resting at a wait step of the feed's project; a signal feed asks its source about these. */
export interface WaitingProcess {
  /** The branch, as `FeedSignal.branch` names it. */
  readonly branch: string
  /** The worktree's path. */
  readonly worktree: string
  /** The signal kinds the wait accepts. */
  readonly kinds: readonly string[]
  /** The wait's `timeout`, when it has one. */
  readonly timeout?: string
}

/** What a feed's `poll` and a job's `run` receive. */
export interface FeedContext {
  /** The project's processes now resting at a wait step. */
  readonly waiting: readonly WaitingProcess[]
  /** Runs argv without a shell, in the project's main checkout unless `cwd` says otherwise. */
  readonly exec: Exec
  /** The global `fetch`. */
  readonly fetch: typeof globalThis.fetch
  /** Writes a line to the supervisor's log. */
  readonly log: (message: string) => void
}

/** What `feed()` takes. */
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

declare const feedBrand: unique symbol

/** A `feed()` or `job()` export of `gtd.workspace.ts`. */
export type Feed = FeedSpec & { readonly [feedBrand]: true }

/** Something a job found that a person must look at; the dashboard shows it while `run` returns it. */
export interface JobNotice {
  /** What the notice is called; with `url` it identifies the notice. */
  readonly title: string
  /** Where to look. */
  readonly url: string
  /** Why the person must look. */
  readonly reason: string
}

/** What `job()` takes. */
export interface JobSpec {
  /** The project id. */
  readonly project: string
  /** How often `run` runs. */
  readonly every: Duration
  /** Work that starts nothing, with the notices it finds now; a throw fails the job like a failing feed. */
  readonly run: (
    ctx: FeedContext,
  ) => Promise<readonly JobNotice[] | void> | readonly JobNotice[] | void
}

/** An item as the Inbox shows it: the feed's fields, plus `feed`, `project` and why it waits. */
export interface InboxItem extends FeedItem {
  /** The feed's name. */
  readonly feed: string
  /** The project id. */
  readonly project: string
  /** Why the item has not started: a pause, a limit, a worktree that is not free, a failed dispatch. */
  readonly message?: string
}

// ── Reactions ───────────────────────────────────────────────────────────────

/** The status a worktree rests in. */
export type ReactionStatus = "needsYou" | "working" | "error" | "idle" | "waiting" | "queued"

/** What went wrong when a worktree's status is `error`. */
export type ReactionErrorKind = "stalled" | "crashed" | "driver" | "note"

/** A worktree status change, as a reaction gets it. */
export interface WorktreeChange {
  /** The project id. */
  readonly project: string
  /** The worktree's path. */
  readonly worktree: string
  /** The worktree's branch. */
  readonly branch?: string
  /** The status before; absent for a worktree gtd had not seen. */
  readonly from?: ReactionStatus
  /** `cleaned` when auto-clean removed the worktree. */
  readonly to: ReactionStatus | "cleaned"
  /** With `error`: what went wrong. */
  readonly errorKind?: ReactionErrorKind
  /** What the driver waits for when it needs you: `permission`, `question`, `auth`. */
  readonly kind?: string
  /** The worktree's display name. */
  readonly label: string
  /** What the status says, when it says something. */
  readonly message?: string
  /** The worktree's HEAD commit at the change. */
  readonly commit: string
  /** The change happened while no supervisor ran, and was found at startup. */
  readonly atStartup: boolean
}

type OneOrMore<T> = T | readonly T[]

/** Each key given must match; an array matches any of its values. */
export interface ReactionFilter {
  /** A project id. */
  readonly project?: OneOrMore<string>
  /** The status before. */
  readonly from?: OneOrMore<ReactionStatus>
  /** The status after. */
  readonly to?: OneOrMore<ReactionStatus | "cleaned">
  /** The kind of error. */
  readonly errorKind?: OneOrMore<ReactionErrorKind>
  /** What the driver waits for. */
  readonly kind?: OneOrMore<string>
}

/** How gtd answered a reaction's action, Proceed or Retry, as it answers a person. */
export type ReactionOutcome =
  | {
      /** The action went through. */
      readonly ok: true
    }
  | {
      /** The action was refused. */
      readonly ok: false
      /** Why. */
      readonly message: string
    }

/** A notification a reaction sends. */
export interface ReactionNotification {
  /** The notification's title. */
  readonly title: string
  /** The notification's text. */
  readonly body?: string
  /** How urgent it is. */
  readonly priority?: NotificationPriority
}

/** What a reaction's `run` receives. */
export interface ReactionContext {
  /** Runs the worktree's action as a child process, as the action picker does. */
  readonly action: (id: string, values?: ActionValues) => Promise<ReactionOutcome>
  /** Proceed from the rest at `commit`, as the dashboard does. */
  readonly proceed: (commit: string) => Promise<ReactionOutcome>
  /** Retry the rest at `commit`, as the dashboard does. */
  readonly retry: (commit: string) => Promise<ReactionOutcome>
  /** Sends a notification that links to the worktree's detail. */
  readonly notify: (notification: ReactionNotification) => Promise<void>
  /** Runs argv without a shell, in the worktree unless `cwd` says otherwise. */
  readonly exec: Exec
  /** The global `fetch`. */
  readonly fetch: typeof globalThis.fetch
  /** Writes a line to the supervisor's log. */
  readonly log: (message: string) => void
}

/** What `reaction()` takes. */
export interface ReactionSpec {
  /** Which changes the reaction runs on. */
  readonly on: ReactionFilter
  /** What to do for a matching change. */
  readonly run: (change: WorktreeChange, ctx: ReactionContext) => Promise<void> | void
}

declare const reactionBrand: unique symbol

/** A `reaction()` export of `gtd.workspace.ts`. */
export type Reaction = ReactionSpec & { readonly [reactionBrand]: true }

// ── Adapters ────────────────────────────────────────────────────────────────

/**
 * Every adapter operation fails with this shape. A userland adapter may throw
 * the class, or any object with these fields.
 */
export interface AdapterFailure {
  /** The adapter's slot: `worktrees`, `terminal`, `services`, `actions` or `notifications`. */
  readonly adapter: string
  /** The operation that failed, as the interface names it: `list`, `create`, … */
  readonly op: string
  /** What went wrong. */
  readonly message: string
  /** Anything that helps: a tool's stderr, an exit code. */
  readonly detail?: unknown
}

/** One repository of the workspace. */
export interface Project {
  /** Unique in the workspace; `projects` settings are keyed by it. */
  readonly id: string
  /** The main checkout. */
  readonly path: string
}

/** One worktree of a project. */
export interface Worktree {
  /** The worktree's path. */
  readonly path: string
  /** `undefined` for a detached HEAD. */
  readonly branch: string | undefined
  /** The full HEAD commit. */
  readonly head: string
  /** The project's main checkout. */
  readonly main: boolean
  /**
   * `true` when the branch has commits of its own and all of them are on the
   * default branch (squash merges count), `undefined` when the adapter cannot
   * tell.
   */
  readonly integrated: boolean | undefined
  /**
   * `true` when the tree has changes that are not committed (untracked files
   * count), `undefined` or absent when the adapter cannot tell.
   */
  readonly dirty?: boolean | undefined
  /**
   * The branch the developer knows, when `branch` is not that. gtd sets it;
   * an adapter leaves it out.
   */
  readonly foreground?: string | undefined
  /** The branch's description; absent when it has none or the HEAD is detached. */
  readonly description?: string | undefined
  /** The `<feed>/<key>` of the item this worktree holds; absent when its branch carries no claim. */
  readonly claim?: string | undefined
  /** gtd owns this worktree: gtd made it, or its caller marked it. Only an owned worktree is removed when its process ends. */
  readonly owned?: boolean | undefined
}

/**
 * A watch's word that something may have changed. It carries no data: gtd
 * reads the snapshot again to learn what changed.
 */
export interface WatchHint {
  /** The project that may have changed; absent when any project may have. */
  readonly project?: string
}

/** How a main checkout's refresh ended. */
export type RefreshResult =
  | { readonly state: "ok" }
  | { readonly state: "stale"; readonly reason: string }

/** What is written on one branch. */
export interface BranchMarks {
  /** The branch's description. */
  readonly description?: string | undefined
  /** The `<feed>/<key>` of the claim on the branch. */
  readonly claim?: string | undefined
  /** `own` marked the branch. */
  readonly owned?: boolean | undefined
}

/** The worktrees adapter: which projects exist, and the worktrees of each. */
export interface WorktreesAdapter {
  /** Every project of the workspace. */
  readonly projects: () => Promise<readonly Project[]>
  /** Fails with an adapter error for a project id `projects` does not report. */
  readonly list: (project: string) => Promise<readonly Worktree[]>
  /**
   * A new worktree on the new branch `branch`, made from `base` (default: the
   * default branch). Returns the worktree's path. Without it, the dashboard
   * creates no worktree. `options.description` is the branch's description;
   * an adapter that ignores it drops the description.
   */
  readonly create?: (
    project: string,
    branch: string,
    base?: string,
    options?: { readonly description?: string },
  ) => Promise<string>
  /**
   * A new worktree on the existing branch `branch`. Returns the worktree's
   * path. Without it, Retry creates no worktree on a leftover branch.
   * `options.description` is written only when the branch has none.
   */
  readonly switch?: (
    project: string,
    branch: string,
    options?: { readonly description?: string },
  ) => Promise<string>
  /**
   * Whether `branch` has commits that are on no remote; `undefined` when there
   * is no such branch. Without it, Retry reuses no leftover.
   */
  readonly unpushed?: (project: string, branch: string) => Promise<boolean | undefined>
  /** Writes the claim `<feed>/<key>` on `branch`; it stays with the branch. Without it, gtd writes no claims. */
  readonly claim?: (project: string, branch: string, claim: string) => Promise<void>
  /** Marks the worktree on `branch` as owned by gtd; it stays with the branch. Without it, gtd marks no worktree. */
  readonly own?: (project: string, branch: string) => Promise<void>
  /** Drops the owned mark of `branch`. gtd calls it when it removes the branch's worktree. */
  readonly disown?: (project: string, branch: string) => Promise<void>
  /**
   * What `claim`, `own` and the branch description wrote on each local branch,
   * whether or not the branch has a worktree now. A worktree whose HEAD moved
   * to another branch keeps the marks of the branch gtd made it on only
   * through this. Without it, such a worktree holds no claim and is not owned.
   */
  readonly branches?: (project: string) => Promise<Readonly<Record<string, BranchMarks>>>
  /** The claims of the project's worktrees: a branch with a claim and no worktree claims nothing. */
  readonly claims?: (project: string) => Promise<readonly string[]>
  /**
   * Removes the worktree at `worktree` (its path) and, unless `keepBranch`, deletes its branch, and
   * returns when the removal is complete. Without `force`, it fails on a
   * dirty tree and keeps a branch that is not merged. Without it, the
   * dashboard removes no worktree.
   */
  readonly remove?: (
    project: string,
    worktree: string,
    options: { readonly force: boolean; readonly keepBranch?: boolean },
  ) => Promise<void>
  /**
   * Brings the project's main checkout up to date with its upstream, so that
   * `integrated` is told against a current default branch. It never resets or
   * rebases: what cannot be brought up to date is `stale`, with the reason.
   * Without it, gtd cleans against the main checkout as it is.
   */
  readonly refresh?: (project: string) => Promise<RefreshResult>
  /**
   * Hints while it is iterated, until gtd stops iterating. When the stream
   * ends or fails, gtd watches again and reads a full snapshot. Without it,
   * gtd reads the snapshot every `pollEvery`.
   */
  readonly watch?: () => AsyncIterable<WatchHint>
}

/**
 * The root OSC 7501 record of a pane: what the program in it last reported
 * about itself. Child records (with an `id`), `app` and `progress` are left out.
 */
export interface StatusRecord {
  /** `idle`, `working`, `done`, `blocked` or `error`; treat any other value as `idle`. */
  readonly state: string
  /** With `blocked`: `permission`, `question` or `auth`. */
  readonly kind?: string
  /** The program's title for itself. */
  readonly title?: string
  /** The program's status message. */
  readonly msg?: string
}

/** The state of one pane. */
export interface PaneStatus {
  /** The root OSC 7501 record, while the terminal keeps one. */
  readonly record: StatusRecord | undefined
  /** The pane's own command still runs. */
  readonly alive: boolean
  /** A process other than the pane's own command is in the foreground. */
  readonly busy: boolean
  /**
   * How the pane's command ended, `null` while it runs. A command killed by a
   * signal reports `128 + signal`: 130 for `SIGINT`, 143 for `SIGTERM`.
   */
  readonly exit: { readonly code: number } | null
}

/**
 * The terminal adapter: panes that run one command each. A handle is an
 * opaque string that gtd keeps across its own restarts.
 */
export interface TerminalAdapter {
  /**
   * Opens a new pane in the worktree with `argv` as the pane's own top
   * process, in the person's login-shell environment, with `env` applied
   * after the shell's startup files. The pane stays open after `argv` exits.
   * `options.title` is the worktree's name for the person, when it has one.
   * `options.space` is the project's space, when `projects.<p>.space` names one, or the
   * machine of a leg. `options.cwd` is the directory the pane opens in instead of the
   * worktree, which a leg's machine does not have.
   */
  readonly run: (
    project: string,
    worktree: string,
    argv: readonly string[],
    env: Readonly<Record<string, string>>,
    options?: {
      readonly title?: string
      readonly space?: PaneSpace
      readonly cwd?: string
    },
  ) => Promise<string>
  /**
   * Copies the directory `from` to `to` on the machine of `space`, whole or not at all, unless
   * `to` has the file `marker`. A `to` that starts with `~/` is below the home directory there.
   * Without it, no process of the box drives on another machine.
   */
  readonly copy?: (space: PaneSpace, from: string, to: string, marker: string) => Promise<void>
  /** `undefined` when the pane is gone: closed, or lost with its terminal. */
  readonly status: (handle: string) => Promise<PaneStatus | undefined>
  /** Closes the pane. */
  readonly close: (handle: string) => Promise<void>
  /** Brings the pane to the front of the person's terminal. */
  readonly focus?: (handle: string) => Promise<void>
  /** Hints, each a pane handle, that a pane's status may have changed. */
  readonly watch?: () => AsyncIterable<string>
}

/** One service of a worktree: a process, such as a dev server, that runs for it. */
export interface Service {
  /** Unique among the worktree's services. */
  readonly name: string
  /** Where the service answers; `undefined` when the adapter reports none. */
  readonly url: string | undefined
  /** Whether the service runs now. */
  readonly running: boolean
  /** Why the service failed; `undefined` when it did not fail. */
  readonly error: string | undefined
}

/** The services adapter: the services of each worktree. `worktree` is its path. */
export interface ServicesAdapter {
  /** The worktree's services, running or not; none when it has none. */
  readonly list: (project: string, worktree: string) => Promise<readonly Service[]>
  /** Starts the worktree's services. Fails when one of them does not start. */
  readonly up: (project: string, worktree: string) => Promise<void>
  /** Stops the worktree's services, and no other worktree's. */
  readonly down: (project: string, worktree: string) => Promise<void>
  /** The worktree holds a drive no more (a gate, a signal wait, its end): stops its running services unless they are held. */
  readonly idle?: (project: string, worktree: string) => Promise<void>
  /** Holds the worktree's services up (`true`), or releases the hold (`false`). */
  readonly hold?: (project: string, worktree: string, held: boolean) => Promise<void>
  /** Whether the worktree's services are held; `undefined` when they cannot be. */
  readonly held?: (project: string, worktree: string) => Promise<boolean | undefined>
}

/** One input of an action. */
export interface ActionField {
  /** The field's name; the key of its value. */
  readonly name: string
  /** `flag` is on or off, `select` takes one of `choices`, `text` takes any string. */
  readonly type: "flag" | "select" | "text"
  /** Whether the action needs a value for it. */
  readonly required: boolean
  /** With `select`: the values it accepts. */
  readonly choices?: readonly string[]
  /** What the field is for. */
  readonly help?: string
}

/** The worktree status an action is offered in; `any` offers it in every status. */
export type ActionStatus = "idle" | "needsYou" | "error" | "any"

/** One action offered for a worktree. */
export interface Action {
  /** Unique among the worktree's actions. */
  readonly id: string
  /** What the picker shows. */
  readonly label: string
  /** An action for `idle` is a start action: when it exits 0, gtd starts the driver. */
  readonly status: ActionStatus
  /** The inputs the action takes. */
  readonly fields: readonly ActionField[]
}

/**
 * A value for each field that was filled in: `true` for a flag that is on, a
 * string otherwise. A field that is absent was left empty.
 */
export type ActionValues = Readonly<Record<string, string | true>>

/**
 * The actions adapter only describes actions. gtd runs the argv as its own
 * child process, never in a pane and never through a shell.
 */
export interface ActionsAdapter {
  /** The actions of the worktree. */
  readonly list: (worktree: string) => Promise<readonly Action[]>
  /**
   * The action's command line. gtd has checked `values` against the fields;
   * each value must reach the action unchanged.
   */
  readonly argv: (worktree: string, id: string, values: ActionValues) => Promise<readonly string[]>
}

/** How urgently a notification reaches a person. */
export type NotificationPriority = "high" | "default" | "low"

/** What a notification is about: a worktree or workspace condition, a note, a reaction or a job notice. */
export type NotificationKind =
  | "needsYou"
  | "error"
  | "feedFailing"
  | "configError"
  | "mainStale"
  | "note"
  | "reaction"
  | "notice"

/** One message to a person's phone. */
export interface Notification {
  /** gtd's own: no key is published twice. An adapter may ignore it. */
  readonly key: string
  /** What the notification is about. */
  readonly kind: NotificationKind
  /** The notification's title. */
  readonly title: string
  /** The notification's text. */
  readonly body: string
  /** Where a tap leads: the worktree on the dashboard. */
  readonly url: string | undefined
  /** How urgent it is. */
  readonly priority: NotificationPriority
  /** Only this device, for a test notification. An adapter that ignores it sends to every device. */
  readonly endpoint?: string
}

/** A browser's Web Push subscription, as `PushManager.subscribe` returns it in JSON. */
export interface PushSubscription {
  /** The push service URL. */
  readonly endpoint: string
  /** The keys the push service encrypts with. */
  readonly keys: { readonly p256dh: string; readonly auth: string }
}

/** The kinds a device chose; `note` and `reaction` always reach every device. */
export type DeviceKind = Exclude<NotificationKind, "note" | "reaction" | "notice">

/** One device that receives notifications. */
export interface DeviceSubscription {
  /** The browser's subscription. */
  readonly subscription: PushSubscription
  /** The kinds the device chose. */
  readonly kinds: readonly DeviceKind[]
  /** The tailnet login of the person, or `-` when gtd cannot know it. */
  readonly login: string
  /** The platform the browser reports (`iOS Safari`, `Android Chrome`, …). */
  readonly platform?: string
}

/** What a device reports back: the last push failure (never keys or the full endpoint). */
export interface DeviceState {
  /** The kinds the device chose. */
  readonly kinds: readonly DeviceKind[]
  /** The platform the browser reports. */
  readonly platform?: string
  /** The last push failure, when there was one. */
  readonly failure?: {
    readonly host: string
    readonly status: number | null
    readonly message: string
    readonly since: string
  }
  /** The same permanent failure for too long: the person must subscribe again. */
  readonly broken?: boolean
}

/** The notifications adapter: delivers what gtd publishes, to the devices it keeps. */
export interface NotificationsAdapter {
  /** Called once when the supervisor starts. */
  readonly init: (options: { readonly stateDirectory: string }) => Promise<void> | void
  /** The VAPID public key (URL-safe base64) the browser subscribes with. */
  readonly publicKey: () => Promise<string> | string
  /** Keeps the device; a second call with the same endpoint replaces the old record. */
  readonly subscribe: (device: DeviceSubscription) => Promise<void> | void
  /** Forgets the device. */
  readonly unsubscribe: (endpoint: string) => Promise<void> | void
  /** The device's kinds, or `undefined` when the adapter does not know the endpoint. */
  readonly device: (endpoint: string) => Promise<DeviceState | undefined> | DeviceState | undefined
  /** Resolves once delivered; fails with an adapter error. */
  readonly publish: (notification: Notification) => Promise<void>
  /** Why the adapter cannot send at all, or `undefined`. While there is one, gtd publishes nothing. */
  readonly problem?: () => string | undefined
}
