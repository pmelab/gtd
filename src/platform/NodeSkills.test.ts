import { execFileSync, spawnSync } from "node:child_process"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import {
  checkSkills,
  installSkills,
  prepareSkills,
  readManifest,
  skillStore,
  SkillsError,
  treeHash,
} from "./NodeSkills.js"

const dirs: string[] = []
const temp = (): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "gtd-skills-")))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
    cwd,
    encoding: "utf8",
  }).trim()

const write = (root: string, files: Readonly<Record<string, string>>): void => {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), text)
  }
}

const commit = (repo: string, files: Readonly<Record<string, string>>): string => {
  write(repo, files)
  git(repo, "add", "-A")
  git(repo, "commit", "-qm", "c")
  return git(repo, "rev-parse", "HEAD")
}

/** A skills repository with two versions of `skills/review`. */
const source = () => {
  const repo = temp()
  git(repo, "init", "-q")
  const v1 = commit(repo, {
    "skills/review/SKILL.md": "---\nname: review\ndescription: v1\n---\nReview it.\n",
    "skills/review/lens/a.md": "lens a\n",
  })
  const v2 = commit(repo, {
    "skills/review/SKILL.md": "---\nname: review\ndescription: v2\n---\nReview it.\n",
  })
  // The same folder renamed, committed only to learn its tree.
  write(repo, {
    "renamed/SKILL.md": "---\nname: my-review\ndescription: v2\n---\nReview it.\n",
    "renamed/lens/a.md": "lens a\n",
  })
  git(repo, "add", "-A")
  const renamed = git(repo, "write-tree")
  const renamedTree = git(repo, "rev-parse", `${renamed}:renamed`)
  git(repo, "reset", "-q", "--hard")
  return {
    url: repo,
    v1: { commit: v1, tree: git(repo, "rev-parse", `${v1}:skills/review`) },
    v2: { commit: v2, tree: git(repo, "rev-parse", `${v2}:skills/review`) },
    renamedTree,
  }
}

const entry = (url: string, pin: { commit: string; tree: string }, extra = {}) => ({
  url,
  path: "skills/review",
  commit: pin.commit,
  tree: pin.tree,
  ...extra,
})

/** A workflow's repository: `gtd.config.ts` and the manifest beside it. */
const workflow = (skills: readonly object[]) => {
  const root = temp()
  git(root, "init", "-q")
  commit(root, { "gtd.config.ts": "export default {}\n", "README.md": "project\n" })
  writeFileSync(join(root, "gtd.skills.json"), JSON.stringify({ skills }))
  git(root, "add", "-A")
  git(root, "commit", "-qm", "manifest")
  return {
    root,
    get skills() {
      return readManifest(join(root, "gtd.skills.json"))!
    },
  }
}

const setup = () => {
  const home = temp()
  return { home, store: skillStore({}, home), src: source() }
}

const listing = (dir: string): string[] =>
  readdirSync(dir, { recursive: true, encoding: "utf8" }).sort()

describe("treeHash", () => {
  it("is the tree git records, with an executable, a symlink and a nested folder", () => {
    const repo = temp()
    git(repo, "init", "-q")
    write(repo, { "s/b.md": "b\n", "s/z/c.md": "c\n", "s/run.sh": "#!/bin/sh\n", "s/a-b": "x" })
    chmodSync(join(repo, "s/run.sh"), 0o755)
    symlinkSync("b.md", join(repo, "s/link"))
    mkdirSync(join(repo, "s/empty"))
    git(repo, "add", "-A")
    git(repo, "commit", "-qm", "c")
    expect(treeHash(join(repo, "s"))).toBe(git(repo, "rev-parse", "HEAD:s"))
  })
})

