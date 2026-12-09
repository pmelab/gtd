import { spawnSync } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import {
  appendFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"

/** The skills manifest's file name, next to the workflow's `gtd.config.ts`. */
export const SKILLS_MANIFEST = "gtd.skills.json"

/** One pinned skill of a manifest. */
export interface PinnedSkill {
  /** The name it is installed under. */
  readonly name: string
  readonly url: string
  readonly path: string
  readonly commit: string
  /** The tree of `<commit>:<path>`. */
  readonly tree: string
  /** The tree of the copy gtd installs: `tree`, or after a rename the renamed folder's. */
  readonly installed: string
  /** Set when the skill is installed under another name than its folder's. */
  readonly rename: boolean
}

export class SkillsError extends Error {}

const SHA = /^[0-9a-f]{40}$/

/** The manifest's skills; `undefined` when the workflow has no manifest. */
export const readManifest = (file: string): readonly PinnedSkill[] | undefined => {
  if (!existsSync(file)) return undefined
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(file, "utf8"))
  } catch {
    throw new SkillsError(`${file} is not valid JSON`)
  }
  const list = (raw as { skills?: unknown }).skills
  if (!Array.isArray(list)) throw new SkillsError(`${file}: "skills" must be an array`)
  return list.map((entry: Record<string, unknown>, i) => {
    const field = (key: string, sha = false): string => {
      const value = entry[key]
      if (typeof value !== "string" || value === "" || (sha && !SHA.test(value))) {
        throw new SkillsError(
          `${file}: skills[${i}].${key} must be ${sha ? "a full 40-character SHA" : "a string"}`,
        )
      }
      return value
    }
    const url = field("url")
    const path = field("path").replace(/^\/+|\/+$/g, "")
    const commit = field("commit", true)
    const tree = field("tree", true)
    const rename = entry["as"] !== undefined
    return {
      name: rename ? field("as") : basename(path),
      url,
      path,
      commit,
      tree,
      installed: rename ? field("installed", true) : tree,
      rename,
    }
  })
}

/** The store every workflow's pinned skills are fetched into, one folder per tree. */
export const skillStore = (env: Readonly<Record<string, string | undefined>>, home: string) =>
  join(env["XDG_CACHE_HOME"] || join(home, ".cache"), "gtd", "skills")

const gitObject = (type: string, body: Buffer): string =>
  createHash("sha1")
    .update(Buffer.concat([Buffer.from(`${type} ${body.length}\0`), body]))
    .digest("hex")

const EMPTY_TREE = gitObject("tree", Buffer.alloc(0))

/** The git tree hash of a folder on disk, as `git write-tree` would record it. */
export const treeHash = (dir: string): string => {
  const entries = readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    const stat = lstatSync(path)
    if (stat.isDirectory()) {
      const hash = treeHash(path)
      // git records no empty folder.
      return hash === EMPTY_TREE ? [] : [{ name, key: `${name}/`, mode: "40000", hash }]
    }
    if (stat.isSymbolicLink()) {
      const hash = gitObject("blob", Buffer.from(readlinkSync(path)))
      return [{ name, key: name, mode: "120000", hash }]
    }
    const mode = stat.mode & 0o100 ? "100755" : "100644"
    return [{ name, key: name, mode, hash: gitObject("blob", readFileSync(path)) }]
  })
  entries.sort((a, b) => Buffer.compare(Buffer.from(a.key), Buffer.from(b.key)))
  return gitObject(
    "tree",
    Buffer.concat(
      entries.flatMap((e) => [Buffer.from(`${e.mode} ${e.name}\0`), Buffer.from(e.hash, "hex")]),
    ),
  )
}

const git = (cwd: string, args: readonly string[]): { ok: boolean; out: string } => {
  const ran = spawnSync("git", ["-c", "core.autocrlf=false", ...args], { cwd, encoding: "utf8" })
  return { ok: ran.status === 0, out: (ran.stdout ?? "").trim() }
}

/** Sets the `name:` of `SKILL.md`'s front matter. */
const renameSkill = (dir: string, name: string): void => {
  const file = join(dir, "SKILL.md")
  const text = existsSync(file) ? readFileSync(file, "utf8") : ""
  const front = /^---\n([\s\S]*?)\n---/.exec(text)
  if (front === null) throw new SkillsError(`skill ${name}: SKILL.md has no front matter to rename`)
  const body = /^name:.*$/m.test(front[1]!)
    ? front[1]!.replace(/^name:.*$/m, `name: ${name}`)
    : `name: ${name}\n${front[1]!}`
  writeFileSync(file, `---\n${body}\n---${text.slice(front[0].length)}`)
}

