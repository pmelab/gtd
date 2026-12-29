import { Effect, FileSystem, Layer } from "effect"
import { ChildProcessSpawner } from "effect/process"
import { driveEngine, nodeCliIo, ToolCommands, type LiveToolCommands } from "./cli/index.js"
import type { DriveEngine } from "./drive/index.js"
import type { LegStackSettings } from "./supervisor/index.js"
import { CommandRunner, GtdError, GtdUsageError, runLiveDrive } from "./platform/index.js"

// Each tool is imported only when its subcommand runs, so `gtd next` never
// evaluates ui, lsp or judge code (the one-file bundle still carries it).
// Imports stay destructured where they are awaited: that is the shape fallow
// traces a dynamic import's uses through. A tool that fails to load fails its
// command as a GtdError, like any other failure, never as a defect; only the
// import is caught, so a bug in the tool still surfaces as one.
const loadFailure =
  (tool: string) =>
  (error: unknown): GtdError =>
    new GtdError(
      `gtd ${tool}: could not load — ${error instanceof Error ? error.message : String(error)}`,
    )

const lazy = <A, E, R>(
  tool: string,
  load: () => Promise<() => Effect.Effect<A, E, R>>,
): Effect.Effect<A, E | GtdError, R> =>
  Effect.tryPromise({ try: load, catch: loadFailure(tool) }).pipe(Effect.flatMap(Effect.suspend))

export const liveToolCommands = Layer.effect(
  ToolCommands,
  Effect.gen(function* () {
    const shell = yield* CommandRunner
    const fs = yield* FileSystem.FileSystem
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const judge: ToolCommands["Service"]["judge"] = async (request) => {
      const { runJudge, liveJudgeIo } = await import("./judges/index.js").catch(
        (error: unknown) => {
          throw loadFailure("judge")(error)
        },
      )
      const io = await Effect.runPromise(
        liveJudgeIo.pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        ),
      )
      return runJudge({ ...request, io })
    }
    // The loop calls the engine in this process.
    const engine = (): DriveEngine => driveEngine(nodeCliIo(liveToolCommands))
    return {
      workspace: (request, out) =>
        lazy("workspace", async () => {
          const { runWorkspaceCommand, SupervisorClock, SupervisorHost, UserlandTools } =
            await import("./supervisor/index.js")
          const { UiListener, UiShell, UiUsageError, liveUiHost } = await import("./ui/index.js")
          return () =>
            runWorkspaceCommand(request, out).pipe(
              Effect.provideService(UiShell, shell),
              Effect.provideService(FileSystem.FileSystem, fs),
              Effect.provide(UiListener.Live),
              Effect.provide(liveUiHost),
              Effect.provide(SupervisorHost.Live),
              Effect.provide(UserlandTools.Live),
              Effect.provide(SupervisorClock.Live),
              Effect.mapError((error) =>
                error instanceof UiUsageError
                  ? new GtdUsageError(error.message, error.detail)
                  : new GtdError(error.message, error.detail),
              ),
            )
        }),
      workspaceControl: (request) =>
        lazy("workspace", async () => {
          const { runControlCommand } = await import("./supervisor/index.js")
          return () =>
            runControlCommand(request).pipe(
              Effect.mapError((error) => new GtdError(error.message, error.detail)),
            )
        }),
      workspaceNow: (request) =>
        lazy("workspace", async () => {
          const { runNowCommand, SupervisorHost } = await import("./supervisor/index.js")
          return () =>
            runNowCommand(request).pipe(
              Effect.provide(SupervisorHost.Live),
              Effect.mapError((error) => new GtdError(error.message, error.detail)),
            )
        }),
      workspaceServe: () =>
        lazy("workspace", async () => {
          const { runServeCommand, SupervisorHost } = await import("./supervisor/index.js")
          const { liveUiHost } = await import("./ui/index.js")
          return () =>
            runServeCommand(process.stdin, process.stdout).pipe(
              Effect.provide(SupervisorHost.Live),
              Effect.provide(liveUiHost),
            )
        }),
      lsp: (gtd) =>
        lazy("lsp", async () => {
          const { startLspServer } = await import("./lsp/index.js")
          return () => startLspServer({ gtd })
        }),
      judge,
      legStack: async (settings, kit) => {
        const loaded = async () => {
          try {
            const { legStack } = await import("./supervisor/index.js")
            return legStack
          } catch (error) {
            throw loadFailure("drive")(error)
          }
        }
        return (await loaded())(JSON.parse(settings) as LegStackSettings, kit)
      },
      assist: async ({ agent, ...request }) => {
        const loaded = async () => {
          try {
            const { assist } = await import("./agent/internal.js")
            const { claude } = await import("./agent/index.js")
            return { assist, claude }
          } catch (error) {
            throw loadFailure(request.task)(error)
          }
        }
        const { assist, claude } = await loaded()
        return assist({ ...request, agent: agent ?? claude() })
      },
      drive: async (request) => {
        // The bundled adapter is the default: loaded only when a loop runs without a configured one.
        const agent =
          request.agent ??
          (
            await import("./agent/index.js").catch((error: unknown) => {
              throw loadFailure("drive")(error)
            })
          ).claude()
        return runLiveDrive({ ...request, agent }, engine(), (document) =>
          judge({
            provider: undefined,
            cwd: request.cwd,
            env: request.env,
            input: document,
          }),
        )
      },
    }
  }),
) satisfies LiveToolCommands
