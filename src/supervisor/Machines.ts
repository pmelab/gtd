import type { MachineSettings, WorkspaceSettings } from "../workspace/index.js"

/** The host that serves every project without `projects.<p>.host`. */
export const BOX_HOST = "gtd:box"
/** The box's name when no machine without `ssh` is configured. */
const BOX_MACHINE = "gtd:box"

/** One host process: where it runs and what it serves. */
export interface ServedHost {
  readonly name: string
  readonly machine: string
  /** Absent with `command`: the box, where the host process is a local child process. */
  readonly ssh?: string
  /** The argv whose stdin and stdout are the host process, instead of ssh. */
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

/** The host that serves the project. */
export const hostOf = (settings: WorkspaceSettings, project: string): string =>
  settings.projects?.[project]?.host ?? BOX_HOST

/** Every host process the workspace runs: the configured hosts and the box host. */
export const servedHosts = (settings: WorkspaceSettings): ReadonlyMap<string, ServedHost> => {
  const box = boxMachine(settings)
  const served = new Map<string, ServedHost>([
    [
      BOX_HOST,
      {
        name: BOX_HOST,
        machine: box.name,
        ...(box.machine === undefined ? {} : { rex: box.machine.rex }),
      },
    ],
  ])
  for (const [name, host] of Object.entries(settings.hosts ?? {})) {
    const machine = settings.machines?.[host.machine]
    served.set(name, {
      name,
      machine: host.machine,
      ...(machine?.ssh === undefined ? {} : { ssh: machine.ssh }),
      ...(machine?.command === undefined ? {} : { command: machine.command }),
      ...(machine === undefined ? {} : { rex: machine.rex }),
      // Stryker disable next-line ConditionalExpression: an undefined roots reads as an absent one
      ...(host.roots === undefined ? {} : { roots: host.roots }),
    })
  }
  return served
}

/** The argv whose stdio is the host's process when it is not on the box. */
export const remoteArgv = (host: ServedHost): readonly string[] | undefined =>
  host.command ??
  (host.ssh === undefined ? undefined : ["ssh", host.ssh, "gtd", "workspace", "host"])

/** The machine whose host serves the project. */
export const machineOf = (settings: WorkspaceSettings, project: string): string =>
  settings.hosts?.[hostOf(settings, project)]?.machine ?? boxMachine(settings).name
