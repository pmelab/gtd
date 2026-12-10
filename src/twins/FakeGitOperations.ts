import { Effect, Option } from "effect"
import type { GitOperations, GitReaderOperations, GitWriterOperations } from "../platform/index.js"
import type { GitWrite } from "../step/index.js"
import { RUN_LOG_DIR } from "../emit/index.js"
import { InMemRepo } from "./InMemRepo.js"

const tryCatch = <A>(fn: () => A): Effect.Effect<A, Error> =>
  Effect.try({
    try: fn,
    catch: (e) => (e instanceof Error ? e : new Error(String(e))),
  })

const makeGitReaderOps = (repo: InMemRepo, root: string): GitReaderOperations => ({
  hasCommits: () => Effect.succeed(repo.hasCommits()),

  lastCommitSubject: (ref?: string) => {
    const subject = repo.lastCommitSubject(ref)
    return subject !== null ? Effect.succeed(subject) : Effect.fail(new Error("No commits"))
  },

  lastCommitMessage: (ref?: string) => {
    const message = repo.lastCommitMessage(ref)
    return message !== null ? Effect.succeed(message) : Effect.fail(new Error("No commits"))
  },

  currentBranch: () => Effect.succeed(Option.some(repo.branchName())),

  listRefs: (prefix: string) => Effect.succeed(repo.listRefs(prefix)),

  resolveRef: (ref: string) => {
    const hash = repo.resolveRef(ref)
    return hash !== null
      ? Effect.succeed(hash)
      : Effect.fail(new Error(`Cannot resolve ref: ${ref}`))
  },

  readFileAtRef: (ref: string, path: string) => {
    const content = repo.fileAtRef(ref, path)
    return content !== null
      ? Effect.succeed(content)
      : Effect.fail(new Error(`path not found at ${ref}: ${path}`))
  },

  readRefOption: (ref: string) => {
    // Live `rev-parse --verify` echoes a bare 40-hex id even when no such object exists.
    if (/^[0-9a-f]{40}$/.test(ref)) return Effect.succeed(Option.some(ref))
    const hash = repo.resolveRef(ref)
    return Effect.succeed(hash !== null ? Option.some(hash) : Option.none<string>())
  },

  isAncestor: (a: string, b: string) => Effect.succeed(repo.isAncestor(a, b)),

  mergeBase: (a: string, b: string) => {
    const hash = repo.mergeBase(a, b)
    return Effect.succeed(hash !== null ? Option.some(hash) : Option.none<string>())
  },

  // The fake has no remote, so real git's fallback is the only answer.
  defaultBranch: () => Effect.succeed("main"),

  topLevel: () => Effect.succeed(root),

  /**
   * The fake models a single worktree only (`GitTierCapabilities.linkedWorktrees`
   * is false for this tier), so this is simply `${root}/.git` — real git's
   * per-worktree distinction (a linked worktree's own `.git/worktrees/<name>`)
   * has no in-memory counterpart to model.
   */
  gitDir: () => Effect.succeed(`${root}/.git`),

  // The fake models a single worktree, so the common dir is the same as the
  // per-worktree one — there is no sibling worktree for it to differ from.
  gitCommonDir: () => Effect.succeed(`${root}/.git`),

  commitHistory: (base?: string, head?: string) => Effect.succeed(repo.commitHistory(base, head)),

  subjectHistory: (pageSize: number, skip: number, head?: string) =>
    Effect.succeed(repo.subjectHistory(pageSize, skip, head)),

  changedPaths: (base?: string) => Effect.succeed(repo.changedPathsWorktree(base)),

  untrackedPaths: () => Effect.succeed(repo.untrackedPaths()),

  stagedPaths: () => Effect.succeed(repo.stagedPaths()),

  diffPaths: (base: string, tip: string) => tryCatch(() => repo.diffPaths(base, tip)),

  // The identity `GitTiers`' live tier configures; the fake commits as no one in particular.
  authorIdent: () => Effect.succeed(Option.some({ name: "Test", email: "test@test.com" })),
})

const failOn = (output: string | undefined): void => {
  if (output !== undefined) throw new Error(output)
}

const makeGitWriterOps = (repo: InMemRepo): GitWriterOperations => ({
  commitAllWithPrefix: (prefix: string) => tryCatch(() => failOn(repo.commitAllWithPrefix(prefix))),
  softResetTo: (ref: string) => tryCatch(() => repo.softResetTo(ref)),
  commitAsIs: (message: string) => tryCatch(() => failOn(repo.commitAsIs(message))),
  discardPending: () => tryCatch(() => repo.discardPending()),
  updateRef: (ref: string, hash: string) => tryCatch(() => repo.updateRef(ref, hash)),
  deleteRef: (ref: string) => tryCatch(() => repo.deleteRef(ref)),
  mixedResetTo: (ref: string) => tryCatch(() => repo.mixedResetTo(ref)),
  hardResetTo: (ref: string) => tryCatch(() => repo.hardResetTo(ref)),
  applyWrites: (writes) => Effect.suspend(() => applyWrites(repo, writes)),
})

