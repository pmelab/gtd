import { Given, Then, When, type DataTable } from "quickpickle"
import assert from "node:assert"
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { drive } from "../../../../src/drive/index.js"
import {
  driveTwin,
  testRepo,
  type DriveTwin,
  type TestRepo,
} from "../../../../src/testkit/index.js"
import type { GtdWorld } from "../world.js"

interface Project {
  readonly repo: TestRepo
  readonly twin: DriveTwin
  exit: number | undefined
  atGate: string | undefined
  readonly verdicts: boolean[]
  judged: number
  readonly env: Record<string, string>
  /** The push of a leg the box refuses, counted from 1. */
  refusedPush: number | undefined
}

// Every drive project of a scenario; single-project steps act on the first.
const projects = new WeakMap<GtdWorld, Project[]>()
const sources = new WeakMap<GtdWorld, string>()
const all = (world: GtdWorld): Project[] => {
  const found = projects.get(world)
  assert.ok(found, 'No drive project. Start with "Given a drive project with the workflow:".')
  return found
}
const project = (world: GtdWorld): Project => all(world)[0]!

const newProject = (world: GtdWorld, source: string, leg?: string): void => {
  const repo = testRepo({ workflow: source })
  const env: Record<string, string> = {}
  const p: Project = {
    repo,
    twin: driveTwin(repo, {
      judge: () => {
        p.judged++
        return JSON.stringify([{ id: "ready", answer: p.verdicts.shift() ?? true, p: 0.9 }])
      },
      edit: (file, r) => r.write(file, "# edited\n"),
      env,
      ...(leg !== undefined
        ? {
            leg: {
              id: leg,
              push: (call) => (call === p.refusedPush ? "! [rejected] (stale info)" : undefined),
            },
          }
        : {}),
    }),
    exit: undefined,
    atGate: undefined,
    verdicts: [],
    judged: 0,
    env,
    refusedPush: undefined,
  }
  projects.set(world, [...(projects.get(world) ?? []), p])
}

Given("a drive project with the workflow:", (world: GtdWorld, source: string) => {
  projects.delete(world)
  sources.set(world, String(source))
  newProject(world, String(source))
})

// Rests at the first agent step, leased: where the box starts a leg.
Given(
  "a leased drive project of leg {string} with the workflow:",
  async (world: GtdWorld, leg: string, source: string) => {
    projects.delete(world)
    newProject(world, String(source), leg)
    const { repo, env } = project(world)
    env["GTD_LEG"] = leg
    repo.write(".gtd/NEXT.md", "build it\n")
    await repo.drive()
    const mark = JSON.stringify({ kind: "lease", id: leg, machine: "m1" })
    repo.commit(`gtd(check): leg → m1\n\nGtd-Leg: ${mark}\nGtd-Format: 7`)
  },
)

Given("the box refuses push {int} of the leg", (world: GtdWorld, call: number) => {
  project(world).refusedPush = call
})

Given("the agent fails its turn", (world: GtdWorld) => {
  project(world).twin.agent.enqueue({ ok: false })
})

Given("the agent commits {string}, then throws", (world: GtdWorld, subject: string) => {
  const { repo, twin } = project(world)
  twin.agent.enqueue({
    effect: () => {
      repo.write("out.txt", "half\n")
      repo.commit(subject)
      throw new Error("the log is gone")
    },
  })
})

Then("the leg pushed:", (world: GtdWorld, subjects: string) => {
  assert.deepStrictEqual(project(world).twin.pushes, String(subjects).trim().split("\n"))
})

Then("the leg pushed nothing", (world: GtdWorld) => {
  assert.deepStrictEqual(project(world).twin.pushes, [])
})

Given("another drive project with the same workflow", (world: GtdWorld) => {
  newProject(world, sources.get(world)!)
})

Given("every drive project ran gtd with args {string}", async (world: GtdWorld, args: string) => {
  for (const p of all(world)) {
    const ran = await p.repo.gtd(...args.split(" "))
    assert.strictEqual(ran.exitCode, 0, ran.stderr)
  }
})

Given("the judge answers {string} the first time", (world: GtdWorld, answer: string) => {
  project(world).verdicts.push(answer === "yes")
})

