import { execFileSync } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { worktreesContract, type WorktreesHarness } from "../workspace-testkit/index.js"
import { worktrunk } from "./worktrunk.js"

const env = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
}

// `wt` must not read the person's config: its hooks would run on `create`.
const wtConfig = mkdtempSync(join(tmpdir(), "gtd-worktrunk-config-"))
process.env["WORKTRUNK_CONFIG_PATH"] = join(wtConfig, "config.toml")
process.env["WORKTRUNK_APPROVALS_PATH"] = join(wtConfig, "approvals.toml")
process.env["GIT_CONFIG_GLOBAL"] = "/dev/null"
process.env["GIT_CONFIG_NOSYSTEM"] = "1"

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", args, { cwd, env, encoding: "utf8" })

const harness: WorktreesHarness = {
  setup: async () => {
    const workspace = realpathSync(mkdtempSync(join(tmpdir(), "gtd-worktrunk-")))
    const main = join(workspace, "demo")
    execFileSync("git", ["init", "-q", "-b", "main", main], { env })
    let commits = 0
    const commitIn = (cwd: string): void => {
      writeFileSync(join(cwd, `file-${++commits}.txt`), String(commits))
      git(cwd, "add", ".")
      git(cwd, "commit", "-q", "-m", `commit ${commits}`)
    }
    commitIn(main)
    const origin = join(workspace, "origin.git")
    execFileSync("git", ["init", "-q", "--bare", origin], { env })
    git(main, "remote", "add", "origin", origin)
    git(main, "push", "-q", "origin", "main")
    const worktreeOf = (branch: string): string => join(workspace, `demo.wt-${branch}`)
    return {
      adapter: worktrunk({ roots: [join(workspace, "*")] }),
      project: "demo",
      defaultBranch: "main",
      addWorktree: async (branch) =>
        void git(main, "worktree", "add", "-q", "-b", branch, worktreeOf(branch)),
      commit: async (branch) => commitIn(worktreeOf(branch)),
      merge: async (branch, how) => {
        if (how === "squash") {
          git(main, "merge", "-q", "--squash", branch)
          git(main, "commit", "-q", "-m", `squash ${branch}`)
        } else {
          git(main, "merge", "-q", "--no-ff", "-m", `merge ${branch}`, branch)
        }
      },
      makeDirty: async (branch) => writeFileSync(join(worktreeOf(branch), "untracked.txt"), "x"),
      push: async (branch) => void git(main, "push", "-q", "origin", branch),
      leave: async (branch) => void git(main, "worktree", "remove", worktreeOf(branch)),
      moveTo: async (branch, to) => void git(worktreeOf(branch), "switch", "-q", "-c", to),
      dispose: async () => rmSync(workspace, { recursive: true, force: true }),
    }
  },
}

describe("the worktrunk adapter passes the worktrees contract", () => {
  for (const contractCase of worktreesContract(harness)) {
    it(contractCase.name, contractCase.run, 30_000)
  }
})

describe("worktrunk roots", () => {
  it("refuses a relative root", () => {
    expect(() => worktrunk({ roots: ["code/*"] })).toThrow(
      'worktrunk: root "code/*" must be an absolute path or start with ~/',
    )
  })

  it("names a project by what its * segments matched", async () => {
    const workspace = realpathSync(mkdtempSync(join(tmpdir(), "gtd-worktrunk-")))
    try {
      execFileSync("git", ["init", "-q", join(workspace, "portal", "main")], {
        env,
      })
      expect(await worktrunk({ roots: [join(workspace, "*", "main")] }).projects()).toEqual([
        { id: "portal", path: join(workspace, "portal", "main") },
      ])
    } finally {
      rmSync(workspace, { recursive: true, force: true })
    }
  })
})

