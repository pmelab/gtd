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

/** The machine without `ssh` or `command`, as configured, else a bare box. */
const boxMachine = (
  settings: WorkspaceSettings,
): { readonly name: string; readonly machine?: MachineSettings } => {
  const found = Object.entries(settings.machines ?? {}).find(
    ([, m]) => m.ssh === undefined && m.command === undefined,
  )
  return found === undefined ? { name: BOX_MACHINE } : { name: found[0], machine: found[1] }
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