Then("the judge was asked {int} times", (world: GtdWorld, n: number) => {
  assert.strictEqual(project(world).judged, n)
})

Given("the drive file {string} holds:", (world: GtdWorld, path: string, content: string) => {
  project(world).repo.write(path, String(content))
})

Given("the agent writes {string} into {string}", (world: GtdWorld, text: string, path: string) => {
  const { repo, twin } = project(world)
  twin.agent.enqueue({ effect: () => repo.write(path, `${text}\n`) })
})

Given("the agent writes into {string}:", (world: GtdWorld, path: string, content: string) => {
  const { repo, twin } = project(world)
  twin.agent.enqueue({
    effect: () => repo.write(path, `${String(content)}\n`),
  })
})

Given("the agent commits these files in one turn:", (world: GtdWorld, table: DataTable) => {
  const { repo, twin } = project(world)
  twin.agent.enqueue({
    effect: () => {
      for (const { path, text, subject } of table.hashes()) {
        repo.write(path!, `${text}\n`)
        repo.commit(subject!)
      }
    },
  })
})

Given("the driver runs as leg {string}", (world: GtdWorld, leg: string) => {
  project(world).env["GTD_LEG"] = leg
})

Given("the drive repository is committed with message:", (world: GtdWorld, message: string) => {
  project(world).repo.commit(String(message))
})

Given("I will press {string}", (world: GtdWorld, key: string) => {
  project(world).twin.press(key as never)
})

Given("Ctrl+C will stop the next step", (world: GtdWorld) => {
  project(world).twin.interruptNextStep()
})

Given("another driver already runs in this worktree", (world: GtdWorld) => {
  project(world).twin.lock.held = true
})

Given(
  "I will send the one-shot {string} for the commit {string}",
  (world: GtdWorld, kind: string, which: string) => {
    const p = project(world)
    p.twin.send(kind as never, which === "at the gate" ? p.atGate! : "f".repeat(40))
  },
)

Given("a driver stands at the gate", async (world: GtdWorld) => {
  const p = project(world)
  p.twin.press("q")
  await run(p, {})
  p.atGate = p.repo.hashes().at(-1)
})

/** Runs the driver and follows each restart in the same pane, as the pane would. */
const run = async (p: Project, args: Parameters<typeof drive>[0]): Promise<void> => {
  let seen = p.twin.restarts.length
  p.exit = await drive(args, p.twin.ports)
  while (p.twin.restarts.length > seen) {
    const again = p.twin.restarts[seen]!
    seen = p.twin.restarts.length
    const proceed = again.find((a) => a.startsWith("--proceed="))?.slice("--proceed=".length)
    p.exit = await drive(proceed === undefined ? { wait: true } : { proceed }, p.twin.ports)
  }
}

When(
  "every drive project runs gtd drive --proceed with its HEAD at once",
  async (world: GtdWorld) => {
    await Promise.all(all(world).map((p) => run(p, { proceed: p.repo.hashes().at(-1)! })))
  },
)

When("I run gtd drive", async (world: GtdWorld) => run(project(world), {}))
When("I run gtd drive --wait", async (world: GtdWorld) => run(project(world), { wait: true }))
When("I run gtd drive --proceed with the commit at the gate", async (world: GtdWorld) => {
  const p = project(world)
  await run(p, { proceed: p.atGate! })
})
When("I run gtd drive --proceed with another commit", async (world: GtdWorld) =>
  run(project(world), { proceed: "0".repeat(40) }),
)

Then("gtd drive exits {int}", (world: GtdWorld, code: number) => {
  assert.strictEqual(project(world).exit, code)
})

Then("the drive screen shows {string}", (world: GtdWorld, text: string) => {
  const screen = project(world).twin.screen.join("\n")
  assert.ok(
    screen.includes(text),
    `expected the screen to show ${JSON.stringify(text)}:\n${screen}`,
  )
})

Then(
  "the drive screen shows {string} {int} time(s)",
  (world: GtdWorld, text: string, n: number) => {
    const screen = project(world).twin.screen.join("\n")
    assert.strictEqual(screen.split(text).length - 1, n, screen)
  },
)

