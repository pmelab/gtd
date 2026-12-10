import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { isAbsolute, join } from "node:path"
import { Effect, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import type { GitWrite } from "../step/index.js"

export const CHANGED_SINCE_LAND =
  "gtd: the working tree changed since `gtd land` — revert the edits and run `gtd land` again to approve"

/** Where a run step's log lives in its landing commit. */
export const RUN_LOG_DIR = ".gtd/run"

/** The file a run body leaves its exit status in, inside the git dir, for the landing's `Gtd-Exit` trailer. */
export const EXIT_FILE = "gtd-exit"

interface GitResult {
  readonly status: number
  readonly stdout: string
  readonly stderr: string
}

interface GitOptions {
  readonly env?: Record<string, string>
  readonly stdin?: string
}

const quote = (value: string): string => `'${value.replace(/'/g, "'\\''")}'`

const LOCK_RE = /^(?:fatal|error): Unable to create '(.*\.lock)': File exists/m
const LOCK_TRIES = 5

/**
 * Applies `writes` in order with `git` argument lists, never a shell. Returns
 * what gtd reports along the way; fails with git's own output plus that report.
 */
export const applyGitWrites = (
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
  root: string,
  writes: ReadonlyArray<GitWrite>,
): Effect.Effect<string, Error> => {
  let log = ""
  const fail = (text: string) => Effect.fail(new Error(`${log}${text}`.trim()))

  const spawn = (args: ReadonlyArray<string>, opts: GitOptions): Effect.Effect<GitResult, Error> =>
    Effect.scoped(
      Effect.gen(function* () {
        const process = yield* spawner.spawn(
          ChildProcess.make("git", [...args], {
            cwd: root,
            ...(opts.env === undefined ? {} : { env: opts.env, extendEnv: true }),
            ...(opts.stdin === undefined
              ? {}
              : { stdin: Stream.make(new TextEncoder().encode(opts.stdin)) }),
            stdout: "pipe",
            stderr: "pipe",
            // Not detached: a hook's background job must survive the commit.
            detached: false,
          }),
        )
        const collect = (stream: typeof process.stdout) =>
          stream.pipe(Stream.decodeText(), Stream.mkString)
        const [stdout, stderr, status] = yield* Effect.all(
          [collect(process.stdout), collect(process.stderr), process.exitCode],
          { concurrency: "unbounded" },
        )
        return { status, stdout, stderr }
      }),
    ).pipe(Effect.mapError((e) => (e instanceof Error ? e : new Error(String(e)))))

  /** A step that fails on a busy `*.lock` changed nothing, so it runs again (5 tries, 2s apart). */
  const attempt = (args: ReadonlyArray<string>, opts: GitOptions = {}) =>
    Effect.gen(function* () {
      for (let tries = 1; ; tries++) {
        const result = yield* spawn(args, opts)
        const lock = LOCK_RE.exec(result.stderr)?.[1]
        if (result.status === 0 || lock === undefined || tries >= LOCK_TRIES) return result
        log += `gtd: git lock busy: ${lock}, retry ${tries + 1} of ${LOCK_TRIES}\n`
        yield* Effect.sleep("2 seconds")
      }
    })

  const output = (result: GitResult): string =>
    `${result.stdout}${result.stderr}`.trim() || `gtd: git exited with status ${result.status}`

  /** Stdout of a git command that must succeed. */
  const git = (args: ReadonlyArray<string>, opts: GitOptions = {}) =>
    Effect.flatMap(attempt(args, opts), (result) =>
      result.status === 0 ? Effect.succeed(result.stdout) : fail(output(result)),
    )

  const ok = (args: ReadonlyArray<string>) =>
    Effect.map(attempt(args), (result) => result.status === 0)

  const abs = (path: string): string => (isAbsolute(path) ? path : join(root, path))
  const gitPath = (name: string) =>
    Effect.map(git(["rev-parse", "--git-path", name]), (out) => abs(out.trim()))

  /**
   * `--allow-empty` because gtd's workflow commits may be empty on purpose. A
   * hook that rejects only the empty commit is skipped on a retry; any other
   * rejection fails.
   */
  const commit = (message: string, paths: ReadonlyArray<string> = [], noHooks = false) =>
    Effect.gen(function* () {
      const tail = paths.length === 0 ? [] : ["--", ...paths]
      if (noHooks)
        return yield* git(["commit", "--allow-empty", "--no-verify", "-m", message, ...tail])
      const first = yield* attempt(["commit", "--allow-empty", "-m", message, ...tail])
      if (first.status === 0) return first.stdout
      if (!output(first).includes("empty git commit")) return yield* fail(output(first))
      return yield* git(["commit", "--allow-empty", "--no-verify", "-m", message, ...tail])
    })

  /** Stages everything, and `.gtd/` even where the project's ignore rules cover it: gtd's own state must reach the commit. */
  const stageAll = Effect.gen(function* () {
    yield* git(["add", "-A"])
    if (existsSync(join(root, ".gtd"))) yield* git(["add", "-A", "-f", "--", ".gtd"])
  })

  // A run step's own landing keeps its log; every landing after it drops it.
  const dropRunLogs = git(["rm", "-q", "-r", "-f", "--ignore-unmatch", "--", RUN_LOG_DIR])

  /** `message` plus a `Gtd-Exit` trailer from the exit file a run body left. */
  const exitMessage = (message: string, shipping: boolean) =>
    Effect.gen(function* () {
      const file = join((yield* git(["rev-parse", "--absolute-git-dir"])).trim(), EXIT_FILE)
      let exit = shipping ? "0" : ""
      if (existsSync(file) && statSync(file).size > 0) {
        exit = readFileSync(file, "utf8").replace(/[^0-9]/g, "")
      }
      rmSync(file, { force: true })
      return exit === "" ? message : `${message}\nGtd-Exit: ${exit}`
    })

  // `commit-tree` ignores `commit.gpgSign`, so it is read here.
  const signFlag = Effect.map(
    git(["config", "--type=bool", "--default=false", "commit.gpgSign"]),
    (out) => (out.trim() === "true" ? "-S" : "--no-gpg-sign"),
  )

  /** A tree built in a scratch index, removed afterwards. */
  const scratchTree = (
    name: string,
    build: (env: Record<string, string>) => Effect.Effect<void, Error>,
  ) =>
    Effect.gen(function* () {
      const index = yield* gitPath(name)
      rmSync(index, { force: true })
      const env = { GIT_INDEX_FILE: index }
      yield* build(env)
      const tree = (yield* git(["write-tree"], { env })).trim()
      rmSync(index, { force: true })
      return tree
    })

  const head = Effect.map(git(["rev-parse", "--verify", "HEAD"]), (out) => out.trim())

  /**
   * An approval records exactly the judged tree: HEAD is pinned before the
   * clean check and the commit is built with `commit-tree`, so no hook runs
   * and none can add to it. A HEAD that moved fails the guarded `update-ref`.
   */
  const commitClean = (w: Extract<GitWrite, { kind: "commitClean" }>) =>
    Effect.gen(function* () {
      const at = yield* head
      const status = yield* git([
        "--no-optional-locks",
        "status",
        "--porcelain",
        "--untracked-files=all",
        "--ignore-submodules=none",
      ])
      if (status.length > 0) return yield* fail(CHANGED_SINCE_LAND)
      const files = (w.files ?? []).map((f) => f.path)
      for (const f of w.files ?? []) writeFileSync(abs(f.path), f.content)
      // Stryker disable next-line ConditionalExpression,EqualityOperator: `git add --` with no paths is a no-op; this only saves a spawn
      if (files.length > 0) yield* git(["add", "-f", "--", ...files])
      const sign = yield* signFlag
      yield* dropRunLogs
      const tree = yield* scratchTree("gtd-scratch-index", (env) =>
        Effect.gen(function* () {
          yield* git(["read-tree", at], { env })
          yield* git(["rm", "-r", "-q", "--cached", "--ignore-unmatch", "--", RUN_LOG_DIR], { env })
          // Stryker disable next-line ConditionalExpression,EqualityOperator: `git add --` with no paths is a no-op; this only saves a spawn
          if (files.length > 0) yield* git(["add", "-f", "--", ...files], { env })
        }),
      )
      const tip = (yield* git(["commit-tree", sign, tree, "-p", at, "-m", w.message])).trim()
      yield* git(["update-ref", "-m", `commit: ${w.message}`, "HEAD", tip, at])
    })

  /**
   * A ship step's landing: the squash carries the staged tree with `.gtd/` as
   * `branch` has it, `branch` moves by compare-and-swap against `parent`, and
   * the landing commit takes the squash as its second parent.
   */
  const ship = (w: Extract<GitWrite, { kind: "ship" }>) =>
    Effect.gen(function* () {
      yield* stageAll
      yield* dropRunLogs
      const sign = yield* signFlag
      yield* head
      const staged = (yield* git(["write-tree"])).trim()
      const kept = yield* git(["ls-tree", "-r", w.parent, "--", ".gtd"])
      const tree = yield* scratchTree("gtd-ship-index", (env) =>
        Effect.gen(function* () {
          yield* git(["read-tree", staged], { env })
          yield* git(["rm", "-r", "-q", "--cached", "--ignore-unmatch", "--", ".gtd"], { env })
          yield* git(["update-index", "--index-info"], { env, stdin: kept })
        }),
      )
      const shipped = (yield* git([
        "commit-tree",
        sign,
        tree,
        "-p",
        w.parent,
        "-m",
        w.shipMessage,
      ])).trim()
      yield* git(["update-ref", "-m", "gtd: ship", `refs/heads/${w.branch}`, shipped, w.parent])
      const message = yield* exitMessage(w.message, true)
      writeFileSync(yield* gitPath("MERGE_HEAD"), `${shipped}\n`)
      yield* commit(message)
    })

  const historyRefCount = Effect.map(
    git(["for-each-ref", "--format=x", "refs/gtd/history/"]),
    (out) => out.split("\n").filter((line) => line.length > 0).length,
  )

  // fallow-ignore-next-line complexity
  const apply = (w: GitWrite): Effect.Effect<unknown, Error> => {
    switch (w.kind) {
      case "commitAll":
        return w.exit === true
          ? Effect.gen(function* () {
              yield* stageAll
              yield* commit(yield* exitMessage(w.message, false), [], w.noHooks === true)
            })
          : Effect.gen(function* () {
              yield* stageAll
              yield* dropRunLogs
              yield* commit(w.message, [], w.noHooks === true)
            })
      case "commitPath":
        return Effect.gen(function* () {
          yield* git(["add", "-A", "-f", "--", w.path])
          yield* dropRunLogs
          const logs = (yield* ok(["cat-file", "-e", `HEAD:${RUN_LOG_DIR}`])) ? [RUN_LOG_DIR] : []
          yield* commit(w.message, [w.path, ...logs])
        })
      case "commitClean":
        return commitClean(w)
      case "discardPending":
        return Effect.andThen(git(["add", "-A"]), git(["reset", "--hard", "HEAD"]))
      case "updateRef":
        return git(["update-ref", w.ref, w.target])
      case "deleteRef":
        return git(["update-ref", "-d", w.ref])
      case "mixedReset":
        return git(["reset", "-q", "--mixed", w.ref])
      case "hardReset":
        return git(["reset", "-q", "--hard", w.ref])
      case "switchBranch":
        return git(["switch", "-q", "-C", w.branch, ...(w.start === undefined ? [] : [w.start])])
      case "switchTo":
        return git(["switch", "-q", w.branch])
      case "switchBack":
        return Effect.map(ok(["switch", "-q", w.branch]), (switched) => {
          if (!switched) {
            log += `gtd: pending changes keep HEAD off ${w.branch}; switch to it once they are committed or stashed\n`
          }
        })
      case "deleteBranch":
        return git(["branch", "-q", "-D", w.branch])
      case "pushRef":
        return Effect.flatMap(attempt(["push", "--force", w.remote, `${w.ref}:${w.ref}`]), (r) =>
          r.status === 0
            ? Effect.void
            : fail(
                `${output(r)}\ngtd: pushing ${w.ref} failed — retry: git push --force ${quote(w.remote)} ${quote(`${w.ref}:${w.ref}`)}`,
              ),
        )
      case "fetchHistory":
        // No `+` on the refspec: a local ref the remote's tip does not descend from fails the fetch.
        return Effect.gen(function* () {
          const before = yield* historyRefCount
          yield* git(["fetch", w.remote, "refs/gtd/history/*:refs/gtd/history/*"])
          log += `${(yield* historyRefCount) - before} history refs arrived\n`
        })
      case "ship":
        return ship(w)
    }
  }

  return Effect.map(Effect.forEach(writes, apply, { discard: true }), () => log)
}
