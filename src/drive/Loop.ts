import { PIN_PATH, envVariable, expandEnv, resolveEnv } from "../wire/index.js"
import type { AgentAdapter } from "../flows/index.js"

export type Key = "p" | "e" | "s" | "r" | "q" | "ctrl-c"

/** What reaches a running driver: a key in its pane, or a one-shot command through the control channel. */
export type DriveEvent =
  | { readonly kind: "key"; readonly key: Key }
  | {
      readonly kind: "proceed" | "retry" | "quit"
      readonly commit: string
      /** Answers the one-shot command: refused with a one-line reason, or accepted. */
      readonly reply: (answer: { readonly ok: boolean; readonly message?: string }) => void
    }

export interface RanGtd {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
}

/** The loop's only contact with the world; each port has a live adapter and an in-memory twin. */
export interface DrivePorts {
  /** One in-process invocation of the engine. */
  readonly gtd: (args: readonly string[], stdin?: string) => Promise<RanGtd>
  /** Runs a script, appending its output to `log`; the exit status. */
  readonly sh: (
    script: string,
    log: string,
    env: Readonly<Record<string, string>>,
  ) => Promise<number>
  /** The environment gtd runs in: where `GTD_<NAME>` values come from. */
  readonly env: Readonly<Record<string, string | undefined>>
  readonly head: () => Promise<string>
  /** Moves the commits made after `since` back into the working tree (a soft reset); how many there were. */
  readonly uncommit: (since: string) => Promise<number>
  readonly read: (path: string) => string | undefined
  readonly agent: AgentAdapter
  /** Makes the worktree ready for an agent turn; the reason when the agent may not start. */
  readonly prepare?: () => string | undefined
  /** The verdict for a judge gate's document, as `gtd judge answer` reads it. */
  readonly judge: (document: string) => Promise<string>
  readonly events: {
    readonly next: () => Promise<DriveEvent>
    /** `onInterrupt` fires on Ctrl+C while a step runs; the returned function stops watching. */
    readonly watchInterrupt: (onInterrupt: () => void) => () => void
  }
  readonly terminal: {
    readonly status: (
      state: "working" | "blocked" | "error" | "idle",
      title: string,
      message?: string,
    ) => void
    readonly print: (line: string) => void
  }
  readonly editor: (file: string) => Promise<void>
  readonly subshell: () => Promise<void>
  /** One driver for each worktree: `false` when another already runs. */
  readonly acquire: () => Promise<boolean>
  readonly release: () => void
  /** What a one-shot `gtd drive status` reports. */
  readonly publish: (phase: "working" | "gate", commit: string) => void
  /** Starts the driver again in the same pane; its exit status. */
  readonly reexec: (args: readonly string[]) => Promise<number>
  readonly cwd: string
  readonly now: () => number
}

export interface DriveArgs {
  readonly proceed?: string
  readonly retry?: string
  readonly wait?: boolean
}

const MAX_FIX_TURNS = 2

interface Beat {
  readonly kind: string
  readonly content: string
  readonly idle: boolean
  readonly state: string
  readonly label?: string
  readonly file?: string
  readonly judge?: string
  readonly env?: Readonly<Record<string, string>>
  readonly model?: string
  readonly system?: string
  readonly skills?: readonly string[]
  readonly fresh: string | null
  readonly session?: { readonly id: string; readonly resume: boolean }
  readonly signal?: unknown
  readonly log: string
  readonly pin?: string
  readonly params?: Readonly<Record<string, string>>
}

interface LandDocument {
  readonly settled: boolean
  readonly idle: boolean
}

const EXIT_QUIT = 130

/** A person's rest: a gate, or the person's edit at it (`capture`). */
const atPerson = (doc: Beat): boolean => doc.kind === "message" || doc.kind === "capture"

const pinOf = (io: DrivePorts): string | undefined => io.read(PIN_PATH)

type Outcome =
  | { readonly kind: "exit"; readonly code: number }
  | { readonly kind: "restart"; readonly args: readonly string[] }

/** Runs the process at this worktree to its end, or to a gate it cannot pass. Exit 0 only when the process is idle. */
export const drive = async (args: DriveArgs, io: DrivePorts): Promise<number> => {
  if (!(await io.acquire())) {
    io.terminal.print("gtd drive: a driver already runs in this worktree")
    return 1
  }
  let outcome: Outcome
  try {
    outcome = await loop(args, io)
  } finally {
    io.release()
  }
  // After the lock is free: the new driver on the new pin takes it.
  return outcome.kind === "restart" ? io.reexec(outcome.args) : outcome.code
}