/** Fetches one skill at its pin into `into`, verified against the manifest. */
const fetchSkill = (skill: PinnedSkill, into: string): void => {
  const repo = mkdtempSync(join(tmpdir(), "gtd-skill-"))
  try {
    git(repo, ["init", "-q", "--bare"])
    if (!git(repo, ["fetch", "-q", "--depth", "1", skill.url, skill.commit]).ok) {
      git(repo, ["fetch", "-q", skill.url, "+refs/*:refs/fetched/*"])
    }
    const fetched = git(repo, ["rev-parse", "--verify", "-q", `${skill.commit}:${skill.path}`])
    if (!fetched.ok) {
      throw new SkillsError(
        `skill ${skill.name}: could not fetch ${skill.path} at ${skill.commit} from ${skill.url}`,
      )
    }
    if (fetched.out !== skill.tree) {
      throw new SkillsError(
        `skill ${skill.name}: ${skill.url} ${skill.commit}:${skill.path} is tree ${fetched.out}, but the manifest pins ${skill.tree}`,
      )
    }
    const archive = spawnSync("git", ["archive", "--format=tar", skill.tree], { cwd: repo })
    mkdirSync(into, { recursive: true })
    const unpacked = spawnSync("tar", ["-x", "-C", into], { input: archive.stdout })
    if (archive.status !== 0 || unpacked.status !== 0) {
      throw new SkillsError(`skill ${skill.name}: could not unpack ${skill.tree}`)
    }
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
  if (skill.rename) renameSkill(into, skill.name)
  const copy = treeHash(into)
  if (copy !== skill.installed) {
    throw new SkillsError(
      skill.rename
        ? `skill ${skill.name}: renamed, it is tree ${copy}, but the manifest pins installed ${skill.installed}`
        : `skill ${skill.name}: the unpacked copy is tree ${copy}, not ${skill.tree}`,
    )
  }
}

/** `gtd skills install`: each skill not yet in the store, fetched at its pin and verified. One line per skill. */
export const installSkills = (skills: readonly PinnedSkill[], store: string): string[] => {
  mkdirSync(store, { recursive: true })
  return skills.map((skill) => {
    const target = join(store, skill.installed)
    if (existsSync(target)) return `${skill.name}: already in the store`
    const staging = join(store, `.tmp-${randomUUID()}`)
    try {
      fetchSkill(skill, staging)
      renameSync(staging, target)
    } finally {
      rmSync(staging, { recursive: true, force: true })
    }
    return `${skill.name}: installed ${skill.commit.slice(0, 12)} into ${target}`
  })
}

const shadowOf = (skill: PinnedSkill, home: string): string | undefined => {
  const global = join(home, ".claude", "skills", skill.name)
  return existsSync(global)
    ? `skill ${skill.name}: ${global} shadows the workflow's pinned copy — remove it`
    : undefined
}

const trackedOf = (skill: PinnedSkill, worktree: string): string | undefined =>
  git(worktree, ["ls-files", "--", `.claude/skills/${skill.name}`]).out !== ""
    ? `skill ${skill.name}: the repository tracks .claude/skills/${skill.name}, which the workflow pins too`
    : undefined

const sameTree = (dir: string, tree: string): boolean => existsSync(dir) && treeHash(dir) === tree

/** `gtd skills check`: what differs from the manifest, offline; empty when all match. */
export const checkSkills = (
  skills: readonly PinnedSkill[],
  store: string,
  home: string,
  worktree?: string,
): string[] =>
  skills.flatMap((skill) => {
    const stored = join(store, skill.installed)
    const problems = [
      notStored(skill, store) ??
        (sameTree(stored, skill.installed)
          ? undefined
          : `skill ${skill.name}: the store copy ${stored} differs from the pin`),
      shadowOf(skill, home),
    ]
    if (worktree !== undefined) {
      const copy = join(worktree, ".claude", "skills", skill.name)
      problems.push(
        !existsSync(copy)
          ? `skill ${skill.name}: missing from ${copy}`
          : !sameTree(copy, skill.installed)
            ? `skill ${skill.name}: ${copy} differs from the pin`
            : undefined,
        trackedOf(skill, worktree),
      )
    }
    return problems.filter((p) => p !== undefined)
  })

const notStored = (skill: PinnedSkill, store: string): string | undefined =>
  existsSync(join(store, skill.installed))
    ? undefined
    : `skill ${skill.name}: ${skill.commit} is not in the store — run gtd skills install`

const isLinkTo = (link: string, target: string): boolean => {
  try {
    return lstatSync(link).isSymbolicLink() && readlinkSync(link) === target
  } catch {
    return false
  }
}

/** Lists each pattern not yet in the worktree's `info/exclude` there. */
const excludeFromGit = (worktree: string, patterns: readonly string[]): void => {
  const exclude = resolve(worktree, git(worktree, ["rev-parse", "--git-path", "info/exclude"]).out)
  const text = existsSync(exclude) ? readFileSync(exclude, "utf8") : ""
  const lines = text.split("\n")
  const missing = patterns.filter((pattern) => !lines.includes(pattern))
  if (missing.length === 0) return
  mkdirSync(dirname(exclude), { recursive: true })
  const separator = text === "" || text.endsWith("\n") ? "" : "\n"
  appendFileSync(exclude, `${separator}${missing.map((p) => `${p}\n`).join("")}`)
}

/**
 * Copies the workflow's pinned skills from the store into the worktree's git
 * dir and links each into `.claude/skills`, excluded from git. Tools that walk
 * the tree without following symlinks (prettier) skip them. A reason when the
 * agent may not start.
 */
export const prepareSkills = (
  skills: readonly PinnedSkill[],
  store: string,
  home: string,
  worktree: string,
): string | undefined => {
  for (const skill of skills) {
    const refusal = shadowOf(skill, home) ?? trackedOf(skill, worktree) ?? notStored(skill, store)
    if (refusal !== undefined) return refusal
  }
  for (const skill of skills) {
    const copy = resolve(
      worktree,
      git(worktree, ["rev-parse", "--git-path", `gtd/skills/${skill.name}`]).out,
    )
    if (!sameTree(copy, skill.installed)) {
      rmSync(copy, { recursive: true, force: true })
      mkdirSync(dirname(copy), { recursive: true })
      cpSync(join(store, skill.installed), copy, { recursive: true, verbatimSymlinks: true })
    }
    const link = join(worktree, ".claude", "skills", skill.name)
    if (!isLinkTo(link, copy)) {
      rmSync(link, { recursive: true, force: true })
      mkdirSync(dirname(link), { recursive: true })
      symlinkSync(copy, link)
    }
  }
  excludeFromGit(
    worktree,
    skills.map((skill) => `/.claude/skills/${skill.name}`),
  )
  return undefined
}