describe("worktrunk refresh", () => {
  const commitIn = (cwd: string, file: string): void => {
    writeFileSync(join(cwd, file), file)
    git(cwd, "add", ".")
    git(cwd, "commit", "-q", "-m", file)
  }

  // A project cloned from `origin`, so its main checkout has an upstream.
  const withClone = async (
    body: (paths: { root: string; origin: string; main: string }) => Promise<void>,
  ): Promise<void> => {
    const workspace = realpathSync(mkdtempSync(join(tmpdir(), "gtd-worktrunk-")))
    try {
      const origin = join(workspace, "origin")
      execFileSync("git", ["init", "-q", "-b", "main", origin], { env })
      commitIn(origin, "a.txt")
      const main = join(workspace, "projects", "demo")
      execFileSync("git", ["clone", "-q", origin, main], { env })
      await body({ root: join(workspace, "projects", "*"), origin, main })
    } finally {
      rmSync(workspace, { recursive: true, force: true })
    }
  }

  it("fast-forwards the main checkout to its upstream", async () => {
    await withClone(async ({ root, origin, main }) => {
      commitIn(origin, "b.txt")
      expect(await worktrunk({ roots: [root] }).refresh!("demo")).toEqual({
        state: "ok",
      })
      expect(git(main, "rev-parse", "HEAD")).toBe(git(origin, "rev-parse", "HEAD"))
    })
  }, 30_000)

  it("reports a main checkout that does not fast-forward as stale, and keeps its HEAD", async () => {
    await withClone(async ({ root, origin, main }) => {
      commitIn(origin, "b.txt")
      commitIn(main, "c.txt")
      const head = git(main, "rev-parse", "HEAD")
      expect(await worktrunk({ roots: [root] }).refresh!("demo")).toMatchObject({
        state: "stale",
      })
      expect(git(main, "rev-parse", "HEAD")).toBe(head)
    })
  }, 30_000)

  it("reports a main checkout whose fetch fails as stale", async () => {
    await withClone(async ({ root, origin }) => {
      rmSync(origin, { recursive: true, force: true })
      expect(await worktrunk({ roots: [root] }).refresh!("demo")).toMatchObject({
        state: "stale",
        reason: expect.stringMatching(/^git fetch failed/),
      })
    })
  }, 30_000)

  it("leaves a main checkout without an upstream as it is", async () => {
    const workspace = realpathSync(mkdtempSync(join(tmpdir(), "gtd-worktrunk-")))
    try {
      execFileSync("git", ["init", "-q", "-b", "main", join(workspace, "demo")], { env })
      expect(await worktrunk({ roots: [join(workspace, "*")] }).refresh!("demo")).toEqual({
        state: "ok",
      })
    } finally {
      rmSync(workspace, { recursive: true, force: true })
    }
  })
})

describe("worktrunk list", () => {
  it("runs wt with optional git locks off", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "gtd-worktrunk-env-")))
    const oldPath = process.env["PATH"]
    try {
      const bin = join(root, "bin")
      mkdirSync(bin)
      writeFileSync(
        join(bin, "wt"),
        `#!/bin/sh\nprintf '%s' "$GIT_OPTIONAL_LOCKS" > "${join(root, "seen")}"\necho '{"schema":2,"items":[]}'\n`,
        { mode: 0o755 },
      )
      execFileSync("git", ["init", "-q", "-b", "main", join(root, "demo")], {
        env,
      })
      process.env["PATH"] = `${bin}:${oldPath}`
      await worktrunk({ roots: [join(root, "*")] }).list("demo")
      expect(readFileSync(join(root, "seen"), "utf8")).toBe("0")
    } finally {
      process.env["PATH"] = oldPath
      rmSync(root, { recursive: true, force: true })
    }
  })

  // `wt list` reports such a worktree with `changes: null`; one of them must not fail the project.
  it("leaves out a worktree whose directory is gone, and lists the others", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "gtd-worktrunk-prunable-")))
    try {
      const main = join(root, "demo")
      execFileSync("git", ["init", "-q", "-b", "main", main], { env })
      git(main, "commit", "-q", "--allow-empty", "-m", "first")
      git(main, "worktree", "add", "-q", "-b", "gone", join(root, "demo.gone"))
      git(main, "worktree", "add", "-q", "-b", "kept", join(root, "demo.kept"))
      rmSync(join(root, "demo.gone"), { recursive: true, force: true })
      const listed = await worktrunk({ roots: [join(root, "*")] }).list("demo")
      expect(listed.map((w) => [w.branch, w.dirty])).toEqual([
        ["main", false],
        ["kept", false],
      ])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

// A project `demo` with one commit, and a fake `wt` on PATH; `$ROOT` in the script is its parent.
const withFakeWt = async (
  script: string,
  body: (main: string, adapter: ReturnType<typeof worktrunk>) => Promise<void>,
): Promise<void> => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "gtd-worktrunk-desc-")))
  const oldPath = process.env["PATH"]
  try {
    const bin = join(root, "bin")
    mkdirSync(bin)
    writeFileSync(join(bin, "wt"), script.replaceAll("$ROOT", root), {
      mode: 0o755,
    })
    const main = join(root, "demo")
    execFileSync("git", ["init", "-q", "-b", "main", main], { env })
    git(main, "commit", "-q", "--allow-empty", "-m", "first")
    process.env["PATH"] = `${bin}:${oldPath}`
    await body(main, worktrunk({ roots: [join(root, "*")] }))
  } finally {
    process.env["PATH"] = oldPath
    rmSync(root, { recursive: true, force: true })
  }
}

