import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { answersGate, needOf, OPENING } from "../drive/index.js"
import { PIN_PATH, LEG_BOX_ENV, type BeatDocument } from "../wire/index.js"
import { GtdError } from "./Commentary.js"
import { commitOn, git, lastLegMessage } from "./NodeLeg.js"
import { livePinFile } from "./NodePinFile.js"
import { readManifest, SKILLS_MANIFEST } from "./NodeSkills.js"
import { GTD_BRANCH_PREFIX, userBranchOf } from "./RetainedHistory.js"

/** Whether a leg may start in a worktree of the box. */
export type LegReady =
  /** `proceed`: the leg lands the gate it opens at. */
  | { readonly kind: "ready"; readonly branch: string; readonly proceed: boolean }
  /** The process rests where no driver is needed. */
  | { readonly kind: "rests" }
  /** `oldPin`: the pin cannot take a leg, but it can drive on the box. */
  | { readonly kind: "refused"; readonly reason: string; readonly oldPin?: true }

/** The workflow's pinned skills, staged as a leg reads them. */
export interface LegSkills {
  /** Names the content: a machine that has a copy under this key needs no other. */
  readonly key: string
  readonly directory: string
  readonly dispose: () => void
}

/** What the supervisor does in a box worktree to send its process away on a leg. */
export interface BoxLegs {
  /** The machine of the process's last leg away from the box. */
  readonly lastMachine: (worktree: string) => string | undefined
  /** The process's last leg, once its hand-back is committed. */
  readonly handedBack: (worktree: string) => string | undefined
  /**
   * Brings the process to a commit a leg can start from: runs its pin beat, and lands the answer
   * or signal that waits uncommitted, since a leg sees commits only.
   */
  readonly prepare: (worktree: string, args: readonly string[]) => Promise<LegReady>
  readonly skills: (worktree: string) => LegSkills
  /** Commits the lease, and makes the worktree follow what is pushed to its branch; the lease commit. */
  readonly lease: (worktree: string, leg: { id: string; machine: string }) => string
  /** Closes the lease of leg `id`, if it is still open. */
  readonly handBack: (worktree: string, id: string) => void
  readonly head: (worktree: string) => string
}

export interface BoxLegsOptions {
  readonly env: Readonly<Record<string, string | undefined>>
  readonly home: string
  /** The skill store. */
  readonly store: string
  /** The command that runs this gtd again. */
  readonly self: readonly [string, ...string[]]
  /** The name of the workflow module the skills manifest lies beside. */
  readonly workflowModule: string
  /** The module source a pin carries. */
  readonly pinSource: (bytes: Uint8Array) => string
  /** The state a process rests at until it is pinned. */
  readonly pinState: string
  /** What a lease or hand-back message names. */
  readonly legIn: (
    message: string,
  ) => { readonly kind: "lease" | "handback"; id: string; machine: string } | undefined
  readonly leaseMessage: (leg: { id: string; machine: string }) => string
  readonly handBackMessage: (last: string, id: string) => string | undefined
}

type Next = Pick<
  BeatDocument,
  | "kind"
  | "state"
  | "actor"
  | "idle"
  | "content"
  | "params"
  | "judge"
  | "signal"
  | "file"
  | "changes"
>