/** A busy lock meets the first write: the retry lines it prints, and git's error once every try is spent. */
const busyLock = (repo: InMemRepo): { readonly log: string; readonly error?: string } => {
  const busy = repo.busyLock
  if (busy === undefined) return { log: "" }
  repo.busyLock = undefined
  let log = ""
  for (let n = 2; n <= Math.min(busy.failures + 1, 5); n++) {
    log += `gtd: git lock busy: ${busy.path}, retry ${n} of 5\n`
  }
  return busy.failures >= 5
    ? { log, error: `fatal: Unable to create '${busy.path}': File exists.` }
    : { log }
}

/** `--no-verify`: no seeded hook runs. */
const withoutHooks = <A>(repo: InMemRepo, commit: () => A): A => {
  const { hookRejection, hookStages } = repo
  repo.hookRejection = undefined
  repo.hookStages = undefined
  try {
    return commit()
  } finally {
    repo.hookRejection = hookRejection
    repo.hookStages = hookStages
  }
}

/** `undefined` on success, else what git prints; a thrown error is git's `fatal:`. */
// fallow-ignore-next-line complexity
const applyOne = (
  repo: InMemRepo,
  w: GitWrite,
  note: (line: string) => void,
): string | undefined => {
  switch (w.kind) {
    case "commitAll": {
      if (w.exit !== true) repo.removeDir(RUN_LOG_DIR)
      const message = w.exit === true ? repo.withExit(w.message) : w.message
      return w.noHooks === true
        ? withoutHooks(repo, () => repo.commitAllWithPrefix(message))
        : repo.commitAllWithPrefix(message)
    }
    case "commitPath":
      return repo.commitPath(w.path, w.message)
    case "commitClean":
      return repo.commitClean(w.message, w.files)
    case "discardPending":
      repo.discardPending()
      return undefined
    case "updateRef":
      repo.updateRef(w.ref, w.target)
      return undefined
    case "deleteRef":
      repo.deleteRef(w.ref)
      return undefined
    case "mixedReset":
      repo.mixedResetTo(w.ref)
      return undefined
    case "hardReset":
      repo.hardResetTo(w.ref)
      return undefined
    case "switchBranch":
      repo.switchBranchTo(w.branch, w.start)
      return undefined
    case "switchTo":
      repo.switchTo(w.branch)
      return undefined
    case "switchBack":
      try {
        repo.switchTo(w.branch)
      } catch {
        note(
          `gtd: pending changes keep HEAD off ${w.branch}; switch to it once they are committed or stashed\n`,
        )
      }
      return undefined
    case "deleteBranch":
      repo.deleteBranch(w.branch)
      return undefined
    case "pushRef": {
      const failure = repo.pushRef(w.remote, w.ref)
      return failure === undefined
        ? undefined
        : `${failure}\ngtd: pushing ${w.ref} failed — retry: git push --force '${w.remote}' '${w.ref}:${w.ref}'`
    }
    case "fetchHistory": {
      const fetched = repo.fetchHistory(w.remote)
      if ("error" in fetched) return fetched.error
      note(`${fetched.arrived} history refs arrived\n`)
      return undefined
    }
    case "ship":
      return repo.shipCommit(w.branch, w.parent, w.shipMessage, w.message)
  }
}

const applyWrites = (
  repo: InMemRepo,
  writes: ReadonlyArray<GitWrite>,
): Effect.Effect<string, Error> => {
  const busy = writes.length === 0 ? { log: "" } : busyLock(repo)
  let log = busy.log
  if (busy.error !== undefined) return Effect.fail(new Error(`${log}${busy.error}`))
  for (const write of writes) {
    let failure: string | undefined
    try {
      failure = applyOne(repo, write, (line) => {
        log += line
      })
    } catch (e) {
      failure = `fatal: ${e instanceof Error ? e.message : String(e)}`
    }
    if (failure !== undefined) return Effect.fail(new Error(`${log}${failure}`.trim()))
  }
  return Effect.succeed(log)
}

/**
 * The in-memory tier's `GitOperations` — reader + writer,
 * backed by one `InMemRepo`. `root` (default `/repo`, matching
 * `GitTiers.ts`'s `IN_MEM_ROOT`) is only consumed by `topLevel`/`gitDir` — no
 * other operation cares where the fake's worktree "lives".
 */
export const fakeGitOperations = (repo: InMemRepo, root = "/repo"): GitOperations => ({
  ...makeGitReaderOps(repo, root),
  ...makeGitWriterOps(repo),
})
