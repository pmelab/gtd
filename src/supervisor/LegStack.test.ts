import { execFileSync } from "node:child_process"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { Effect } from "effect"
import { afterEach, describe, expect, it } from "vitest"
import { runLeg } from "../platform/index.js"
import { legStack } from "./LegStack.js"

const PATH = process.env.PATH
const dirs: string[] = []
afterEach(() => {
  process.env.PATH = PATH
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim()

const script = (path: string, body: string): void => {
  writeFileSync(path, `#!/bin/sh\n${body}\n`)
  chmodSync(path, 0o755)
}

/** A box, a kit, and `pitchfork` and `mise` faked on `PATH`: they and the driver write one log. */
const setup = () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "gtd-leg-stack-")))
  dirs.push(root)
  const at = (name: string): string => join(root, name)
  for (const dir of ["bin", "kit"]) mkdirSync(at(dir))
  git(root, "init", "-q", "--bare", at("box.git"))
  git(root, "init", "-q", "-b", "main", at("src"))
  const as = ["-c", "user.name=t", "-c", "user.email=t@t"]
  git(at("src"), ...as, "commit", "-q", "--allow-empty", "-m", "init")
  git(at("src"), "push", "-q", at("box.git"), "main", "main:gtd/main")
  writeFileSync(at("kit/stack.toml"), "[daemons.db]\nrun = 'bash \"$GTD_KIT/db.sh\"'\n")
  const log = at("log")
  // One daemon, whose state follows `start` and `stop`.
  script(
    at("bin/pitchfork"),
    `case "$1" in
  list)
    state=stopped; test ! -e ${at("up")} || state=running
    echo '[{"namespace":"app-leg-1","name":"db","status":"'$state'"}]'; exit ;;
  start) touch ${at("up")} ;;
  stop) rm -f ${at("up")} ;;
  config) test "$2" != add || cat "$3" > ${at("attached.toml")} ;;
esac
echo "pitchfork $1 $2" >> ${log}`,
  )
  script(
    at("bin/mise"),
    `test "$1" = run || exit 0
echo "mise $2 in $PWD kit=$GTD_KIT config=$MISE_SYSTEM_CONFIG_FILE" >> ${log}
test ! -e ${at("no-setup")} || { echo 'no database' >&2; exit 1; }`,
  )
  process.env.PATH = `${at("bin")}${delimiter}${PATH}`
  const run = (driver: string) =>
    Effect.runPromise(
      runLeg({
        id: "leg-1",
        box: at("box.git"),
        mirror: at("app.git"),
        branch: "main",
        args: [],
        cwd: root,
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "t",
          GIT_AUTHOR_EMAIL: "t@t",
          GIT_COMMITTER_NAME: "t",
          GIT_COMMITTER_EMAIL: "t@t",
        },
        self: ["sh", "-c", `echo driver >> ${log}; ${driver}`],
        stack: legStack({ project: "app", template: "stack.toml" }, at("kit")),
      }),
    )
  const worktree = at("app.git.legs/leg-1")
  const task = (name: string) =>
    `mise ${name} in ${worktree} kit=${at("kit")} config=${at("kit/mise.toml")}`
  return {
    at,
    run,
    worktree,
    log: () => readFileSync(log, "utf8").trim().split("\n"),
    started: ["pitchfork config add", task("bench:setup"), "pitchfork start app-leg-1/db"],
    stopped: [task("bench:teardown"), "pitchfork stop app-leg-1/db", "pitchfork config remove"],
  }
}

const COMMIT_AND_PUSH = 'git commit -q --allow-empty -m handback && git push -q "$GTD_LEG_BOX" HEAD'

describe("the stack of a leg", () => {
  it("is set up and started in the leg's worktree before the driver, and stopped at the hand-back", async () => {
    const t = setup()
    expect(await t.run(COMMIT_AND_PUSH)).toBe(0)
    expect(git(t.at("box.git"), "log", "-1", "--format=%s", "gtd/main")).toBe("handback")
    // The mirror is bare: nothing is attached beside it as a main checkout.
    expect(t.log()).toEqual([...t.started, "driver", ...t.stopped])
    expect(readFileSync(t.at("attached.toml"), "utf8")).toContain(`bash "${t.at("kit")}/db.sh"`)
    expect(readdirSync(t.at("app.git.legs"))).toEqual([])
  })

  it("is stopped, and its data gone, when the box refuses the leg's push", async () => {
    const t = setup()
    script(t.at("box.git/hooks/pre-receive"), "exit 1")
    expect(await t.run(`echo rows > db.data; ${COMMIT_AND_PUSH} 2>/dev/null`)).toBe(1)
    expect(t.log()).toEqual([...t.started, "driver", ...t.stopped])
    expect(existsSync(t.worktree)).toBe(false)
  })

  it("starts no driver when its setup task fails, and leaves nothing behind", async () => {
    const t = setup()
    writeFileSync(t.at("no-setup"), "")
    await expect(t.run("true")).rejects.toThrow("mise run bench:setup failed")
    expect(t.log()).not.toContain("driver")
    expect(t.log().at(-1)).toBe("pitchfork config remove")
    expect(existsSync(t.worktree)).toBe(false)
  })

  it("stops what a leg that was killed left running, before the next starts", async () => {
    const t = setup()
    await t.run("true")
    git(t.at("app.git"), "worktree", "add", "-q", t.worktree, "gtd/main")
    writeFileSync(t.at("up"), "")
    writeFileSync(t.at("log"), "")
    await t.run("true")
    expect(t.log().slice(0, 3)).toEqual(t.stopped)
    expect(t.log().slice(3)).toEqual([...t.started, "driver", ...t.stopped])
  })
})
