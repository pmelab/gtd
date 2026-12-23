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
  hostedWorkspace,
  serveHost,
  SupervisorHost,
  type HostedWorkspace,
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
    (bench(world).hostRequests.get(ssh) ?? []).map(async ({ kind, subject }) => ({
      kind,
      subject: await subjectOf(world, subject),
    })),
  )

Then(
  "the host process on {string} got these requests, among others:",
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
  "the host process on {string} got no request about {string}",
  async (world: GtdWorld, ssh: string, project: string) => {
    const got = await requestsOf(world, ssh)
    const about = got.filter((r) => r.subject === project || r.subject.startsWith(`${project}/`))
    assert.deepStrictEqual(about, [])
  },
)

Then(
  "the host process on {string} got {int} hello requests",
  (world: GtdWorld, ssh: string, times: number) => {
    const hellos = (bench(world).hostRequests.get(ssh) ?? []).filter((r) => r.kind === "hello")
    assert.strictEqual(hellos.length, times)
  },
)

Then(
  "the host process on {string} said hello with these services:",
  (world: GtdWorld, ssh: string, expected: string) => {
    const hello = (bench(world).hostRequests.get(ssh) ?? []).find((r) => r.kind === "hello")
    assert.deepStrictEqual(
      (hello?.args[0] as { services?: unknown })?.services,
      JSON.parse(expected),
    )
  },
)

When("the host process on {string} ends", async (world: GtdWorld, ssh: string) => {
  await bench(world).endHost(ssh)
})

When("the .gtd files of {string} change on its host", async (world: GtdWorld, ref: string) => {
  const b = bench(world)
  await b.changeGtd(await b.pathOf(ref))
})

const hostOffline = (banners: readonly { kind: string; message: string }[], host: string) =>
  banners.some((b) => b.kind === "hostOffline" && b.message.startsWith(`host ${host} `))

Then(/^the host "([^"]+)" is (online|offline)$/, async (world: GtdWorld, host: string, state) => {
  assert.strictEqual(hostOffline(await bench(world).banners(), host), state === "offline")
})

Then("the dashboard shows the banner {string}", async (world: GtdWorld, message: string) => {
  const banners = await bench(world).banners()
  assert.ok(
    banners.some((b) => b.message === message),
    JSON.stringify(banners),
  )
})

const replies = new WeakMap<GtdWorld, string[]>()

When("I send the host process these lines:", async (world: GtdWorld, lines: string) => {
  const written: string[] = []
  replies.set(world, written)
  const b = bench(world)
  const served = serveHost(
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

Then("the host process replied:", (world: GtdWorld, expected: string) => {
  assert.deepStrictEqual(
    replies.get(world)!.map((line) => JSON.parse(line) as unknown),
    expected
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as unknown),
  )
})

// The live scenario: the bundled `gtd workspace host`, reached through a fake `ssh`.

interface LiveHost {
  readonly root: string
  readonly pids: string
  hosted?: HostedWorkspace
}

const lives = new WeakMap<GtdWorld, LiveHost>()
const live = (world: GtdWorld): LiveHost => lives.get(world)!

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
  "a host checkout {string} with a worktree on {string}",
  (world: GtdWorld, project: string, branch: string) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "gtd-host-")))
    world.closers.push(async () => rmSync(root, { recursive: true, force: true }))
    const main = join(root, project)
    mkdirSync(main)
    git(main, "init", "-q", "-b", "main")
    git(main, "commit", "-q", "--allow-empty", "-m", "init")
    git(main, "worktree", "add", "-q", "-b", branch, join(root, `${project}.${branch}`))
    mkdirSync(join(root, `${project}.${branch}`, ".gtd"))
    // `ssh <target> <command…>` runs the command here; the pid is the host process's after `exec`.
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

const online = (host: LiveHost): boolean => !host.hosted!.offline("mbp")

