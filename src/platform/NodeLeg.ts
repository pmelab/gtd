import { spawn, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, realpathSync, rmSync } from "node:fs"
import { join, resolve, sep } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { Effect } from "effect"
import type { DriveLeg } from "../drive/index.js"
import { LEG_BOX_ENV, LEG_SKILLS_ENV } from "../wire/index.js"
import { GtdError } from "./Commentary.js"
import { ask, claimSocket, driverSocket, socketPath } from "./NodeSocket.js"
import { GTD_BRANCH_PREFIX, userBranchOf } from "./RetainedHistory.js"

const RETRY_MS = 10_000

type Env = Readonly<Record<string, string | undefined>>

interface Ran {
  readonly status: number
  readonly stdout: string
  readonly stderr: string
}

/** Never blocks on a question: a leg's git runs with nobody to answer it. */
const gitEnv = (env: Env): NodeJS.ProcessEnv => ({ ...env, GIT_TERMINAL_PROMPT: "0" })

export const git = (cwd: string, env: Env, ...args: readonly string[]): string => {
  const ran = spawnSync("git", [...args], { cwd, env: gitEnv(env), encoding: "utf8" })
  if (ran.status !== 0)
    throw new GtdError(`gtd drive: git ${args[0]} failed: ${ran.stderr || String(ran.error ?? "")}`)
  return ran.stdout.trimEnd()
}

/** Asynchronous, so the driver still answers its control socket during a push. */
const gitAsync = (cwd: string, env: Env, args: readonly string[]): Promise<Ran> =>
  new Promise((done) => {
    const child = spawn("git", [...args], {
      cwd,
      env: gitEnv(env),
      stdio: ["ignore", "pipe", "pipe"],
    })
    let stdout = ""
    let stderr = ""
    child.stdout.on("data", (chunk) => (stdout += chunk))
    child.stderr.on("data", (chunk) => (stderr += chunk))
    child.on("error", (error) => done({ status: 1, stdout, stderr: error.message }))
    child.on("close", (status) => done({ status: status ?? 1, stdout, stderr }))
  })

/**
 * What the box refused, from `git push --porcelain`; `undefined` when the push
 * never got an answer, so it may run again. `[remote failure]` is a connection
 * that dropped before the report.
 */
const refusalIn = (stdout: string): string | undefined => {
  const refused = stdout
    .split("\n")
    .filter((line) => line.startsWith("!") && !line.includes("[remote failure]"))
  return refused.length === 0 ? undefined : refused.join("\n")
}

export interface LiveLegOptions {
  readonly cwd: string
  readonly env: Env
  /** The box's git URL. */
  readonly box: string
  /** The hand-back that closes the lease in the last lease or hand-back message; `undefined` when this leg holds none. */
  readonly handBackMessage: (last: string) => string | undefined
  readonly retryMs?: number
}

/**
 * Commits `message` on `ref` with the tree of its tip; the commit. A lease or hand-back changes
 * no file, so the index and the tree of a worktree on `ref` stay as they are.
 */
export const commitOn = (cwd: string, env: Env, ref: string, message: string): string => {
  const at = git(cwd, env, "rev-parse", ref)
  // `commit-tree` ignores `commit.gpgSign`, so it is read here.
  const sign =
    git(cwd, env, "config", "--type=bool", "--default=false", "commit.gpgSign") === "true"
      ? ["-S"]
      : []
  const commit = git(cwd, env, "commit-tree", ...sign, `${at}^{tree}`, "-p", at, "-m", message)
  git(cwd, env, "update-ref", "-m", `gtd: ${message.split("\n")[0]}`, ref, commit, at)
  return commit
}

/** The message of the last lease or hand-back on `ref`; empty when it has none. */
export const lastLegMessage = (cwd: string, env: Env, ref: string): string =>
  git(cwd, env, "log", "-1", "--first-parent", "--grep=^Gtd-Leg: ", "--format=%B", ref)