// fallow-ignore-next-line complexity
const loop = async (args: DriveArgs, io: DrivePorts): Promise<Outcome> => {
  let beat = 1
  let judged = ""
  // A refused landing at a gate: the driver stays there and shows why.
  let refusal: string | undefined
  const exit = (code: number): Outcome => ({ kind: "exit", code })
  const refused = (result: RanGtd, what: string): Outcome => {
    io.terminal.status("error", what)
    io.terminal.print((result.stderr || result.stdout).trimEnd())
    return exit(1)
  }

  // eslint-disable-next-line no-constant-condition
  while (true) {
    const read = await io.gtd(["next", "--json"])
    if (read.exitCode !== 0) return refused(read, "gtd next failed")
    const doc = JSON.parse(read.stdout) as Beat
    const head = await io.head()

    if (doc.kind === "stalled") {
      io.terminal.status("error", `stalled at ${doc.state}`)
      io.terminal.print(doc.content.trimEnd())
      return exit(1)
    }
    if ((beat > 1 || args.wait) && doc.idle) {
      io.terminal.status("idle", "done")
      io.terminal.print((await io.gtd(["next"])).stdout.trimEnd())
      return exit(0)
    }

    let cost: number | undefined
    let model: string | undefined
    let started: number | undefined
    const before = pinOf(io)

    // A refused edit (`capture`) waits at the gate: landing it again would repeat the refusal.
    if (doc.kind === "message" || (doc.kind === "capture" && refusal !== undefined)) {
      const gate = doc.kind === "message"
      if (gate && doc.signal !== undefined) {
        io.terminal.print(doc.content.trimEnd())
        return exit(0)
      }
      let gateArgs = args
      if (gate && doc.judge !== undefined && doc.judge !== "" && head !== judged) {
        const answered = await judgeGate(doc, io)
        if (answered) {
          judged = head
          beat++
          continue
        }
        // A judge that failed gave no verdict: a person must see the gate.
        gateArgs = { ...args, wait: true }
      }
      const decision = await atGate(doc, head, beat, gateArgs, io, refusal)
      refusal = undefined
      if (decision === "quit") return exit(EXIT_QUIT)
      if (decision === "again") {
        beat++
        continue
      }
    } else if (doc.kind === "script") {
      started = io.now()
      io.terminal.status("working", doc.label ?? doc.state)
      io.publish("working", head)
      await io.sh(doc.content, doc.log, scriptEnv(doc, io))
    } else if (doc.kind === "prompt") {
      started = io.now()
      io.terminal.status("working", doc.label ?? doc.state)
      io.publish("working", head)
      const unprepared = io.prepare?.()
      if (unprepared !== undefined) {
        io.terminal.status("error", "agent not started")
        io.terminal.print(`gtd drive: ${unprepared}`)
        return exit(1)
      }
      const turn = await agentTurn(doc, io)
      await undoAgentCommits(head, io)
      if (turn.kind === "interrupted") {
        const decision = await atInterrupt(doc, head, io)
        if (decision === "quit") return exit(EXIT_QUIT)
        continue
      }
      if (!turn.ok) {
        io.terminal.status("error", "agent turn failed")
        io.terminal.print(`gtd drive: the agent turn failed — see ${doc.log}`)
        return exit(1)
      }
      cost = turn.cost
      model = turn.model
    }

    const landed = await land(doc, { cost, model, started }, io)
    if (landed.kind === "failed") {
      if (!atPerson(doc)) return exit(1)
      refusal = landed.reason
      beat++
      continue
    }
    if (landed.settled) {
      if (landed.idle) io.terminal.print((await io.gtd(["next"])).stdout.trimEnd())
      return exit(0)
    }
    const after = await io.head()
    // A landing that changes nothing repeats forever; the opening beat at a gate is the one harmless no-op.
    if (after === head && !(beat === 1 && doc.kind === "message")) {
      io.terminal.status("error", "nothing landed")
      io.terminal.print(`gtd drive: landing at ${doc.state} changed nothing — stopping`)
      return exit(1)
    }
    if (pinOf(io) !== before) {
      // A run started with parameters needs no person at the gate after its opening pin.
      const opening = doc.pin === "add" && doc.params !== undefined
      return { kind: "restart", args: opening ? [`--proceed=${after}`] : ["--wait"] }
    }
    beat++
  }
}

