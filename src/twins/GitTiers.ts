import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  writeFileSync,
  existsSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
} from "node:fs"
import { join, dirname, basename, sep } from "node:path"
import { tmpdir } from "node:os"
import { execFileSync, execSync, spawnSync } from "node:child_process"
// Imported directly (not just from *.test.ts) — a leak of this module into
// the shipped CLI bundle would try to inline `vitest` and fail the build
// loudly (`deps.alwaysBundle` in `vite.config.ts`), a guard alongside the
// `TEST_DOUBLE_SENTINEL` check.
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { Cause, Effect, Exit, Option } from "effect"
import { Narrator, GitService, Host, type GitOperations, NodeServices } from "../platform/index.js"
import { recordExitScript, shellQuote } from "../emit/index.js"
import type { GitWrite } from "../step/index.js"
import { applyEmittedScript } from "./EmittedScriptRecognizer.js"
import { InMemRepo } from "./InMemRepo.js"
import { gitTestLayer, type ScriptedCommand } from "./Ports.js"

export interface GitTierCapabilities {
  /** Assert file BYTES on disk, not just index/HEAD state (`hardResetTo`) — only the Live tier has a real working-tree file to read back. */
  readonly onDiskContent: boolean
  /** `git worktree add` — sibling linked worktrees sharing one `.git`; the fake models a single worktree only. */
  readonly linkedWorktrees: boolean
  /** A cwd→home directory chain for config discovery — both tiers walk it through `RepoFiles`/`Host` now, so this is `true` for either. */
  readonly directoryChainConfig: boolean
  /** Fetch from another repository — only the Live tier has a remote to reach. */
  readonly remotes: boolean
}

// Quoted heredoc: `$`, `$(…)` and backticks in `output` reach stderr verbatim.
const writeRejectingHook = (hooksDir: string, output: string): void => {
  mkdirSync(hooksDir, { recursive: true })
  writeFileSync(
    join(hooksDir, "pre-commit"),
    `#!/bin/sh\ncat >&2 <<'GTD_HOOK_EOF'\n${output}\nGTD_HOOK_EOF\nexit 1\n`,
    { mode: 0o755 },
  )
}

// `printf '%s'` keeps `content` byte-exact.
const writeStagingHook = (hooksDir: string, path: string, content: string): void => {
  mkdirSync(hooksDir, { recursive: true })
  writeFileSync(
    join(hooksDir, "pre-commit"),
    `#!/bin/sh\nprintf '%s' ${shellQuote(content)} > ${shellQuote(path)} && git add ${shellQuote(path)}\nexit 0\n`,
    { mode: 0o755 },
  )
}

export interface GitTierSeed {
  readonly commit: (message: string, files?: Record<string, string>) => void
  readonly writeFile: (path: string, content: string) => void
  readonly deleteFile: (path: string) => void
  readonly commitDeletion: (path: string, message: string) => void
  readonly stageAll: () => void
  readonly updateRef: (ref: string, hash: string) => void
  readonly mixedReset: (ref: string) => void
  /** Every hooked commit fails printing `output`; `--no-verify` skips it. */
  readonly rejectingHook: (output: string) => void
  /** Every hooked commit first writes `content` to `path` and stages it; `--no-verify` and `commit-tree` skip it. */
  readonly stagingHook: (path: string, content: string) => void
  /** Every commit `git commit` signs, or `git commit-tree -S` writes, fails; plain `git commit-tree` is unaffected. */
  readonly failingSigner: () => void
  /** `commit.gpgSign=true` with a signer that succeeds; `git commit` and `commit-tree -S` both sign. */
  readonly workingSigner: () => void
}

export interface GitTierObserve {
  readonly resolveRef: (ref: string) => string
  readonly statusPorcelain: () => string
  readonly refExists: (ref: string) => boolean
  readonly readWorktreeFile: (path: string) => string
  readonly existsPath: (path: string) => boolean
  /** Everything git keeps on disk; equal snapshots mean nothing was written. Settles git's racy-index stat refresh first. */
  readonly snapshot: () => Promise<string>
  readonly headSubject: () => string
  /** Paths HEAD's own commit touched, against its parent — not the whole tree. */
  readonly headTouchedPaths: () => ReadonlyArray<string>
  /** True when HEAD's commit object carries a signature (`gpgsig` header). */
  readonly headSigned: () => boolean
}

export interface GitTier {
  readonly name: "Live" | "InMemory"
  readonly root: string
  readonly capabilities: GitTierCapabilities
  /** Provide `GitService` (retry-wrapped, exactly as production wires it) + a no-op `Narrator`. */
  readonly provide: <A>(eff: Effect.Effect<A, Error, GitService | Narrator>) => Promise<A>
  readonly provideExit: <A>(
    eff: Effect.Effect<A, Error, GitService | Narrator>,
  ) => Promise<Exit.Exit<A, Error>>
  /** A second, commit-less repo of the same tier — for the empty-repo edge cases (`commitHistory`, `hasCommits`). */
  readonly emptyRepo: () => GitTier
  readonly seed: GitTierSeed
  readonly observe: GitTierObserve
  /**
   * Runs a script gtd hands a driver: real `sh` on Live, the in-memory twin on
   * InMemory. `commands` declares what each program a check runs does — Live
   * runs the real thing, so a contract case passes only when the two agree.
   */
  readonly runScript: (
    script: string,
    commands?: ReadonlyMap<string, ScriptedCommand>,
  ) => { readonly ok: boolean; readonly status: number; readonly output: string }
  readonly dispose: () => void
}

/** No-op — these tests assert on git/config behavior, not narration. */
const noopNarratorLayer = Narrator.layer(() => {}, false)

const gitExecIn = (dir: string, ...args: string[]): string =>
  execSync(`git ${args.join(" ")}`, {
    cwd: dir,
    encoding: "utf8",
    stdio: "pipe",
    maxBuffer: 1 << 28,
  }).trim()

const makeLiveTier = (initialCommit = true): GitTier => {
  // realpath'd once here so `t.root` matches `git rev-parse --show-toplevel`'s
  // OWN symlink resolution byte-for-byte (macOS's tmpdir is under `/tmp`, a
  // symlink to `/private/tmp` — `git` reports the resolved path).
  const root = realpathSync(mkdtempSync(join(tmpdir(), "gtd-git-tier-")))
  const gitExec = (...args: string[]) => gitExecIn(root, ...args)
  // Distinct, increasing committer dates, so ref ordering by tip date is deterministic.
  let tick = 0
  const commitEnv = () => ({
    ...process.env,
    GIT_COMMITTER_DATE: new Date(Date.UTC(2024, 0, 1, 0, 0, ++tick)).toISOString(),
  })
  const gitCommit = (message: string, allowEmpty = false) =>
    execFileSync("git", ["commit", ...(allowEmpty ? ["--allow-empty"] : []), "-m", message], {
      cwd: root,
      env: commitEnv(),
      stdio: "pipe",
      maxBuffer: 1 << 28,
    })
  gitExec("init")
  gitExec(`config user.email "test@test.com"`)
  gitExec(`config user.name "Test"`)
  gitExec("config", "commit.gpgsign", "false")
  if (initialCommit) {
    writeFileSync(join(root, "readme.txt"), "hello")
    gitExec("add", "-A")
    gitCommit("init: first commit")
  }

  const provide = <A>(eff: Effect.Effect<A, Error, GitService | Narrator>): Promise<A> =>
    Effect.runPromise(
      eff.pipe(
        Effect.provide(GitService.Live),
        Effect.provide(Host.layer({ root, home: root, env: {} })),
        Effect.provide(NodeServices.layer),
        Effect.provide(noopNarratorLayer),
      ),
    )

  const provideExit = <A>(
    eff: Effect.Effect<A, Error, GitService | Narrator>,
  ): Promise<Exit.Exit<A, Error>> =>
    Effect.runPromiseExit(
      eff.pipe(
        Effect.provide(GitService.Live),
        Effect.provide(Host.layer({ root, home: root, env: {} })),
        Effect.provide(NodeServices.layer),
        Effect.provide(noopNarratorLayer),
      ),
    )

  return {
    name: "Live",
    root,
    capabilities: {
      onDiskContent: true,
      linkedWorktrees: true,
      directoryChainConfig: true,
      remotes: true,
    },
    provide,
    provideExit,
    emptyRepo: () => makeLiveTier(false),
    seed: {
      commit: (message, files = { "file.txt": message }) => {
        for (const [path, content] of Object.entries(files)) {
          mkdirSync(dirname(join(root, path)), { recursive: true })
          writeFileSync(join(root, path), content)
        }
        gitExec("add", "-A")
        // --allow-empty: a caller passing `files: {}` (no prior staged
        // change either) means a deliberate empty commit — the state-entry
        // shape many test seeders rely on.
        gitCommit(message, true)
      },
      writeFile: (path, content) => {
        mkdirSync(dirname(join(root, path)), { recursive: true })
        writeFileSync(join(root, path), content)
      },
      // A plain unlink, NOT `git rm` — the index is left exactly as it stood,
      // the only way to model a reviewer deleting an untracked file (`git rm`
      // refuses an untracked pathspec). Callers that want the deletion staged
      // say `stageAll()`.
      deleteFile: (path) => rmSync(join(root, path), { force: true }),
      commitDeletion: (path, message) => {
        gitExec("rm", path)
        gitExec(`commit -m "${message}"`)
      },
      stageAll: () => gitExec("add", "-A"),
      updateRef: (ref, hash) => gitExec("update-ref", ref, hash),
      mixedReset: (ref) => gitExec("reset", "--mixed", ref),
      rejectingHook: (output) => {
        const hooks = join(root, ".git/hooks")
        gitExec("config", "core.hooksPath", hooks)
        writeRejectingHook(hooks, output)
      },
      stagingHook: (path, content) => {
        const hooks = join(root, ".git/hooks")
        gitExec("config", "core.hooksPath", hooks)
        writeStagingHook(hooks, path, content)
      },
      failingSigner: () => {
        gitExec("config", "commit.gpgsign", "true")
        // A global `gpg.format ssh` would otherwise sign and the case pass vacuously.
        gitExec("config", "gpg.format", "openpgp")
        gitExec("config", "gpg.program", "false")
      },
      workingSigner: () => {
        const signer = join(root, ".git/gtd-test-signer.sh")
        // git checks `[GNUPG:] SIG_CREATED ` on stderr (--status-fd=2) and takes stdout as the signature.
        writeFileSync(
          signer,
          `#!/bin/sh\ncat >/dev/null\nprintf '%s\\n' '-----BEGIN PGP SIGNATURE-----' '' 'ZHVtbXk=' '-----END PGP SIGNATURE-----'\nprintf '\\n[GNUPG:] SIG_CREATED ' >&2\n`,
          { mode: 0o755 },
        )
        gitExec("config", "commit.gpgsign", "true")
        gitExec("config", "gpg.format", "openpgp")
        gitExec("config", "gpg.program", signer)
      },
    },
    observe: {
      resolveRef: (ref) => gitExec("rev-parse", ref),
      statusPorcelain: () => gitExec("status", "--porcelain", "-uall"),
      refExists: (ref) => {
        try {
          gitExec("rev-parse", "--verify", "--quiet", ref)
          return true
        } catch {
          return false
        }
      },
      readWorktreeFile: (path) => readFileSync(join(root, path), "utf8"),
      existsPath: (path) => existsSync(join(root, path)),
      snapshot: async () => {
        // A tracked file's mtime in the same second as the index makes the next
        // `git status` rewrite the index — git's own racy-git refresh, not a write
        // of ours. Let the clock pass it before taking the baseline.
        gitExec("status", "--porcelain")
        await new Promise((r) => setTimeout(r, 1100))
        gitExec("status", "--porcelain")
        const gitDir = join(root, ".git")
        const files = readdirSync(gitDir, { recursive: true, withFileTypes: true })
          .filter((entry) => entry.isFile())
          .map((entry) => join(entry.parentPath, entry.name))
          .filter((path) => !path.includes(`${sep}gtd-cache${sep}`))
          .sort()
          .map((path) => `${path}:${statSync(path).size}:${statSync(path).mtimeMs}`)
        return JSON.stringify({ files, status: gitExec("status", "--porcelain", "-uall") })
      },
      headSubject: () => gitExec("log", "-1", "--pretty=%s"),
      headTouchedPaths: () =>
        gitExec("show", "--name-only", "--pretty=format:", "HEAD")
          .split("\n")
          .filter((line) => line.length > 0),
      headSigned: () => gitExec("cat-file", "commit", "HEAD").includes("\ngpgsig "),
    },
    runScript: (script) => {
      // One stream, as a driver's terminal shows it.
      const result = spawnSync("sh", ["-c", `exec 2>&1\n${script}`], {
        cwd: root,
        encoding: "utf8",
        env: { ...process.env, PATH: `${gtdShimDir()}:${process.env["PATH"] ?? ""}` },
      })
      return { ok: result.status === 0, status: result.status ?? 1, output: result.stdout }
    },
    dispose: () => rmSync(root, { recursive: true, force: true }),
  }
}

