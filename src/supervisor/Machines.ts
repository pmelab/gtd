import type { MachineSettings, WorkspaceSettings } from "../workspace/index.js"

/** The space that serves every project without `projects.<p>.space`. */
export const BOX_SPACE = "gtd:box"
/** The box's name when no machine without `ssh` is configured. */
const BOX_MACHINE = "gtd:box"

/** One space process: where it runs and what it serves. */
export interface ServedSpace {
  readonly name: string
  readonly machine: string
  /** Absent with `command`: the box, where the space process is a local child process. */
  readonly ssh?: string
  /** The argv whose stdin and stdout are the space process, instead of ssh. */
  readonly command?: readonly string[]
  /** Absent: the terminal adapter's own server. */
  readonly rex?: string
  readonly roots?: readonly string[]
}

/** `box`, else the first machine without `ssh` or `command`, else a bare box. */
export const boxMachine = (
  settings: WorkspaceSettings,
): { readonly name: string; readonly machine?: MachineSettings } => {
  const machines = Object.entries(settings.machines ?? {})
  const found =
    settings.box === undefined
      ? machines.find(([, m]) => m.ssh === undefined && m.command === undefined)
      : machines.find(([name]) => name === settings.box)
  return found === undefined ? { name: BOX_MACHINE } : { name: found[0], machine: found[1] }
}

/** What a process of the project needs, and the machines that have all of it, the box first. */
export const placement = (
  settings: WorkspaceSettings,
  project: string,
  workflow: string | undefined,
): { readonly needs: readonly string[]; readonly machines: readonly string[] } => {
  const box = boxMachine(settings)
  const own = settings.projects?.[project]
  const needs = [
    ...new Set([
      ...(own?.needs ?? [box.name]),
      ...((workflow === undefined ? undefined : own?.workflows?.[workflow]?.needs) ?? []),
    ]),
  ]
  const candidates = new Map<string, MachineSettings | undefined>([
    [box.name, box.machine],
    ...Object.entries(settings.machines ?? {}),
  ])
  const machines = [...candidates]
    .filter(([name, machine]) => {
      const has = new Set([name, ...(machine?.capabilities ?? [])])
      return needs.every((need) => has.has(need))
    })
    .map(([name]) => name)
  return { needs, machines }
}

/** The space that serves the project. */
export const spaceOf = (settings: WorkspaceSettings, project: string): string =>
  settings.projects?.[project]?.space ?? BOX_SPACE

/** Every space process the workspace runs: the configured spaces and the box space. */
export const servedSpaces = (settings: WorkspaceSettings): ReadonlyMap<string, ServedSpace> => {
  const box = boxMachine(settings)
  const served = new Map<string, ServedSpace>([
    [
      BOX_SPACE,
      {
        name: BOX_SPACE,
        machine: box.name,
        ...(box.machine === undefined ? {} : { rex: box.machine.rex }),
      },
    ],
  ])
  for (const [name, space] of Object.entries(settings.spaces ?? {})) {
    const machine = settings.machines?.[space.machine]
    const rex = space.rex ?? machine?.rex
    served.set(name, {
      name,
      machine: space.machine,
      ...(machine?.ssh === undefined ? {} : { ssh: machine.ssh }),
      ...(machine?.command === undefined ? {} : { command: machine.command }),
      ...(rex === undefined ? {} : { rex }),
      // Stryker disable next-line ConditionalExpression: an undefined roots reads as an absent one
      ...(space.roots === undefined ? {} : { roots: space.roots }),
    })
  }
  return served
}

/** The argv whose stdio is the space's process when it is not on the box. */
export const remoteArgv = (space: ServedSpace): readonly string[] | undefined =>
  space.command ??
  (space.ssh === undefined ? undefined : ["ssh", space.ssh, "gtd", "workspace", "serve"])

/** The machine whose space serves the project. */
export const machineOf = (settings: WorkspaceSettings, project: string): string =>
  settings.spaces?.[spaceOf(settings, project)]?.machine ?? boxMachine(settings).name

/**
 * Whether the machine of the project's space has the needs the config declares. The box's
 * name, the need of a project without `needs`, does not count: its drives run at its space.
 */
export const spaceMeetsNeeds = (
  settings: WorkspaceSettings,
  project: string,
  workflow: string | undefined,
): boolean => {
  const own = settings.projects?.[project]
  const declared = { ...settings.projects, [project]: { ...own, needs: own?.needs ?? [] } }
  return placement({ ...settings, projects: declared }, project, workflow).machines.includes(
    machineOf(settings, project),
  )
}