describe("worktrunk branch descriptions", () => {
  it("lists the description of a branch that has one, and none for one that has not", async () => {
    const list = JSON.stringify({
      schema: 2,
      items: [
        {
          branch: "main",
          head: { sha: "a" },
          worktree: { path: "$ROOT/demo", main: true },
        },
        {
          branch: "other",
          head: { sha: "b" },
          worktree: { path: "$ROOT/demo", main: false },
        },
      ],
    })
    await withFakeWt(`#!/bin/sh\necho '${list}'\n`, async (main, adapter) => {
      git(main, "config", "branch.main.description", "Fix login\nsecond")
      const listed = await adapter.list("demo")
      expect(listed[0]?.description).toBe("Fix login\nsecond")
      expect(listed[1]).not.toHaveProperty("description")
    })
  })

  it("sets the description before wt switch --create, and restores the old one when that fails", async () => {
    const script = `#!/bin/sh\ngit -C "$ROOT/demo" config --get branch.feat.description > "$ROOT/seen"\nexit 1\n`
    await withFakeWt(script, async (main, adapter) => {
      git(main, "config", "branch.feat.description", "Old")
      await expect(
        adapter.create!("demo", "feat", undefined, { description: "Add feat" }),
      ).rejects.toThrow()
      const root = join(main, "..")
      expect(readFileSync(join(root, "seen"), "utf8").trim()).toBe("Add feat")
      expect(git(main, "config", "--get", "branch.feat.description").trim()).toBe("Old")
    })
  })

  it("unsets the description when a failed create had none to restore", async () => {
    await withFakeWt(`#!/bin/sh\nexit 1\n`, async (main, adapter) => {
      await expect(
        adapter.create!("demo", "feat", undefined, { description: "Add feat" }),
      ).rejects.toThrow()
      expect(() => git(main, "config", "--get", "branch.feat.description")).toThrow()
    })
  })

  it("watch() hints after a branch description is edited", async () => {
    await withFakeWt(`#!/bin/sh\nexit 1\n`, async (main, adapter) => {
      const hints = adapter.watch!()[Symbol.asyncIterator]()
      try {
        const next = hints.next()
        git(main, "config", "branch.main.description", "Edited")
        let timer: ReturnType<typeof setTimeout> | undefined
        const late = new Promise<"late">(
          (resolve) => (timer = setTimeout(() => resolve("late"), 5_000)),
        )
        const result = await Promise.race([next, late]).finally(() => clearTimeout(timer))
        expect(result).toEqual({ done: false, value: { project: "demo" } })
      } finally {
        await hints.return?.()
      }
    })
  })

  it("switch writes the description only when the branch has none", async () => {
    const script = `#!/bin/sh\necho '{"path":"$ROOT/x"}'\n`
    await withFakeWt(script, async (main, adapter) => {
      await adapter.switch!("demo", "a", { description: "New" })
      expect(git(main, "config", "--get", "branch.a.description").trim()).toBe("New")
      git(main, "config", "branch.b.description", "Keep")
      await adapter.switch!("demo", "b", { description: "New" })
      expect(git(main, "config", "--get", "branch.b.description").trim()).toBe("Keep")
    })
  })
})

