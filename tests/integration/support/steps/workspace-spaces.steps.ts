import { Given, Then, When, type DataTable } from "quickpickle"
import assert from "node:assert"
import { execFileSync } from "node:child_process"
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { Effect } from "effect"
import {
  servedWorkspace,
  serveSpace,
  SupervisorHost,
  type ServedWorkspace,
} from "../../../../src/supervisor/index.js"
import { settle } from "../../../../src/twins/index.js"
import type { WatchHint, Worktree } from "../../../../src/workspace/index.js"
import type { GtdWorld } from "../world.js"
import { bench } from "./workspace.steps.js"

When("I read the branch history of {string}", async (world: GtdWorld, ref: string) => {
  const b = bench(world)
  const [project] = ref.split("/") as [string]
  await b.call("retrospective", { project, worktree: await b.pathOf(ref) }, "query")
})

/** What a request names: a worktree as `<project>/<branch>`, else the argument itself. */
const subjectOf = async (world: GtdWorld, subject: unknown): Promise<string> => {
  if (typeof subject !== "string") return ""
  try {
    return await bench(world).refOf(subject)
  } catch {
    return subject
  }
}

const requestsOf = async (world: GtdWorld, ssh: string) =>
  Promise.all(
    (bench(world).spaceRequests.get(ssh) ?? []).map(async ({ kind, subject }) => ({
      kind,
      subject: await subjectOf(world, subject),
    })),
  )

Then(
  "the space process on {string} got these requests, among others:",
  async (world: GtdWorld, ssh: string, table: DataTable) => {
    const got = await requestsOf(world, ssh)
    const missing = table
      .hashes()
      .filter(
        (row: Record<string, string>) =>
          !got.some((r) => r.kind === row["kind"] && r.subject === row["subject"]),
      )
    assert.deepStrictEqual(missing, [], JSON.stringify(got))
  },
)

Then(
  "the space process on {string} got no request about {string}",
  async (world: GtdWorld, ssh: string, project: string) => {
    const got = await requestsOf(world, ssh)
    const about = got.filter((r) => r.subject === project || r.subject.startsWith(`${project}/`))
    assert.deepStrictEqual(about, [])
  },
)

Then(
  "the space process on {string} got {int} hello requests",
  (world: GtdWorld, ssh: string, times: number) => {
    const hellos = (bench(world).spaceRequests.get(ssh) ?? []).filter((r) => r.kind === "hello")
    assert.strictEqual(hellos.length, times)
  },
)

Then(
  "the space process on {string} said hello with these services:",
  (world: GtdWorld, ssh: string, expected: string) => {
    const hello = (bench(world).spaceRequests.get(ssh) ?? []).find((r) => r.kind === "hello")
    assert.deepStrictEqual(
      (hello?.args[0] as { services?: unknown })?.services,
      JSON.parse(expected),
    )
  },
)

When("the space process on {string} ends", async (world: GtdWorld, ssh: string) => {
  await bench(world).endSpace(ssh)
})

When("the .gtd files of {string} change on its space", async (world: GtdWorld, ref: string) => {
  const b = bench(world)
  await b.changeGtd(await b.pathOf(ref))
})

const spaceOffline = (banners: readonly { kind: string; message: string }[], space: string) =>
  banners.some((b) => b.kind === "spaceOffline" && b.message.startsWith(`space ${space} `))

Then(/^the space "([^"]+)" is (online|offline)$/, async (world: GtdWorld, space: string, state) => {
  assert.strictEqual(spaceOffline(await bench(world).banners(), space), state === "offline")
})

Then("the dashboard shows the banner {string}", async (world: GtdWorld, message: string) => {
  const banners = await bench(world).banners()
  assert.ok(
    banners.some((b) => b.message === message),
    JSON.stringify(banners),
  )
})

const replies = new WeakMap<GtdWorld, string[]>()

