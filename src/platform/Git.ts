import { Context, Effect, Layer, Option, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { Host } from "./Host.js"
import type { GitWrite } from "../step/index.js"
import { applyGitWrites } from "./NodeGitWrites.js"
import { copyIndexToScratch, removeScratch } from "./NodeSync.js"

export interface GitReaderOperations {
  readonly lastCommitSubject: (ref?: string) => Effect.Effect<string, Error>
  /** Full commit message (subject + body) of `ref` (default HEAD) — keeps the body, unlike `lastCommitSubject`. */
  readonly lastCommitMessage: (ref?: string) => Effect.Effect<string, Error>
  /** The checked-out branch's name; `Option.none` on a detached HEAD (never fails). */
  readonly currentBranch: () => Effect.Effect<Option.Option<string>, Error>
  /**
   * Refs under `prefix`, newest tip committer date first (`date` is ISO 8601
   * strict); `[]` when none.
   */
  readonly listRefs: (prefix: string) => Effect.Effect<
    ReadonlyArray<{
      readonly ref: string
      readonly hash: string
      readonly date: string
    }>,
    Error
  >
  readonly hasCommits: () => Effect.Effect<boolean, Error>
  readonly resolveRef: (ref: string) => Effect.Effect<string, Error>
  /** The ref's hash if it resolves, `Option.none` if it doesn't exist (never fails). Used to read the retained-history ref. */
  readonly readRefOption: (ref: string) => Effect.Effect<Option.Option<string>, Error>
  /** Never fails (a non-zero exit reports `false`). */
  readonly isAncestor: (a: string, b: string) => Effect.Effect<boolean, Error>
  /** The best common ancestor of `a` and `b`; `Option.none` when they share none or either does not resolve (never fails). */
  readonly mergeBase: (a: string, b: string) => Effect.Effect<Option.Option<string>, Error>
  /** `origin`'s default branch (`origin/main`, say) when the remote names one, else `main`. */
  readonly defaultBranch: () => Effect.Effect<string, Error>
  readonly topLevel: () => Effect.Effect<string, Error>
  /**
   * The absolute, per-worktree git directory — not derived from
   * `Host.root + "/.git"`, since a linked worktree's `.git` is a FILE pointing
   * elsewhere, and two worktrees looping concurrently must never collide on
   * one file.
   */
  readonly gitDir: () => Effect.Effect<string, Error>
  /**
   * The absolute git COMMON directory — shared by every linked worktree of
   * one clone, unlike `gitDir` above. A commit hash or blob id means the
   * same thing in every worktree, so caches keyed on one (`gtd-cache/` under
   * this directory) are deliberately shared rather than duplicated per
   * worktree.
   */
  readonly gitCommonDir: () => Effect.Effect<string, Error>
  /**
   * First-parent history from `base..head` (or through `head` if no base),
   * oldest→newest; `head` defaults to `"HEAD"`. Pass a resolved hash to walk a
   * head other than the literal `HEAD`.
   * `touched` lists the paths the commit's name-status diff mentions, from
   * the same git invocation; `date` is its ISO 8601 committer date;
   * `mergeParent` is a merge's second parent.
   */
  readonly commitHistory: (
    base?: string,
    head?: string,
  ) => Effect.Effect<
    ReadonlyArray<{
      readonly hash: string
      readonly date: string
      readonly message: string
      readonly touched: ReadonlyArray<string>
      readonly mergeParent?: string
    }>,
    Error
  >
  /**
   * `{ hash, subject }` pairs, first-parent, for one PAGE of history: `skip`
   * commits are dropped and at most `pageSize` kept, walking backward from
   * `head` (default `"HEAD"`) newest-first before the kept page is reversed
   * to oldest→newest — the same selection `git log --skip --max-count
   * --reverse` makes. No commit body or diff is read, which is the point:
   * `Edge.ts` uses this to find an episode's boundary commit without paying
   * for `commitHistory`'s `%B`/`--name-status` over the whole repository.
   * `pageSize` may be non-finite (e.g. `Infinity`) for an unbounded page —
   * the whole history from `skip` onward, with no `--max-count` at all.
   */
  readonly subjectHistory: (
    pageSize: number,
    skip: number,
    head?: string,
  ) => Effect.Effect<ReadonlyArray<{ readonly hash: string; readonly subject: string }>, Error>
  /** Fails when the path doesn't exist at `ref` — a caller expecting that (e.g. the review sign-off gate) handles it with an explicit `catch`. */
  readonly readFileAtRef: (ref: string, path: string) => Effect.Effect<string, Error>
  /**
   * Pending working-tree changes vs `base` (default `HEAD`), as
   * `{path, status}` pairs: tracked diff unioned with untracked files.
   *
   * An untracked path is classified by CONTENT against `base`, not the index:
   * the index's view calls a present-but-untracked file `D` whenever it
   * doesn't match the working tree. A REAL deletion still reports `D` — it is
   * absent from the untracked list, so the tracked diff's own `D` stands.
   */
  readonly changedPaths: (
    base?: string,
  ) => Effect.Effect<ReadonlyArray<{ readonly path: string; readonly status: string }>, Error>
  /** Untracked, non-ignored paths. */
  readonly untrackedPaths: () => Effect.Effect<ReadonlyArray<string>, Error>
  /**
   * The index vs `HEAD`, as `{path, status}` pairs — what a commit would carry
   * that `changedPaths` misses when the worktree reverted a staged edit. Empty
   * before the first commit.
   */
  readonly stagedPaths: () => Effect.Effect<
    ReadonlyArray<{ readonly path: string; readonly status: string }>,
    Error
  >
  /**
   * Paths whose content differs between the trees of `base` and `tip`: added,
   * modified and deleted alike; a rename reports both paths (no rename
   * detection); a submodule pointer change reports the submodule path whatever
   * `diff.ignoreSubmodules` or `.gitmodules` `ignore` say. Repo-root-relative
   * whatever the cwd or `diff.relative` config; never reads the index or the
   * working tree. Fails when either side does not resolve.
   */
  readonly diffPaths: (base: string, tip: string) => Effect.Effect<ReadonlyArray<string>, Error>
  /** `git var GIT_AUTHOR_IDENT`'s name and email; `None` when git has no identity. */
  readonly authorIdent: () => Effect.Effect<Option.Option<AuthorIdent>, Error>
}

export type AuthorIdent = { readonly name: string; readonly email: string }

export interface GitWriterOperations {
  /**
   * `git add -A` then commit. `--allow-empty` is load-bearing: the machine
   * emits a fixed subject even on a clean tree, and neither that nor an
   * empty feedback-fixing commit must throw "nothing to commit". `message`
   * may carry a trailing `Gtd-Cost:` trailer body — `-m` preserves embedded
   * newlines verbatim.
   */
  readonly commitAllWithPrefix: (message: string) => Effect.Effect<void, Error>
  /**
   * `git reset --soft <ref>` — moves HEAD (and only HEAD; index/worktree stay
   * put). No current caller: it was the first half of the now-removed squash
   * finale, kept on the port deliberately rather than deleted, since it's a
   * plain, reusable git primitive a future edge concern may need again.
   */
  readonly softResetTo: (ref: string) => Effect.Effect<void, Error>
  /**
   * Commits whatever is CURRENTLY STAGED, without an implicit `git add` first
   * (unlike `commitAllWithPrefix`). No current caller: it paired with
   * `softResetTo` as the squash finale's second half (re-committing the
   * pre-reset index verbatim); kept for the same reason `softResetTo` is.
   * Retries once without the pre-commit hook, same as `commitAllWithPrefix`.
   */
  readonly commitAsIs: (message: string) => Effect.Effect<void, Error>
  /**
   * Discards every pending change, tracked or untracked, by staging first
   * (`git add -A`) so the hard reset also drops untracked survivors. No
   * current caller: it discarded the squash finale's leftover
   * message-template file after `commitAsIs` landed; kept for the same
   * reason `softResetTo` is.
   */
  readonly discardPending: () => Effect.Effect<void, Error>
  readonly updateRef: (ref: string, hash: string) => Effect.Effect<void, Error>
  /** Idempotent: deleting a missing ref is a no-op. */
  readonly deleteRef: (ref: string) => Effect.Effect<void, Error>
  /** Used by `gtd abandon`'s reset. */
  readonly mixedResetTo: (ref: string) => Effect.Effect<void, Error>
  readonly hardResetTo: (ref: string) => Effect.Effect<void, Error>
  /**
   * Applies `writes` in order, stopping at the first that fails. Succeeds
   * with what gtd reports along the way (a busy lock's retries, a branch it
   * stayed off); fails with that report and git's own output.
   */
  readonly applyWrites: (writes: ReadonlyArray<GitWrite>) => Effect.Effect<string, Error>
}

export interface GitOperations extends GitReaderOperations, GitWriterOperations {}

const splitNul = (out: string): Array<string> => out.split("\0").filter((s) => s.length > 0)

/**
 * Parse a `git diff --name-status -z` token stream into `{ path, status }`
 * pairs. Statuses are identified by POSITION, never shape, so a file legally
 * named e.g. `M` is never misread as a status token. A rename/copy status is
 * followed by two paths; expanded into a deletion of the old one and an
 * addition of the new one.
 */
const parseNameStatus = (
  tokens: ReadonlyArray<string>,
): Array<{ path: string; status: string }> => {
  const result: Array<{ path: string; status: string }> = []
  let i = 0
  while (i < tokens.length) {
    const status = tokens[i]!
    i += 1
    if (status.startsWith("R") || status.startsWith("C")) {
      const oldPath = tokens[i]
      const newPath = tokens[i + 1]
      i += 2
      if (oldPath !== undefined) result.push({ path: oldPath, status: "D" })
      if (newPath !== undefined) result.push({ path: newPath, status: "A" })
    } else {
      const path = tokens[i]
      i += 1
      if (path !== undefined) result.push({ path, status: status[0]! })
    }
  }
  return result
}

/**
 * `git log -z --format=…` NUL-terminates the commit entry in place of the
 * blank line before its diff, and (when a diff follows) still emits that
 * blank line's own newline byte literally. Both are seam artifacts, not diff
 * data — stripped here before `splitNul`/`parseNameStatus`.
 */
const stripCommitSeam = (tail: string): string => {
  const afterNul = tail.startsWith("\x00") ? tail.slice(1) : tail
  return afterNul.startsWith("\n") ? afterNul.slice(1) : afterNul
}

type GitExec = (...args: [string, ...Array<string>]) => Effect.Effect<string, Error>

// Unbounded argv throws E2BIG synchronously (a defect), so path lists are chunked.
const ARGV_CHUNK = 500
const chunked = <T>(items: ReadonlyArray<T>): Array<ReadonlyArray<T>> => {
  const out: Array<ReadonlyArray<T>> = []
  for (let i = 0; i < items.length; i += ARGV_CHUNK) out.push(items.slice(i, i + ARGV_CHUNK))
  return out
}

/**
 * `path → blob object id` at `ref`; a path absent from the map doesn't exist
 * there. An unresolvable `ref` (an empty repo) yields an empty map, so every
 * candidate reads as "not at `ref`".
 */
const blobsAtRef = (
  exec: GitExec,
  ref: string,
  paths: ReadonlyArray<string>,
): Effect.Effect<Map<string, string>, Error> =>
  Effect.forEach(
    chunked(paths),
    (chunk) =>
      exec("git", "ls-tree", "-r", "-z", ref, "--", ...chunk).pipe(
        Effect.catch(() => Effect.succeed("")),
      ),
    { concurrency: 1 },
  ).pipe(
    Effect.map((outs) => {
      const blobs = new Map<string, string>()
      for (const entry of outs.flatMap(splitNul)) {
        const tab = entry.indexOf("\t")
        if (tab === -1) continue
        const [, type, oid] = entry.slice(0, tab).split(" ")
        if (type === "blob" && oid !== undefined) blobs.set(entry.slice(tab + 1), oid)
      }
      return blobs
    }),
  )

/**
 * `path → object id` for every path's CURRENT bytes, in one call. An empty map
 * on failure, so every candidate reads as "differs" — the safe direction,
 * since a file that EXISTS must never be reported deleted.
 *
 * NEVER add `--no-filters`: these ids are comparable with `git ls-tree`'s only
 * because hash-object applies the repo's own clean filters, and without them a
 * `text=auto` repo's untouched CRLF file reports `M`, flipping a clean
 * sign-off onto the feedback edge. Both tiers pin this.
 *
 * A symlink is the residual inexactness: hash-object hashes the target's
 * content rather than the link text, and reads as `M`, never `D`.
 */
const hashObjects = (
  exec: GitExec,
  paths: ReadonlyArray<string>,
): Effect.Effect<Map<string, string>, Error> =>
  Effect.forEach(
    chunked(paths),
    (chunk) =>
      exec("git", "hash-object", "--", ...chunk).pipe(
        Effect.map((out) =>
          out
            .trim()
            .split("\n")
            .map((oid, i) => [chunk[i] ?? "", oid.trim()] as const),
        ),
      ),
    { concurrency: 1 },
  ).pipe(
    Effect.map((entries) => new Map(entries.flat())),
    Effect.catch(() => Effect.succeed(new Map<string, string>())),
  )

/**
 * Classify every untracked path against `ref`'s tree, by CONTENT: not at
 * `ref` → `A`; different bytes → `M`; identical bytes → no entry. The latter
 * two exist because "untracked" does not mean "new": against a `ref` older
 * than HEAD, a path can be absent from the index yet already present in
 * `ref`'s tree with the same or different bytes. "Different bytes" goes
 * through `hashObjects`'s clean filters, matching how git itself
 * decides it, so an untouched `text=auto` file is never over-reported `M`.
 */
const classifyUntracked = (
  exec: GitExec,
  ref: string,
  untrackedPaths: ReadonlyArray<string>,
): Effect.Effect<Array<{ path: string; status: string }>, Error> =>
  Effect.gen(function* () {
    const atRef = yield* blobsAtRef(exec, ref, untrackedPaths)
    const candidates = untrackedPaths.filter((path) => atRef.has(path))
    const onDisk =
      candidates.length === 0 ? new Map<string, string>() : yield* hashObjects(exec, candidates)
    return untrackedPaths.flatMap((path) => {
      const at = atRef.get(path)
      if (at === undefined) return [{ path, status: "A" }]
      return onDisk.get(path) === at ? [] : [{ path, status: "M" }]
    })
  })

/**
 * Run a command and return its stdout — FAILING on a non-zero exit code with
 * the command line and stderr in the error message. Ignoring exit codes
 * used to make gtd report success on rejected commits and lose files whose
 * quoted paths broke a swallowed `git add`. Callers that expect a probe to
 * fail handle it with an explicit `catch`.
 */
const run = (root: string, ...args: [string, ...Array<string>]) =>
  runWithEnv(root, undefined, ...args)

const runWithEnv = (
  root: string,
  env: Record<string, string> | undefined,
  ...args: [string, ...Array<string>]
): Effect.Effect<string, Error, ChildProcessSpawner.ChildProcessSpawner> =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const [command, ...rest] = args
      const process = yield* spawner.spawn(
        // Not detached: the spawner SIGTERMs a detached child's whole group once it
        // exits, which would kill a git hook's background job.
        ChildProcess.make(command, rest, {
          cwd: root,
          ...(env === undefined ? {} : { env, extendEnv: true }),
          stdout: "pipe",
          stderr: "pipe",
          detached: false,
        }),
      )
      const collect = (stream: typeof process.stdout) =>
        stream.pipe(Stream.decodeText(), Stream.mkString)
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [collect(process.stdout), collect(process.stderr), process.exitCode],
        { concurrency: "unbounded" },
      )
      if (exitCode !== 0) {
        return yield* Effect.fail(
          new Error(`${args.join(" ")} failed (exit ${exitCode}): ${stderr.trim()}`),
        )
      }
      return stdout
    }),
  ).pipe(Effect.mapError((e) => (e instanceof Error ? e : new Error(String(e)))))