describe("worktrunk create base", () => {
  // Answers the default branch and creates the worktree with `git worktree add`.
  const fakeWt = `#!/bin/sh
case "$*" in
  *"default-branch get"*) echo main ;;
  *"switch --create"*)
    base=HEAD
    [ "$8" = "--base" ] && base="$9"
    git -C "$2" worktree add -q -b "$5" "$ROOT/wt-$5" "$base" >&2 || exit 1
    printf '{"path":"%s"}\n' "$ROOT/wt-$5" ;;
  *) exit 1 ;;
esac
`

  const withRepos = async (
    body: (
      repos: { main: string; origin: string; other: string },
      adapter: ReturnType<typeof worktrunk>,
    ) => Promise<void>,
  ): Promise<void> => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "gtd-worktrunk-base-")))
    const oldPath = process.env["PATH"]
    try {
      const bin = join(root, "bin")
      mkdirSync(bin)
      writeFileSync(join(bin, "wt"), fakeWt.replaceAll("$ROOT", root), {
        mode: 0o755,
      })
      const origin = join(root, "origin.git")
      const main = join(root, "projects", "demo")
      const other = join(root, "other")
      execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin], {
        env,
      })
      execFileSync("git", ["init", "-q", "-b", "main", main], { env })
      writeFileSync(join(main, "a.txt"), "a")
      git(main, "add", ".")
      git(main, "commit", "-q", "-m", "first")
      git(main, "remote", "add", "origin", origin)
      git(main, "push", "-q", "-u", "origin", "main")
      // Another clone moves origin's main ahead of the local main.
      execFileSync("git", ["clone", "-q", origin, other], { env })
      git(other, "commit", "-q", "--allow-empty", "-m", "ahead")
      git(other, "push", "-q", "origin", "main")
      process.env["PATH"] = `${bin}:${oldPath}`
      await body({ main, origin, other }, worktrunk({ roots: [join(root, "projects", "*")] }))
    } finally {
      process.env["PATH"] = oldPath
      rmSync(root, { recursive: true, force: true })
    }
  }

  it("starts a new branch from a fetched origin/<default> and leaves a dirty main checkout as it is", async () => {
    await withRepos(async ({ main, origin }, adapter) => {
      writeFileSync(join(main, "a.txt"), "staged")
      git(main, "add", "a.txt")
      writeFileSync(join(main, "a.txt"), "modified")
      writeFileSync(join(main, "untracked.txt"), "u")
      const before = {
        head: git(main, "rev-parse", "HEAD"),
        status: git(main, "status", "--porcelain"),
        staged: git(main, "diff", "--cached"),
        unstaged: git(main, "diff"),
      }
      const path = await adapter.create!("demo", "feat", undefined)
      expect(git(path, "rev-parse", "HEAD")).toBe(git(origin, "rev-parse", "main"))
      expect(git(path, "rev-parse", "HEAD")).not.toBe(before.head)
      expect({
        head: git(main, "rev-parse", "HEAD"),
        status: git(main, "status", "--porcelain"),
        staged: git(main, "diff", "--cached"),
        unstaged: git(main, "diff"),
      }).toEqual(before)
    })
  })

  it("starts a new branch at an explicit base", async () => {
    await withRepos(async ({ main }, adapter) => {
      git(main, "branch", "base")
      git(main, "commit", "-q", "--allow-empty", "-m", "past base")
      const path = await adapter.create!("demo", "feat", "base")
      expect(git(path, "rev-parse", "HEAD")).toBe(git(main, "rev-parse", "base"))
    })
  })

  it("fails the create when the fetch fails, and creates no branch", async () => {
    await withRepos(async ({ main }, adapter) => {
      git(main, "remote", "set-url", "origin", join(main, "missing.git"))
      await expect(adapter.create!("demo", "feat", undefined)).rejects.toThrow(
        "git fetch origin main failed",
      )
      expect(git(main, "branch", "--list", "feat")).toBe("")
    })
  })
})

describe("worktrunk foreground branch", () => {
  const listOn = async (
    branch: string,
    setup: (main: string) => void,
  ): Promise<Awaited<ReturnType<ReturnType<typeof worktrunk>["list"]>>[number]> => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "gtd-worktrunk-fg-")))
    const oldPath = process.env["PATH"]
    try {
      const bin = join(root, "bin")
      mkdirSync(bin)
      const list = JSON.stringify({
        schema: 2,
        items: [
          {
            branch,
            head: { sha: "a" },
            worktree: { path: `${root}/demo`, main: false },
          },
        ],
      })
      writeFileSync(join(bin, "wt"), `#!/bin/sh\necho '${list}'\n`, {
        mode: 0o755,
      })
      const main = join(root, "demo")
      execFileSync("git", ["init", "-q", "-b", "main", main], { env })
      git(main, "commit", "-q", "--allow-empty", "-m", "first")
      setup(main)
      process.env["PATH"] = `${bin}:${oldPath}`
      return (await worktrunk({ roots: [join(root, "*")] }).list("demo"))[0]!
    } finally {
      process.env["PATH"] = oldPath
      rmSync(root, { recursive: true, force: true })
    }
  }

  it("reports a worktree on gtd/<b> as it is: no foreground, none of <b>'s description", async () => {
    const w = await listOn("gtd/feat", (main) => {
      git(main, "branch", "feat")
      git(main, "branch", "gtd/feat")
      git(main, "config", "branch.feat.description", "Add feat")
    })
    expect(w.branch).toBe("gtd/feat")
    expect(w).not.toHaveProperty("foreground")
    expect(w).not.toHaveProperty("description")
  })
})

