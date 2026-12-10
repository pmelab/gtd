// The in-memory port twins alone: git, repo files, host and path. Kept apart
// from `Layers.ts` so a test needing only these does not load the engine.

import { Effect, Layer, Path } from "effect"
import { GitService, type HostOps, scratchDirOf, type RepoFilesOps } from "../platform/index.js"
import { fakeGitOperations } from "./FakeGitOperations.js"
import type { InMemRepo } from "./InMemRepo.js"

export const toError = (e: unknown): Error => (e instanceof Error ? e : new Error(String(e)))

/**
 * Keys UNDER `.git/` (never the bare `.git` FILE itself — `WorktreeState.ts`'s
 * `worktreeGitDir` legitimately reads that one, a linked worktree's real
 * gitdir-pointer file) have no production consumer through `RepoFiles` — gtd
 * keeps no driver-scoped files inside the git dir (sessions are derived,
 * stall is history) — so a stray read/write there FAILS/reads-absent rather
 * than silently falling through to the worktree store, which would make it
 * surface as a pending change (real git never reports a `.git/**` path as
 * one). Mirrors the guard the deleted `makeInMemoryFileSystem` carried.
 */
const isGitDirKey = (key: string): boolean => key.startsWith(".git/")

// The in-memory tier's `Path`: Effect's own POSIX one, which needs no Node.
export const inMemPath = Effect.runSync(Effect.provide(Path.Path, Path.layer))
const paths = inMemPath

/**
 * `RepoFiles` for the in-memory tier. `readSync`/`read`/`write`/`committed`
 * take a repo-relative key ONLY (mirroring the live adapter's
 * `assertRepoRelative` — `RepoFiles.ts`'s `makeRepoFilesOps`), matching how
 * every existing scenario already seeds the fake (`repo.writeFile("gtd.config.ts",
 * …)`, `repo.writeFile("src/a.ts", …)`). // gtd-path-exempt: illustrative fixture key, not a repo file
 * `atPath` alone accepts an absolute
 * path: one rooted under `root` maps to its relative key (an already-absolute
 * content file-ref resolved via `resolvePath`); one OUTSIDE root (an ancestor
 * `gtd.config.ts`, or a leftover rc file in home) is used as the literal key
 * verbatim, so a test seeds it exactly as given:
 * `repo.writeFile("/home/user/.gtdrc", …)`.
 */
export const makeInMemoryRepoFilesOps = (repo: InMemRepo, root: string): RepoFilesOps => {
  const toKey = (path: string): string => {
    if (!paths.isAbsolute(path)) return path
    const prefix = `${root}/`
    return path === root ? "" : path.startsWith(prefix) ? path.slice(prefix.length) : path
  }
  const assertRepoRelative = (path: string): string => {
    if (paths.isAbsolute(path)) {
      throw new Error(
        `RepoFiles: "${path}" is an absolute path — this member takes repo-relative paths only (use "atPath" to read outside the repo)`,
      )
    }
    return path
  }
  const readAt = (key: string): string | undefined =>
    isGitDirKey(key) ? undefined : repo.readFile(key)

  const readSync = (path: string): string | undefined => readAt(assertRepoRelative(path))

  const treeOf = (ref: string): ReadonlyMap<string, string> =>
    new Map(repo.pathsAtRef(ref).map((path) => [path, repo.fileAtRef(ref, path) ?? ""]))

  return {
    readSync,
    read: (path) => Effect.try({ try: () => readSync(path), catch: toError }),
    write: (path, content) =>
      Effect.try({
        try: () => {
          const key = assertRepoRelative(path)
          if (isGitDirKey(key)) {
            throw new Error(`ENOENT: no such file or directory, open '${path}'`)
          }
          repo.writeFile(key, content)
        },
        catch: toError,
      }),
    committed: (path, ref = "HEAD") =>
      Effect.try({ try: () => assertRepoRelative(path), catch: toError }).pipe(
        Effect.map((key) =>
          isGitDirKey(key) ? undefined : (repo.fileAtRef(ref, key) ?? undefined),
        ),
      ),
    readCommittedSync: (path, ref = "HEAD") => {
      const key = assertRepoRelative(path)
      return isGitDirKey(key) ? undefined : (repo.fileAtRef(ref, key) ?? undefined)
    },
    treeSync: treeOf,
    confirmedTreeSync: (ref) => {
      if (repo.resolveRef(ref) === null) throw new Error(`gtd: failed to read the tree at "${ref}"`)
      return treeOf(ref)
    },
    // No subprocess, no cache to warm — the in-memory fake reads its
    // `InMemRepo` directly for each hash, same as `treeSync` above.
    episodeTrees: (base, commits) =>
      Effect.succeed(
        new Map([...(base !== undefined ? [base] : []), ...commits].map((h) => [h, treeOf(h)])),
      ),
    modeSync: (ref) => repo.modesAt(ref),
    worktreeSync: () =>
      new Map(
        repo
          .pathsUnder("")
          .filter((path) => !isGitDirKey(path))
          .map((path) => [path, repo.readFile(path)]),
      ),
    atPath: (path) => readAt(toKey(path)),
    writeAtPath: (path, content) =>
      Effect.try({
        try: () => {
          const key = toKey(path)
          if (isGitDirKey(key)) {
            throw new Error(`ENOENT: no such file or directory, open '${path}'`)
          }
          repo.writeFile(key, content)
        },
        catch: toError,
      }),
  }
}