const liveEnv = (doc: Beat, io: DrivePorts): Record<string, string> =>
  resolveEnv(doc.env ?? {}, io.env)

const scriptEnv = (doc: Beat, io: DrivePorts): Record<string, string> =>
  Object.fromEntries(
    Object.entries(liveEnv(doc, io)).map(([name, value]) => [envVariable(name), value]),
  )

const agentTurn = async (
  doc: Beat,
  io: DrivePorts,
): Promise<
  | { readonly kind: "interrupted" }
  | { readonly kind: "done"; readonly ok: boolean; readonly cost?: number; readonly model?: string }
> => {
  const prompt = expandEnv((await io.gtd(["next"])).stdout, liveEnv(doc, io))
  const controller = new AbortController()
  const unwatch = io.events.watchInterrupt(() => controller.abort())
  try {
    const result = await io.agent.run({
      prompt,
      fresh: doc.fresh,
      session: doc.session,
      model: doc.model,
      system: doc.system,
      log: doc.log,
      signal: controller.signal,
      cwd: io.cwd,
    })
    if (controller.signal.aborted) return { kind: "interrupted" }
    return {
      kind: "done",
      ok: result.ok,
      ...(result.cost !== undefined ? { cost: result.cost } : {}),
      ...(result.model !== undefined ? { model: result.model } : {}),
    }
  } finally {
    unwatch()
  }
}

/** gtd commits each step itself: an agent's own commits go back into the tree, so the step commit holds them. */
const undoAgentCommits = async (since: string, io: DrivePorts): Promise<void> => {
  const undone = await io.uncommit(since)
  if (undone > 0)
    io.terminal.print(
      `gtd drive: undid ${undone} commit${undone === 1 ? "" : "s"} the agent made — gtd commits the step`,
    )
}

type GateDecision = "land" | "again" | "quit"

/** The keys of a rest for a person. Returns "land" to land the beat, "again" when the landing already happened, "quit" to stop. */
// fallow-ignore-next-line complexity
const atGate = async (
  doc: Beat,
  head: string,
  beat: number,
  args: DriveArgs,
  io: DrivePorts,
  refusal?: string,
): Promise<GateDecision> => {
  if (beat === 1 && !args.wait) {
    if (args.proceed === undefined && args.retry === undefined) return "land"
    if (args.proceed === head || args.retry === head) return "land"
    io.terminal.print(`gtd drive: HEAD is ${head}, not the commit asked for — waiting at the gate`)
  }
  io.terminal.status("blocked", doc.label ?? doc.state, refusal)
  io.terminal.print(doc.content.trimEnd())
  io.terminal.print("p proceed · e edit · s shell · r retry · q quit")
  io.publish("gate", head)
  // eslint-disable-next-line no-constant-condition
  while (true) {
    const event = await io.events.next()
    if (event.kind === "key") {
      if (event.key === "p") return "land"
      if (event.key === "q" || event.key === "ctrl-c") return "quit"
      if (event.key === "e" && doc.file !== undefined) await io.editor(doc.file)
      if (event.key === "s") await io.subshell()
      // An edit or a shell may have changed the rest: read it again.
      return "again"
    }
    if (event.kind === "quit") {
      event.reply({ ok: true })
      return "quit"
    }
    const current = await io.head()
    if (event.commit !== current) {
      event.reply({ ok: false, message: `HEAD is ${current}, not ${event.commit}` })
      continue
    }
    event.reply({ ok: true })
    return event.kind === "proceed" ? "land" : "again"
  }
}