describe("gtd skills install", () => {
  it("puts each skill into the store at its pinned commit, and a second run changes nothing", () => {
    const { store, src } = setup()
    const { skills } = workflow([entry(src.url, src.v1)])
    const first = installSkills(skills, store)
    expect(first[0]).toContain("review: installed")
    const copy = join(store, src.v1.tree)
    expect(readFileSync(join(copy, "SKILL.md"), "utf8")).toContain("description: v1")
    expect(treeHash(copy)).toBe(src.v1.tree)
    const before = listing(store)
    expect(installSkills(skills, store)).toEqual(["review: already in the store"])
    expect(listing(store)).toEqual(before)
  })

  it("installs a renamed skill under its new name, verified against the installed tree", () => {
    const { home, store, src } = setup()
    const { root, skills } = workflow([
      entry(src.url, src.v2, { as: "my-review", installed: src.renamedTree }),
    ])
    installSkills(skills, store)
    expect(treeHash(join(store, src.renamedTree))).toBe(src.renamedTree)
    expect(prepareSkills(skills, store, home, root)).toBeUndefined()
    const skill = readFileSync(join(root, ".claude/skills/my-review/SKILL.md"), "utf8")
    expect(skill).toContain("name: my-review\n")
    expect(installSkills(skills, store)).toEqual(["my-review: already in the store"])
  })

  it("fails and names the skill when the fetched tree does not match, and installs no copy", () => {
    const { store, src } = setup()
    const wrong = "0".repeat(40)
    const { skills } = workflow([entry(src.url, { commit: src.v1.commit, tree: wrong })])
    expect(() => installSkills(skills, store)).toThrow(SkillsError)
    expect(() => installSkills(skills, store)).toThrow(/skill review: .* is tree [0-9a-f]{40}/)
    expect(readdirSync(store)).toEqual([])
  })

  it("fails a renamed skill whose installed tree does not match", () => {
    const { store, src } = setup()
    const { skills } = workflow([
      entry(src.url, src.v2, { as: "my-review", installed: "1".repeat(40) }),
    ])
    expect(() => installSkills(skills, store)).toThrow(/skill my-review: renamed/)
    expect(readdirSync(store)).toEqual([])
  })
})

describe("the worktree's copy", () => {
  it("lands in .claude/skills and does not show in git status", () => {
    const { home, store, src } = setup()
    const { root, skills } = workflow([entry(src.url, src.v1)])
    installSkills(skills, store)
    expect(prepareSkills(skills, store, home, root)).toBeUndefined()
    expect(treeHash(join(root, ".claude/skills/review"))).toBe(src.v1.tree)
    expect(git(root, "status", "--porcelain", "--untracked-files=all")).toBe("")
    // Again: the exclude line is written once.
    expect(prepareSkills(skills, store, home, root)).toBeUndefined()
    const exclude = readFileSync(join(root, ".git/info/exclude"), "utf8")
    expect(exclude.split("\n").filter((l) => l === "/.claude/skills/review")).toHaveLength(1)
  })

  it("passes a prettier check over the whole tree, replacing a copy that did not", () => {
    const { home, store } = setup()
    const repo = temp()
    git(repo, "init", "-q")
    const pin = commit(repo, { "skills/review/SKILL.md": "# Review\n\n\n\nx  *y*\n" })
    const src = { commit: pin, tree: git(repo, "rev-parse", `${pin}:skills/review`) }
    const { root, skills } = workflow([entry(repo, src)])
    const prettier = (...args: string[]) =>
      spawnSync(
        process.execPath,
        [createRequire(import.meta.url).resolve("prettier/bin/prettier.cjs"), ...args],
        { cwd: root, encoding: "utf8" },
      )
    prettier("--write", ".")
    git(root, "commit", "-qam", "format")
    installSkills(skills, store)
    // A plain copy in the tree, as gtd used to make it, fails the check.
    write(root, {
      ".claude/skills/review/SKILL.md": readFileSync(join(store, src.tree, "SKILL.md"), "utf8"),
    })
    const before = prettier("--check", ".")
    expect(before.status).toBe(1)
    expect(before.stderr).toContain(".claude/skills/review/SKILL.md")
    expect(prepareSkills(skills, store, home, root)).toBeUndefined()
    const check = prettier("--check", ".")
    expect(check.stderr).toBe("")
    expect(check.status).toBe(0)
    expect(git(root, "status", "--porcelain", "--untracked-files=all")).toBe("")
    expect(treeHash(join(root, ".claude/skills/review"))).toBe(src.tree)
    expect(checkSkills(skills, store, home, root)).toEqual([])
  })

  it("gives two workflows that pin different versions each their own", () => {
    const { home, store, src } = setup()
    const one = workflow([entry(src.url, src.v1)])
    const two = workflow([entry(src.url, src.v2)])
    installSkills(one.skills, store)
    expect(prepareSkills(one.skills, store, home, one.root)).toBeUndefined()
    installSkills(two.skills, store)
    expect(prepareSkills(two.skills, store, home, two.root)).toBeUndefined()
    expect(treeHash(join(one.root, ".claude/skills/review"))).toBe(src.v1.tree)
    expect(treeHash(join(two.root, ".claude/skills/review"))).toBe(src.v2.tree)
    expect(treeHash(join(store, src.v1.tree))).toBe(src.v1.tree)
    expect(checkSkills(one.skills, store, home, one.root)).toEqual([])
    expect(checkSkills(two.skills, store, home, two.root)).toEqual([])
  })

  it("refuses the agent when ~/.claude/skills holds a skill of the same name, naming it and the path", () => {
    const { home, store, src } = setup()
    const { root, skills } = workflow([entry(src.url, src.v1)])
    installSkills(skills, store)
    write(home, { ".claude/skills/review/SKILL.md": "mine\n" })
    const refusal = prepareSkills(skills, store, home, root)
    expect(refusal).toContain("skill review")
    expect(refusal).toContain(join(home, ".claude/skills/review"))
    expect(existsSync(join(root, ".claude/skills/review"))).toBe(false)
  })

  it("refuses the agent when the repository tracks a skill of the same name", () => {
    const { home, store, src } = setup()
    const { root, skills } = workflow([entry(src.url, src.v1)])
    installSkills(skills, store)
    commit(root, { ".claude/skills/review/SKILL.md": "tracked\n" })
    expect(prepareSkills(skills, store, home, root)).toMatch(
      /skill review: the repository tracks \.claude\/skills\/review/,
    )
  })

  it("refuses the agent when the skill is not in the store", () => {
    const { home, store, src } = setup()
    const { root, skills } = workflow([entry(src.url, src.v1)])
    expect(prepareSkills(skills, store, home, root)).toMatch(/skill review: .*gtd skills install/)
  })
})