/** A leased driver's link to the box, from the leg's worktree. */
export const liveLeg = (options: LiveLegOptions): DriveLeg => {
  const { cwd, env, box } = options
  const head = git(cwd, env, "symbolic-ref", "--short", "HEAD")
  const branch = userBranchOf(head) ?? head
  const process = `refs/heads/${GTD_BRANCH_PREFIX}${branch}`
  const refs = (): Map<string, string> =>
    new Map(
      git(
        cwd,
        env,
        "for-each-ref",
        "--format=%(refname) %(objectname)",
        process,
        `refs/heads/${branch}`,
        "refs/gtd/",
      )
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => line.split(" ") as [string, string]),
    )
  // What the box holds: the leg has just fetched, and pushes after each landing.
  let onBox = refs()

  return {
    push: async (waiting) => {
      const now = refs()
      const moved = [...now].filter(([ref, hash]) => onBox.get(ref) !== hash)
      if (moved.length === 0) return undefined
      const args = [
        "push",
        "--porcelain",
        "--atomic",
        // The project's own pre-push hook guards its shared remote, not the box.
        "--no-verify",
        ...moved.map(([ref]) => `--force-with-lease=${ref}:${onBox.get(ref) ?? ""}`),
        box,
        ...moved.map(([ref, hash]) => `${hash}:${ref}`),
      ]
      // eslint-disable-next-line no-constant-condition
      while (true) {
        const ran = await gitAsync(cwd, env, args)
        if (ran.status === 0) {
          onBox = now
          return undefined
        }
        const refusal = refusalIn(ran.stdout)
        if (refusal !== undefined) return refusal
        waiting(ran.stderr.trim())
        await delay(options.retryMs ?? RETRY_MS)
      }
    },
    handBack: () => {
      const message = options.handBackMessage(lastLegMessage(cwd, env, process))
      // Onto the process branch, not HEAD: a process that ended has switched back
      // to the user's branch, and what the tree holds uncommitted is no part of it.
      if (message !== undefined) commitOn(cwd, env, process, message)
    },
  }
}

export interface LegRequest {
  readonly id: string
  readonly box: string
  readonly mirror: string
  /** The user branch `<b>`; the leg drives `gtd/<b>`. */
  readonly branch: string
  /** What the driver in the worktree starts with. */
  readonly args: readonly string[]
  readonly cwd: string
  readonly env: Env
  /** The command that runs this gtd again. */
  readonly self: readonly [string, ...string[]]
  /** The project's service stack, up in the leg's worktree while its driver runs. */
  readonly stack?: {
    readonly up: (worktree: string) => Promise<void>
    readonly down: (worktree: string) => Promise<void>
  }
}

/** A stack that does not stop ends no leg: the driver's status tells what became of the process. */
const stopStack = async ({ stack }: LegRequest, worktree: string): Promise<void> => {
  try {
    await stack?.down(worktree)
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    process.stderr.write(`gtd drive: the services of ${worktree} did not stop: ${reason}\n`)
  }
}