When("I send the space process these lines:", async (world: GtdWorld, lines: string) => {
  const written: string[] = []
  replies.set(world, written)
  const b = bench(world)
  const served = serveSpace(
    () => ({
      worktrees: b.worktrees.adapter,
      services: b.services.adapter,
      actions: b.actions.adapter,
      reads: {} as never,
      ui: {} as never,
      watchGtd: () => () => {},
    }),
    (message) => void written.push(JSON.stringify(message)),
  )
  for (const line of lines.split("\n")) {
    served.line(line)
    await settle()
  }
})

Then("the space process replied:", (world: GtdWorld, expected: string) => {
  assert.deepStrictEqual(
    replies.get(world)!.map((line) => JSON.parse(line) as unknown),
    expected
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as unknown),
  )
})

// The live scenario: the bundled `gtd workspace serve`, reached through a fake `ssh`.

interface LiveSpace {
  readonly root: string
  readonly pids: string
  served?: ServedWorkspace
}

const lives = new WeakMap<GtdWorld, LiveSpace>()
const live = (world: GtdWorld): LiveSpace => lives.get(world)!

const gitEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
}
const git = (cwd: string, ...args: string[]): void =>
  void execFileSync("git", args, { cwd, env: gitEnv, stdio: "ignore" })

Given(
  "a space checkout {string} with a worktree on {string}",
  (world: GtdWorld, project: string, branch: string) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "gtd-space-")))
    world.closers.push(async () => rmSync(root, { recursive: true, force: true }))
    const main = join(root, project)
    mkdirSync(main)
    git(main, "init", "-q", "-b", "main")
    git(main, "commit", "-q", "--allow-empty", "-m", "init")
    git(main, "worktree", "add", "-q", "-b", branch, join(root, `${project}.${branch}`))
    mkdirSync(join(root, `${project}.${branch}`, ".gtd"))
    // `ssh <target> <command…>` runs the command here; the pid is the space process's after `exec`.
    const pids = join(world.pathShimDir!, "ssh.pids")
    writeFileSync(
      join(world.pathShimDir!, "ssh"),
      `#!/bin/sh\necho $$ >> "${pids}"\nshift\nexec "$@"\n`,
    )
    chmodSync(join(world.pathShimDir!, "ssh"), 0o755)
    lives.set(world, { root, pids })
  },
)

const until = async (what: string, ok: () => boolean | Promise<boolean>): Promise<void> => {
  for (let tries = 0; tries < 200; tries++) {
    if (await ok()) return
    await delay(50)
  }
  assert.fail(`timed out waiting until ${what}`)
}

const online = (space: LiveSpace): boolean => !space.served!.offline("mbp")

When("the box connects to the space through a fake ssh", async (world: GtdWorld) => {
  const space = live(world)
  // The supervisor spawns `ssh` from its own PATH, for each reconnect too.
  const path = process.env["PATH"]
  process.env["PATH"] = world.spawnEnv()["PATH"]
  world.closers.push(async () => {
    space.served?.close()
    process.env["PATH"] = path
  })
  const supervisorHost = Effect.runSync(
    Effect.gen(function* () {
      return yield* SupervisorHost
    }).pipe(Effect.provide(SupervisorHost.Live)),
  )
  space.served = servedWorkspace({
    settings: {
      machines: { mbp: { ssh: "me@mbp", rex: "unix:///mbp" } },
      spaces: { mbp: { machine: "mbp", roots: [`${space.root}/*`] } },
      projects: { portal: { space: "mbp" } },
    },
    root: "/nowhere",
    // Only the space's project is read: the box's space process is never started.
    connect: (served) =>
      served.ssh === undefined
        ? { send: () => {}, listen: () => {}, close: () => {} }
        : supervisorHost.connectSpace(served),
    after: (ms, run) => {
      const timer = setTimeout(run, ms)
      return () => clearTimeout(timer)
    },
    log: () => {},
  })
  await until("the space is online", () => online(space))
})

const pathOf = (world: GtdWorld, branch: string): string =>
  join(live(world).root, branch === "main" ? "portal" : `portal.${branch}`)