/**
 * Same shape as `Commentary.ts`'s `GtdError` (a `message` plus remediation
 * `detail` lines, duck-typed by its `renderFailure`) — a LOCAL class rather
 * than importing `GtdError` itself: `platform` may not depend on root
 * (no outward target in `.fallowrc.json`'s `boundaries`), and `Git.ts` moved
 * here with it.
 */
export class InvalidRefError extends Error {
  readonly detail: readonly string[]

  constructor(message: string, detail: readonly string[] = []) {
    super(message)
    this.name = "InvalidRefError"
    this.detail = detail
  }
}

/**
 * `resolveRef`'s validation for when `git rev-parse --verify <ref>` exits
 * zero but its stdout isn't a 40-hex-char hash — a corrupted ref, not a
 * missing one. A separate pure function so this rare branch is unit-testable
 * without a real git repository contriving the condition.
 */
export const resolvedRefOrCorrupted = (
  ref: string,
  hash: string,
): Effect.Effect<string, InvalidRefError> =>
  /^[0-9a-f]{40}$/.test(hash)
    ? Effect.succeed(hash)
    : Effect.fail(new InvalidRefError(`Invalid ref: ${ref}`, [`ref: ${ref}`]))

const makeGitImpl = (
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
  root: string,
): GitOperations => {
  const exec = (...args: [string, ...Array<string>]) =>
    run(root, ...args).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner))

  // `git diff` refreshes the index under `index.lock` whatever GIT_OPTIONAL_LOCKS says, which
  // could fail a landing; a private copy takes that write instead.
  const readOnlyDiff = (...args: [string, ...Array<string>]) =>
    Effect.acquireUseRelease(
      exec("git", "rev-parse", "--path-format=absolute", "--git-path", "index").pipe(
        Effect.map((out) => copyIndexToScratch(out.trim())),
      ),
      ({ copy }) =>
        runWithEnv(root, { GIT_INDEX_FILE: copy }, ...args).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        ),
      ({ dir }) => Effect.sync(() => removeScratch(dir)),
    )

  return {
    lastCommitSubject: (ref = "HEAD") =>
      exec("git", "log", "-1", "--pretty=%s", "--end-of-options", ref).pipe(
        Effect.map((s) => s.trim()),
      ),

    lastCommitMessage: (ref = "HEAD") =>
      exec("git", "log", "-1", "--pretty=%B", "--end-of-options", ref).pipe(
        Effect.map((s) => s.trim()),
      ),

    currentBranch: () =>
      exec("git", "symbolic-ref", "--quiet", "--short", "HEAD").pipe(
        Effect.map((s) => s.trim()),
        Effect.map((name) => Option.some(name)),
        Effect.catch(() => Effect.succeed(Option.none<string>())),
      ),

    listRefs: (prefix: string) =>
      exec(
        "git",
        "for-each-ref",
        "--sort=-committerdate",
        "--format=%(refname)%09%(objectname)%09%(committerdate:iso-strict)",
        prefix,
      ).pipe(
        Effect.map((out) =>
          out
            .split("\n")
            .filter((line) => line.length > 0)
            .map((line) => {
              const [ref = "", hash = "", date = ""] = line.split("\t")
              return { ref, hash, date }
            }),
        ),
      ),

    hasCommits: () =>
      exec("git", "rev-parse", "--verify", "HEAD").pipe(
        Effect.map(() => true),
        Effect.catch(() => Effect.succeed(false)),
      ),

    readFileAtRef: (ref: string, path: string) => exec("git", "show", `${ref}:${path}`),

    diffPaths: (base: string, tip: string) =>
      exec(
        "git",
        "diff",
        "--name-only",
        "-z",
        "--no-renames",
        "--no-relative",
        "--ignore-submodules=none",
        "--end-of-options",
        base,
        tip,
        "--",
      ).pipe(Effect.map(splitNul)),

    authorIdent: () =>
      exec("git", "var", "GIT_AUTHOR_IDENT").pipe(
        Effect.map((out) => {
          const match = /^(.*?) <([^<>]*)> \d+ [+-]\d{4}$/.exec(out.trim())
          return match === null || match[1] === "" || match[2] === ""
            ? Option.none()
            : Option.some({ name: match[1]!, email: match[2]! })
        }),
        Effect.catch(() => Effect.succeed(Option.none())),
      ),

    changedPaths: (base?: string) =>
      Effect.gen(function* () {
        const ref = base ?? "HEAD"
        // Tolerates the empty-repo case (no HEAD), where the diff has no ref
        // to compare against and reports no tracked changes.
        const nameStatusOut = yield* readOnlyDiff("git", "diff", "--name-status", "-z", ref).pipe(
          Effect.catch(() => Effect.succeed("")),
        )
        const trackedPaths = parseNameStatus(splitNul(nameStatusOut))

        const untrackedRaw = yield* exec("git", "ls-files", "--others", "--exclude-standard", "-z")
        const untrackedPaths = splitNul(untrackedRaw)
        // Nothing untracked: the index-based diff above already IS the answer,
        // and the two classification reads below are not paid for at all.
        if (untrackedPaths.length === 0) return trackedPaths

        const untrackedChanges = yield* classifyUntracked(exec, ref, untrackedPaths)

        // The untracked classification OVERRIDES the tracked diff for its own
        // paths: `git diff --name-status <ref>` compares `ref` to the INDEX, so
        // a path the index no longer carries reports `D` even while sitting
        // right there on disk — a phantom deletion, not a real one.
        const untrackedSet = new Set(untrackedPaths)
        const seen = new Set<string>()
        const all: Array<{ path: string; status: string }> = []
        for (const entry of [
          ...trackedPaths.filter((e) => !untrackedSet.has(e.path)),
          ...untrackedChanges,
        ]) {
          if (!seen.has(entry.path)) {
            seen.add(entry.path)
            all.push(entry)
          }
        }
        return all
      }),

    untrackedPaths: () =>
      exec("git", "ls-files", "--others", "--exclude-standard", "-z").pipe(Effect.map(splitNul)),

    stagedPaths: () =>
      exec("git", "diff", "--cached", "--name-status", "--no-renames", "-z", "HEAD").pipe(
        Effect.catch(() => Effect.succeed("")),
        Effect.map((out) => parseNameStatus(splitNul(out))),
      ),

    resolveRef: (ref: string) =>
      exec("git", "rev-parse", "--verify", "--end-of-options", ref).pipe(
        Effect.map((s) => s.trim()),
        Effect.flatMap((hash) => resolvedRefOrCorrupted(ref, hash)),
      ),

    readRefOption: (ref: string) =>
      exec("git", "rev-parse", "--verify", "--quiet", ref).pipe(
        Effect.map((s) => Option.some(s.trim())),
        Effect.catch(() => Effect.succeed(Option.none<string>())),
      ),

    isAncestor: (a: string, b: string) =>
      run(root, "git", "merge-base", "--is-ancestor", a, b).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.map(() => true),
        Effect.catch(() => Effect.succeed(false)),
      ),

    mergeBase: (a: string, b: string) =>
      exec("git", "merge-base", a, b).pipe(
        Effect.map((s) => Option.some(s.trim())),
        Effect.catch(() => Effect.succeed(Option.none<string>())),
      ),

    defaultBranch: () =>
      exec("git", "symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD").pipe(
        Effect.map((s) => s.trim()),
        Effect.catch(() => Effect.succeed("")),
        Effect.map((name) => (name === "" ? "main" : name)),
      ),

    topLevel: () => exec("git", "rev-parse", "--show-toplevel").pipe(Effect.map((s) => s.trim())),

    gitDir: () => exec("git", "rev-parse", "--absolute-git-dir").pipe(Effect.map((s) => s.trim())),

    gitCommonDir: () =>
      exec("git", "rev-parse", "--path-format=absolute", "--git-common-dir").pipe(
        Effect.map((s) => s.trim()),
      ),

    commitHistory: (base?: string, head = "HEAD") => {
      const range = base !== undefined ? `${base}..${head}` : head !== "HEAD" ? head : undefined
      const args: [string, ...Array<string>] = [
        "git",
        "log",
        "--first-parent",
        "--reverse",
        "-z",
        "--format=%x01%H%x02%cI%x02%P%x02%B%x02",
        "--name-status",
        ...(range !== undefined ? [range] : []),
      ]
      return exec(...args).pipe(
        Effect.map((out) =>
          out
            .split("\x01")
            .filter((chunk) => chunk.length > 0)
            .map((chunk) => {
              const parts = chunk.split("\x02")
              const hash = (parts[0] ?? "").trim()
              const date = (parts[1] ?? "").trim()
              const mergeParent = (parts[2] ?? "").trim().split(" ")[1]
              const message = (parts[3] ?? "").trim()
              // A literal \x02 byte inside the commit message (the documented
              // residual risk) would otherwise silently drop the extra split
              // pieces — rejoining keeps that failure mode no worse than
              // before, without pretending to fix it.
              const tail = parts.slice(4).join("")
              const entries = parseNameStatus(splitNul(stripCommitSeam(tail)))
              const touched = entries.map((e) => e.path)
              return {
                hash,
                date,
                message,
                touched,
                ...(mergeParent !== undefined ? { mergeParent } : {}),
              }
            }),
        ),
        // Empty repo (no HEAD) makes `git log` fail; treat as no commits.
        Effect.catch(() =>
          Effect.succeed(
            [] as ReadonlyArray<{
              readonly hash: string
              readonly date: string
              readonly message: string
              readonly touched: ReadonlyArray<string>
            }>,
          ),
        ),
      )
    },

    subjectHistory: (pageSize: number, skip: number, head = "HEAD") => {
      const ref = head !== "HEAD" ? head : undefined
      const args: [string, ...Array<string>] = [
        "git",
        "log",
        "--first-parent",
        "--reverse",
        "-z",
        "--format=%H%x02%s",
        `--skip=${skip}`,
        ...(Number.isFinite(pageSize) ? [`--max-count=${pageSize}`] : []),
        ...(ref !== undefined ? [ref] : []),
      ]
      return exec(...args).pipe(
        Effect.map((out) =>
          splitNul(out).map((chunk) => {
            const sep = chunk.indexOf("\x02")
            const hash = (sep === -1 ? chunk : chunk.slice(0, sep)).trim()
            const subject = (sep === -1 ? "" : chunk.slice(sep + 1)).trim()
            return { hash, subject }
          }),
        ),
        // Empty repo (no HEAD), or an unresolvable `head`, makes `git log`
        // fail; treat as no commits — the same fold `commitHistory` applies.
        Effect.catch(() =>
          Effect.succeed([] as ReadonlyArray<{ readonly hash: string; readonly subject: string }>),
        ),
      )
    },

    commitAllWithPrefix: (prefix: string) =>
      Effect.gen(function* () {
        yield* exec("git", "add", "-A")
        yield* exec("git", "commit", "--allow-empty", "-m", prefix).pipe(
          Effect.catch((error) =>
            // Hooks like lint-staged block empty commits even with --allow-empty.
            // gtd's workflow commits have nothing for code-quality hooks to validate,
            // so retry without the pre-commit hook when that guard fires.
            error.message.includes("empty git commit")
              ? exec("git", "commit", "--allow-empty", "--no-verify", "-m", prefix)
              : Effect.fail(error),
          ),
        )
      }).pipe(Effect.asVoid),

    softResetTo: (ref: string) => exec("git", "reset", "--soft", ref).pipe(Effect.asVoid),

    commitAsIs: (message: string) =>
      exec("git", "commit", "--allow-empty", "-m", message)
        .pipe(
          Effect.catch((error) =>
            error.message.includes("empty git commit")
              ? exec("git", "commit", "--allow-empty", "--no-verify", "-m", message)
              : Effect.fail(error),
          ),
        )
        .pipe(Effect.asVoid),

    discardPending: () =>
      Effect.gen(function* () {
        yield* exec("git", "add", "-A")
        yield* exec("git", "reset", "--hard", "HEAD")
      }).pipe(Effect.asVoid),

    updateRef: (ref: string, hash: string) =>
      exec("git", "update-ref", ref, hash).pipe(Effect.asVoid),

    deleteRef: (ref: string) => exec("git", "update-ref", "-d", ref).pipe(Effect.asVoid),

    mixedResetTo: (ref: string) => exec("git", "reset", "--mixed", ref).pipe(Effect.asVoid),

    hardResetTo: (ref: string) => exec("git", "reset", "--hard", ref).pipe(Effect.asVoid),

    applyWrites: (writes) => applyGitWrites(spawner, root, writes),
  }
}

const makeLiveEffect = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const { root } = yield* Host
  return makeGitImpl(spawner, root)
})

export class GitService extends Context.Service<GitService, GitOperations>()("GitService") {
  static Live = Layer.effect(GitService, makeLiveEffect)
}