describe("worktrunk claims", () => {
  const withProject = async (
    body: (p: { adapter: ReturnType<typeof worktrunk>; main: string }) => Promise<void>,
  ): Promise<void> => {
    const workspace = realpathSync(mkdtempSync(join(tmpdir(), "gtd-worktrunk-")))
    try {
      const main = join(workspace, "demo")
      execFileSync("git", ["init", "-q", "-b", "main", main], { env })
      writeFileSync(join(main, "a.txt"), "a")
      git(main, "add", ".")
      git(main, "commit", "-q", "-m", "a")
      await body({
        adapter: worktrunk({ roots: [join(workspace, "*")] }),
        main,
      })
    } finally {
      rmSync(workspace, { recursive: true, force: true })
    }
  }
  const claimOf = async (
    adapter: ReturnType<typeof worktrunk>,
    branch: string,
  ): Promise<string | undefined> =>
    (await adapter.list("demo")).find((w) => w.branch === branch)?.claim

  it("writes a claim on a branch and reads it from the worktree", async () => {
    await withProject(async ({ adapter }) => {
      await adapter.create!("demo", "work")
      expect(await claimOf(adapter, "work")).toBeUndefined()
      await adapter.claim!("demo", "work", "github/pmelab/gtd#1")
      expect(await claimOf(adapter, "work")).toBe("github/pmelab/gtd#1")
      expect(await adapter.claims!("demo")).toEqual(["github/pmelab/gtd#1"])
    })
  }, 30_000)

  it("a branch kept without its worktree claims nothing", async () => {
    await withProject(async ({ adapter, main }) => {
      const path = await adapter.create!("demo", "work")
      await adapter.claim!("demo", "work", "github/pmelab/gtd#1")
      git(main, "worktree", "remove", path)
      expect(await adapter.claims!("demo")).toEqual([])
    })
  }, 30_000)

  it("a worktree made again on the branch has its claim back", async () => {
    await withProject(async ({ adapter, main }) => {
      const path = await adapter.create!("demo", "work")
      await adapter.claim!("demo", "work", "github/pmelab/gtd#1")
      git(main, "worktree", "remove", path)
      await adapter.switch!("demo", "work")
      expect(await claimOf(adapter, "work")).toBe("github/pmelab/gtd#1")
      expect(await adapter.claims!("demo")).toEqual(["github/pmelab/gtd#1"])
    })
  }, 30_000)
})