export const boxLegs = (options: BoxLegsOptions): BoxLegs => {
  const { env } = options
  /** Asynchronous: a landing may take seconds, and the supervisor serves meanwhile. */
  const run = (cwd: string, [command, ...args]: readonly [string, ...string[]]): Promise<string> =>
    new Promise((done, failed) => {
      const child = spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] })
      let stdout = ""
      let stderr = ""
      child.stdout.on("data", (chunk) => (stdout += chunk))
      child.stderr.on("data", (chunk) => (stderr += chunk))
      child.on("error", failed)
      child.on("close", (status) =>
        status === 0
          ? done(stdout)
          : failed(new GtdError(stderr.trim().split("\n")[0] || `exit ${status}`)),
      )
    })
  const gtd = (cwd: string, ...args: readonly string[]) => run(cwd, [...options.self, ...args])
  const next = async (cwd: string): Promise<Next> =>
    JSON.parse(await gtd(cwd, "next", "--json")) as Next
  const dirty = (cwd: string): boolean => git(cwd, env, "status", "--porcelain") !== ""
  const headRef = (cwd: string): string => git(cwd, env, "symbolic-ref", "HEAD")
  const head = (cwd: string): string => git(cwd, env, "rev-parse", "HEAD")

  const takesLegs = (worktree: string): boolean => {
    const pin = livePinFile(worktree, PIN_PATH)()
    // The engine that pushes to the box reads this variable, so its name is in the pin.
    return pin !== undefined && options.pinSource(pin.bytes).includes(LEG_BOX_ENV)
  }

  /** What the box lands itself, and whether the leg may then land the gate it opens at. */
  const landHere = async (
    worktree: string,
    args: readonly string[],
  ): Promise<{ readonly doc: Next; readonly proceed: boolean }> => {
    let proceed = args[0] !== "--wait" && args[1] === head(worktree)
    let doc = await next(worktree)
    if (doc.state === options.pinState) {
      await run(worktree, ["sh", "-c", doc.content])
      await gtd(worktree, "land")
      // As the box's driver does: only a process started with parameters passes its first gate.
      proceed = doc.params !== undefined
      doc = await next(worktree)
    }
    if (doc.kind !== "capture") return { doc, proceed }
    if (doc.actor === "human" && proceed) await gtd(worktree, "land")
    else if (!answersGate(doc)) return { doc, proceed: false }
    else {
      try {
        await gtd(worktree, "land")
      } catch {
        // A refused answer waits at the gate for the person, as with the box's driver.
        return { doc, proceed: false }
      }
    }
    return { doc: await next(worktree), proceed: false }
  }
  /** Where the box's driver would only wait; it runs a gate's judge, so a leg does too. */
  const rests = (doc: Next, proceed: boolean): boolean => {
    if (doc.idle || doc.kind === "capture") return true
    const need = needOf(OPENING, doc, "HEAD")
    return need === "signal" || (need === "person" && !proceed)
  }

  return {
    head,
    lastMachine: (worktree) => options.legIn(lastLegMessage(worktree, env, "HEAD"))?.machine,
    handedBack: (worktree) => {
      const leg = options.legIn(lastLegMessage(worktree, env, "HEAD"))
      return leg?.kind === "handback" ? leg.id : undefined
    },
    prepare: async (worktree, args) => {
      const { doc, proceed } = await landHere(worktree, args)
      if (rests(doc, proceed)) return { kind: "rests" }
      const branch = headRef(worktree).slice("refs/heads/".length)
      const user = userBranchOf(branch)
      if (dirty(worktree))
        return { kind: "refused", reason: "the worktree has uncommitted changes" }
      if (user === undefined)
        return { kind: "refused", reason: `${branch} is not a ${GTD_BRANCH_PREFIX} branch` }
      return takesLegs(worktree)
        ? { kind: "ready", branch: user, proceed }
        : {
            kind: "refused",
            reason: "its pin does not know leases: run gtd repin",
            oldPin: true,
          }
    },
    skills: (worktree) => {
      let dir = worktree
      while (
        !existsSync(join(dir, options.workflowModule)) &&
        dir !== options.home &&
        dirname(dir) !== dir
      )
        dir = dirname(dir)
      const file = join(dir, SKILLS_MANIFEST)
      const skills = readManifest(file) ?? []
      const manifest = skills.length === 0 ? '{"skills":[]}\n' : readFileSync(file, "utf8")
      const missing = skills.find((s) => !existsSync(join(options.store, s.installed)))
      if (missing !== undefined)
        throw new GtdError(`skill ${missing.name} is not in the store: run gtd skills install`)
      const directory = mkdtempSync(join(tmpdir(), "gtd-leg-skills-"))
      writeFileSync(join(directory, SKILLS_MANIFEST), manifest)
      for (const { installed } of skills)
        cpSync(join(options.store, installed), join(directory, installed), {
          recursive: true,
          verbatimSymlinks: true,
        })
      return {
        key: createHash("sha256").update(manifest).digest("hex").slice(0, 16),
        directory,
        dispose: () => rmSync(directory, { recursive: true, force: true }),
      }
    },
    lease: (worktree, leg) => {
      const message = options.leaseMessage(leg)
      if (options.legIn(message)?.machine !== leg.machine)
        throw new GtdError(`a lease cannot name the machine "${leg.machine}"`)
      git(worktree, env, "config", "receive.denyCurrentBranch", "updateInstead")
      return commitOn(worktree, env, headRef(worktree), message)
    },
    handBack: (worktree, id) => {
      const ref = headRef(worktree)
      const message = options.handBackMessage(lastLegMessage(worktree, env, ref), id)
      if (message !== undefined) commitOn(worktree, env, ref, message)
    },
  }
}