Then("the drive screen does not show {string}", (world: GtdWorld, text: string) => {
  const screen = project(world).twin.screen.join("\n")
  assert.ok(
    !screen.includes(text),
    `expected the screen not to show ${JSON.stringify(text)}:\n${screen}`,
  )
})

Then("the drive file {string} reads {string}", (world: GtdWorld, path: string, text: string) => {
  assert.strictEqual(project(world).repo.read(path), `${text}\n`)
})

Then("the drive HEAD is unchanged since the gate", (world: GtdWorld) => {
  const p = project(world)
  assert.strictEqual(p.repo.hashes().at(-1), p.atGate)
})

Then("the drive HEAD moved since the gate", (world: GtdWorld) => {
  const p = project(world)
  assert.notStrictEqual(p.repo.hashes().at(-1), p.atGate)
})

Then(
  "the drive files {string} and {string} landed in the same gtd commit",
  (world: GtdWorld, first: string, second: string) => {
    const { repo } = project(world)
    const commits = repo.commits()
    const landed = (path: string) => commits.find((c) => repo.show(c.hash, path) !== undefined)
    const a = landed(first)
    assert.ok(a, `${first} was never committed`)
    assert.strictEqual(landed(second)?.hash, a.hash)
    assert.match(a.subject, /^gtd\(/)
  },
)

Then("no drive commit is titled {string}", (world: GtdWorld, subject: string) => {
  assert.ok(!project(world).repo.subjects().includes(subject))
})

Then("the agent ran {int} turns", (world: GtdWorld, n: number) => {
  assert.strictEqual(project(world).twin.agent.turns.length, n)
})

Then("the driver opened {string}", (world: GtdWorld, what: string) => {
  assert.ok(project(world).twin.opened.includes(what), project(world).twin.opened.join(", "))
})

Then("the one-shots were answered {string}", (world: GtdWorld, answers: string) => {
  assert.strictEqual(
    project(world)
      .twin.replies.map((r) => (r.ok ? "accepted" : "refused"))
      .join(","),
    answers,
  )
})

Then("the driver started again on the new pin in the same pane", (world: GtdWorld) => {
  assert.deepStrictEqual(project(world).twin.restarts[0], ["--wait"])
})

const isIdle = (p: Project): void => {
  assert.strictEqual(p.exit, 0, p.twin.screen.join("\n"))
  assert.strictEqual(p.repo.read(".gtd/process.gtdpin"), undefined)
}

Then("the drive process is idle", (world: GtdWorld) => isIdle(project(world)))

Then("every drive process is idle", (world: GtdWorld) => all(world).forEach(isIdle))

// A `claude` on PATH for the live tier: it records its argv, writes `text` into `path` (and commits it, as an agent may) and answers with a result envelope.
const claudeStandIn = (world: GtdWorld, text: string, path: string, commit: boolean): void => {
  const dir = mkdtempSync(join(tmpdir(), "gtd-claude-standin-"))
  const bin = join(dir, "claude")
  writeFileSync(
    bin,
    `#!/bin/sh\ncat > /dev/null\necho "$@" >> "${dir}/argv"\nprintf '%s\\n' ${JSON.stringify(text)} > ${JSON.stringify(path)}\n${commit ? `git add -A && git commit -qm ${JSON.stringify(`agent: ${path}`)}\n` : ""}printf '{"type":"result","is_error":false,"total_cost_usd":0.01}'\n`,
  )
  chmodSync(bin, 0o755)
  // The stand-in first, then the harness shim that makes a bare `gtd` this build.
  const shim = world.pathShimDir === undefined ? "" : `${world.pathShimDir}:`
  world.liveEnvOverrides["PATH"] = `${dir}:${shim}${process.env["PATH"] ?? ""}`
  world.closers.push(async () => rmSync(dir, { recursive: true, force: true }))
}

Given(
  "a claude stand-in on PATH that writes {string} into {string}",
  (world: GtdWorld, text: string, path: string) => claudeStandIn(world, text, path, false),
)

Given(
  "a claude stand-in on PATH that commits {string} into {string}",
  (world: GtdWorld, text: string, path: string) => claudeStandIn(world, text, path, true),
)
