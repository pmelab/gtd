import { execFileSync } from "node:child_process"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest"
import { servicesContract, type ServicesHarness } from "../workspace-testkit/index.js"
import { pitchfork } from "./pitchfork.js"

const which = (command: string): string | undefined => {
  try {
    return execFileSync("sh", ["-c", `command -v ${command}`], { encoding: "utf8" }).trim()
  } catch {
    return undefined
  }
}

const PITCHFORK = which("pitchfork")

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const server = createServer()
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number }
      server.close(() => resolve(port))
    })
  })

// A private supervisor: its socket, state and logs live in the test's own
// directory, so no case reaches the person's pitchfork. The path stays short
// because the socket path has a length limit.
let base = ""
let bin = ""
let worlds = 0

const config = (proxyPort: number, webPort: number): string =>
  [
    "[settings.proxy]",
    "enable = true",
    "https = false",
    `port = ${proxyPort}`,
    "",
    "[daemons.web]",
    `run = '${process.execPath} -e "require(\\"node:http\\").createServer((q, s) => s.end()).listen(process.env.PORT)"'`,
    `port = { expect = [${webPort}], bump = true }`,
    "ready_delay = 1",
    "",
    "[daemons.broken]",
    "run = 'sh -c \"echo boom >&2; exit 3\"'",
    "",
  ].join("\n")

const harness: ServicesHarness = {
  setup: async () => {
    const world = join(base, `w${++worlds}`)
    const worktree = join(world, "demo")
    const twin = join(world, "demo-twin")
    const bare = join(world, "bare")
    const proxyPort = await freePort()
    const webPort = await freePort()
    for (const dir of [worktree, twin]) {
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, "pitchfork.toml"), config(proxyPort, webPort))
    }
    mkdirSync(bare, { recursive: true })
    const adapter = pitchfork({ bin })
    return {
      adapter,
      project: "demo",
      worktree,
      twin,
      bare,
      dispose: async () => {
        await adapter.down("demo", worktree)
        await adapter.down("demo", twin)
      },
    }
  },
}

describe.skipIf(PITCHFORK === undefined)("the pitchfork adapter", () => {
  beforeAll(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), "gtd-pf-")))
    bin = join(base, "pitchfork")
    writeFileSync(
      bin,
      [
        "#!/bin/sh",
        `export PITCHFORK_STATE_DIR='${base}/state'`,
        `export PITCHFORK_LOGS_DIR='${base}/logs'`,
        `export PITCHFORK_CONFIG_DIR='${base}/config'`,
        `exec '${PITCHFORK}' "$@"`,
        "",
      ].join("\n"),
    )
    chmodSync(bin, 0o755)
  })

  afterAll(() => {
    if (base === "") return
    execFileSync(bin, ["supervisor", "stop"], { stdio: "ignore" })
    rmSync(base, { recursive: true, force: true })
  })

  describe("passes the services contract", () => {
    for (const contractCase of servicesContract(harness)) {
      it(contractCase.name, contractCase.run, 60_000)
    }
  })

  it("fails to list a worktree that does not exist with the adapter error shape", async () => {
    await expect(pitchfork({ bin }).list("demo", join(base, "gone"))).rejects.toMatchObject({
      adapter: "services",
      op: "list",
    })
  })
})