/** A dir whose `gtd` runs this build's bundle, so a script's bare `gtd` is the code under test. */
let shimDir: string | undefined
const gtdShimDir = (): string => {
  if (shimDir !== undefined) return shimDir
  shimDir = mkdtempSync(join(tmpdir(), "gtd-tier-shim-"))
  const bundle = join(import.meta.dirname, "../../dist/gtd.bundle.mjs")
  writeFileSync(join(shimDir, "gtd"), `#!/bin/sh\nexec node "${bundle}" "$@"\n`, { mode: 0o755 })
  return shimDir
}

const IN_MEM_ROOT = "/repo"

const makeInMemTier = (initialCommit = true): GitTier => {
  const repo = new InMemRepo()
  if (initialCommit) {
    repo.writeFile("readme.txt", "hello")
    repo.seedCommit("init: first commit")
  }
  const gitLayer = gitTestLayer(repo, IN_MEM_ROOT)

  const provide = <A>(eff: Effect.Effect<A, Error, GitService | Narrator>): Promise<A> =>
    Effect.runPromise(eff.pipe(Effect.provide(gitLayer), Effect.provide(noopNarratorLayer)))

  const provideExit = <A>(
    eff: Effect.Effect<A, Error, GitService | Narrator>,
  ): Promise<Exit.Exit<A, Error>> =>
    Effect.runPromiseExit(eff.pipe(Effect.provide(gitLayer), Effect.provide(noopNarratorLayer)))

  return {
    name: "InMemory",
    root: IN_MEM_ROOT,
    capabilities: {
      onDiskContent: false,
      linkedWorktrees: false,
      directoryChainConfig: true,
      remotes: false,
    },
    provide,
    provideExit,
    emptyRepo: () => makeInMemTier(false),
    seed: {
      commit: (message, files = { "file.txt": message }) => {
        for (const [path, content] of Object.entries(files)) repo.writeFile(path, content)
        repo.seedCommit(message)
      },
      writeFile: (path, content) => repo.writeFile(path, content),
      deleteFile: (path) => repo.deleteFile(path),
      commitDeletion: (path, message) => {
        repo.deleteFile(path)
        repo.seedCommit(message)
      },
      stageAll: () => repo.stageAll(),
      updateRef: (ref, hash) => repo.updateRef(ref, hash),
      mixedReset: (ref) => repo.mixedResetTo(ref),
      rejectingHook: (output) => {
        repo.hookRejection = output
      },
      stagingHook: (path, content) => {
        repo.hookStages = { path, content }
      },
      failingSigner: () => {
        repo.signingFails = true
      },
      workingSigner: () => {
        repo.signingEnabled = true
      },
    },
    observe: {
      resolveRef: (ref) => {
        const hash = repo.resolveRef(ref)
        if (hash === null) throw new Error(`Cannot resolve ref: ${ref}`)
        return hash
      },
      statusPorcelain: () => repo.statusPorcelain(),
      refExists: (ref) => repo.resolveRef(ref) !== null,
      readWorktreeFile: (path) => {
        const content = repo.readFile(path)
        if (content === undefined)
          throw new Error(`ENOENT: no such file or directory, open '${path}'`)
        return content
      },
      existsPath: (path) => repo.hasPath(path),
      snapshot: async () => repo.snapshot(),
      headSubject: () => repo.lastCommitSubject() ?? "",
      headTouchedPaths: () => {
        const paths = new Set([...repo.pathsAtRef("HEAD~1"), ...repo.pathsAtRef("HEAD")])
        return [...paths]
          .filter((p) => repo.fileAtRef("HEAD~1", p) !== repo.fileAtRef("HEAD", p))
          .sort()
      },
      headSigned: () => repo.headSigned(),
    },
    runScript: (script, commands = new Map()) => {
      const { ok, status, output, error } = applyEmittedScript(repo, commands, script)
      if (error?.startsWith("unrecognized script block:") === true) throw new Error(error)
      return { ok, status, output }
    },
    dispose: () => {},
  }
}

/** Both tiers, freshly constructed per call — `beforeEach(() => { t = makeTier() })` in every consuming test file. */
export const gitTiers: ReadonlyArray<() => GitTier> = [makeLiveTier, makeInMemTier]

const runGit = <A>(t: GitTier, f: (g: GitOperations) => Effect.Effect<A, Error>): Promise<A> =>
  t.provide(Effect.flatMap(GitService, f))

const runGitExit = <A>(
  t: GitTier,
  f: (g: GitOperations) => Effect.Effect<A, Error>,
): Promise<Exit.Exit<A, Error>> => t.provideExit(Effect.flatMap(GitService, f))

/** Every `GitOperations` method the contract below exercises — asserted (in `GitTiers.test.ts`) to equal `fakeGitOperations`'s own key set, so a new port method reds until it is listed here. Listing it is not writing the contract case: this fires on a forgotten method, never on an unexercised one. */
export const CONTRACT_COVERED_OPERATIONS: ReadonlySet<keyof GitOperations> = new Set([
  "lastCommitSubject",
  "lastCommitMessage",
  "currentBranch",
  "listRefs",
  "hasCommits",
  "resolveRef",
  "readRefOption",
  "isAncestor",
  "mergeBase",
  "defaultBranch",
  "topLevel",
  "gitDir",
  "gitCommonDir",
  "commitHistory",
  "subjectHistory",
  "readFileAtRef",
  "changedPaths",
  "untrackedPaths",
  "stagedPaths",
  "diffPaths",
  "authorIdent",
  "commitAllWithPrefix",
  "softResetTo",
  "commitAsIs",
  "discardPending",
  "updateRef",
  "deleteRef",
  "mixedResetTo",
  "hardResetTo",
  "applyWrites",
])

/**
 * Filenames real `git diff --name-status` would mangle (or misparse) without
 * `-z`: an embedded newline splits a `\n`-joined parser into two bogus
 * entries, a double quote and non-ASCII byte trigger git's C-quoting of the
 * path. `InMemRepo` needs none of this — it returns paths verbatim as plain
 * JS strings — which is exactly why running these through both tiers is the
 * point: only the Live tier's parser can regress here.
 */
const PATHOLOGICAL_PATHS: ReadonlyArray<{ label: string; path: string }> = [
  { label: "an embedded newline", path: "weird\nname.txt" },
  { label: "a double quote", path: 'weird"name.txt' },
  { label: "a non-ASCII UTF-8 byte", path: "café.txt" },
]

/**
 * Exercise every `GitOperations` methods identically against `makeTier()` —
 * called once per tier by `src/platform/Git.test.ts`. A capability-gated group
 * (`t.capabilities.X`) is skipped, not faked, on a tier that can't support it.
 */