const removeWorktree = (mirror: string, env: Env, worktree: string): void => {
  // What an agent left running may still write there.
  rmSync(worktree, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  git(mirror, env, "worktree", "prune")
}

/** The worktrees below `legs` that hold one of `branches`: left by a leg that died or was taken back. */
const staleWorktrees = (
  mirror: string,
  env: Env,
  legs: string,
  branches: readonly string[],
): readonly string[] =>
  git(mirror, env, "worktree", "list", "--porcelain")
    .split("\n\n")
    .flatMap((entry) => {
      const lines = entry.split("\n")
      const path = lines.find((line) => line.startsWith("worktree "))?.slice("worktree ".length)
      const held = branches.some((name) => lines.includes(`branch refs/heads/${name}`))
      return path !== undefined && held && path.startsWith(legs + sep) ? [path] : []
    })

/** Claims the branch in this mirror for one leg, from before its cleanup to its end; the release. */
const claimBranch = async (branch: string, mirror: string): Promise<() => void> => {
  const legs = `${mirror}.legs`
  mkdirSync(legs, { recursive: true })
  const path = socketPath(`leg ${realpathSync(legs)} ${branch}`)
  const server = await claimSocket(path, (socket) => {
    socket.on("error", () => undefined)
    socket.on("data", () => socket.end("{}"))
  })
  if (server === undefined)
    throw new GtdError(
      `gtd drive: a leg already drives ${GTD_BRANCH_PREFIX}${branch} from ${mirror}`,
    )
  return () => void server.close()
}

const addWorktree = async (request: LegRequest, box: string, mirror: string): Promise<string> => {
  const { env, branch } = request
  if (!existsSync(mirror)) {
    mkdirSync(mirror, { recursive: true })
    git(mirror, env, "init", "-q", "--bare")
  }
  // git runs an `ext::` transport only where it is allowed; the leg's worktrees share this config.
  if (box.startsWith("ext::")) git(mirror, env, "config", "protocol.ext.allow", "always")
  const legs = `${mirror}.legs`
  const worktree = join(legs, request.id)
  const heads = [branch, `${GTD_BRANCH_PREFIX}${branch}`]
  const left = new Set([worktree, ...staleWorktrees(mirror, env, legs, heads)])
  const stale = [...left].filter(existsSync)
  for (const path of stale) {
    // A driver outlives a leg command that was killed.
    if ((await ask(driverSocket(path), { action: "status" })) !== undefined)
      throw new GtdError(`gtd drive: a driver still runs in ${path}`)
  }
  for (const path of stale) {
    await stopStack(request, path)
    removeWorktree(mirror, env, path)
  }
  git(mirror, env, "worktree", "prune")
  git(
    mirror,
    env,
    "fetch",
    "-q",
    "--no-tags",
    box,
    ...heads.map((name) => `+refs/heads/${name}:refs/heads/${name}`),
    "+refs/gtd/*:refs/gtd/*",
  )
  git(mirror, env, "worktree", "add", "-q", worktree, `${GTD_BRANCH_PREFIX}${branch}`)
  return worktree
}

/** Runs the driver in the leg's worktree; interrupted, it stops the driver and waits for its end. */
const driveIn = (request: LegRequest, box: string, worktree: string): Effect.Effect<number> =>
  Effect.callback<number>((resume) => {
    const [command, ...script] = request.self
    const skills = request.env[LEG_SKILLS_ENV]
    const child = spawn(command, [...script, "drive", ...request.args], {
      cwd: worktree,
      env: {
        ...request.env,
        [LEG_BOX_ENV]: box,
        ...(skills !== undefined ? { [LEG_SKILLS_ENV]: resolve(request.cwd, skills) } : {}),
      },
      stdio: "inherit",
    })
    const ended = new Promise<number>((done) => {
      child.on("error", () => done(1))
      child.on("close", (status) => done(status ?? 1))
    })
    void ended.then((status) => resume(Effect.succeed(status)))
    return Effect.promise(async () => {
      child.kill("SIGTERM")
      await ended
    })
  })

/**
 * One leg on this machine: brings the project's mirror up to the box, adds the
 * leg's worktree from it, runs the process's own driver there with the
 * project's stack up, stops the stack and removes the worktree. Resolves to the
 * driver's exit status; fails when a leg already drives the branch from this mirror.
 */
export const runLeg = (request: LegRequest): Effect.Effect<number, Error> => {
  const mirror = resolve(request.cwd, request.mirror)
  // git runs in other directories than this one: a relative path would move.
  const local = resolve(request.cwd, request.box)
  const box = existsSync(local) ? local : request.box
  const attempt = <A>(run: () => Promise<A>): Effect.Effect<A, Error> =>
    Effect.tryPromise({ try: run, catch: (e) => (e instanceof Error ? e : new Error(String(e))) })
  return Effect.acquireUseRelease(
    attempt(() => claimBranch(request.branch, mirror)),
    () =>
      Effect.acquireUseRelease(
        attempt(() => addWorktree(request, box, mirror)),
        (worktree) =>
          // Not cut off halfway: a setup task still running would write behind the stop.
          Effect.uninterruptible(attempt(async () => request.stack?.up(worktree))).pipe(
            Effect.flatMap(() => driveIn(request, box, worktree)),
          ),
        (worktree) =>
          attempt(async () => {
            await stopStack(request, worktree)
            removeWorktree(mirror, request.env, worktree)
          }),
      ),
    (release) => Effect.sync(release),
  )
}
