import { createHash, randomUUID } from "node:crypto"
import { lstatSync, readdirSync, readFileSync, readlinkSync } from "node:fs"
import { homedir } from "node:os"
import { isAbsolute, join, relative } from "node:path"
import {
  LEG_ENV,
  LEG_SKILLS_ENV,
  LEG_STACK_ENV,
  SUPERVISOR_ENV,
  SUPERVISOR_WORKTREE_ENV,
} from "../wire/index.js"
import {
  isAdapterFailure,
  type MachineLegSettings,
  type PaneSpace,
  type TerminalAdapter,
  type WorkspaceSettings,
} from "../workspace/index.js"
import { KIT_ENV } from "../workspace/internal.js"
import type { Launch } from "./Drivers.js"
import type { Placement } from "./Drives.js"
import type { LegStackSettings } from "./LegStack.js"
import { legWorktree } from "./Links.js"
import { boxMachine, machineOf, placement } from "./Machines.js"

/** What gtd's core does in a box worktree to send its process away on a leg. */
export interface BoxLegs {
  readonly lastMachine: (worktree: string) => string | undefined
  readonly handedBack: (worktree: string) => string | undefined
  readonly prepare: (
    worktree: string,
    args: readonly string[],
  ) => Promise<
    | { readonly kind: "ready"; readonly branch: string; readonly proceed: boolean }
    | { readonly kind: "rests" }
    | { readonly kind: "refused"; readonly reason: string; readonly oldPin?: true }
  >
  readonly skills: (worktree: string) => {
    readonly key: string
    readonly directory: string
    readonly dispose: () => void
  }
  readonly lease: (worktree: string, leg: { id: string; machine: string }) => string
  readonly handBack: (worktree: string, id: string) => void
  readonly head: (worktree: string) => string
}

export interface LegDeps {
  readonly settings: () => WorkspaceSettings
  readonly legs: BoxLegs
  /** This gtd's version: the leg's machine runs the same one. */
  readonly version: string
  readonly terminal: Pick<TerminalAdapter, "copy">
  /** The workflow of the worktree's process, and the leg an open lease names. */
  readonly process: (worktree: string) => Promise<{
    readonly workflow?: string
    readonly leg?: { readonly id: string; readonly machine: string }
  }>
  readonly place: (
    project: string,
    worktree: string,
    workflow: string | undefined,
    lastMachine: string | undefined,
    held: boolean,
  ) => Promise<Placement>
  /** Whether a person holds the worktree's services up. */
  readonly held: (project: string, worktree: string) => Promise<boolean>
  /** Keeps the start in the queue, with why it waits. */
  readonly queue: (
    worktree: string,
    entry: {
      readonly project: string
      readonly argv: readonly string[]
      readonly env: Readonly<Record<string, string>>
      readonly reason: string
    },
  ) => void
}

const DEFAULTS = {
  gitSocket: "~/.local/state/gtd/git.sock",
  supervisorSocket: "~/.local/state/gtd/supervisor.sock",
  root: "~/.local/share/gtd",
} satisfies Required<MachineLegSettings>

const MANIFEST = "gtd.skills.json"

/**
 * The git URL of a repository on the box, through the socket forwarded to the machine: `%G` makes
 * git ask for it as a `git daemon` expects. The shell fills in the machine's home. A push closes
 * its side before the box has answered, so socat must wait for that answer.
 */
export const boxUrl = (socket: string, repository: string): string => {
  const path = socket.replace(/^~(?=\/)/, "$HOME")
  const command = `exec socat -t600 - "UNIX-CONNECT:${path}"`
  // `%` is the escape of an `ext::` URL, which splits its command at spaces.
  const escaped = (text: string): string => text.replaceAll("%", "%%").replaceAll(" ", "% ")
  return `ext::sh -c ${escaped(command)} %G${escaped(repository)}`
}

const messageOf = (error: unknown): string =>
  isAdapterFailure(error) || error instanceof Error ? error.message : String(error)

const atHome = (path: string): string => path.replace(/^~(?=\/)/, () => homedir())

/** Names the content of a kit, and a file every copy of it has. */
const kitContent = (kit: string): { readonly key: string; readonly marker: string } => {
  const hash = createHash("sha256")
  const files = readdirSync(kit, { recursive: true, encoding: "utf8" })
    .sort()
    .filter((name) => !lstatSync(join(kit, name)).isDirectory())
  for (const name of files) {
    const path = join(kit, name)
    const stat = lstatSync(path)
    // rex copies links as links, and skips what is no file.
    const content = stat.isSymbolicLink()
      ? readlinkSync(path)
      : stat.isFile()
        ? readFileSync(path)
        : ""
    hash.update(JSON.stringify([name, stat.mode, content.length])).update(content)
  }
  const marker = files.find((name) => lstatSync(join(kit, name)).isFile())
  if (marker === undefined) throw new Error(`the kit ${kit} has no files`)
  return { key: hash.digest("hex").slice(0, 16), marker }
}

/** What a leg needs to bring up the project's stack; none for a project without one. */
const stackSettings = (
  settings: WorkspaceSettings,
  project: string,
): LegStackSettings | undefined => {
  const { services, kit } = settings.projects?.[project] ?? {}
  if (services === undefined) return undefined
  if (services.template === undefined) return { ...settings.services, project }
  const template = kit === undefined ? ".." : relative(atHome(kit), atHome(services.template))
  if (template.split("/")[0] === ".." || isAbsolute(template))
    throw new Error(`the stack's template is not in projects.${project}.kit`)
  return { ...settings.services, project, template }
}