Then(
  "the space lists the project {string} with the worktrees {string} and {string}",
  async (world: GtdWorld, project: string, first: string, second: string) => {
    const { worktrees } = live(world).served!
    const projects = await worktrees.projects()
    assert.deepStrictEqual(
      projects.map((p) => p.id),
      [project],
    )
    const listed = (await worktrees.list(project)) as readonly Worktree[]
    assert.deepStrictEqual(
      listed.map((w) => w.branch ?? "").sort((a, b) => a.localeCompare(b)),
      [first, second],
    )
  },
)

// No workflow is configured there: gtd refuses, naming the worktree it ran in.
Then(
  "the space runs gtd next and the branch history in {string}",
  async (world: GtdWorld, branch: string) => {
    const path = pathOf(world, branch)
    const { reads } = live(world).served!
    for (const outcome of [await reads.next(path), await reads.branchHistory(path)]) {
      assert.ok(outcome.stderr.includes(`${path}: (top level): no workflows`), outcome.stderr)
    }
  },
)

Then("the space lists no actions in {string}", async (world: GtdWorld, branch: string) => {
  assert.deepStrictEqual(await live(world).served!.actions.list(pathOf(world, branch)), [])
})

Then(
  "the space runs the one-shot {string} in {string}",
  async (world: GtdWorld, command: string, branch: string) => {
    const path = pathOf(world, branch)
    const result = await live(world).served!.reads.oneShot([command], path)
    assert.deepStrictEqual(result, { status: 0, stdout: `${path}\n`, stderr: "" })
  },
)

Then(
  "a change to {string} in {string} reaches the box as an event",
  async (world: GtdWorld, file: string, branch: string) => {
    const served = live(world).served!
    const events = served.worktrees.watch!()[Symbol.asyncIterator]()
    const hint = events.next()
    // The space process watches the `.gtd/` of each worktree it listed.
    await served.worktrees.list("portal")
    await delay(500)
    writeFileSync(join(pathOf(world, branch), file), "{}\n")
    const got = await Promise.race([hint, delay(10_000).then(() => "no event")])
    void events.return?.()
    assert.deepStrictEqual(got, { value: { project: "portal" } satisfies WatchHint, done: false })
  },
)

When("the fake ssh ends", (world: GtdWorld) => {
  const pids = readFileSync(live(world).pids, "utf8").trim().split("\n")
  process.kill(Number(pids.at(-1)), "SIGTERM")
})

Then(/^the space is (online|offline)$/, async (world: GtdWorld, state: string) => {
  const space = live(world)
  await until(`the space is ${state}`, () => online(space) === (state === "online"))
})

When("the box connects again after the backoff", async (world: GtdWorld) => {
  const space = live(world)
  await until(
    "a second space process started",
    () => readFileSync(space.pids, "utf8").trim().split("\n").length === 2,
  )
})

Then("the space process on {string} was closed", (world: GtdWorld, ssh: string) => {
  assert.ok(bench(world).closedSpaces.has(ssh), `space process on ${ssh} still open`)
})

When("the space on {string} goes offline", async (world: GtdWorld, ssh: string) => {
  const b = bench(world)
  b.unreachableSpaces.add(ssh)
  await b.endSpace(ssh)
})

When("the space on {string} answers again", (world: GtdWorld, ssh: string) => {
  bench(world).unreachableSpaces.delete(ssh)
})

When("the space {string} goes offline", async (world: GtdWorld, name: string) => {
  const b = bench(world)
  b.unreachableSpaces.add(name)
  await b.endSpaceNamed(name)
})

Then(
  "the Projects view shows these projects offline:",
  async (world: GtdWorld, table: DataTable) => {
    const rows = (await bench(world).projects())
      .filter((project) => project.offline !== undefined)
      .map((project) => ({
        project: project.name,
        space: project.offline!,
        worktrees: project.worktrees.map((w) => w.branch ?? w.path).join(", "),
      }))
    assert.deepStrictEqual(rows, table.hashes())
  },
)

Then("the box started these space processes without ssh:", (world: GtdWorld, table: DataTable) => {
  const started = [...(bench(world).spaceStarts.get("box")?.keys() ?? [])]
  assert.deepStrictEqual(
    started.sort(),
    table
      .hashes()
      .map((row: Record<string, string>) => row["space"]!)
      .sort(),
  )
})
