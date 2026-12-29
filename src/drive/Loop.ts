import {
  EXIT_LEG_AT_GATE,
  LEG_ENV,
  PIN_PATH,
  envVariable,
  expandEnv,
  renderBeatPlain,
  resolveEnv,
  type BeatDocument,
} from "../wire/index.js"
import type { AgentAdapter, AgentTurn } from "../flows/index.js"
import { OPENING, answerFile, answersGate, needOf, transition, type Gate } from "./Gate.js"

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

/** What the driver records for a turn it lands; `verdict` is a judge's answer, as `gtd judge answer` reads it. */
export interface LandTurn {
  readonly cost?: number
  readonly model?: string
  readonly duration?: number
  readonly verdict?: string
}

export type Landed =
  | { readonly kind: "refused"; readonly reason: string }
  | { readonly kind: "landed"; readonly settled: boolean; readonly idle: boolean }

/** The engine of this process, called in-process: the same calls `gtd next` and `gtd land` make. */
export interface DriveEngine {
  /** The next beat; fails with the reason gtd cannot say. */
  readonly next: () => Promise<BeatDocument>
  readonly land: (turn: LandTurn) => Promise<Landed>
  readonly head: () => Promise<string>
  /** Moves the commits made after `since` back into the working tree (a soft reset); how many there were. */
  readonly uncommit: (since: string) => Promise<number>
}

/** A leased driver's link to the box, on another machine than the process's worktree. */
export interface DriveLeg {
  /**
   * Pushes what landed. Tries again while the box does not answer, telling
   * `waiting` why; the reason when the box refuses: the leg has ended.
   */
  readonly push: (waiting: (reason: string) => void) => Promise<string | undefined>
  /** Commits the hand-back on the process branch; nothing when this leg holds no lease. */
  readonly handBack: () => void
}

