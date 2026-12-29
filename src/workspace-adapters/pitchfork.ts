import { execFile } from "node:child_process"
import { existsSync } from "node:fs"
import { readFile, rm, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { basename, dirname, join } from "node:path"
import { AdapterError, type Service, type ServicesAdapter } from "../workspace/index.js"
import { KIT_ENV } from "../workspace/internal.js"

export interface PitchforkOptions {
  /** The `pitchfork` executable. */
  readonly bin?: string
  /** Replaces the port of every service URL that has one (the default port drops). */
  readonly publicPort?: number
  /** The `mise` executable. */
  readonly mise?: string
  /** The projects whose worktrees each get a service stack, by project id. */
  readonly projects?: Readonly<Record<string, PitchforkProject>>
  /** The mise task run after a worktree attaches, when the project defines it. */
  readonly setupTask?: string
  /** The mise task run before a worktree detaches, when the project defines it. */
  readonly teardownTask?: string
}

export interface PitchforkProject {
  /**
   * A pitchfork config outside the repository, attached to each worktree in
   * place of its own: an absolute path, or one that starts with `~/`.
   */
  readonly template?: string
  /**
   * The project's kit, written as `template` is: its `mise.toml` can define the
   * tasks, and the template and the tasks get its path as `GTD_KIT`.
   */
  readonly kit?: string
}

// In the worktree's git dir: never tracked, and gone with the worktree.
const CONFIG = "gtd-pitchfork.toml"
const HOLD = "gtd-pitchfork-hold"
// Longer than the rest of a status round takes once the list is in, shorter than any round interval.
const SHARED_MS = 3_000

const atHome = (path: string): string =>
  path.startsWith("~/") ? join(homedir(), path.slice(2)) : path

const slug = (text: string): string => text.toLowerCase().replace(/[^a-z0-9-]+/g, "-")

// Matches the port in the raw authority: `URL.port` is empty for a default port.
const AUTHORITY_PORT = /^([a-z][a-z0-9+.-]*:\/\/[^/?#]*):\d+(?=[/?#]|$)/i

const withPort = (url: string, port: number): string => {
  const m = AUTHORITY_PORT.exec(url)
  if (m === null) return url
  const [whole, head = ""] = m
  const rest = url.slice(whole.length)
  try {
    // The scheme's default port is left out of the link.
    return new URL(`${head}:${port}${rest}`).port === "" ? head + rest : `${head}:${port}${rest}`
  } catch {
    return url
  }
}

interface Ran {
  readonly status: number
  readonly stdout: string
  readonly stderr: string
}

const run = (
  command: string,
  args: readonly string[],
  cwd: string,
  added: Readonly<Record<string, string>> = {},
): Promise<Ran> =>
  new Promise((resolve) => {
    const env = { ...process.env, ...added }
    execFile(command, args, { cwd, env, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
      const code = (error as NodeJS.ErrnoException | null)?.code
      resolve({
        status: error === null ? 0 : typeof code === "number" ? code : 127,
        stdout,
        stderr: error !== null && typeof code !== "number" ? error.message : stderr,
      })
    })
  })

interface Daemon {
  readonly namespace?: string
  readonly name?: string
  readonly status?: string
  readonly url?: string | null
  readonly error?: string | null
}

const FAILED = new Set(["failed", "errored"])

const failure = (op: string, message: string, detail?: unknown): AdapterError =>
  new AdapterError({
    adapter: "services",
    op,
    message,
    ...(detail !== undefined && detail !== "" ? { detail } : {}),
  })

const urlOf = (url: string | null | undefined): string | undefined =>
  typeof url === "string" && url !== "" ? url : undefined

/** A project or worktree in `pitchfork proxy status --json`. */
interface Hostnames {
  readonly dir?: string
  readonly daemons?: readonly { readonly daemon?: string; readonly url?: string | null }[]
  readonly worktrees?: readonly Hostnames[]
}

const hostnamesOf = (stdout: string): Map<string, string> => {
  const byDaemon = new Map<string, string>()
  const visit = (at: Hostnames): void => {
    for (const d of at.daemons ?? []) {
      const url = urlOf(d.url)
      if (at.dir !== undefined && d.daemon !== undefined && url !== undefined) {
        byDaemon.set(`${at.dir}\n${d.daemon}`, url)
      }
    }
    for (const w of at.worktrees ?? []) visit(w)
  }
  try {
    for (const p of (JSON.parse(stdout) as { projects?: Hostnames[] }).projects ?? []) visit(p)
  } catch {
    // No hostnames: the services keep no URL.
  }
  return byDaemon
}

const linkOf = (url: string | undefined, publicPort?: number): string | undefined =>
  url === undefined || publicPort === undefined ? url : withPort(url, publicPort)

const serviceOf = (daemon: Daemon, hostname?: string, publicPort?: number): Service => ({
  name: daemon.name!,
  url: linkOf(urlOf(daemon.url) ?? hostname, publicPort),
  running: daemon.status === "running",
  error:
    typeof daemon.error === "string" && daemon.error !== ""
      ? daemon.error
      : FAILED.has(daemon.status ?? "")
        ? daemon.status
        : undefined,
})

/**
 * The bundled services adapter: the pitchfork daemons of the worktree's own
 * `pitchfork.toml`. A worktree's services are its namespace's daemons, so one
 * worktree's `up` and `down` leave the others alone. A project in `projects`
 * gets a service stack per worktree: `up` attaches it and starts nothing.
 */
// fallow-ignore-next-line complexity
export const pitchfork = (options: PitchforkOptions = {}): ServicesAdapter => {
  const bin = options.bin ?? "pitchfork"
  const miseBin = options.mise ?? "mise"
  const setupTask = options.setupTask ?? "bench:setup"
  const teardownTask = options.teardownTask ?? "bench:teardown"
  const { publicPort } = options
  if (
    publicPort !== undefined &&
    (!Number.isInteger(publicPort) || publicPort < 1 || publicPort > 65535)
  ) {
    throw new Error(`pitchfork: publicPort must be an integer from 1 to 65535, got ${publicPort}`)
  }
  const stackOf = (project: string): PitchforkProject | undefined => options.projects?.[project]
  const kitOf = (project: string): string | undefined => {
    const kit = stackOf(project)?.kit
    return kit === undefined ? undefined : atHome(kit)
  }
  const mise = (project: string, args: readonly string[], worktree: string): Promise<Ran> => {
    const kit = kitOf(project)
    if (kit === undefined) return run(miseBin, args, worktree)
    // As the system config, the kit's is below every other config of the worktree, and trusted
    // without asking.
    const env = { [KIT_ENV]: kit, MISE_SYSTEM_CONFIG_FILE: join(kit, "mise.toml") }
    return run(miseBin, args, worktree, env)
  }

  const pf = async (op: string, args: readonly string[], cwd: string): Promise<string> => {
    const ran = await run(bin, args, cwd)
    if (ran.status !== 0) {
      throw failure(op, `pitchfork ${args[0]} failed in ${cwd}`, ran.stderr.trim())
    }
    return ran.stdout
  }

  const git = async (op: string, args: readonly string[], cwd: string): Promise<string> => {
    const ran = await run("git", args, cwd)
    if (ran.status !== 0) throw failure(op, `git ${args[0]} failed in ${cwd}`, ran.stderr.trim())
    return ran.stdout.trim()
  }

  /** The worktree's git dir, and whether it is the main checkout. */
  const located = async (op: string, worktree: string) => {
    const gitDir = await git(op, ["rev-parse", "--absolute-git-dir"], worktree)
    const common = await git(
      op,
      ["rev-parse", "--path-format=absolute", "--git-common-dir"],
      worktree,
    )
    return { gitDir, commonDir: common, main: gitDir === common, mainPath: dirname(common) }
  }

  const namespaceOf = (project: string, worktree: string, main: boolean): string =>
    main ? slug(project) : `${slug(project)}-${slug(basename(worktree))}`

  const parsedList = async (
    op: string,
    args: readonly string[],
    cwd: string,
  ): Promise<Daemon[]> => {
    const stdout = await pf(op, ["list", "--json", ...args], cwd)
    let parsed: unknown
    try {
      parsed = JSON.parse(stdout)
    } catch {
      throw failure(op, "pitchfork list printed no JSON", stdout)
    }
    if (!Array.isArray(parsed)) throw failure(op, "pitchfork list printed no list")
    return parsed as Daemon[]
  }

  // One read serves a whole status round; a change of the stacks drops it.
  const reads: (() => void)[] = []
  const shared = <T>(read: (cwd: string) => Promise<T>): ((cwd: string) => Promise<T>) => {
    let last: { at: number; value: Promise<T> } | undefined
    reads.push(() => (last = undefined))
    return (cwd) => {
      if (last === undefined || Date.now() - last.at > SHARED_MS) {
        const entry = { at: Infinity, value: read(cwd) }
        last = entry
        entry.value.then(
          () => (entry.at = Date.now()),
          () => last === entry && (last = undefined),
        )
      }
      return last.value
    }
  }
  const everyDaemon = shared((cwd) => parsedList("list", [], cwd))
  // A stopped daemon reports no URL, yet its proxy hostname starts it.
  const hostnames = shared(async (cwd) =>
    hostnamesOf((await run(bin, ["proxy", "status", "--json"], cwd)).stdout),
  )

  const changes =
    <A extends unknown[]>(change: (...args: A) => Promise<void>) =>
    async (...args: A): Promise<void> => {
      try {
        await change(...args)
      } finally {
        for (const drop of reads) drop()
      }
    }

  const daemons = async (
    op: string,
    project: string,
    worktree: string,
    fresh = true,
  ): Promise<Daemon[]> => {
    const template = stackOf(project)?.template
    let listed: Daemon[]
    if (template === undefined) listed = await parsedList(op, ["--project"], worktree)
    else {
      const namespace = namespaceOf(project, worktree, (await located(op, worktree)).main)
      listed = fresh
        ? await parsedList(op, ["--namespace", namespace], worktree)
        : (await everyDaemon(worktree)).filter((d) => d.namespace === namespace)
    }
    // Outside any pitchfork.toml, `--project` means the global namespace,
    // whose daemons belong to no worktree.
    return listed.filter((d) => typeof d.name === "string" && d.namespace !== "global")
  }

  const idOf = (d: Daemon): string => `${d.namespace}/${d.name}`

  const stopRunning = async (op: string, project: string, worktree: string): Promise<void> => {
    const ids = (await daemons(op, project, worktree))
      .filter((d) => d.status === "running")
      .map(idOf)
    if (ids.length > 0) await pf(op, ["stop", ...ids], worktree)
  }

  /** Writes the template (or nothing) into the git dir and registers it with pitchfork. */
  const attach = async (
    op: string,
    project: string,
    worktree: string,
    gitDir: string,
    main: boolean,
  ): Promise<void> => {
    const template = stackOf(project)?.template
    const file = join(gitDir, CONFIG)
    // The main checkout's file stays when it is there: another worktree's attach labels it.
    if (!(main && existsSync(file))) {
      const text = template === undefined ? "" : await readFile(atHome(template), "utf8")
      const kit = kitOf(project)
      // A daemon gets the environment of pitchfork's supervisor, not of this command.
      const reference = new RegExp(`\\$(?:\\{${KIT_ENV}\\}|${KIT_ENV}\\b)`, "g")
      await writeFile(file, kit === undefined ? text : text.replace(reference, () => kit))
    }
    const namespace = namespaceOf(project, worktree, main)
    await pf(
      op,
      [
        "config",
        "add",
        file,
        "--dir",
        worktree,
        "--namespace",
        namespace,
        ...(main ? ["--label", slug(project)] : []),
      ],
      worktree,
    )
  }

  const defines = async (project: string, task: string, worktree: string): Promise<boolean> =>
    (await mise(project, ["tasks", "info", task], worktree)).status === 0

  return {
    list: async (project, worktree) => {
      const listed = await daemons("list", project, worktree, false)
      const named = listed.every((d) => urlOf(d.url) !== undefined)
        ? new Map<string, string>()
        : await hostnames(worktree)
      return listed.map((d) => serviceOf(d, named.get(`${worktree}\n${d.name}`), publicPort))
    },
    up: changes(async (project, worktree) => {
      if (stackOf(project) === undefined) {
        await pf("up", ["start", "--local", "--quiet"], worktree)
        return
      }
      const here = await located("up", worktree)
      // A leg's worktree comes from a bare mirror, which has no main checkout.
      const bare = await git(
        "up",
        ["--git-dir", here.commonDir, "rev-parse", "--is-bare-repository"],
        worktree,
      )
      // The main checkout carries the project's label, so its hostnames do not say `main`.
      if (bare !== "true") await attach("up", project, here.mainPath, here.commonDir, true)
      if (!here.main && stackOf(project)?.template !== undefined) {
        await attach("up", project, worktree, here.gitDir, false)
      }
      if (await defines(project, setupTask, worktree)) {
        const ran = await mise(project, ["run", setupTask], worktree)
        if (ran.status !== 0) {
          throw failure("up", `mise run ${setupTask} failed in ${worktree}`, ran.stderr.trim())
        }
      }
    }),
    down: changes(async (project, worktree) => {
      if (stackOf(project) === undefined) {
        await pf("down", ["stop", "--local"], worktree)
        return
      }
      if (await defines(project, teardownTask, worktree)) {
        await mise(project, ["run", teardownTask], worktree)
      }
      await stopRunning("down", project, worktree)
      const here = await located("down", worktree)
      await rm(join(here.gitDir, HOLD), { force: true })
      if (here.main || stackOf(project)?.template === undefined) return
      const file = join(here.gitDir, CONFIG)
      await pf("down", ["config", "remove", file], worktree)
      await rm(file, { force: true })
    }),
    idle: changes(async (project, worktree) => {
      if (stackOf(project) === undefined) return
      const here = await located("idle", worktree)
      if (existsSync(join(here.gitDir, HOLD))) return
      await stopRunning("idle", project, worktree)
    }),
    hold: changes(async (project: string, worktree: string, held: boolean) => {
      if (stackOf(project) === undefined) {
        throw failure("hold", `${project} has no service stack`)
      }
      const file = join((await located("hold", worktree)).gitDir, HOLD)
      if (!held) return rm(file, { force: true })
      await writeFile(file, "")
      // An explicit start: the proxy does not stop these daemons when idle.
      const ids = (await daemons("hold", project, worktree)).map(idOf)
      if (ids.length > 0) await pf("hold", ["start", ...ids], worktree)
    }),
    held: async (project, worktree) => {
      if (stackOf(project) === undefined) return undefined
      return existsSync(join((await located("held", worktree)).gitDir, HOLD))
    },
  }
}
