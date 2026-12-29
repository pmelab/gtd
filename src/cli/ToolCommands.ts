import { Context } from "effect"
import type { Effect } from "effect"
import type { BoxLegs, HostOps } from "../platform/index.js"
import type { AgentAdapter } from "../flows/index.js"
import type { WorktreeFilter } from "../workspace/internal.js"

interface WorkspaceRequest {
  readonly flags: {
    readonly config?: string
    readonly host?: string
    readonly port?: number
    readonly selfSigned: boolean
    readonly http?: boolean
  }
  /** Where the innermost `gtd.workspace.ts` lookup starts, and what `--config` is relative to. */
  readonly cwd: string
  /** `$XDG_STATE_HOME`, else `~/.local/state`: the supervisor's state lives below it. */
  readonly stateHome: string
  /** This gtd's version: the dashboard's service worker cache and reload check use it. */
  readonly version: string
  /** Evaluates a TypeScript module the way `gtd.config.ts` is, `@pmelab/gtd/*` served by this gtd. */
  readonly loadModule: (path: string) => Promise<Readonly<Record<string, unknown>>>
  /** Sends a process of a box worktree away on a leg, and takes it back. */
  readonly legs: BoxLegs
}

/** No fields means the workspace pause. */
interface PauseScope {
  readonly project?: string
  readonly feed?: string
}

/** `gtd workspace status --json`: the fields its plain listing reads. */
export interface WorkspaceStatus {
  readonly projects: readonly {
    readonly id: string
    readonly worktrees: readonly {
      readonly path: string
      readonly branch?: string
      readonly status: string
      readonly label: string
      readonly workflow?: string
    }[]
  }[]
  readonly feeds: readonly {
    readonly feed: string
    readonly project: string
    readonly failing?: string
  }[]
}

/** What the running supervisor answers to a control request it accepts. */
export interface WorkspaceControlReply {
  readonly paused?: readonly PauseScope[]
  readonly status?: WorkspaceStatus
  /** `new`: the worktree's path, and why its services did not start. */
  readonly path?: string
  readonly failure?: string
}

/** `gtd workspace proceed|retry|note|new|pause|resume`: a request for the running supervisor. */
export interface WorkspaceControlRequest {
  readonly request:
    | {
        readonly command: "proceed" | "retry"
        readonly worktree: string
        readonly commit: string
        readonly now?: boolean
      }
    | {
        readonly command: "note"
        readonly worktree: string
        readonly note: {
          readonly message: string
          readonly error: boolean
          /** Also send it as a notification. */
          readonly notify?: boolean
        } | null
      }
    | { readonly command: "paused" | "status" }
    | { readonly command: "new"; readonly project: string; readonly text: string }
    | {
        readonly command: "pause" | "resume"
        readonly project?: string
        readonly feed?: string
        readonly wait?: boolean
      }
  readonly config?: string
  readonly cwd: string
  readonly stateHome: string
}

interface WorkspaceNowRequest {
  readonly config?: string
  readonly filter?: WorktreeFilter
  readonly cwd: string
  readonly stateHome: string
  readonly loadModule: (path: string) => Promise<Readonly<Record<string, unknown>>>
}

interface JudgeRequest {
  readonly provider: "fixed" | "jev" | "llm" | undefined
  readonly answers?: string | undefined
  readonly model?: string | undefined
  readonly cwd: string
  readonly env: Readonly<Record<string, string | undefined>>
  readonly input: string
}

/** `gtd drive`: the loop itself, or one of its one-shot commands. */
interface DriveRequest {
  readonly action: "run" | "proceed" | "retry" | "quit" | "status"
  readonly commit?: string
  readonly proceed?: string
  readonly retry?: string
  readonly wait: boolean
  readonly working: boolean
  readonly json: boolean
  /** The configured agent adapter; absent, the composition root runs `claude()`. */
  readonly agent?: AgentAdapter
  /** Makes the worktree ready for an agent turn; the reason when the agent may not start. */
  readonly prepare?: () => string | undefined
  readonly cwd: string
  readonly env: Readonly<Record<string, string | undefined>>
}

/** `gtd triage` and `gtd resolve`: one headless agent turn with gtd's prompt. */
interface AssistRequest {
  readonly task: "triage" | "resolve"
  readonly label: string
  /** The configured agent adapter; absent, the composition root runs `claude()`. */
  readonly agent?: AgentAdapter
  readonly cwd: string
}

/** The exit status, and what a one-shot command prints. The loop writes its own terminal. */
interface DriveOutcome {
  readonly code: number
  readonly stdout: string
  /** A refusal's one-line reason. */
  readonly stderr?: string
}

/**
 * The subcommands backed by a driver or tool. Core may not import those
 * units, so the composition root provides them here.
 */
export class ToolCommands extends Context.Service<
  ToolCommands,
  {
    readonly workspace: (
      request: WorkspaceRequest,
      out: { readonly write: (chunk: string) => void; readonly flush: () => void },
    ) => Effect.Effect<void, Error>
    readonly workspaceControl: (
      request: WorkspaceControlRequest,
    ) => Effect.Effect<WorkspaceControlReply | undefined, Error>
    /** `gtd workspace now`: the Now view in the terminal. */
    readonly workspaceNow: (request: WorkspaceNowRequest) => Effect.Effect<void, Error>
    /** `gtd workspace serve`: a supervisor's requests from stdin, answered on stdout. */
    readonly workspaceServe: () => Effect.Effect<void, Error>
    /** `gtd` runs THIS gtd, so the LSP never reads a different version's state than the one it ships with. */
    readonly lsp: (gtd: HostOps["self"]) => Effect.Effect<void, Error>
    readonly judge: (request: JudgeRequest) => Promise<string>
    readonly drive: (request: DriveRequest) => Promise<DriveOutcome>
    /** The service stack of a leg: `settings` is what the box sent, `kit` the copy of the project's kit. */
    readonly legStack: (
      settings: string,
      kit: string | undefined,
    ) => Promise<{
      readonly up: (worktree: string) => Promise<void>
      readonly down: (worktree: string) => Promise<void>
    }>
    readonly assist: (request: AssistRequest) => Promise<{
      readonly ok: boolean
      readonly answer: string
      readonly failure: string | undefined
    }>
  }
>()("ToolCommands") {}