/** The loop's only contact with the world; each port has a live adapter and an in-memory twin. */
export interface DrivePorts {
  readonly engine: DriveEngine
  /** Runs a script, appending its output to `log`; the exit status. */
  readonly sh: (
    script: string,
    log: string,
    env: Readonly<Record<string, string>>,
  ) => Promise<number>
  /** The environment gtd runs in: where `GTD_<NAME>` values come from. */
  readonly env: Readonly<Record<string, string | undefined>>
  readonly read: (path: string) => string | undefined
  readonly agent: AgentAdapter
  /** Set in a leg: the driver pushes each landing, hands back at its rest and never waits at a gate. */
  readonly leg?: DriveLeg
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

type Beat = BeatDocument

const EXIT_QUIT = 130

/** A person's rest: a gate, or the person's edit at it (`capture`). */
const atPerson = (doc: Beat): boolean => doc.kind === "message" || doc.kind === "capture"

const leaseRefusal = (doc: Beat, io: DrivePorts): string | undefined => {
  const lease = doc.lease
  if (lease === undefined && io.leg !== undefined)
    return "gtd drive: no lease is open — the box has taken this leg back"
  if (lease === undefined || io.env[LEG_ENV] === lease.id) return undefined
  return `gtd drive: this process is leased to leg ${lease.id} on ${lease.machine} — it drives there until the leg is handed back`
}

const pinOf = (io: DrivePorts): string | undefined => io.read(PIN_PATH)

const reasonOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

type Outcome =
  | { readonly kind: "exit"; readonly code: number; readonly refused?: boolean }
  | { readonly kind: "restart"; readonly args: readonly string[] }

/** The box refused a push: the leg writes nothing more, not even a hand-back. */
const LEG_ENDED: Outcome = { kind: "exit", code: 1, refused: true }

/** `false` when the box refused what landed; always `true` outside a leg. */
const pushed = async (io: DrivePorts): Promise<boolean> => {
  let told = false
  const refusal = await io.leg?.push((reason) => {
    if (told) return
    told = true
    io.terminal.status("working", "waiting for the box")
    io.terminal.print(`gtd drive: the box does not answer, trying again — ${reason}`)
  })
  if (refusal === undefined) return true
  io.terminal.status("error", "leg ended")
  io.terminal.print(`gtd drive: the box refused the push — this leg has ended\n${refusal}`)
  return false
}

/** Runs the process at this worktree to its end, or to a gate it cannot pass. Exit 0 only when the process is idle. */
export const drive = async (args: DriveArgs, io: DrivePorts): Promise<number> => {
  if (!(await io.acquire())) {
    io.terminal.print("gtd drive: a driver already runs in this worktree")
    return 1
  }
  let outcome: Outcome
  try {
    outcome = await (io.leg === undefined ? loop(args, io) : legLoop(args, io))
    if (outcome.kind === "exit" && !outcome.refused) {
      io.leg?.handBack()
      if (!(await pushed(io))) outcome = LEG_ENDED
    }
  } finally {
    io.release()
  }
  // After the lock is free: the new driver on the new pin takes it.
  return outcome.kind === "restart" ? io.reexec(outcome.args) : outcome.code
}

/** The loop in a leg: whatever it throws is a rest too, so the lease does not stay open. */
const legLoop = async (args: DriveArgs, io: DrivePorts): Promise<Outcome> => {
  try {
    return await loop(args, io)
  } catch (error) {
    io.terminal.status("error", "driver failed")
    io.terminal.print(`gtd drive: ${reasonOf(error)}`)
    return { kind: "exit", code: 1 }
  }
}

// fallow-ignore-next-line complexity
const loop = async (args: DriveArgs, io: DrivePorts): Promise<Outcome> => {
  let gate: Gate = OPENING
  const exit = (code: number): Outcome => ({ kind: "exit", code })
  const printRest = async (): Promise<void> =>
    io.terminal.print(renderBeatPlain(await io.engine.next()).trimEnd())

  // eslint-disable-next-line no-constant-condition
  while (true) {
    let doc: Beat
    try {
      doc = await io.engine.next()
    } catch (error) {
      io.terminal.status("error", "gtd next failed")
      io.terminal.print(reasonOf(error))
      return exit(1)
    }
    const leased = leaseRefusal(doc, io)
    if (leased !== undefined) {
      io.terminal.status("blocked", "leased")
      io.terminal.print(leased)
      return exit(1)
    }
    const head = await io.engine.head()

    if (doc.kind === "stalled") {
      io.terminal.status("error", `stalled at ${doc.state}`)
      io.terminal.print(doc.content.trimEnd())
      return exit(1)
    }
    if ((gate.beat > 1 || args.wait) && doc.idle) {
      io.terminal.status("idle", "done")
      await printRest()
      return exit(0)
    }

    let turn: Turn = {}
    const before = pinOf(io)
    const need = needOf(gate, doc, head)

    if (need === "signal") {
      io.terminal.print(doc.content.trimEnd())
      return exit(0)
    }
    if (need === "judge" && (await judgeGate(doc, io))) {
      if (!(await pushed(io))) return LEG_ENDED
      gate = transition(gate, { kind: "judge", head })
      continue
    }
    if (need === "judge" || need === "person") {
      // A judge that failed gave no verdict: a person must see the gate.
      const gateArgs = need === "judge" ? { ...args, wait: true } : args
      const decision = await atGate(doc, head, gate, gateArgs, io)
      gate = transition(gate, { kind: "wait" })
      if (decision === "quit") return exit(EXIT_QUIT)
      if (decision === "leave") return exit(EXIT_LEG_AT_GATE)
      if (decision === "again") {
        gate = transition(gate, { kind: "pass" })
        continue
      }
    } else if (doc.kind === "script") {
      turn = { started: io.now() }
      io.terminal.status("working", doc.label ?? doc.state)
      io.publish("working", head)
      await io.sh(doc.content, doc.log, scriptEnv(doc, io))
    } else if (doc.kind === "prompt") {
      const started = io.now()
      io.terminal.status("working", doc.label ?? doc.state)
      io.publish("working", head)
      const unprepared = io.prepare?.()
      if (unprepared !== undefined) {
        io.terminal.status("error", "agent not started")
        io.terminal.print(`gtd drive: ${unprepared}`)
        return exit(1)
      }
      const ran = await agentTurn(doc, io)
      await undoAgentCommits(head, io)
      if (ran.kind === "interrupted") {
        const decision = await atInterrupt(doc, head, io)
        if (decision === "quit") return exit(EXIT_QUIT)
        continue
      }
      if (!ran.ok) {
        io.terminal.status("error", "agent turn failed")
        io.terminal.print(`gtd drive: the agent turn failed — see ${doc.log}`)
        return exit(1)
      }
      turn = { started, cost: ran.cost, model: ran.model }
    }

    const landed = await land(doc, turn, io)
    if (landed.kind === "failed") {
      if (!atPerson(doc)) return exit(1)
      gate = transition(gate, { kind: "refused", reason: landed.reason ?? "" })
      continue
    }
    if (!(await pushed(io))) return LEG_ENDED
    // A leg has no config to read the next process's first step with.
    if (io.leg !== undefined && landed.idle && pinOf(io) === undefined) {
      io.terminal.status("idle", "done")
      return exit(0)
    }
    if (landed.settled) {
      if (landed.idle) await printRest()
      return exit(0)
    }
    const after = await io.engine.head()
    // A landing that changes nothing repeats forever; the opening beat at a gate is the one harmless no-op.
    if (after === head && !(gate.beat === 1 && doc.kind === "message")) {
      io.terminal.status("error", "nothing landed")
      io.terminal.print(`gtd drive: landing at ${doc.state} changed nothing — stopping`)
      return exit(1)
    }
    if (pinOf(io) !== before) {
      // The beat document carries `params` only where its driver passes the gate.
      return {
        kind: "restart",
        args: doc.params !== undefined ? [`--proceed=${after}`] : ["--wait"],
      }
    }
    gate = transition(gate, { kind: "pass" })
  }
}

interface Turn {
  readonly cost?: number | undefined
  readonly model?: string | undefined
  readonly started?: number
}

const liveEnv = (doc: Beat, io: DrivePorts): Record<string, string> =>
  resolveEnv(doc.env ?? {}, io.env)

const scriptEnv = (doc: Beat, io: DrivePorts): Record<string, string> =>
  Object.fromEntries(
    Object.entries(liveEnv(doc, io)).map(([name, value]) => [envVariable(name), value]),
  )

/** An agent that throws failed its turn: the caller still undoes the commits it made. */
const runAgent = async (turn: AgentTurn, io: DrivePorts): ReturnType<AgentAdapter["run"]> => {
  try {
    return await io.agent.run(turn)
  } catch (error) {
    const failure = reasonOf(error)
    if (!turn.signal.aborted) io.terminal.print(`gtd drive: the agent failed — ${failure}`)
    return { ok: false, cost: undefined, model: turn.model, failure }
  }
}

const agentTurn = async (
  doc: Beat,
  io: DrivePorts,
): Promise<
  | { readonly kind: "interrupted" }
  | { readonly kind: "done"; readonly ok: boolean; readonly cost?: number; readonly model?: string }
> => {
  const prompt = expandEnv(renderBeatPlain(doc), liveEnv(doc, io))
  const controller = new AbortController()
  const unwatch = io.events.watchInterrupt(() => controller.abort())
  try {
    const result = await runAgent(
      {
        prompt,
        fresh: doc.fresh,
        session: doc.session,
        model: doc.model,
        system: doc.system,
        log: doc.log,
        signal: controller.signal,
        cwd: io.cwd,
      },
      io,
    )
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
  const undone = await io.engine.uncommit(since)
  if (undone > 0)
    io.terminal.print(
      `gtd drive: undid ${undone} commit${undone === 1 ? "" : "s"} the agent made — gtd commits the step`,
    )
}

type GateDecision = "land" | "again" | "quit" | "leave"

/** The keys of a rest for a person. Returns "land" to land the beat, "again" when the landing already happened, "quit" to stop, "leave" when a leg leaves the gate to the box. */
// fallow-ignore-next-line complexity
const atGate = async (
  doc: Beat,
  head: string,
  { beat, refusal }: Gate,
  args: DriveArgs,
  io: DrivePorts,
): Promise<GateDecision> => {
  if (beat === 1 && !args.wait) {
    if (args.proceed === undefined && args.retry === undefined) return "land"
    if (args.proceed === head || args.retry === head) return "land"
    io.terminal.print(`gtd drive: HEAD is ${head}, not the commit asked for — waiting at the gate`)
  }
  io.terminal.status("blocked", doc.label ?? doc.state, refusal)
  io.terminal.print(doc.content.trimEnd())
  if (io.leg !== undefined) return "leave"
  if (doc.kind === "capture" && refusal === undefined && !answersGate(doc))
    io.terminal.print(
      `gtd drive: the tree changed outside ${answerFile(doc) ?? "a steering file"} — not landed as an answer; p lands it`,
    )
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
    const current = await io.engine.head()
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
    const current = await io.engine.head()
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
    const answered = await io.engine.land({ verdict: await io.judge(doc.judge ?? "") })
    if (answered.kind === "refused") {
      io.terminal.print(answered.reason)
      return false
    }
    return true
  } catch (error) {
    io.terminal.print(`gtd drive: the judge failed — ${reasonOf(error)}`)
    return false
  }
}

type Landing =
  | { readonly kind: "failed"; readonly reason?: string }
  | { readonly kind: "landed"; readonly settled: boolean; readonly idle: boolean }

/** Lands the beat. A refusal (or a script that fails) after an agent turn gets at most two fix turns. */
// fallow-ignore-next-line complexity
const land = async (doc: Beat, turn: Turn, io: DrivePorts): Promise<Landing> => {
  const duration =
    turn.started !== undefined ? Math.round((io.now() - turn.started) / 1000) : undefined
  let cost = turn.cost
  let fixes = 0
  // eslint-disable-next-line no-constant-condition
  while (true) {
    const attempt = await io.engine.land({
      ...(cost !== undefined ? { cost } : {}),
      ...(cost !== undefined && turn.model !== undefined ? { model: turn.model } : {}),
      ...(duration !== undefined ? { duration } : {}),
    })
    if (attempt.kind === "landed") return attempt
    if (doc.kind !== "prompt" || fixes >= MAX_FIX_TURNS) {
      if (!atPerson(doc)) io.terminal.status("error", "landing refused")
      io.terminal.print(`gtd drive: landing refused — ${attempt.reason}`)
      return { kind: "failed", reason: attempt.reason }
    }
    fixes++
    io.terminal.status("working", `fixing ${doc.label ?? doc.state}`)
    const controller = new AbortController()
    const fixedAt = await io.engine.head()
    const fix = await runAgent(
      {
        prompt: `Landing your work was refused:\n\n${attempt.reason}\n\nFix it.`,
        fresh: null,
        session: doc.session === undefined ? undefined : { id: doc.session.id, resume: true },
        model: doc.model,
        system: doc.system,
        log: doc.log,
        signal: controller.signal,
        cwd: io.cwd,
      },
      io,
    )
    await undoAgentCommits(fixedAt, io)
    if (!fix.ok) {
      io.terminal.print(`gtd drive: the fix turn failed — see ${doc.log}`)
      return { kind: "failed" }
    }
    cost = (cost ?? 0) + (fix.cost ?? 0)
  }
}