describe("the pitchfork adapter's publicPort", () => {
  const listing = (url: string | null): string =>
    JSON.stringify([{ namespace: "p", name: "web", status: "running", url }])

  const urlWith = async (
    reported: string | null,
    publicPort?: number,
  ): Promise<string | undefined> => {
    const dir = mkdtempSync(join(tmpdir(), "pf-"))
    try {
      const fake = join(dir, "pitchfork")
      writeFileSync(fake, `#!/bin/sh\ncat <<'EOF'\n${listing(reported)}\nEOF\n`)
      chmodSync(fake, 0o755)
      const services = await pitchfork({
        bin: fake,
        ...(publicPort === undefined ? {} : { publicPort }),
      }).list("p", dir)
      return services[0]?.url
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  it("drops the port when it is the scheme's default", async () => {
    expect(await urlWith("https://web.p.test:8443", 443)).toBe("https://web.p.test")
  })
  it("replaces the port otherwise", async () => {
    expect(await urlWith("https://web.p.test:8443", 9443)).toBe("https://web.p.test:9443")
  })
  it("leaves URLs alone without the option", async () => {
    expect(await urlWith("https://web.p.test:8443")).toBe("https://web.p.test:8443")
  })
  it("leaves a URL without a port alone", async () => {
    expect(await urlWith("https://web.p.test", 9443)).toBe("https://web.p.test")
  })
  it("replaces an explicit default port", async () => {
    expect(await urlWith("http://web.p.test:80", 8080)).toBe("http://web.p.test:8080")
    expect(await urlWith("https://web.p.test:443", 8443)).toBe("https://web.p.test:8443")
  })
  it("drops the port for http with 80", async () => {
    expect(await urlWith("http://web.p.test:8080", 80)).toBe("http://web.p.test")
  })
  it("keeps the path, query and slash", async () => {
    expect(await urlWith("https://h:8443/", 9443)).toBe("https://h:9443/")
    expect(await urlWith("https://h:8443/path?x=1", 9443)).toBe("https://h:9443/path?x=1")
    expect(await urlWith("http://h:1?x", 2)).toBe("http://h:2?x")
  })
  it("leaves an unparsable URL alone", async () => {
    expect(await urlWith("not a url", 9443)).toBe("not a url")
  })
  it("keeps a missing URL missing", async () => {
    expect(await urlWith(null, 443)).toBeUndefined()
  })
  it("rejects an invalid publicPort", () => {
    for (const bad of [0, 65536, 1.5, Number.NaN]) {
      expect(() => pitchfork({ publicPort: bad })).toThrow(/publicPort/)
    }
  })
})

// Fakes on disk: `pitchfork` logs each call, prints `list.json` for `list` and
// `proxy.json` for `proxy`;
// `mise` logs each call and defines a task when `tasks/<task>` exists.
describe("the pitchfork adapter's service stacks", () => {
  let dir = ""
  let main = ""
  let feat = ""
  let fakes = ""
  let template = ""

  const git = (cwd: string, ...args: string[]): string =>
    execFileSync("git", args, { cwd, encoding: "utf8" }).trim()

  const calls = (tool: string): string[] => {
    try {
      return readFileSync(join(fakes, `${tool}.log`), "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
    } catch {
      return []
    }
  }

  const daemons = (list: readonly object[]): void =>
    writeFileSync(join(fakes, "list.json"), JSON.stringify(list))

  const defineTask = (task: string): void => {
    mkdirSync(join(fakes, "tasks"), { recursive: true })
    writeFileSync(join(fakes, "tasks", task), "")
  }

  const adapter = (
    projects: Record<string, { template?: string; kit?: string }> = { demo: { template } },
  ) => pitchfork({ bin: join(fakes, "pitchfork"), mise: join(fakes, "mise"), projects })

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "gtd-pf-stack-")))
    main = join(dir, "demo")
    feat = join(dir, "feat")
    fakes = join(dir, "fakes")
    template = join(dir, "pitchfork.tpl.toml")
    mkdirSync(fakes)
    writeFileSync(template, "[daemons.web]\nrun = 'serve'\n")
    mkdirSync(main)
    git(main, "init", "-q", "-b", "main")
    git(
      main,
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@t",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "i",
    )
    git(main, "worktree", "add", "-q", "-b", "feat", feat)
    daemons([])
    writeFileSync(join(fakes, "proxy.json"), "{}")
    writeFileSync(
      join(fakes, "pitchfork"),
      [
        "#!/bin/sh",
        `echo "$*" >> '${fakes}/pitchfork.log'`,
        `[ "$1" = list ] && cat '${fakes}/list.json'`,
        `[ "$1" = proxy ] && cat '${fakes}/proxy.json'`,
        "exit 0",
        "",
      ].join("\n"),
    )
    writeFileSync(
      join(fakes, "mise"),
      [
        "#!/bin/sh",
        `echo "$*" >> '${fakes}/mise.log'`,
        `[ "$1" = tasks ] && { [ -e '${fakes}/tasks/'"$3" ]; exit $?; }`,
        "exit 0",
        "",
      ].join("\n"),
    )
    chmodSync(join(fakes, "pitchfork"), 0o755)
    chmodSync(join(fakes, "mise"), 0o755)
  })

  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  const gitDir = (worktree: string): string => git(worktree, "rev-parse", "--absolute-git-dir")
  const config = (worktree: string): string => join(gitDir(worktree), "gtd-pitchfork.toml")

  it("attaches the template to a new worktree with its own namespace, and starts nothing", async () => {
    await adapter().up("demo", feat)
    expect(readFileSync(config(feat), "utf8")).toBe("[daemons.web]\nrun = 'serve'\n")
    expect(calls("pitchfork")).toContain(
      `config add ${config(feat)} --dir ${feat} --namespace demo-feat`,
    )
    expect(calls("pitchfork").filter((c) => c.startsWith("start"))).toEqual([])
  })

  it("gives the template and the tasks the path of the project's kit", async () => {
    defineTask("bench:setup")
    writeFileSync(template, 'run = "$GTD_KIT/db.sh ${GTD_KIT}/x $GTD_KITTEN"\n')
    writeFileSync(
      join(fakes, "mise"),
      `#!/bin/sh\n[ "$1" = tasks ] || echo "$GTD_KIT" > '${fakes}/kit'\n`,
    )
    await adapter({ demo: { template, kit: "/kits/demo" } }).up("demo", feat)
    expect(readFileSync(config(feat), "utf8")).toBe(
      'run = "/kits/demo/db.sh /kits/demo/x $GTD_KITTEN"\n',
    )
    expect(readFileSync(join(fakes, "kit"), "utf8")).toBe("/kits/demo\n")
  })

  it("finds and runs the tasks that only the kit's mise.toml defines", async () => {
    const kit = join(dir, "kit")
    mkdirSync(kit)
    writeFileSync(join(kit, "mise.toml"), "")
    writeFileSync(
      join(fakes, "mise"),
      `#!/bin/sh\n[ "$MISE_SYSTEM_CONFIG_FILE" = '${kit}/mise.toml' ] || exit 1\necho "$*" >> '${fakes}/mise.log'\n`,
    )
    const services = adapter({ demo: { template, kit } })
    await services.up("demo", feat)
    await services.down("demo", feat)
    expect(calls("mise")).toEqual([
      "tasks info bench:setup",
      "run bench:setup",
      "tasks info bench:teardown",
      "run bench:teardown",
    ])
  })

  it("registers the main checkout with the project's label", async () => {
    await adapter({ demo: {} }).up("demo", feat)
    expect(calls("pitchfork")).toEqual([
      `config add ${config(main)} --dir ${main} --namespace demo --label demo`,
    ])
    // Without a template the worktree keeps the repository's own pitchfork.toml.
    expect(existsSync(config(feat))).toBe(false)
  })

  it("lists a templated worktree's daemons by its namespace", async () => {
    daemons([
      { namespace: "demo-feat", name: "web", status: "running", url: null },
      { namespace: "demo", name: "web", status: "stopped", url: null },
    ])
    expect(await adapter().list("demo", feat)).toEqual([
      { name: "web", url: undefined, running: true, error: undefined },
    ])
  })

  it("lists every templated worktree of a round with one pitchfork list", async () => {
    daemons([
      { namespace: "demo-feat", name: "web", status: "running" },
      { namespace: "demo", name: "db", status: "stopped" },
    ])
    const services = adapter()
    const [ofFeat, ofMain] = await Promise.all([
      services.list("demo", feat),
      services.list("demo", main),
    ])
    expect(await services.list("demo", feat)).toEqual(ofFeat)
    expect(ofFeat.map((s) => s.name)).toEqual(["web"])
    expect(ofMain.map((s) => s.name)).toEqual(["db"])
    expect(calls("pitchfork")).toEqual(["list --json", "proxy status --json"])
  })

  const hostnames = (): void =>
    writeFileSync(
      join(fakes, "proxy.json"),
      JSON.stringify({
        projects: [
          {
            project: "demo",
            dir: main,
            daemons: [{ daemon: "web", url: "https://web.demo.test:8443", status: "available" }],
            worktrees: [
              {
                worktree: "feat",
                dir: feat,
                daemons: [
                  { daemon: "web", url: "https://web.feat.demo.test:8443", status: "available" },
                ],
              },
            ],
          },
        ],
      }),
    )

  it("links a stopped service to its proxy hostname, and starts nothing", async () => {
    hostnames()
    daemons([
      { namespace: "demo-feat", name: "web", status: "available", url: null },
      { namespace: "demo-feat", name: "db", status: "available", url: null },
      { namespace: "demo", name: "web", status: "available", url: null },
    ])
    const services = adapter()
    expect(await services.list("demo", feat)).toEqual([
      { name: "web", url: "https://web.feat.demo.test:8443", running: false, error: undefined },
      // No port, so no hostname.
      { name: "db", url: undefined, running: false, error: undefined },
    ])
    expect((await services.list("demo", main)).map((s) => s.url)).toEqual([
      "https://web.demo.test:8443",
    ])
    expect(calls("pitchfork").filter((c) => c.startsWith("start"))).toEqual([])
  })

  it("prefers the URL pitchfork lists for a running service", async () => {
    hostnames()
    daemons([
      { namespace: "demo-feat", name: "web", status: "running", url: "https://own.test:8443" },
    ])
    expect((await adapter().list("demo", feat)).map((s) => s.url)).toEqual([
      "https://own.test:8443",
    ])
    expect(calls("pitchfork")).toEqual(["list --json"])
  })

  it("gives a proxy hostname the public port", async () => {
    hostnames()
    daemons([{ namespace: "demo-feat", name: "web", status: "available", url: null }])
    const services = pitchfork({
      bin: join(fakes, "pitchfork"),
      projects: { demo: { template } },
      publicPort: 443,
    })
    expect((await services.list("demo", feat)).map((s) => s.url)).toEqual([
      "https://web.feat.demo.test",
    ])
  })

  it("lists a service without a URL when the proxy reports no hostnames", async () => {
    writeFileSync(join(fakes, "proxy.json"), "not json")
    daemons([{ namespace: "demo-feat", name: "web", status: "available", url: null }])
    expect((await adapter().list("demo", feat)).map((s) => s.url)).toEqual([undefined])
  })

  it("lists again after a change of the stacks", async () => {
    const services = adapter()
    await services.list("demo", feat)
    daemons([{ namespace: "demo-feat", name: "web", status: "running" }])
    await services.hold!("demo", feat, true)
    expect((await services.list("demo", feat)).map((s) => s.name)).toEqual(["web"])
    expect(calls("pitchfork").filter((c) => c === "list --json")).toHaveLength(2)
  })

  it("on removal stops the running services and detaches the template", async () => {
    const services = adapter()
    await services.up("demo", feat)
    const file = config(feat)
    daemons([
      { namespace: "demo-feat", name: "web", status: "running" },
      { namespace: "demo-feat", name: "db", status: "stopped" },
    ])
    await services.down("demo", feat)
    expect(calls("pitchfork").slice(-3)).toEqual([
      "list --json --namespace demo-feat",
      "stop demo-feat/web",
      `config remove ${file}`,
    ])
    expect(existsSync(file)).toBe(false)
  })

  it("runs the setup and teardown tasks a project defines", async () => {
    defineTask("bench:setup")
    defineTask("bench:teardown")
    await adapter().up("demo", feat)
    await adapter().down("demo", feat)
    expect(calls("mise")).toEqual([
      "tasks info bench:setup",
      "run bench:setup",
      "tasks info bench:teardown",
      "run bench:teardown",
    ])
  })

  it("skips setup and teardown tasks a project does not define, and takes other names", async () => {
    defineTask("bench:setup")
    const services = pitchfork({
      bin: join(fakes, "pitchfork"),
      mise: join(fakes, "mise"),
      projects: { demo: { template } },
      setupTask: "svc:setup",
      teardownTask: "svc:teardown",
    })
    await services.up("demo", feat)
    await services.down("demo", feat)
    expect(calls("mise")).toEqual(["tasks info svc:setup", "tasks info svc:teardown"])
  })

  it("fails up when the setup task fails", async () => {
    defineTask("bench:setup")
    writeFileSync(
      join(fakes, "mise"),
      `#!/bin/sh\n[ "$1" = tasks ] && exit 0\necho no >&2\nexit 1\n`,
    )
    await expect(adapter().up("demo", feat)).rejects.toMatchObject({
      adapter: "services",
      op: "up",
      detail: "no",
    })
  })

  it("stops a worktree's running services when its drive ends", async () => {
    daemons([
      { namespace: "demo-feat", name: "web", status: "running" },
      { namespace: "demo-feat", name: "db", status: "stopped" },
    ])
    await adapter().idle!("demo", feat)
    expect(calls("pitchfork")).toEqual(["list --json --namespace demo-feat", "stop demo-feat/web"])
  })

  it("a hold starts the stack, keeps it up when the drive ends, and goes on release", async () => {
    const services = adapter()
    daemons([
      { namespace: "demo-feat", name: "web", status: "stopped" },
      { namespace: "demo-feat", name: "db", status: "stopped" },
    ])
    expect(await services.held!("demo", feat)).toBe(false)
    await services.hold!("demo", feat, true)
    expect(calls("pitchfork")).toContain("start demo-feat/web demo-feat/db")
    expect(await services.held!("demo", feat)).toBe(true)

    daemons([{ namespace: "demo-feat", name: "web", status: "running" }])
    await services.idle!("demo", feat)
    expect(calls("pitchfork")).not.toContain("stop demo-feat/web")

    await services.hold!("demo", feat, false)
    expect(await services.held!("demo", feat)).toBe(false)
    await services.idle!("demo", feat)
    expect(calls("pitchfork")).toContain("stop demo-feat/web")
  })

  it("removing a held worktree stops its services and removes the hold", async () => {
    const services = adapter()
    await services.hold!("demo", feat, true)
    daemons([{ namespace: "demo-feat", name: "web", status: "running" }])
    await services.down("demo", feat)
    expect(calls("pitchfork")).toContain("stop demo-feat/web")
    expect(await services.held!("demo", feat)).toBe(false)
  })

  it("leaves a project without a stack as it was", async () => {
    const services = adapter({})
    await services.up("other", feat)
    await services.idle!("other", feat)
    expect(await services.held!("other", feat)).toBeUndefined()
    await expect(services.hold!("other", feat, true)).rejects.toMatchObject({ op: "hold" })
    expect(calls("pitchfork")).toEqual(["start --local --quiet"])
    expect(calls("mise")).toEqual([])
  })
})