describe("worktrunk ownership and removal", () => {
  const withOwnFake = async (
    body: (p: {
      adapter: ReturnType<typeof worktrunk>
      main: string
      root: string
    }) => Promise<void>,
  ): Promise<void> => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "gtd-worktrunk-own-")))
    const oldPath = process.env["PATH"]
    try {
      const bin = join(root, "bin")
      mkdirSync(bin)
      const items = JSON.stringify({
        schema: 2,
        items: [
          { branch: "work", head: { sha: "a" }, worktree: { path: `${root}/w` } },
          { branch: "other", head: { sha: "b" }, worktree: { path: `${root}/o` } },
        ],
      })
      writeFileSync(
        join(bin, "wt"),
        `#!/bin/sh\necho "$@" >> "${root}/calls"\n[ "$3" = list ] && echo '${items}'\nexit 0\n`,
        { mode: 0o755 },
      )
      const main = join(root, "demo")
      execFileSync("git", ["init", "-q", "-b", "main", main], { env })
      git(main, "commit", "-q", "--allow-empty", "-m", "first")
      process.env["PATH"] = `${bin}:${oldPath}`
      await body({ adapter: worktrunk({ roots: [join(root, "*")] }), main, root })
    } finally {
      process.env["PATH"] = oldPath
      rmSync(root, { recursive: true, force: true })
    }
  }
  const ownedOn = async (adapter: ReturnType<typeof worktrunk>, branch: string) =>
    (await adapter.list("demo")).find((w) => w.branch === branch)?.owned

  it("marks a branch owned, removes with the branch kept, and disown drops the mark", async () => {
    await withOwnFake(async ({ adapter, root }) => {
      await adapter.own!("demo", "work")
      expect(await ownedOn(adapter, "work")).toBe(true)
      expect(await ownedOn(adapter, "other")).toBeUndefined()
      await adapter.remove!("demo", `${root}/w`, { force: false, keepBranch: true })
      expect(readFileSync(join(root, "calls"), "utf8")).toMatch(
        /remove --yes --foreground --no-delete-branch .*\/w/,
      )
      await adapter.disown!("demo", "work")
      expect(await ownedOn(adapter, "work")).toBeUndefined()
    })
  })

  it("moves an owned mark on gtd/<b> to <b> once", async () => {
    await withOwnFake(async ({ adapter, main }) => {
      git(main, "branch", "work")
      git(main, "branch", "gtd/work")
      git(main, "config", "branch.gtd/work.gtd-owned", "true")
      expect(await ownedOn(adapter, "work")).toBe(true)
      expect(await ownedOn(adapter, "work")).toBe(true)
      expect(git(main, "config", "--get-regexp", "gtd-owned$").trim()).toBe(
        "branch.work.gtd-owned true",
      )
      expect((await adapter.branches!("demo"))["work"]).toEqual({ owned: true })
    })
  })

  it("branches() reports each branch's description, claim and owned mark, with or without a worktree", async () => {
    await withOwnFake(async ({ adapter, main }) => {
      git(main, "branch", "work")
      git(main, "branch", "gtd/work")
      git(main, "config", "branch.work.description", "Add work")
      git(main, "config", "worktrunk.state.work.vars.gtd-item", "github/pmelab/gtd#1")
      await adapter.own!("demo", "work")
      expect(await adapter.branches!("demo")).toEqual({
        main: {},
        work: { description: "Add work", claim: "github/pmelab/gtd#1", owned: true },
        "gtd/work": {},
      })
    })
  })
})

describe("worktrunk failed create", () => {
  // Makes the worktree and branch, then fails as `wt` does.
  const failing = (branch: string): string =>
    `#!/bin/sh\ngit -C "$ROOT/demo" worktree add -q -b ${branch} "$ROOT/demo.${branch}" 2>/dev/null\n` +
    `echo "post-create hook failed" >&2\nexit 1\n`

  it("shows wt's stderr in the error, and removes the worktree and branch it made", async () => {
    await withFakeWt(failing("feat"), async (main, adapter) => {
      const error = await adapter.create!("demo", "feat", undefined).catch((e: Error) => e)
      expect((error as Error).message).toBe(
        "wt switch --create feat failed: post-create hook failed",
      )
      expect(git(main, "branch", "--list", "feat")).toBe("")
      expect(git(main, "worktree", "list", "--porcelain")).not.toContain("demo.feat")
      expect(existsSync(join(main, "..", "demo.feat"))).toBe(false)
    })
  })

  it("leaves a worktree and branch that existed before", async () => {
    const script = `#!/bin/sh\necho "already exists" >&2\nexit 1\n`
    await withFakeWt(script, async (main, adapter) => {
      const before = join(main, "..", "demo.feat")
      git(main, "worktree", "add", "-q", "-b", "feat", before)
      const error = await adapter.create!("demo", "feat", undefined).catch((e: Error) => e)
      expect((error as Error).message).toBe("wt switch --create feat failed: already exists")
      expect(git(main, "branch", "--list", "feat")).toContain("feat")
      expect(existsSync(before)).toBe(true)
    })
  })

  it("removes the worktree a failed switch made, and keeps the branch", async () => {
    const script =
      `#!/bin/sh\ngit -C "$ROOT/demo" worktree add -q "$ROOT/demo.feat" feat 2>/dev/null\n` +
      `echo "switch broke" >&2\nexit 1\n`
    await withFakeWt(script, async (main, adapter) => {
      git(main, "branch", "feat")
      const error = await adapter.switch!("demo", "feat").catch((e: Error) => e)
      expect((error as Error).message).toBe("wt switch feat failed: switch broke")
      expect(git(main, "branch", "--list", "feat")).toContain("feat")
      expect(existsSync(join(main, "..", "demo.feat"))).toBe(false)
    })
  })
})