/** Ctrl+C stopped one step: rest until the person continues it or quits. */
// fallow-ignore-next-line complexity
const atInterrupt = async (doc: Beat, head: string, io: DrivePorts): Promise<"again" | "quit"> => {
  io.terminal.status("blocked", `interrupted ${doc.label ?? doc.state}`)
  io.terminal.print("interrupted — p/r run the step again · s shell · q quit")
  io.publish("gate", head)
  // eslint-disable-next-line no-constant-condition
  while (true) {
    const event = await io.events.next()
    if (event.kind === "key") {
      if (event.key === "q" || event.key === "ctrl-c") return "quit"
      if (event.key === "s") {
        await io.subshell()
        continue
      }
      if (event.key === "p" || event.key === "r") return "again"
      continue
    }
    if (event.kind === "quit") {
      event.reply({ ok: true })
      return "quit"
    }
    const current = await io.head()
    if (event.commit !== current) {
      event.reply({ ok: false, message: `HEAD is ${current}, not ${event.commit}` })
      continue
    }
    event.reply({ ok: true })
    return "again"
  }
}

/** Asks the judge in this process and lands its verdict; `false` hands the gate to a person. */
const judgeGate = async (doc: Beat, io: DrivePorts): Promise<boolean> => {
  io.terminal.status("working", `judging ${doc.state}`)
  try {
    const verdict = await io.judge(doc.judge ?? "")
    const answered = await io.gtd(["judge", "answer", "--json"], verdict)
    if (answered.exitCode !== 0) {
      io.terminal.print(answered.stderr.trimEnd())
      return false
    }
    return true
  } catch (error) {
    io.terminal.print(
      `gtd drive: the judge failed — ${error instanceof Error ? error.message : String(error)}`,
    )
    return false
  }
}

/** `gtd land --json` refuses with a `{"state":"error","prompt":…}` line, then the same text for a person. */
const refusalReason = (failure: string): string => {
  try {
    const { prompt } = JSON.parse(failure.split("\n", 1)[0] ?? "") as { prompt?: unknown }
    if (typeof prompt === "string") return prompt
  } catch {
    // Not the JSON envelope: the text is the reason.
  }
  return failure
}

type Landed =
  | { readonly kind: "failed"; readonly reason?: string }
  | { readonly kind: "landed"; readonly settled: boolean; readonly idle: boolean }

/** Lands the beat. A refusal (or a script that fails) after an agent turn gets at most two fix turns. */
// fallow-ignore-next-line complexity
const land = async (
  doc: Beat,
  turn: { cost: number | undefined; model: string | undefined; started: number | undefined },
  io: DrivePorts,
): Promise<Landed> => {
  const flags = [
    ...(turn.cost !== undefined ? [`--cost=${turn.cost}`] : []),
    ...(turn.cost !== undefined && turn.model !== undefined ? [`--model=${turn.model}`] : []),
    ...(turn.started !== undefined
      ? [`--duration=${Math.round((io.now() - turn.started) / 1000)}`]
      : []),
  ]
  let fixes = 0
  let cost = turn.cost
  // eslint-disable-next-line no-constant-condition
  while (true) {
    const attempt = await io.gtd(["land", "--json", ...flags])
    if (attempt.exitCode === 0) {
      const fields = JSON.parse(attempt.stdout) as LandDocument
      return { kind: "landed", settled: fields.settled, idle: fields.idle }
    }
    const failure = (attempt.stderr || attempt.stdout).trim()
    if (doc.kind !== "prompt" || fixes >= MAX_FIX_TURNS) {
      const reason = refusalReason(failure)
      if (!atPerson(doc)) io.terminal.status("error", "landing refused")
      io.terminal.print(`gtd drive: landing refused — ${reason}`)
      return { kind: "failed", reason }
    }
    fixes++
    io.terminal.status("working", `fixing ${doc.label ?? doc.state}`)
    const controller = new AbortController()
    const fixedAt = await io.head()
    const fix = await io.agent.run({
      prompt: `Landing your work was refused:\n\n${failure}\n\nFix it.`,
      fresh: null,
      session: doc.session === undefined ? undefined : { id: doc.session.id, resume: true },
      model: doc.model,
      system: doc.system,
      log: doc.log,
      signal: controller.signal,
      cwd: io.cwd,
    })
    await undoAgentCommits(fixedAt, io)
    if (!fix.ok) {
      io.terminal.print(`gtd drive: the fix turn failed — see ${doc.log}`)
      return { kind: "failed" }
    }
    cost = (cost ?? 0) + (fix.cost ?? 0)
    flags.splice(
      0,
      flags.length,
      ...flags.filter((f) => !f.startsWith("--cost=")),
      ...(cost !== undefined ? [`--cost=${cost}`] : []),
    )
  }
}
