import { Given, Then, When } from "quickpickle"
import assert from "node:assert"
import { execFileSync } from "node:child_process"
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { GtdWorld } from "../world.js"

// The scenario's test project is the box; its machine is a directory beside it.
const machines = new WeakMap<GtdWorld, string>()
const machineOf = (world: GtdWorld): string => {
  assert.strictEqual(world.tier, "live", "this step needs an @live scenario")
  const known = machines.get(world)
  if (known !== undefined) return known
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "gtd-machine-")))
  machines.set(world, dir)
  world.closers.push(async () => rmSync(dir, { recursive: true, force: true }))
  return dir
}

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", args, { cwd, encoding: "utf-8", stdio: "pipe" }).trim()

const lines = (text: string): string[] => String(text).trim().split("\n")

Given("the box repository keeps {string} out of git", (world: GtdWorld, path: string) => {
  appendFileSync(join(world.repoDir, ".git/info/exclude"), `/${path}\n`)
  git(world.repoDir, "rm", "-q", "--cached", path)
  git(world.repoDir, "commit", "-q", "-m", `chore: untrack ${path}`)
})

Given(
  "the box leases the process to leg {string} on {string}",
  (world: GtdWorld, id: string, machine: string) => {
    // The box's worktree stays on `gtd/<b>` and follows what a leg pushes.
    git(world.repoDir, "config", "receive.denyCurrentBranch", "updateInstead")
    const mark = JSON.stringify({ kind: "lease", id, machine })
    const message = `gtd(check): leg → ${machine}\n\nGtd-Leg: ${mark}\nGtd-Format: 7`
    git(world.repoDir, "commit", "-q", "--allow-empty", "-m", message)
  },
)

Given("a claude on the machine that runs:", (world: GtdWorld, script: string) => {
  const bin = join(machineOf(world), "bin")
  mkdirSync(bin)
  writeFileSync(
    join(bin, "claude"),
    `#!/bin/sh\nset -e\ncat > /dev/null\n${String(script)}\nprintf '{"type":"result","is_error":false}'\n`,
  )
  chmodSync(join(bin, "claude"), 0o755)
  world.liveEnvOverrides["PATH"] = `${bin}:${world.pathShimDir}:${process.env["PATH"] ?? ""}`
  world.liveEnvOverrides["BOX"] = world.repoDir
  world.liveEnvOverrides["SEEN"] = join(machineOf(world), "seen")
})

Given(
  "the box copied the skill {string} to the machine:",
  (world: GtdWorld, name: string, text: string) => {
    const source = join(machineOf(world), "source")
    mkdirSync(join(source, name), { recursive: true })
    writeFileSync(join(source, name, "SKILL.md"), `${String(text)}\n`)
    git(source, "init", "-q")
    git(source, "add", "-A")
    const tree = git(source, "rev-parse", `${git(source, "write-tree")}:${name}`)
    const skills = join(machineOf(world), "skills")
    mkdirSync(join(skills, tree), { recursive: true })
    writeFileSync(join(skills, tree, "SKILL.md"), `${String(text)}\n`)
    const pinned = { url: "https://example.com/skills", path: name, commit: "0".repeat(40), tree }
    writeFileSync(join(skills, "gtd.skills.json"), JSON.stringify({ skills: [pinned] }))
    world.liveEnvOverrides["GTD_LEG_SKILLS"] = skills
  },
)

When(
  "the machine drives leg {string} of branch {string}",
  async (world: GtdWorld, id: string, branch: string) => {
    world.liveEnvOverrides["GTD_LEG"] = id
    const box = world.repoDir
    world.repoDir = machineOf(world)
    try {
      await world.runGtd("drive", "--box", box, "--mirror", "mirror.git", "--branch", branch)
    } finally {
      world.repoDir = box
      delete world.liveEnvOverrides["GTD_LEG"]
    }
  },
)

Then("at each turn the box's tip was:", (world: GtdWorld, subjects: string) => {
  assert.deepStrictEqual(
    lines(readFileSync(join(machineOf(world), "seen"), "utf8")),
    lines(subjects),
  )
})

Then("the box's branch {string} ends with:", (world: GtdWorld, branch: string, text: string) => {
  const expected = lines(text)
  const log = git(world.repoDir, "log", "--first-parent", "--reverse", "--format=%s", branch)
  assert.deepStrictEqual(
    lines(log).slice(-expected.length),
    expected,
    `${log}\n${world.lastResult.stdout}${world.lastResult.stderr}`,
  )
})

Then("the box holds {int} ref below {string}", (world: GtdWorld, n: number, prefix: string) => {
  const refs = git(world.repoDir, "for-each-ref", "--format=%(refname)", prefix)
  assert.strictEqual(refs === "" ? 0 : lines(refs).length, n, refs)
})

Then("the box's file {string} contains {string}", (world: GtdWorld, path: string, text: string) => {
  assert.ok(readFileSync(join(world.repoDir, path), "utf8").includes(text))
})

Then("the machine keeps no worktree", (world: GtdWorld) => {
  const mirror = join(machineOf(world), "mirror.git")
  assert.ok(existsSync(mirror), "the mirror is gone")
  assert.deepStrictEqual(readdirSync(`${mirror}.legs`), [])
  assert.strictEqual(
    git(mirror, "worktree", "list", "--porcelain").match(/^worktree /gm)?.length,
    1,
  )
})
