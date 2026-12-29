import { join } from "node:path"
import type { WorkspaceServices } from "../workspace/index.js"
import { pitchfork } from "../workspace-adapters/index.js"

/** What the box tells a leg of its project's stack. */
export interface LegStackSettings extends WorkspaceServices {
  readonly project: string
  /** Below the kit. */
  readonly template?: string
}

/** The project's stack in the worktree of a leg, from the kit copied to this machine. */
export interface LegStack {
  /** Attaches the stack, runs the setup task and starts every service. */
  readonly up: (worktree: string) => Promise<void>
  readonly down: (worktree: string) => Promise<void>
}

export const legStack = (settings: LegStackSettings, kit: string | undefined): LegStack => {
  const { project, template, ...options } = settings
  const services = pitchfork({
    ...options,
    projects: {
      [project]: {
        ...(kit === undefined ? {} : { kit }),
        ...(kit === undefined || template === undefined ? {} : { template: join(kit, template) }),
      },
    },
    // Below every other config of the worktree, and trusted without asking.
    ...(kit === undefined ? {} : { env: { MISE_SYSTEM_CONFIG_FILE: join(kit, "mise.toml") } }),
  })
  return {
    up: async (worktree) => {
      await services.up(project, worktree)
      // The hold is what starts the services; `down` removes it.
      await services.hold!(project, worktree, true)
    },
    down: (worktree) => services.down(project, worktree),
  }
}