When("the box connects to the host through a fake ssh", async (world: GtdWorld) => {
  const host = live(world)
  // The supervisor spawns `ssh` from its own PATH, for each reconnect too.
  const path = process.env["PATH"]
  process.env["PATH"] = world.spawnEnv()["PATH"]
  world.closers.push(async () => {
    host.hosted?.close()
    process.env["PATH"] = path
  })
  const supervisorHost = Effect.runSync(
    Effect.gen(function* () {
      return yield* SupervisorHost
    }).pipe(Effect.provide(SupervisorHost.Live)),
  )
  host.hosted = hostedWorkspace({
    settings: {
      machines: { mbp: { ssh: "me@mbp", rex: "unix:///mbp" } },
      hosts: { mbp: { machine: "mbp", roots: [`${host.root}/*`] } },
      projects: { portal: { host: "mbp" } },
    },
    root: "/nowhere",
    // Only the host's project is read: the box's host process is never started.
    connect: (served) =>
      served.ssh === undefined
        ? { send: () => {}, listen: () => {}, close: () => {} }
        : supervisorHost.connectHost(served),
    after: (ms, run) => {
      const timer = setTimeout(run, ms)
      return () => clearTimeout(timer)
    },
    log: () => {},
  })
  await until("the host is online", () => online(host))
})

const pathOf = (world: GtdWorld, branch: string): string =>
  join(live(world).root, branch === "main" ? "portal" : `portal.${branch}`)

Then(
  "the host lists the project {string} with the worktrees {string} and {string}",
  async (world: GtdWorld, project: string, first: string, second: string) => {
    const { worktrees } = live(world).hosted!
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
  "the host runs gtd next and the branch history in {string}",
  async (world: GtdWorld, branch: string) => {
    const path = pathOf(world, branch)
    const { reads } = live(world).hosted!
    for (const outcome of [await reads.next(path), await reads.branchHistory(path)]) {
      assert.ok(outcome.stderr.includes(`${path}: (top level): no workflows`), outcome.stderr)
    }
  },
)

Then("the host lists no actions in {string}", async (world: GtdWorld, branch: string) => {
  assert.deepStrictEqual(await live(world).hosted!.actions.list(pathOf(world, branch)), [])
})

Then(
  "the host runs the one-shot {string} in {string}",
  async (world: GtdWorld, command: string, branch: string) => {
    const path = pathOf(world, branch)
    const result = await live(world).hosted!.reads.oneShot([command], path)
    assert.deepStrictEqual(result, { status: 0, stdout: `${path}\n`, stderr: "" })
  },
)

Then(
  "a change to {string} in {string} reaches the box as an event",
  async (world: GtdWorld, file: string, branch: string) => {
    const hosted = live(world).hosted!
    const events = hosted.worktrees.watch!()[Symbol.asyncIterator]()
    const hint = events.next()
    // The host process watches the `.gtd/` of each worktree it listed.
    await hosted.worktrees.list("portal")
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

Then(/^the host is (online|offline)$/, async (world: GtdWorld, state: string) => {
  const host = live(world)
  await until(`the host is ${state}`, () => online(host) === (state === "online"))
})

When("the box connects again after the backoff", async (world: GtdWorld) => {
  const host = live(world)
  await until(
    "a second host process started",
    () => readFileSync(host.pids, "utf8").trim().split("\n").length === 2,
  )
})

Then("the host process on {string} was closed", (world: GtdWorld, ssh: string) => {
  assert.ok(bench(world).closedHosts.has(ssh), `host process on ${ssh} still open`)
})

When("the host on {string} goes offline", async (world: GtdWorld, ssh: string) => {
  const b = bench(world)
  b.unreachableHosts.add(ssh)
  await b.endHost(ssh)
})

When("the host on {string} answers again", (world: GtdWorld, ssh: string) => {
  bench(world).unreachableHosts.delete(ssh)
})

When("the host {string} goes offline", async (world: GtdWorld, name: string) => {
  const b = bench(world)
  b.unreachableHosts.add(name)
  await b.endHostNamed(name)
})

Then(
  "the Projects view shows these projects offline:",
  async (world: GtdWorld, table: DataTable) => {
    const rows = (await bench(world).projects())
      .filter((project) => project.offline !== undefined)
      .map((project) => ({
        project: project.name,
        host: project.offline!,
        worktrees: project.worktrees.map((w) => w.branch ?? w.path).join(", "),
      }))
    assert.deepStrictEqual(rows, table.hashes())
  },
)

Then("the box started these host processes without ssh:", (world: GtdWorld, table: DataTable) => {
  const started = [...(bench(world).hostStarts.get("box")?.keys() ?? [])]
  assert.deepStrictEqual(
    started.sort(),
    table
      .hashes()
      .map((row: Record<string, string>) => row["host"]!)
      .sort(),
  )
})