describe("gtd skills check", () => {
  /** A correct install, of a skill whose source cannot be reached: check makes no network call. */
  const installed = () => {
    const { home, store, src } = setup()
    const { root, skills } = workflow([entry(src.url, src.v1)])
    installSkills(skills, store)
    prepareSkills(skills, store, home, root)
    rmSync(src.url, { recursive: true, force: true })
    return { home, store, root, skills, src }
  }

  it("passes on a correct install", () => {
    const { home, store, root, skills } = installed()
    expect(checkSkills(skills, store, home)).toEqual([])
    expect(checkSkills(skills, store, home, root)).toEqual([])
  })

  it("names the skill when a file of the worktree's copy changed", () => {
    const { home, store, root, skills } = installed()
    writeFileSync(join(root, ".claude/skills/review/lens/a.md"), "changed\n")
    expect(checkSkills(skills, store, home, root)).toEqual([
      `skill review: ${join(root, ".claude/skills/review")} differs from the pin`,
    ])
  })

  it("names the skill when a file of the store's copy changed", () => {
    const { home, store, skills, src } = installed()
    writeFileSync(join(store, src.v1.tree, "SKILL.md"), "changed\n")
    expect(checkSkills(skills, store, home)).toEqual([
      `skill review: the store copy ${join(store, src.v1.tree)} differs from the pin`,
    ])
  })

  it("names the skill when it is missing", () => {
    const { home, store, root, skills, src } = installed()
    rmSync(join(root, ".claude/skills/review"), { recursive: true })
    expect(checkSkills(skills, store, home, root)).toEqual([
      `skill review: missing from ${join(root, ".claude/skills/review")}`,
    ])
    rmSync(join(store, src.v1.tree), { recursive: true })
    expect(checkSkills(skills, store, home)).toEqual([
      `skill review: ${src.v1.commit} is not in the store — run gtd skills install`,
    ])
  })

  it("names the skill when the pin moved", () => {
    const { home, store, root, src } = installed()
    const moved = workflow([entry(src.url, src.v2)]).skills
    expect(checkSkills(moved, store, home, root)).toEqual([
      `skill review: ${src.v2.commit} is not in the store — run gtd skills install`,
      `skill review: ${join(root, ".claude/skills/review")} differs from the pin`,
    ])
  })

  it("names the skill and the path when a global copy shadows it", () => {
    const { home, store, skills } = installed()
    write(home, { ".claude/skills/review/SKILL.md": "mine\n" })
    expect(checkSkills(skills, store, home)).toEqual([
      `skill review: ${join(home, ".claude/skills/review")} shadows the workflow's pinned copy — remove it`,
    ])
  })
})

describe("the manifest", () => {
  it("names a field that is not a full SHA", () => {
    const { root } = workflow([{ url: "x", path: "skills/review", commit: "abc", tree: "abc" }])
    expect(() => readManifest(join(root, "gtd.skills.json"))).toThrow(
      /skills\[0\]\.commit must be a full 40-character SHA/,
    )
  })

  it("requires the installed tree with a rename", () => {
    const sha = "a".repeat(40)
    const { root } = workflow([
      { url: "x", path: "skills/review", commit: sha, tree: sha, as: "other" },
    ])
    expect(() => readManifest(join(root, "gtd.skills.json"))).toThrow(/skills\[0\]\.installed/)
  })

  it("keeps the store below $XDG_CACHE_HOME, else ~/.cache", () => {
    expect(skillStore({ XDG_CACHE_HOME: "/c" }, "/h")).toBe("/c/gtd/skills")
    expect(skillStore({}, "/h")).toBe("/h/.cache/gtd/skills")
  })
})
