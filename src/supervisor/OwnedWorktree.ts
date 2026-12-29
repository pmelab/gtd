import {
  isAdapterFailure,
  type BranchMarks,
  type ServicesAdapter,
  type TerminalAdapter,
  type Worktree,
  type WorktreesAdapter,
  type WorkspaceSettings,
} from "../workspace/index.js"
import { spaceOf, servedSpaces } from "./Machines.js"

// The one place that knows `<b>` and `gtd/<b>` are one branch: adapters only ever see `<b>`.
const PREFIX = "gtd/"

/** `<b>` for a branch `gtd/<b>`; any other branch as is. */
export const userBranch = <B extends string | undefined>(branch: B): B =>
  (branch?.startsWith(PREFIX) === true ? branch.slice(PREFIX.length) : branch) as B

/** The other branch of the pair: `gtd/<b>` for `<b>`, `<b>` for `gtd/<b>`. */
export const partnerBranch = (branch: string): string =>
  branch.startsWith(PREFIX) ? userBranch(branch) : `${PREFIX}${branch}`

/** The worktree on `<b>`, or on `gtd/<b>` once its process moved there. */
export const worktreeOn = (worktrees: readonly Worktree[], branch: string): Worktree | undefined =>
  worktrees.find((w) => w.branch !== undefined && userBranch(w.branch) === branch)

// A worktree on `gtd/<b>` with what is written on `<b>`.
const withMarks = (w: Worktree, user: string, marks: BranchMarks): Worktree => {
  const description = w.description ?? marks.description
  const claim = w.claim ?? marks.claim
  return {
    ...w,
    foreground: user,
    ...(description !== undefined ? { description } : {}),
    ...(claim !== undefined ? { claim } : {}),
    ...(w.owned === true || marks.owned === true ? { owned: true } : {}),
  }
}

/**
 * The adapter as core reads it: a worktree on `gtd/<b>` has the claim, the
 * owned mark and the description written on `<b>`, and shows as `<b>` while
 * `<b>` exists.
 */
export const userView = (adapter: WorktreesAdapter): WorktreesAdapter => {
  const list = async (project: string): Promise<readonly Worktree[]> => {
    const listed = await adapter.list(project)
    if (adapter.branches === undefined || !listed.some((w) => w.branch !== userBranch(w.branch)))
      return listed
    const branches = await adapter.branches(project)
    return listed.map((w) => {
      const user = userBranch(w.branch)
      const marks = user === w.branch ? undefined : branches[user!]
      return marks === undefined ? w : withMarks(w, user!, marks)
    })
  }
  return Object.assign(Object.create(adapter) as WorktreesAdapter, { list })
}

/** The owned mark goes with the worktree: a later worktree on `<b>` is a person's. */
export const disown = async (
  worktrees: WorktreesAdapter,
  project: string,
  worktree: Worktree,
): Promise<void> => {
  if (worktree.branch !== undefined) await worktrees.disown?.(project, userBranch(worktree.branch))
}

/** The `nameWorktree` hook's answer, checked. */
export const nameBy = async (
  hook: (text: string, context: { project: string }) => Promise<unknown>,
  text: string,
  project: string,
): Promise<{ branch: string; description: string }> => {
  const name = (await hook(text, { project })) as { branch?: unknown; description?: unknown }
  if (typeof name?.branch !== "string" || typeof name.description !== "string")
    throw new Error("the nameWorktree hook returned no branch and description")
  return { branch: name.branch, description: name.description }
}

export interface OwnedWorktreeOptions {
  readonly base?: string
  readonly description?: string
  /** The path of a free worktree on the branch, taken as it is. */
  readonly reuse?: string
  /** The `<feed>/<key>` the worktree holds. */
  readonly claim?: string
}

/**
 * A worktree gtd owns on `branch`: `reuse`, else the leftover branch when it
 * has no unpushed commits, else a new one. Marked owned, claimed, services up.
 * Fails before it has a path; `failure` is why the services did not come up.
 */
export const ownedWorktree = async (
  deps: { readonly worktrees: WorktreesAdapter; readonly services: ServicesAdapter },
  project: string,
  branch: string,
  options: OwnedWorktreeOptions = {},
): Promise<{ path: string; failure?: string }> => {
  const { worktrees } = deps
  const described =
    options.description === undefined ? undefined : { description: options.description }
  let path = options.reuse
  if (path === undefined) {
    if (worktrees.create === undefined)
      throw new Error("the worktrees adapter creates no worktrees")
    const leftover =
      worktrees.switch !== undefined &&
      worktrees.unpushed !== undefined &&
      (await worktrees.unpushed(project, branch)) === false
    path = leftover
      ? await worktrees.switch!(project, branch, described)
      : await worktrees.create(project, branch, options.base, described)
    await worktrees.own?.(project, branch)
  }
  if (options.claim !== undefined) await worktrees.claim!(project, branch, options.claim)
  try {
    await deps.services.up(project, path)
    return { path }
  } catch (error) {
    return {
      path,
      failure: isAdapterFailure(error) || error instanceof Error ? error.message : String(error),
    }
  }
}

/**
 * The terminal with each pane titled by its worktree's description, `<b>`'s
 * on `gtd/<b>`, and opened on the rex server of the project's machine when it has one.
 */
export const titledTerminal = (
  terminal: TerminalAdapter,
  worktrees: WorktreesAdapter,
  settings: () => WorkspaceSettings = () => ({}),
): TerminalAdapter =>
  Object.assign(Object.create(terminal) as TerminalAdapter, {
    run: async (
      project: string,
      worktree: string,
      argv: readonly string[],
      env: Readonly<Record<string, string>>,
      options: Parameters<TerminalAdapter["run"]>[4] = {},
    ) => {
      const listed = await worktrees.list(project).catch(() => [])
      const title = listed.find((w) => w.path === worktree)?.description
      const space = servedSpaces(settings()).get(spaceOf(settings(), project))
      return terminal.run(project, worktree, argv, env, {
        ...(title === undefined ? {} : { title }),
        ...(space?.rex === undefined
          ? {}
          : { space: { name: space.name, machine: space.machine, rex: space.rex } }),
        // A leg's pane opens on its own machine.
        ...options,
      })
    },
  })