/** Copies the project's kit to the machine; what tells the leg where it is there. */
const copyKit = async (
  { settings, terminal }: LegDeps,
  project: string,
  space: PaneSpace,
  root: string,
): Promise<Readonly<Record<string, string>>> => {
  const configured = settings().projects?.[project]?.kit
  if (configured === undefined) return {}
  const kit = atHome(configured)
  const { key, marker } = kitContent(kit)
  const there = `${root}/kits/${key}`
  await terminal.copy?.(space, kit, there, marker)
  return { [KIT_ENV]: there }
}

/** The machine of the worktree's next leg: only the box while its services are held. */
const placeOf = async (
  deps: LegDeps,
  project: string,
  worktree: string,
  workflow: string | undefined,
): Promise<Placement> => {
  let held: boolean
  try {
    held = await deps.held(project, worktree)
  } catch (error) {
    return { waits: `cannot tell whether its services are held: ${messageOf(error)}` }
  }
  return deps.place(project, worktree, workflow, deps.legs.lastMachine(worktree), held)
}

/** Where each driver starts; for a leg, everything before its pane opens. */
export const legLaunch = (deps: LegDeps): Launch => {
  /** The leg's start on `machine`, its lease committed; the reason when the process stays. */
  const leave = async (
    project: string,
    worktree: string,
    machine: string,
    args: readonly string[],
    env: Readonly<Record<string, string>>,
  ): ReturnType<Launch> => {
    const { legs } = deps
    let argv = args
    const queued = (error: unknown): "queued" => {
      const reason = `leg on ${machine}: ${messageOf(error)}`
      deps.queue(worktree, { project, argv, env, reason })
      return "queued"
    }
    try {
      const { rex, leg } = deps.settings().machines![machine]!
      const paths = { ...DEFAULTS, ...leg }
      const space = { name: machine, machine, rex }
      const ready = await legs.prepare(worktree, args)
      if (ready.kind === "rests") return "none"
      if (ready.kind === "refused") {
        const { machines } = placement(
          deps.settings(),
          project,
          (await deps.process(worktree)).workflow,
        )
        const stays = ready.oldPin === true && machines.includes(boxMachine(deps.settings()).name)
        return stays ? "here" : queued(ready.reason)
      }
      // What is queued from here on starts from the commits made on the way.
      const again = (): readonly string[] =>
        ready.proceed ? ["--proceed", legs.head(worktree)] : ["--wait"]
      argv = again()
      if (deps.terminal.copy === undefined)
        return queued("the terminal adapter copies no files to a machine")
      const stack = stackSettings(deps.settings(), project)
      const skills = legs.skills(worktree)
      const skillsThere = `${paths.root}/skills/${skills.key}`
      try {
        // Also with no skills: a machine that is away then fails here, before the lease.
        await deps.terminal.copy(space, skills.directory, skillsThere, MANIFEST)
      } finally {
        skills.dispose()
      }
      const kitEnv = await copyKit(deps, project, space, paths.root)
      const id = `leg-${randomUUID().slice(0, 8)}`
      const lease = legs.lease(worktree, { id, machine })
      return {
        space,
        cwd: "/",
        argv: [
          "mise",
          "exec",
          `npm:@pmelab/gtd@${deps.version}`,
          "--",
          "gtd",
          "drive",
          "--box",
          boxUrl(paths.gitSocket, worktree),
          "--mirror",
          `${paths.root}/mirrors/${project}.git`,
          "--branch",
          ready.branch,
          ...(ready.proceed ? ["--proceed", lease] : []),
        ],
        env: {
          ...env,
          [LEG_ENV]: id,
          [LEG_SKILLS_ENV]: skillsThere,
          ...kitEnv,
          ...(stack === undefined ? {} : { [LEG_STACK_ENV]: JSON.stringify(stack) }),
          [SUPERVISOR_ENV]: paths.supervisorSocket,
          [SUPERVISOR_WORKTREE_ENV]: legWorktree(worktree, id),
        },
        failed: (error) => {
          legs.handBack(worktree, id)
          argv = again()
          queued(error)
        },
      }
    } catch (error) {
      return queued(error)
    }
  }

  return async (project, worktree, args, env, ended) => {
    const settings = deps.settings()
    const box = boxMachine(settings).name
    // Only a process whose worktree is on the box goes on a leg; a workflow only adds needs.
    if (machineOf(settings, project) !== box) return "here"
    if (placement(settings, project, undefined).machines.every((m) => m === box)) return "here"
    const { workflow, leg } = await deps.process(worktree)
    const wait = (reason: string): "queued" => {
      deps.queue(worktree, { project, argv: args, env, reason })
      return "queued"
    }
    if (leg !== undefined) {
      if (!ended) return wait(`leg on ${leg.machine} still holds the process`)
      // The leg's pane ended with no hand-back, as when it could not reach the box: none will come.
      try {
        deps.legs.handBack(worktree, leg.id)
      } catch (error) {
        return wait(`leg on ${leg.machine}: ${messageOf(error)}`)
      }
    }
    if (placement(settings, project, workflow).machines.every((m) => m === box)) return "here"
    const placed = await placeOf(deps, project, worktree, workflow)
    if ("waits" in placed) return wait(placed.waits)
    return placed.machine === box ? "here" : leave(project, worktree, placed.machine, args, env)
  }
}