// fallow-ignore-next-line complexity
export const runGitServiceContract = (makeTier: () => GitTier): void => {
  // Capabilities are static per tier type — probed once so `it.skipIf(...)`
  // predicates below can read them at DESCRIBE time (`t` itself isn't
  // assigned until the first `beforeEach` runs, which is too late for a
  // skipIf predicate evaluated while the suite is still being built).
  const probe = makeTier()
  const capabilities = probe.capabilities
  probe.dispose()

  let t: GitTier

  beforeEach(() => {
    t = makeTier()
  })

  afterEach(() => {
    t.dispose()
  })

  it("no reader writes to the repository", async () => {
    t.seed.commit("feat: second", { "second.txt": "two" })
    t.seed.writeFile("dirty.txt", "dirty")
    const before = await t.observe.snapshot()
    await runGit(t, (g) =>
      Effect.all([
        g.lastCommitSubject(),
        g.lastCommitMessage(),
        g.hasCommits(),
        g.resolveRef("HEAD"),
        g.readRefOption("refs/gtd/none"),
        g.isAncestor("HEAD~1", "HEAD"),
        g.mergeBase("HEAD~1", "HEAD"),
        g.defaultBranch(),
        g.topLevel(),
        g.gitDir(),
        g.gitCommonDir(),
        g.commitHistory(),
        g.subjectHistory(10, 0),
        g.readFileAtRef("HEAD", "second.txt"),
        g.changedPaths(),
        g.changedPaths("HEAD~1"),
        g.stagedPaths(),
        g.diffPaths("HEAD~1", "HEAD"),
        g.authorIdent(),
      ]),
    )
    expect(await t.observe.snapshot()).toBe(before)
    // The negative control: a snapshot that saw nothing would pass the above vacuously.
    await runGit(t, (g) => g.updateRef("refs/gtd/marker", t.observe.resolveRef("HEAD")))
    expect(await t.observe.snapshot()).not.toBe(before)
  })

  describe("resolveRef", () => {
    it("resolves HEAD to a 40-char hash", async () => {
      const hash = await runGit(t, (g) => g.resolveRef("HEAD"))
      expect(hash).toMatch(/^[0-9a-f]{40}$/)
    })

    it("resolves HEAD~1 when two commits exist", async () => {
      t.seed.commit("feat: second commit", { "extra.txt": "extra" })
      const headHash = t.observe.resolveRef("HEAD~1")
      const resolved = await runGit(t, (g) => g.resolveRef("HEAD~1"))
      expect(resolved).toBe(headHash)
    })

    it("errors on invalid ref", async () => {
      const result = await runGitExit(t, (g) => g.resolveRef("totally-invalid-ref-xyz"))
      expect(Exit.isFailure(result)).toBe(true)
    })
  })

  describe("lastCommitSubject", () => {
    it("returns HEAD's subject with no ref argument", async () => {
      const subject = await runGit(t, (g) => g.lastCommitSubject())
      expect(subject).toBe("init: first commit")
    })

    it("returns the given ref's subject, not HEAD's", async () => {
      t.seed.commit("feat: second commit", { "extra.txt": "extra" })
      const subject = await runGit(t, (g) => g.lastCommitSubject("HEAD~1"))
      expect(subject).toBe("init: first commit")
    })
  })

  describe("lastCommitMessage", () => {
    it("returns the full commit message (subject + body) of HEAD", async () => {
      t.seed.commit("feat: add thing\n\nA body explaining why.")
      const message = await runGit(t, (g) => g.lastCommitMessage())
      expect(message).toBe("feat: add thing\n\nA body explaining why.")
    })

    it("returns just the subject when HEAD carries no body", async () => {
      t.seed.commit("feat: subject only")
      const message = await runGit(t, (g) => g.lastCommitMessage())
      expect(message).toBe("feat: subject only")
    })
  })

  describe("lastCommitMessage with a ref", () => {
    it("reads the given ref's full message, not HEAD's", async () => {
      t.seed.commit("feat: first\n\nGtd-Branch: one")
      t.seed.commit("feat: second", { "extra.txt": "extra" })
      const message = await runGit(t, (g) => g.lastCommitMessage("HEAD~1"))
      expect(message).toBe("feat: first\n\nGtd-Branch: one")
    })
  })

  describe("currentBranch", () => {
    it("is the checked-out branch's name", async () => {
      const branch = await runGit(t, (g) => g.currentBranch())
      expect(Option.isSome(branch)).toBe(true)
    })

    it.skipIf(!capabilities.onDiskContent)(
      "is none on a detached HEAD, never a failure",
      async () => {
        gitExecIn(t.root, "checkout", "--detach", "HEAD")
        const branch = await runGit(t, (g) => g.currentBranch())
        expect(Option.isNone(branch)).toBe(true)
      },
    )
  })

  describe("listRefs", () => {
    it("is [] when no ref lives under the prefix", async () => {
      const refs = await runGit(t, (g) => g.listRefs("refs/gtd/history/"))
      expect(refs).toEqual([])
    })

    it("lists {ref, hash, date} for refs under the prefix only, newest tip first", async () => {
      const first = t.observe.resolveRef("HEAD")
      t.seed.commit("feat: second", { "second.txt": "2" })
      const second = t.observe.resolveRef("HEAD")
      t.seed.updateRef("refs/gtd/history/old", first)
      t.seed.updateRef("refs/gtd/history/new", second)
      t.seed.updateRef("refs/gtd/other/elsewhere", second)
      const refs = await runGit(t, (g) => g.listRefs("refs/gtd/history/"))
      expect(refs.map((r) => [r.ref, r.hash])).toEqual([
        ["refs/gtd/history/new", second],
        ["refs/gtd/history/old", first],
      ])
      for (const r of refs) expect(r.date.length).toBeGreaterThan(0)
    })

    it("reports the date as ISO 8601 strict", async () => {
      t.seed.updateRef("refs/gtd/history/x", t.observe.resolveRef("HEAD"))
      const [entry] = await runGit(t, (g) => g.listRefs("refs/gtd/history/"))
      expect(entry?.date).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(Z|[+-]\d{2}:\d{2})$/)
    })
  })

  describe("history reachable only from a retained ref", () => {
    it("commitHistory and readFileAtRef read it after HEAD moved off those commits", async () => {
      t.seed.commit("feat: second", { "kept.txt": "kept" })
      const tip = t.observe.resolveRef("HEAD")
      t.seed.updateRef("refs/gtd/history/tip", tip)
      t.seed.mixedReset("HEAD~1")
      expect(t.observe.resolveRef("HEAD")).not.toBe(tip)
      const history = await runGit(t, (g) => g.commitHistory(undefined, "refs/gtd/history/tip"))
      expect(history.map((c) => c.message)).toEqual(["init: first commit", "feat: second"])
      const content = await runGit(t, (g) => g.readFileAtRef("refs/gtd/history/tip", "kept.txt"))
      expect(content).toBe("kept")
    })
  })

  describe("hasCommits", () => {
    it("returns false in an empty repo", async () => {
      const empty = t.emptyRepo()
      try {
        expect(await runGit(empty, (g) => g.hasCommits())).toBe(false)
      } finally {
        empty.dispose()
      }
    })

    it("returns true once a commit exists", async () => {
      expect(await runGit(t, (g) => g.hasCommits())).toBe(true)
    })
  })

  describe("commitHistory", () => {
    it("returns [] for an empty repo", async () => {
      const empty = t.emptyRepo()
      try {
        expect(await runGit(empty, (g) => g.commitHistory())).toEqual([])
      } finally {
        empty.dispose()
      }
    })

    it("returns all commits oldest to newest with their messages", async () => {
      t.seed.commit("feat: second", { "b.txt": "b" })
      t.seed.commit("feat: third", { "c.txt": "c" })
      const result = await runGit(t, (g) => g.commitHistory())
      expect(result.length).toBe(3)
      expect(result[0]?.message).toBe("init: first commit")
      expect(result[2]?.message).toBe("feat: third")
    })

    it("dates each commit with its ISO 8601 committer date", async () => {
      const [first] = await runGit(t, (g) => g.commitHistory())
      expect(first?.date).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(Z|[+-]\d{2}:\d{2})$/)
    })

    it("limits to base..HEAD range when base is provided", async () => {
      t.seed.commit("feat: second", { "b.txt": "b" })
      const base = t.observe.resolveRef("HEAD")
      t.seed.commit("feat: third", { "c.txt": "c" })
      const result = await runGit(t, (g) => g.commitHistory(base))
      expect(result.length).toBe(1)
      expect(result[0]?.message).toBe("feat: third")
    })

    it("resolves a `<head>~1` base — never just an already-resolved hash — to exactly the head commit", async () => {
      t.seed.commit("feat: second", { "b.txt": "b" })
      const head = t.observe.resolveRef("HEAD")
      const result = await runGit(t, (g) => g.commitHistory(`${head}~1`, head))
      expect(result.length).toBe(1)
      expect(result[0]?.message).toBe("feat: second")
    })

    it("reports the paths each commit's name-status diff touched, without extra subprocesses", async () => {
      t.seed.commit("feat: add two files", { "a.txt": "a", "b.txt": "b" })
      t.seed.commitDeletion("a.txt", "chore: remove a")
      const result = await runGit(t, (g) => g.commitHistory())
      const addTwo = result.find((c) => c.message === "feat: add two files")
      const removeA = result.find((c) => c.message === "chore: remove a")
      expect(addTwo?.touched).toEqual(expect.arrayContaining(["a.txt", "b.txt"]))
      expect(removeA?.touched).toEqual(["a.txt"])
    })

    it("reports touched: [] for an empty commit — Edge.ts's headTurn.empty depends on this", async () => {
      await runGit(t, (g) => g.commitAllWithPrefix("gtd(agent): working"))
      const result = await runGit(t, (g) => g.commitHistory())
      expect(result[result.length - 1]?.touched).toEqual([])
    })

    it("reads through an explicit head ref instead of literal HEAD when given one", async () => {
      t.seed.commit("feat: second", { "b.txt": "b" })
      const earlierHead = t.observe.resolveRef("HEAD")
      // Moves real HEAD forward — a `head` argument must stop the walk at
      // `earlierHead` instead, proving the read goes through the given ref
      // rather than the literal `HEAD` the git CLI would default to.
      t.seed.commit("feat: third", { "c.txt": "c" })
      const result = await runGit(t, (g) => g.commitHistory(undefined, earlierHead))
      expect(result.map((c) => c.message)).toEqual(["init: first commit", "feat: second"])
    })

    for (const { label, path } of PATHOLOGICAL_PATHS) {
      it(`reports a touched path containing ${label}, verbatim`, async () => {
        t.seed.commit("feat: add pathological file", { [path]: "content" })
        const result = await runGit(t, (g) => g.commitHistory())
        expect(result[result.length - 1]?.touched).toEqual([path])
      })
    }

    it("expands a rename into a deletion of the old path and an addition of the new one", async () => {
      t.seed.commit("chore: seed old", { "old.txt": "same content unique-marker\n" })
      t.seed.deleteFile("old.txt")
      t.seed.writeFile("new.txt", "same content unique-marker\n")
      t.seed.stageAll()
      t.seed.commit("feat: rename old to new", {})
      const result = await runGit(t, (g) => g.commitHistory())
      const renameCommit = result.find((c) => c.message === "feat: rename old to new")
      expect([...(renameCommit?.touched ?? [])].sort()).toEqual(["new.txt", "old.txt"])
    })
  })

  describe("subjectHistory", () => {
    it("returns [] for an empty repo", async () => {
      const empty = t.emptyRepo()
      try {
        expect(await runGit(empty, (g) => g.subjectHistory(32, 0))).toEqual([])
      } finally {
        empty.dispose()
      }
    })

    it("returns hash+subject pairs oldest to newest, no body", async () => {
      t.seed.commit("feat: second\n\nA body line.", { "b.txt": "b" })
      t.seed.commit("feat: third", { "c.txt": "c" })
      const result = await runGit(t, (g) => g.subjectHistory(32, 0))
      expect(result.map((c) => c.subject)).toEqual([
        "init: first commit",
        "feat: second",
        "feat: third",
      ])
      expect(result[2]?.hash).toBe(t.observe.resolveRef("HEAD"))
    })

    it("pages backward from head: skip drops the newest commits kept in an earlier page", async () => {
      t.seed.commit("feat: second", { "b.txt": "b" })
      t.seed.commit("feat: third", { "c.txt": "c" })
      const firstPage = await runGit(t, (g) => g.subjectHistory(1, 0))
      const secondPage = await runGit(t, (g) => g.subjectHistory(1, 1))
      expect(firstPage.map((c) => c.subject)).toEqual(["feat: third"])
      expect(secondPage.map((c) => c.subject)).toEqual(["feat: second"])
    })

    it("an unbounded page (non-finite pageSize) returns the whole history", async () => {
      t.seed.commit("feat: second", { "b.txt": "b" })
      t.seed.commit("feat: third", { "c.txt": "c" })
      const result = await runGit(t, (g) => g.subjectHistory(Infinity, 0))
      expect(result.map((c) => c.subject)).toEqual([
        "init: first commit",
        "feat: second",
        "feat: third",
      ])
    })

    it("reads through an explicit head ref instead of literal HEAD when given one", async () => {
      t.seed.commit("feat: second", { "b.txt": "b" })
      const earlierHead = t.observe.resolveRef("HEAD")
      t.seed.commit("feat: third", { "c.txt": "c" })
      const result = await runGit(t, (g) => g.subjectHistory(32, 0, earlierHead))
      expect(result.map((c) => c.subject)).toEqual(["init: first commit", "feat: second"])
    })

    it("is no worse handled than commitHistory for a subject containing the \\x02 delimiter", async () => {
      t.seed.commit("feat: has a \x02 byte in it", { "d.txt": "d" })
      const result = await runGit(t, (g) => g.subjectHistory(32, 0))
      expect(result[result.length - 1]?.hash).toBe(t.observe.resolveRef("HEAD"))
    })
  })

  describe("commitAllWithPrefix", () => {
    it("stages all pending changes and commits with the given prefix as the message", async () => {
      t.seed.writeFile("new.ts", "export const x = 1")
      t.seed.writeFile("TODO.md", "# Plan")
      const headBefore = t.observe.resolveRef("HEAD")
      await runGit(t, (g) => g.commitAllWithPrefix("gtd: building"))
      expect(t.observe.resolveRef("HEAD")).not.toBe(headBefore)
      const history = await runGit(t, (g) => g.commitHistory())
      expect(history[history.length - 1]?.message).toBe("gtd: building")
      expect(t.observe.statusPorcelain().trim()).toBe("")
    })

    it("commits even on a clean tree (--allow-empty) so a fixed-prefix commit never throws", async () => {
      const headBefore = t.observe.resolveRef("HEAD")
      await runGit(t, (g) => g.commitAllWithPrefix("gtd: grilled"))
      expect(t.observe.resolveRef("HEAD")).not.toBe(headBefore)
      const history = await runGit(t, (g) => g.commitHistory())
      expect(history[history.length - 1]?.message).toBe("gtd: grilled")
    })
  })

  describe("commitAsIs", () => {
    it("commits exactly what's staged, ignoring later worktree writes (the squash mechanic)", async () => {
      t.seed.writeFile("a.txt", "a")
      t.seed.stageAll()
      t.seed.writeFile("b.txt", "b")
      await runGit(t, (g) => g.commitAsIs("feat: squash"))
      const history = await runGit(t, (g) => g.commitHistory())
      expect(history[history.length - 1]?.message).toBe("feat: squash")
      // HEAD's tree has a.txt (staged before the commit)...
      expect(await runGit(t, (g) => g.readFileAtRef("HEAD", "a.txt"))).toContain("a")
      // ...and not b.txt (written to the worktree AFTER staging).
      const bAtHead = await runGitExit(t, (g) => g.readFileAtRef("HEAD", "b.txt"))
      expect(Exit.isFailure(bAtHead)).toBe(true)
    })

    it("commits even on a clean index (--allow-empty)", async () => {
      const headBefore = t.observe.resolveRef("HEAD")
      await runGit(t, (g) => g.commitAsIs("gtd: empty squash"))
      expect(t.observe.resolveRef("HEAD")).not.toBe(headBefore)
    })
  })

  describe.each([
    ["commitAllWithPrefix", (g: GitOperations) => g.commitAllWithPrefix("gtd: building")],
    ["commitAsIs", (g: GitOperations) => g.commitAsIs("gtd: building")],
  ] as const)("%s seeded commit failures", (_name, commit) => {
    it("retries with --no-verify when a hook blocks the empty commit", async () => {
      t.seed.rejectingHook("lint-staged prevented an empty git commit.")
      const headBefore = t.observe.resolveRef("HEAD")
      await runGit(t, commit)
      expect(t.observe.resolveRef("HEAD")).not.toBe(headBefore)
      const history = await runGit(t, (g) => g.commitHistory())
      expect(history[history.length - 1]?.message).toBe("gtd: building")
    })

    it("fails on a hook rejection that is not the empty-commit one, leaving HEAD unchanged", async () => {
      t.seed.rejectingHook("lint error")
      const headBefore = t.observe.resolveRef("HEAD")
      expect(Exit.isFailure(await runGitExit(t, commit))).toBe(true)
      expect(t.observe.resolveRef("HEAD")).toBe(headBefore)
    })

    it("fails both attempts when the signer cannot write, leaving HEAD unchanged", async () => {
      t.seed.rejectingHook("rejected: empty git commit")
      t.seed.failingSigner()
      const headBefore = t.observe.resolveRef("HEAD")
      expect(Exit.isFailure(await runGitExit(t, commit))).toBe(true)
      expect(t.observe.resolveRef("HEAD")).toBe(headBefore)
    })
  })

  describe("softResetTo", () => {
    it("moves HEAD back but keeps worktree changes from second commit", async () => {
      const firstHash = t.observe.resolveRef("HEAD")
      t.seed.commit("feat: second", { "second.txt": "second content" })
      await runGit(t, (g) => g.softResetTo(firstHash))
      expect(t.observe.resolveRef("HEAD")).toBe(firstHash)
      expect(t.observe.statusPorcelain()).toContain("second.txt")
    })
  })

  describe("hardResetTo", () => {
    it("moves HEAD, index, and working tree content back to the target ref", async () => {
      const firstHash = t.observe.resolveRef("HEAD")
      t.seed.commit("feat: second", { "readme.txt": "modified content" })
      await runGit(t, (g) => g.hardResetTo(firstHash))
      expect(t.observe.resolveRef("HEAD")).toBe(firstHash)
      expect(t.observe.statusPorcelain()).toBe("")
      if (t.capabilities.onDiskContent) {
        expect(t.observe.readWorktreeFile("readme.txt")).toBe("hello")
      }
    })
  })

  describe("mixedResetTo", () => {
    it("moves HEAD and index, leaving the working tree untouched — the reset commit's content re-surfaces as pending", async () => {
      const firstHash = t.observe.resolveRef("HEAD")
      t.seed.commit("feat: second", { "second.txt": "second content" })
      await runGit(t, (g) => g.mixedResetTo(firstHash))
      expect(t.observe.resolveRef("HEAD")).toBe(firstHash)
      expect(t.observe.statusPorcelain()).toContain("second.txt")
    })
  })

  describe("discardPending", () => {
    it("discards every pending change, tracked or untracked", async () => {
      t.seed.writeFile("readme.txt", "modified")
      t.seed.writeFile("untracked.txt", "new")
      await runGit(t, (g) => g.discardPending())
      expect(t.observe.statusPorcelain()).toBe("")
    })
  })

  describe("updateRef / deleteRef / readRefOption", () => {
    it("updateRef points a ref at a commit; readRefOption resolves it", async () => {
      const head = t.observe.resolveRef("HEAD")
      await runGit(t, (g) => g.updateRef("refs/gtd/marker", head))
      const resolved = await runGit(t, (g) => g.readRefOption("refs/gtd/marker"))
      expect(resolved._tag).toBe("Some")
      if (resolved._tag === "Some") expect(resolved.value).toBe(head)
    })

    it("readRefOption is None for a ref that doesn't exist — never a failure", async () => {
      const resolved = await runGit(t, (g) => g.readRefOption("refs/gtd/nonexistent"))
      expect(resolved._tag).toBe("None")
    })

    it("readRefOption of <hash>^{commit} is Some for an existing commit", async () => {
      const head = t.observe.resolveRef("HEAD")
      const resolved = await runGit(t, (g) => g.readRefOption(`${head}^{commit}`))
      expect(resolved._tag).toBe("Some")
      if (resolved._tag === "Some") expect(resolved.value).toBe(head)
    })

    it("readRefOption of <hash>^{commit} is None for a 40-hex hash with no object", async () => {
      const missing = "0123456789abcdef0123456789abcdef01234567"
      const resolved = await runGit(t, (g) => g.readRefOption(`${missing}^{commit}`))
      expect(resolved._tag).toBe("None")
    })

    it("readRefOption of a bare 40-hex hash with no object is Some", async () => {
      const missing = "0123456789abcdef0123456789abcdef01234567"
      const resolved = await runGit(t, (g) => g.readRefOption(missing))
      expect(resolved._tag).toBe("Some")
    })

    it("deleteRef removes a ref idempotently (deleting twice is a no-op)", async () => {
      const head = t.observe.resolveRef("HEAD")
      await runGit(t, (g) => g.updateRef("refs/gtd/marker", head))
      await runGit(t, (g) => g.deleteRef("refs/gtd/marker"))
      await runGit(t, (g) => g.deleteRef("refs/gtd/marker"))
      const resolved = await runGit(t, (g) => g.readRefOption("refs/gtd/marker"))
      expect(resolved._tag).toBe("None")
    })
  })

  describe("isAncestor", () => {
    it("is true for an ancestor commit", async () => {
      const base = t.observe.resolveRef("HEAD")
      t.seed.commit("feat: second", { "b.txt": "b" })
      const tip = t.observe.resolveRef("HEAD")
      expect(await runGit(t, (g) => g.isAncestor(base, tip))).toBe(true)
    })

    it("is false for a diverged tip (neither is the other's ancestor)", async () => {
      const base = t.observe.resolveRef("HEAD")
      t.seed.updateRef("refs/gtd/side", base)
      t.seed.commit("feat: main-branch-work", { "m.txt": "m" })
      const mainTip = t.observe.resolveRef("HEAD")
      await runGit(t, (g) => g.mixedResetTo(base))
      t.seed.writeFile("s.txt", "s")
      t.seed.stageAll()
      t.seed.commit("feat: side-branch-work", {})
      const sideTip = t.observe.resolveRef("HEAD")
      expect(await runGit(t, (g) => g.isAncestor(mainTip, sideTip))).toBe(false)
    })

    it("is false (never a failure) for a nonexistent ref", async () => {
      expect(await runGit(t, (g) => g.isAncestor("totally-invalid-ref", "HEAD"))).toBe(false)
    })
  })

  describe("mergeBase", () => {
    it("is the fork point of two diverged tips", async () => {
      const base = t.observe.resolveRef("HEAD")
      t.seed.updateRef("refs/gtd/side", base)
      t.seed.commit("feat: main-branch-work", { "m.txt": "m" })
      const mainTip = t.observe.resolveRef("HEAD")
      await runGit(t, (g) => g.mixedResetTo(base))
      t.seed.writeFile("s.txt", "s")
      t.seed.stageAll()
      t.seed.commit("feat: side-branch-work", {})
      const sideTip = t.observe.resolveRef("HEAD")
      const found = await runGit(t, (g) => g.mergeBase(mainTip, sideTip))
      expect(found).toEqual(Option.some(base))
    })

    it("is the ancestor itself when one tip is the other's ancestor", async () => {
      const base = t.observe.resolveRef("HEAD")
      t.seed.commit("feat: second", { "b.txt": "b" })
      const found = await runGit(t, (g) => g.mergeBase(base, "HEAD"))
      expect(found).toEqual(Option.some(base))
    })

    it("is none (never a failure) for a nonexistent ref", async () => {
      expect(await runGit(t, (g) => g.mergeBase("totally-invalid-ref", "HEAD"))).toEqual(
        Option.none(),
      )
    })
  })

  describe("defaultBranch", () => {
    it("falls back to main when no remote names a default", async () => {
      expect(await runGit(t, (g) => g.defaultBranch())).toBe("main")
    })
  })

  describe("readFileAtRef", () => {
    it("reads a file's content as it stood at a given ref", async () => {
      const base = t.observe.resolveRef("HEAD")
      t.seed.commit("feat: change readme", { "readme.txt": "changed" })
      const content = await runGit(t, (g) => g.readFileAtRef(base, "readme.txt"))
      expect(content.trim()).toBe("hello")
    })

    it("fails when the path does not exist at that ref", async () => {
      const result = await runGitExit(t, (g) => g.readFileAtRef("HEAD", "nonexistent.txt"))
      expect(Exit.isFailure(result)).toBe(true)
    })
  })

  describe("diffPaths", () => {
    const sorted = (paths: ReadonlyArray<string>) => [...paths].sort()

    it("reports added, modified and deleted paths between two commits", async () => {
      t.seed.commit("chore: seed", { "mod.txt": "one", "del.txt": "bye" })
      const base = t.observe.resolveRef("HEAD")
      t.seed.writeFile("mod.txt", "two")
      t.seed.stageAll()
      t.seed.commitDeletion("del.txt", "chore: delete")
      t.seed.commit("feat: add", { "add.txt": "new", "mod.txt": "two" })
      const tip = t.observe.resolveRef("HEAD")
      const paths = await runGit(t, (g) => g.diffPaths(base, tip))
      expect(sorted(paths)).toEqual(["add.txt", "del.txt", "mod.txt"])
    })

    it("reports both paths of a rename", async () => {
      t.seed.commit("chore: seed", { "old.txt": "same content unique-marker\n" })
      const base = t.observe.resolveRef("HEAD")
      t.seed.deleteFile("old.txt")
      t.seed.commit("refactor: rename", { "new.txt": "same content unique-marker\n" })
      const tip = t.observe.resolveRef("HEAD")
      expect(sorted(await runGit(t, (g) => g.diffPaths(base, tip)))).toEqual(["new.txt", "old.txt"])
    })

    it("omits a file changed then restored between the endpoints", async () => {
      t.seed.commit("chore: seed", { "flip.txt": "one" })
      const base = t.observe.resolveRef("HEAD")
      t.seed.commit("chore: change", { "flip.txt": "two" })
      t.seed.commit("chore: restore", { "flip.txt": "one" })
      const tip = t.observe.resolveRef("HEAD")
      expect(await runGit(t, (g) => g.diffPaths(base, tip))).toEqual([])
    })

    it("never reports staged, unstaged or untracked changes", async () => {
      t.seed.commit("chore: seed", { "a.txt": "a", "b.txt": "b" })
      const base = t.observe.resolveRef("HEAD")
      t.seed.writeFile("a.txt", "staged")
      t.seed.stageAll()
      t.seed.writeFile("b.txt", "unstaged")
      t.seed.writeFile("untracked.txt", "u")
      expect(await runGit(t, (g) => g.diffPaths(base, "HEAD"))).toEqual([])
    })

    it("is [] for diffPaths(x, x)", async () => {
      const head = t.observe.resolveRef("HEAD")
      expect(await runGit(t, (g) => g.diffPaths(head, head))).toEqual([])
    })

    for (const { label, path } of PATHOLOGICAL_PATHS) {
      it(`reports a path containing ${label}, verbatim`, async () => {
        const base = t.observe.resolveRef("HEAD")
        t.seed.commit("feat: pathological", { [path]: "content" })
        expect(await runGit(t, (g) => g.diffPaths(base, "HEAD"))).toEqual([path])
      })
    }

    it("fails when either side does not resolve", async () => {
      const bad = await runGitExit(t, (g) => g.diffPaths("totally-invalid-ref-xyz", "HEAD"))
      expect(Exit.isFailure(bad)).toBe(true)
      const badTip = await runGitExit(t, (g) => g.diffPaths("HEAD", "totally-invalid-ref-xyz"))
      expect(Exit.isFailure(badTip)).toBe(true)
    })
  })

  describe("changedPaths", () => {
    it("unions a tracked modification, a tracked deletion, and an untracked addition, deduplicated by path", async () => {
      t.seed.commit("chore: seed", { "modme.txt": "orig", "delme.txt": "bye" })
      t.seed.writeFile("modme.txt", "changed")
      t.seed.deleteFile("delme.txt")
      t.seed.writeFile("newfile.txt", "new")
      const changed = await runGit(t, (g) => g.changedPaths())
      const byPath = Object.fromEntries(changed.map((c) => [c.path, c.status]))
      expect(byPath["modme.txt"]).toBe("M")
      expect(byPath["delme.txt"]).toBe("D")
      expect(byPath["newfile.txt"]).toBe("A")
    })

    it("returns [] on a clean tree", async () => {
      expect(await runGit(t, (g) => g.changedPaths())).toEqual([])
    })

    it("classifies an untracked set far past the argument limit, against an older base", async () => {
      const long = "d".repeat(200)
      const paths = Array.from({ length: 4000 }, (_, i) => `${long}/${long}/${long}/f${i}.txt`)
      t.seed.commit("chore: seed", { "kept.txt": "seed" })
      const seed = t.observe.resolveRef("HEAD")
      t.seed.commit(
        "chore: files",
        Object.fromEntries(paths.map((p, i) => [p, i % 2 === 0 ? "same" : "old"])),
      )
      const head = t.observe.resolveRef("HEAD")
      t.seed.mixedReset(seed)
      paths.forEach((p, i) => t.seed.writeFile(p, i % 2 === 0 ? "same" : "new"))
      const changed = await runGit(t, (g) => g.changedPaths(head))
      expect(changed.length).toBe(2000)
      expect(changed.every((c) => c.status === "M")).toBe(true)
      expect((await runGit(t, (g) => g.untrackedPaths())).length).toBe(4000)
    })

    it("ignores an edit staged and then reverted in the worktree", async () => {
      t.seed.commit("chore: seed", { "a.txt": "1" })
      t.seed.writeFile("a.txt", "2")
      t.seed.stageAll()
      t.seed.writeFile("a.txt", "1")
      expect(await runGit(t, (g) => g.changedPaths())).toEqual([])
    })

    for (const { label, path } of PATHOLOGICAL_PATHS) {
      it(`reports an untracked path containing ${label}, verbatim`, async () => {
        t.seed.writeFile(path, "content")
        const changed = await runGit(t, (g) => g.changedPaths())
        expect(changed).toEqual([{ path, status: "A" }])
      })
    }

    it("expands a rename into a deletion of the old path and an addition of the new one", async () => {
      t.seed.commit("chore: seed old", { "old.txt": "same content unique-marker\n" })
      t.seed.deleteFile("old.txt")
      t.seed.writeFile("new.txt", "same content unique-marker\n")
      t.seed.stageAll()
      const changed = await runGit(t, (g) => g.changedPaths())
      expect([...changed].sort((a, b) => a.path.localeCompare(b.path))).toEqual([
        { path: "new.txt", status: "A" },
        { path: "old.txt", status: "D" },
      ])
    })

    // `git reset --mixed <base>` drops every path a commit added out of the
    // index, leaving it untracked but present on disk. An index-based answer
    // calls each of those a deletion (`git diff --name-status <base>` compares
    // base to the INDEX). The port answers by CONTENT instead — these four
    // cases are that contract.
    describe("with a base, over paths the index no longer carries", () => {
      /** Commit `REVIEW.md` on top of a seed commit, then mixed-reset the index back to that seed. Returns the head the caller measures against. */
      const commitThenRewindIndex = (content: string): string => {
        t.seed.commit("chore: seed", { "kept.txt": "seed" })
        const base = t.observe.resolveRef("HEAD")
        t.seed.commit("gtd(agent): reviewing", { "REVIEW.md": content })
        const head = t.observe.resolveRef("HEAD")
        t.seed.mixedReset(base)
        return head
      }

      it("omits an untracked path whose bytes match the base — present and unchanged is not a change", async () => {
        const head = commitThenRewindIndex("- [ ] one\n")
        expect(await runGit(t, (g) => g.changedPaths(head))).toEqual([])
      })

      it("reports an untracked path edited since the base as M, never D", async () => {
        const head = commitThenRewindIndex("- [ ] one\n")
        t.seed.writeFile("REVIEW.md", "- [x] one\n")
        expect(await runGit(t, (g) => g.changedPaths(head))).toEqual([
          { path: "REVIEW.md", status: "M" },
        ])
      })

      it("reports an untracked path REMOVED from disk as D — the deletion the require-revert guard must catch", async () => {
        const head = commitThenRewindIndex("- [ ] one\n")
        t.seed.deleteFile("REVIEW.md")
        expect(await runGit(t, (g) => g.changedPaths(head))).toEqual([
          { path: "REVIEW.md", status: "D" },
        ])
      })

      it("still reports a genuinely new untracked path as A", async () => {
        const head = commitThenRewindIndex("- [ ] one\n")
        t.seed.writeFile("NOTE.md", "a reviewer's note\n")
        expect(await runGit(t, (g) => g.changedPaths(head))).toEqual([
          { path: "NOTE.md", status: "A" },
        ])
      })

      // "Different bytes" has to mean what GIT means by it. Under
      // `text=auto` the committed blob is normalized to LF while the working
      // tree legitimately holds CRLF, so a RAW byte comparison calls an
      // untouched file modified — and a spurious `M` on the review doc is a
      // spurious "the human edited something real", which flips a clean
      // sign-off onto the feedback edge — a full re-plan nobody asked for. The fake has no filters at all, so it answers
      // "unchanged" by construction; this pins real git to the same answer.
      it("omits an untracked path that only differs by a clean filter's normalization", async () => {
        t.seed.writeFile(".gitattributes", "* text=auto\n")
        t.seed.commit("chore: normalize line endings", {})
        const base = t.observe.resolveRef("HEAD")
        // Committed through `git add`, so the blob is normalized to LF while
        // the file on disk keeps its CRLF bytes.
        t.seed.writeFile("REVIEW.md", "- [ ] one\r\n- [ ] two\r\n")
        t.seed.commit("gtd(agent): reviewing", {})
        const head = t.observe.resolveRef("HEAD")
        t.seed.mixedReset(base)
        expect(await runGit(t, (g) => g.changedPaths(head))).toEqual([])
      })

      it("still reports a real edit to such a path as M", async () => {
        t.seed.writeFile(".gitattributes", "* text=auto\n")
        t.seed.commit("chore: normalize line endings", {})
        const base = t.observe.resolveRef("HEAD")
        t.seed.writeFile("REVIEW.md", "- [ ] one\r\n- [ ] two\r\n")
        t.seed.commit("gtd(agent): reviewing", {})
        const head = t.observe.resolveRef("HEAD")
        t.seed.mixedReset(base)
        t.seed.writeFile("REVIEW.md", "- [x] one\r\n- [ ] two\r\n")
        expect(await runGit(t, (g) => g.changedPaths(head))).toEqual([
          { path: "REVIEW.md", status: "M" },
        ])
      })
    })
  })

  describe("stagedPaths", () => {
    it("returns [] when the index matches HEAD, whatever the worktree holds", async () => {
      t.seed.commit("chore: seed", { "a.txt": "1" })
      t.seed.writeFile("a.txt", "2")
      t.seed.writeFile("u.txt", "u")
      expect(await runGit(t, (g) => g.stagedPaths())).toEqual([])
    })

    it("reports an edit staged and then reverted in the worktree", async () => {
      t.seed.commit("chore: seed", { "a.txt": "1" })
      t.seed.writeFile("a.txt", "2")
      t.seed.stageAll()
      t.seed.writeFile("a.txt", "1")
      expect(await runGit(t, (g) => g.stagedPaths())).toEqual([{ path: "a.txt", status: "M" }])
    })

    it("reports staged additions and deletions", async () => {
      t.seed.commit("chore: seed", { "gone.txt": "g" })
      t.seed.deleteFile("gone.txt")
      t.seed.writeFile("new.txt", "n")
      t.seed.stageAll()
      const staged = await runGit(t, (g) => g.stagedPaths())
      expect([...staged].sort((a, b) => a.path.localeCompare(b.path))).toEqual([
        { path: "gone.txt", status: "D" },
        { path: "new.txt", status: "A" },
      ])
    })
  })

  describe("authorIdent", () => {
    it("is the configured name and email", async () => {
      expect(await runGit(t, (g) => g.authorIdent())).toEqual(
        Option.some({ name: "Test", email: "test@test.com" }),
      )
    })
  })

  describe("topLevel", () => {
    it("resolves to this tier's own root", async () => {
      expect(await runGit(t, (g) => g.topLevel())).toBe(t.root)
    })
  })

  describe("gitDir", () => {
    it("resolves to an absolute path ending in .git, for the main worktree", async () => {
      const dir = await runGit(t, (g) => g.gitDir())
      expect(dir).toBe(join(t.root, ".git"))
    })

    it.skipIf(!capabilities.linkedWorktrees)(
      "resolves to a linked worktree's own private .git/worktrees/<name> dir, not the main worktree's",
      async () => {
        const siblingDir = `${t.root}-gitdir-sibling`
        gitExecIn(t.root, "worktree", "add", "-q", "-b", "gitdir-sibling", siblingDir, "HEAD")
        try {
          const mainGitDir = await runGit(t, (g) => g.gitDir())
          const siblingGitDir = await Effect.runPromise(
            Effect.flatMap(GitService, (g) => g.gitDir()).pipe(
              Effect.provide(GitService.Live),
              Effect.provide(Host.layer({ root: siblingDir, home: siblingDir, env: {} })),
              Effect.provide(NodeServices.layer),
            ),
          )
          expect(siblingGitDir).not.toBe(mainGitDir)
          // git names a linked worktree's internal directory after the
          // worktree PATH's basename, not the `-b` branch name given below.
          expect(siblingGitDir).toBe(join(mainGitDir, "worktrees", basename(siblingDir)))
        } finally {
          rmSync(siblingDir, { recursive: true, force: true })
        }
      },
    )
  })

  describe("gitCommonDir", () => {
    it("resolves to the same absolute path as gitDir, for the main worktree", async () => {
      const [common, dir] = await runGit(t, (g) => Effect.all([g.gitCommonDir(), g.gitDir()]))
      expect(common).toBe(dir)
    })

    it.skipIf(!capabilities.linkedWorktrees)(
      "resolves to the SAME shared directory from a linked worktree, unlike gitDir",
      async () => {
        const siblingDir = `${t.root}-commondir-sibling`
        gitExecIn(t.root, "worktree", "add", "-q", "-b", "commondir-sibling", siblingDir, "HEAD")
        try {
          const mainCommonDir = await runGit(t, (g) => g.gitCommonDir())
          const siblingCommonDir = await Effect.runPromise(
            Effect.flatMap(GitService, (g) => g.gitCommonDir()).pipe(
              Effect.provide(GitService.Live),
              Effect.provide(Host.layer({ root: siblingDir, home: siblingDir, env: {} })),
              Effect.provide(NodeServices.layer),
            ),
          )
          const siblingGitDir = await Effect.runPromise(
            Effect.flatMap(GitService, (g) => g.gitDir()).pipe(
              Effect.provide(GitService.Live),
              Effect.provide(Host.layer({ root: siblingDir, home: siblingDir, env: {} })),
              Effect.provide(NodeServices.layer),
            ),
          )
          expect(siblingCommonDir).toBe(mainCommonDir)
          expect(siblingCommonDir).not.toBe(siblingGitDir)
        } finally {
          rmSync(siblingDir, { recursive: true, force: true })
        }
      },
    )
  })
}