/** One scripted `bash` command's canned behavior, keyed by the RENDERED command string a scenario's `Given` step declares. */
export type ScriptedCommand =
  | {
      readonly kind: "exit"
      readonly status: number
      readonly output: string
      /** What the command does to the tree before it exits. */
      readonly effect?: () => void
    }
  | {
      readonly kind: "rewrite"
      readonly file: string
      readonly content: string
      /** Adds `content` to the file's end instead of replacing it. */
      readonly append?: boolean
    }
  /** Keyed by the binary's name: it is not on `$PATH`. */
  | { readonly kind: "missing" }

/** The scripted commands, by the exact command a script runs; a `Map` is one. */
export interface CommandTable {
  get(command: string): ScriptedCommand | undefined
}

/** The fine-grained `GitService` layer alone — for unit tests that need only git. */
export const gitTestLayer = (repo: InMemRepo, root = "/repo"): Layer.Layer<GitService> =>
  Layer.succeed(GitService, fakeGitOperations(repo, root))

/**
 * The one sanctioned leak of the real `process.env` into the in-memory `Host`:
 * the runner's `GTD_FLAG_*` state, so a flag-on `npm test` state exercises the
 * flag in memory as it does live. A test asserting one flag side sets the flag
 * itself; explicit env wins.
 */
export const ambientFlagEnv = (
  env: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string> =>
  Object.fromEntries(
    Object.entries(env).filter(
      (e): e is [string, string] => e[0].startsWith("GTD_FLAG_") && e[1] !== undefined,
    ),
  )

/** Where the in-memory host's scratch files go when `TMPDIR` is unset. */
const IN_MEMORY_SCRATCH = "/scratch"
const IN_MEMORY_PID = 4242

/**
 * The in-memory `Host`: nothing read off the real process or `node:os`.
 * `realPath` is a no-op (there is no real filesystem to resolve symlinks
 * against), so both sides of `assertRunningFromRepoRoot`'s comparison
 * collapse to `root`.
 */
export const inMemoryHost = (
  root: string,
  home: string,
  env: Readonly<Record<string, string | undefined>>,
  stdin = "",
): HostOps => ({
  root,
  home,
  env,
  scratchDir: scratchDirOf(env, IN_MEMORY_SCRATCH),
  realPath: () => Effect.succeed(root),
  pid: IN_MEMORY_PID,
  uid: undefined,
  self: ["gtd"],
  stdin: Effect.succeed(stdin),
})