const applyExit = (t: GitTier, writes: ReadonlyArray<GitWrite>) =>
  t.provideExit(Effect.flatMap(GitService, (g) => g.applyWrites(writes)))

/** Applies `writes` on `t`'s tier; what gtd reported, or a throw naming the tier. */
const apply = async (t: GitTier, ...writes: GitWrite[]): Promise<string> => {
  const exit = await applyExit(t, writes)
  if (Exit.isFailure(exit)) {
    throw new Error(`writes failed on ${t.name}: ${String(Cause.squash(exit.cause))}`)
  }
  return exit.value
}

/** The failure's message — what gtd prints — or a throw when the writes succeeded. */
const refusal = async (t: GitTier, ...writes: GitWrite[]): Promise<string> => {
  const exit = await applyExit(t, writes)
  if (Exit.isSuccess(exit)) throw new Error(`writes succeeded on ${t.name}`)
  const error = Cause.squash(exit.cause)
  return error instanceof Error ? error.message : String(error)
}

const branchOf = async (t: GitTier): Promise<string> =>
  Option.getOrThrow(await runGit(t, (g) => g.currentBranch()))

const commitAll = (message: string, extra: { readonly noHooks?: true } = {}): GitWrite => ({
  kind: "commitAll",
  message,
  ...extra,
})
const commitClean: GitWrite = { kind: "commitClean", message: "gtd(human): gate → again" }

/** `GitService.applyWrites`: the same `GitWrite` values against both tiers, with the same postconditions. */
export const runGitWritesContract = (makeTier: () => GitTier): void => {
  let t: GitTier

  beforeEach(() => {
    t = makeTier()
  })

  afterEach(() => {
    t.dispose()
  })

  describe("commitAll", () => {
    it("stages (git add -A) before committing — a new untracked file lands in the commit", async () => {
      t.seed.writeFile("new.ts", "export const x = 1")
      const headBefore = t.observe.resolveRef("HEAD")
      await apply(t, commitAll("gtd: building"))
      expect(t.observe.resolveRef("HEAD")).not.toBe(headBefore)
      expect(t.observe.headSubject()).toBe("gtd: building")
      expect(t.observe.headTouchedPaths()).toEqual(["new.ts"])
      expect(t.observe.statusPorcelain().trim()).toBe("")
    })

    it("commits even on a clean tree (--allow-empty), never 'nothing to commit'", async () => {
      const headBefore = t.observe.resolveRef("HEAD")
      await apply(t, commitAll("gtd: grilled"))
      expect(t.observe.resolveRef("HEAD")).not.toBe(headBefore)
      expect(t.observe.headSubject()).toBe("gtd: grilled")
    })

    it("a rejecting hook fails it with the hook's output, HEAD unchanged", async () => {
      t.seed.rejectingHook("lint failed")
      const headBefore = t.observe.resolveRef("HEAD")
      expect(await refusal(t, commitAll("gtd(agent): work"))).toContain("lint failed")
      expect(t.observe.resolveRef("HEAD")).toBe(headBefore)
    })

    it("a hook rejecting only the empty commit is skipped on a retry", async () => {
      t.seed.rejectingHook("empty git commit")
      await apply(t, commitAll("gtd(agent): nothing"))
      expect(t.observe.headSubject()).toBe("gtd(agent): nothing")
    })

    it("noHooks lands while a rejecting hook is installed", async () => {
      t.seed.rejectingHook("lint failed")
      t.seed.writeFile("work.txt", "work")
      await apply(t, commitAll("gtd(agent): work", { noHooks: true }))
      expect(t.observe.headSubject()).toBe("gtd(agent): work")
    })

    it("a working signer signs it", async () => {
      t.seed.workingSigner()
      await apply(t, commitAll("gtd(agent): signed"))
      expect(t.observe.headSigned()).toBe(true)
    })

    it("a run body's exit status lands as Gtd-Exit, then is gone", async () => {
      const trailers = async () =>
        (await runGit(t, (g) => g.lastCommitMessage()))
          .split("\n")
          .filter((l) => l.startsWith("Gtd-Exit"))
      const exit3 = new Map([["exit 3", { kind: "exit", status: 3, output: "" } as const]])
      expect(t.runScript(recordExitScript("exit 3", ".gtd/run/step#1.log"), exit3).ok).toBe(false)
      t.seed.writeFile("a.txt", "a\n")
      await apply(t, { kind: "commitAll", message: "gtd(check): a → b", exit: true })
      expect(await trailers()).toEqual(["Gtd-Exit: 3"])
      t.seed.writeFile("b.txt", "b\n")
      await apply(t, { kind: "commitAll", message: "gtd(check): b → c", exit: true })
      expect(await trailers()).toEqual([])
    })

    it("a staging hook's edit lands in the commit", async () => {
      t.seed.stagingHook("readme.txt", "hooked")
      t.seed.writeFile("a.txt", "a\n")
      await apply(t, commitAll("gtd(agent): building"))
      expect(t.observe.headTouchedPaths().toSorted()).toEqual(["a.txt", "readme.txt"])
      expect(t.observe.readWorktreeFile("readme.txt")).toBe("hooked")
    })

    it("hook output with shell metacharacters is reported verbatim", async () => {
      const output = "bad $HOME $(echo x) `id`"
      t.seed.rejectingHook(output)
      t.seed.writeFile("a.txt", "a\n")
      expect(await refusal(t, commitAll("gtd(agent): building"))).toContain(output)
    })

    it("fails, HEAD unchanged, when the commit cannot be written even without hooks", async () => {
      const head = t.observe.resolveRef("HEAD")
      t.seed.rejectingHook("rejected: empty git commit")
      t.seed.failingSigner()
      t.seed.writeFile("a.txt", "a\n")
      expect(await refusal(t, commitAll("gtd(agent): building"))).toContain("failed to sign")
      expect(t.observe.resolveRef("HEAD")).toBe(head)
    })

    it("fails, HEAD unchanged, when only the signer fails", async () => {
      const head = t.observe.resolveRef("HEAD")
      t.seed.failingSigner()
      t.seed.writeFile("a.txt", "a\n")
      expect(await refusal(t, commitAll("gtd(agent): building"))).toContain("failed to sign")
      expect(t.observe.resolveRef("HEAD")).toBe(head)
    })
  })

  describe("commitPath", () => {
    it("commits the one path; every other pending change stays pending", async () => {
      t.seed.writeFile(".gtd/process.gtdpin", "pin")
      t.seed.writeFile("other.ts", "export const y = 1")
      await apply(t, {
        kind: "commitPath",
        path: ".gtd/process.gtdpin",
        message: "gtd(check): pin → building",
      })
      expect(t.observe.headSubject()).toBe("gtd(check): pin → building")
      expect(t.observe.headTouchedPaths()).toEqual([".gtd/process.gtdpin"])
      expect(t.observe.statusPorcelain()).toContain("other.ts")
      expect(t.observe.statusPorcelain()).not.toContain("process.gtdpin")
    })

    it("commits the path's deletion", async () => {
      t.seed.commit("feat: pinned", { ".gtd/process.gtdpin": "pin" })
      t.seed.deleteFile(".gtd/process.gtdpin")
      await apply(t, {
        kind: "commitPath",
        path: ".gtd/process.gtdpin",
        message: "gtd(check): unpin → idle",
      })
      expect(t.observe.headTouchedPaths()).toEqual([".gtd/process.gtdpin"])
      expect(t.observe.existsPath(".gtd/process.gtdpin")).toBe(false)
      expect(t.observe.statusPorcelain().trim()).toBe("")
    })
  })

  describe("commitClean", () => {
    it("on a clean tree commits an empty commit with the message", async () => {
      const headBefore = t.observe.resolveRef("HEAD")
      await apply(t, commitClean)
      expect(t.observe.resolveRef("HEAD")).not.toBe(headBefore)
      expect(t.observe.headSubject()).toBe("gtd(human): gate → again")
      expect(t.observe.headTouchedPaths()).toEqual([])
    })

    // Stryker disable all: test code; no test can kill a mutant in it
    it("writes and commits its files, leaving the tree clean", async () => {
      t.seed.commit("feat: doc", { ".gtd/DOC.md": "long line\n" })
      await apply(t, {
        ...commitClean,
        files: [{ path: ".gtd/DOC.md", content: "long\nline\n" }],
      })
      expect(t.observe.headTouchedPaths()).toEqual([".gtd/DOC.md"])
      expect(await runGit(t, (g) => g.readFileAtRef("HEAD", ".gtd/DOC.md"))).toBe("long\nline\n")
      expect(t.observe.statusPorcelain().trim()).toBe("")
    })
    // Stryker restore all

    it("a staging hook never runs: nothing touched, nothing staged, file absent", async () => {
      const headBefore = t.observe.resolveRef("HEAD")
      t.seed.stagingHook("hooked.txt", "hooked")
      await apply(t, commitClean)
      expect(t.observe.headTouchedPaths()).toEqual([])
      expect(t.observe.resolveRef("HEAD^")).toBe(headBefore)
      expect(t.observe.statusPorcelain().trim()).toBe("")
      expect(t.observe.existsPath("hooked.txt")).toBe(false)
    })

    it("a rejecting hook is never consulted", async () => {
      t.seed.rejectingHook("rejected")
      await apply(t, commitClean)
      expect(t.observe.headSubject()).toBe("gtd(human): gate → again")
    })

    it("a working signer signs the approval", async () => {
      t.seed.workingSigner()
      await apply(t, commitClean)
      expect(t.observe.headSigned()).toBe(true)
    })

    it("no signing config: the approval does not try to sign", async () => {
      await apply(t, commitClean)
      expect(t.observe.headSigned()).toBe(false)
    })

    it("a failing signer fails the approval: HEAD and status unchanged", async () => {
      t.seed.failingSigner()
      const headBefore = t.observe.resolveRef("HEAD")
      expect(await refusal(t, commitClean)).toContain("failed to sign")
      expect(t.observe.resolveRef("HEAD")).toBe(headBefore)
      expect(t.observe.statusPorcelain().trim()).toBe("")
    })

    const refused = (name: string, dirty: () => void, pending: string): void => {
      it(`${name}: fails, HEAD unchanged, edit still pending`, async () => {
        dirty()
        const headBefore = t.observe.resolveRef("HEAD")
        expect(await refusal(t, commitClean)).toContain("changed since `gtd land`")
        expect(t.observe.resolveRef("HEAD")).toBe(headBefore)
        expect(t.observe.statusPorcelain()).toContain(pending)
      })
    }
    refused(
      "a modified tracked file",
      () => {
        t.seed.commit("feat: base", { "a.txt": "1" })
        t.seed.writeFile("a.txt", "2")
      },
      "a.txt",
    )
    refused(
      "a staged change",
      () => {
        t.seed.writeFile("s.txt", "s")
        t.seed.stageAll()
      },
      "s.txt",
    )
    refused("an untracked file", () => t.seed.writeFile("u.txt", "u"), "u.txt")
    refused(
      "an edit staged then reverted in the worktree",
      () => {
        t.seed.commit("feat: base", { "a.txt": "1" })
        t.seed.writeFile("a.txt", "2")
        t.seed.stageAll()
        t.seed.writeFile("a.txt", "1")
      },
      "a.txt",
    )
  })

  describe("ship", () => {
    const HISTORY = "refs/gtd/history/0123456789012345678901234567890123456789"
    const ship = (branch: string, parent: string, shipMessage: string): GitWrite => ({
      kind: "ship",
      branch,
      parent,
      shipMessage,
      historyRef: HISTORY,
      message: "gtd(check): shipping → after\n\nGtd-Format: 6",
    })
    const git = <A>(f: (g: GitOperations) => Effect.Effect<A, Error>) => runGit(t, f)

    it("squashes the staged tree minus .gtd/ onto the branch, then lands merging it", async () => {
      const user = await branchOf(t)
      const parent = t.observe.resolveRef("HEAD")
      await apply(t, { kind: "switchBranch", branch: `gtd/${user}` })
      t.seed.commit("chore: process", { "p.txt": "p\n" })
      const before = t.observe.resolveRef("HEAD")
      t.seed.writeFile("a.txt", "shipped\n")
      t.seed.writeFile(".gtd/notes.md", "kept back\n")
      await apply(t, ship(user, parent, "feat: it's shipped"))
      const shipped = t.observe.resolveRef(user)
      expect(shipped).not.toBe(parent)
      expect(t.observe.resolveRef(`${shipped}~1`)).toBe(parent)
      expect(await git((g) => g.readFileAtRef(shipped, "a.txt"))).toBe("shipped\n")
      expect(await git((g) => g.diffPaths(parent, shipped))).toEqual(["a.txt", "p.txt"])
      expect((await git((g) => g.lastCommitMessage(shipped))).trim()).toBe("feat: it's shipped")
      expect(await git((g) => g.readRefOption("HEAD^2"))).toEqual(Option.some(shipped))
      expect(t.observe.resolveRef("HEAD~1")).toBe(before)
      expect(await git((g) => g.lastCommitMessage("HEAD"))).toContain("Gtd-Exit: 0")
      expect(t.observe.statusPorcelain()).toBe("")
    })

    it("commitHistory reports the landing's second parent, and none for an ordinary commit", async () => {
      const user = await branchOf(t)
      const parent = t.observe.resolveRef("HEAD")
      await apply(t, { kind: "switchBranch", branch: `gtd/${user}` })
      t.seed.commit("chore: process", { "p.txt": "p\n" })
      t.seed.writeFile("a.txt", "shipped\n")
      await apply(t, ship(user, parent, "feat: it's shipped"))
      const history = await git((g) => g.commitHistory(parent))
      expect(history.map((c) => c.mergeParent)).toEqual([undefined, t.observe.resolveRef(user)])
    })

    it("keeps the .gtd/ files the branch tracks as it has them", async () => {
      const user = await branchOf(t)
      t.seed.commit("chore: track", { ".gtd/keep.md": "tracked\n" })
      const parent = t.observe.resolveRef("HEAD")
      await apply(t, { kind: "switchBranch", branch: `gtd/${user}` })
      t.seed.writeFile("a.txt", "shipped\n")
      t.seed.writeFile(".gtd/keep.md", "process\n")
      await apply(t, ship(user, parent, "feat: x"))
      const shipped = t.observe.resolveRef(user)
      expect(await git((g) => g.readFileAtRef(shipped, ".gtd/keep.md"))).toBe("tracked\n")
      expect(await git((g) => g.diffPaths(parent, shipped))).toEqual(["a.txt"])
    })

    it("fails before landing when the branch moved since the decision", async () => {
      const head = t.observe.resolveRef("HEAD")
      await apply(
        t,
        { kind: "switchBranch", branch: "gtd/x" },
        { kind: "switchBranch", branch: "x" },
      )
      t.seed.commit("feat: moved", { "b.txt": "b\n" })
      await apply(t, { kind: "switchTo", branch: "gtd/x" })
      t.seed.writeFile("a.txt", "a\n")
      await refusal(t, ship("x", head, "feat: x"))
      expect(t.observe.resolveRef("HEAD")).toBe(head)
    })
  })

  describe("mixedReset / hardReset / discardPending", () => {
    it("hardReset moves HEAD, index, and working tree content back to the target ref", async () => {
      const firstHash = t.observe.resolveRef("HEAD")
      t.seed.commit("feat: second", { "readme.txt": "modified content" })
      await apply(t, { kind: "hardReset", ref: firstHash })
      expect(t.observe.resolveRef("HEAD")).toBe(firstHash)
      expect(t.observe.statusPorcelain()).toBe("")
      expect(t.observe.readWorktreeFile("readme.txt")).toBe("hello")
    })

    it("mixedReset moves HEAD and index, leaving the working tree untouched", async () => {
      const firstHash = t.observe.resolveRef("HEAD")
      t.seed.commit("feat: second", { "second.txt": "second content" })
      await apply(t, { kind: "mixedReset", ref: firstHash })
      expect(t.observe.resolveRef("HEAD")).toBe(firstHash)
      expect(t.observe.statusPorcelain()).toContain("second.txt")
    })

    it("discardPending drops both tracked modifications and untracked files", async () => {
      t.seed.writeFile("readme.txt", "modified")
      t.seed.writeFile("untracked.txt", "new")
      await apply(t, { kind: "discardPending" })
      expect(t.observe.statusPorcelain()).toBe("")
    })
  })

  describe("updateRef / deleteRef", () => {
    it("updateRef points a ref at a commit", async () => {
      const head = t.observe.resolveRef("HEAD")
      await apply(t, { kind: "updateRef", ref: "refs/gtd/marker", target: head })
      expect(t.observe.resolveRef("refs/gtd/marker")).toBe(head)
    })

    it("updateRef with HEAD points the ref at the commit just made", async () => {
      await apply(t, commitAll("feat: just made"), {
        kind: "updateRef",
        ref: "refs/gtd/history/x",
        target: "HEAD",
      })
      expect(t.observe.resolveRef("refs/gtd/history/x")).toBe(t.observe.resolveRef("HEAD"))
    })

    it("deleteRef removes an existing ref, and tolerates deleting it again or one never made", async () => {
      const head = t.observe.resolveRef("HEAD")
      await apply(
        t,
        { kind: "updateRef", ref: "refs/gtd/marker", target: head },
        { kind: "deleteRef", ref: "refs/gtd/marker" },
        { kind: "deleteRef", ref: "refs/gtd/marker" },
        { kind: "deleteRef", ref: "refs/gtd/never-created" },
      )
      expect(t.observe.refExists("refs/gtd/marker")).toBe(false)
    })
  })

  describe("branches", () => {
    const sw = (branch: string, start?: string): GitWrite => ({
      kind: "switchBranch",
      branch,
      ...(start === undefined ? {} : { start }),
    })
    const read = (path: string) =>
      t.observe.existsPath(path) ? t.observe.readWorktreeFile(path) : undefined

    it("switchBranch creates the branch at HEAD and moves onto it", async () => {
      const head = t.observe.resolveRef("HEAD")
      await apply(t, sw("gtd/x"))
      expect(await branchOf(t)).toBe("gtd/x")
      expect(t.observe.resolveRef("gtd/x")).toBe(head)
      t.seed.writeFile("a.txt", "a\n")
      await apply(t, commitAll("gtd(agent): building"))
      expect(t.observe.resolveRef("gtd/x")).toBe(t.observe.resolveRef("HEAD"))
      expect(t.observe.resolveRef("gtd/x")).not.toBe(head)
    })

    it("switchBranch from a start resets the branch there", async () => {
      const first = t.observe.resolveRef("HEAD")
      t.seed.commit("feat: second")
      await apply(t, sw("gtd/x", first))
      expect(t.observe.resolveRef("HEAD")).toBe(first)
      expect(await branchOf(t)).toBe("gtd/x")
    })

    it("switchTo moves onto an existing branch and fails for a missing one", async () => {
      await apply(t, sw("gtd/x"))
      await refusal(t, { kind: "switchTo", branch: "nope" })
      await apply(t, sw("gtd/y"), { kind: "switchTo", branch: "gtd/x" })
      expect(await branchOf(t)).toBe("gtd/x")
    })

    it("switchBack carries a change to a path both branches agree on", async () => {
      await apply(t, sw("gtd/x"))
      t.seed.commit("feat: on gtd/x", { "b.txt": "b\n" })
      await apply(t, sw("x", "HEAD~1"), { kind: "switchTo", branch: "gtd/x" })
      t.seed.writeFile("a.txt", "changed\n")
      expect(await apply(t, { kind: "switchBack", branch: "x" })).toBe("")
      expect(await branchOf(t)).toBe("x")
      expect(read("a.txt")).toBe("changed\n")
      expect(read("b.txt")).toBeUndefined()
    })

    it("switchBack stays put, saying so, when a change would be overwritten; switchTo fails", async () => {
      await apply(t, sw("gtd/x"))
      t.seed.commit("feat: on gtd/x", { "b.txt": "b\n" })
      await apply(t, sw("x", "HEAD~1"), { kind: "switchTo", branch: "gtd/x" })
      t.seed.writeFile("b.txt", "changed\n")
      expect(await apply(t, { kind: "switchBack", branch: "x" })).toContain(
        "pending changes keep HEAD off x",
      )
      await refusal(t, { kind: "switchTo", branch: "x" })
      expect(await branchOf(t)).toBe("gtd/x")
      expect(read("b.txt")).toBe("changed\n")
    })

    it("deleteBranch removes another branch and refuses the checked-out one", async () => {
      await apply(t, sw("gtd/x"))
      await refusal(t, { kind: "deleteBranch", branch: "gtd/x" })
      await apply(t, sw("gtd/y"), { kind: "deleteBranch", branch: "gtd/x" })
      expect(t.observe.refExists("refs/heads/gtd/x")).toBe(false)
    })
  })

  describe("fetchHistory", () => {
    it("pulls every refs/gtd/history/* from a bare remote and reports the count", async (ctx) => {
      if (!t.capabilities.remotes) ctx.skip()
      const bare = realpathSync(mkdtempSync(join(tmpdir(), "gtd-git-tier-bare-")))
      try {
        gitExecIn(bare, "init", "-q", "--bare")
        gitExecIn(t.root, "remote", "add", "origin", bare)
        const head = t.observe.resolveRef("HEAD")
        gitExecIn(t.root, "push", "-q", "origin", `${head}:refs/gtd/history/one`)
        gitExecIn(t.root, "push", "-q", "origin", `${head}:refs/gtd/history/two`)
        gitExecIn(t.root, "push", "-q", "origin", `${head}:refs/gtd/other/skip`)
        const out = await apply(t, { kind: "fetchHistory", remote: "origin" })
        expect(t.observe.refExists("refs/gtd/history/one")).toBe(true)
        expect(t.observe.refExists("refs/gtd/history/two")).toBe(true)
        expect(t.observe.refExists("refs/gtd/other/skip")).toBe(false)
        expect(out.trim()).toBe("2 history refs arrived")
      } finally {
        rmSync(bare, { recursive: true, force: true })
      }
    })

    it("fails loudly when a local history ref conflicts with the remote's", async (ctx) => {
      if (!t.capabilities.remotes) ctx.skip()
      const bare = realpathSync(mkdtempSync(join(tmpdir(), "gtd-git-tier-bare-")))
      try {
        gitExecIn(bare, "init", "-q", "--bare")
        gitExecIn(t.root, "remote", "add", "origin", bare)
        const first = t.observe.resolveRef("HEAD")
        t.seed.commit("feat: second", { "second.txt": "x" })
        const second = t.observe.resolveRef("HEAD")
        gitExecIn(t.root, "push", "-q", "origin", `${first}:refs/gtd/history/one`)
        t.seed.updateRef("refs/gtd/history/one", second)
        await refusal(t, { kind: "fetchHistory", remote: "origin" })
        expect(t.observe.resolveRef("refs/gtd/history/one")).toBe(second)
      } finally {
        rmSync(bare, { recursive: true, force: true })
      }
    })
  })
}
