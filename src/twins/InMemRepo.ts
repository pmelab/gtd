// No real filesystem/git.
import { createHash } from "node:crypto"
import { CHANGED_SINCE_LAND, RUN_LOG_DIR } from "../emit/index.js"

/** Embedded in every value this fake reaches (see also `strictGitOperations`'s default message) so `scripts/assert-no-test-doubles.mjs` can catch a leak into the shipped bundle by string search. */
export const TEST_DOUBLE_SENTINEL = "gtd:test-double:never-ship"

interface Commit {
  hash: string // 40-hex
  message: string
  files: Map<string, string> // full tree snapshot (path → UTF-8 content)
  parent: string | null
  /** A merge's second parent: the ship a ship landing links. */
  parent2?: string
  /** Creation order — the twin's stand-in for a committer date. */
  seq: number
  readonly signed: boolean
}

function sha1(input: string): string {
  return createHash("sha1").update(input).digest("hex")
}

function makeHash(message: string, parent: string | null, tree: Map<string, string>): string {
  const treeStr = [...tree.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}:${v}`)
    .join("\n")
  return sha1(`${message}\n${parent ?? "null"}\n${treeStr}`)
}

/** An executable file's content carries this prefix inside the twin, so every tree copy keeps the mode for free; only the read edges strip it. */
const EXEC = "\u0000exec\u0000"
const plain = (content: string): string =>
  content.startsWith(EXEC) ? content.slice(EXEC.length) : content

export class InMemRepo {
  /** A foreign process holds this lock; the next git step fails on it `failures` times (all five tries when 5 or more). */
  busyLock?: { readonly path: string; readonly failures: number } | undefined

  // Data-only marker read by no code path: embeds the sentinel in every
  // instance so a leaked object still carries it.
  // fallow-ignore-next-line unused-class-member
  readonly testDouble = TEST_DOUBLE_SENTINEL

  private commits: Map<string, Commit> = new Map()
  private branches: Map<string, string> = new Map() // branch name → hash
  private refs: Map<string, string> = new Map() // fully qualified ref (refs/gtd/…) → hash
  private head: string | null = null
  private currentBranch: string = "main"
  private worktree: Map<string, string> = new Map()
  private index: Map<string, string> = new Map()
  private nextSeq = 1

  private getCommit(hash: string): Commit | null {
    return this.commits.get(hash) ?? null
  }

  private headCommit(): Commit | null {
    if (this.head === null) return null
    return this.getCommit(this.head) ?? null
  }

  private headTree(): Map<string, string> {
    return this.headCommit()?.files ?? new Map()
  }

  /** The tree at `ref` (HEAD's own when `ref` is omitted), empty when it resolves to nothing. */
  private treeAt(ref: string | undefined): Map<string, string> {
    if (ref === undefined) return this.headTree()
    const hash = this.resolveRef(ref)
    return hash === null ? new Map() : (this.getCommit(hash)?.files ?? new Map())
  }

  // fallow-ignore-next-line complexity
  statusPorcelain(): string {
    const headTree = this.headTree()
    const lines: string[] = []

    const allPaths = new Set([...headTree.keys(), ...this.index.keys(), ...this.worktree.keys()])

    for (const path of [...allPaths].sort()) {
      const inHead = headTree.has(path)
      const inIndex = this.index.has(path)
      const inWorktree = this.worktree.has(path)
      const headContent = headTree.get(path)
      const indexContent = this.index.get(path)
      const worktreeContent = this.worktree.get(path)

      let X = " "
      if (!inHead && inIndex) {
        X = "A"
      } else if (inHead && !inIndex) {
        X = "D"
      } else if (inHead && inIndex && headContent !== indexContent) {
        X = "M"
      }

      let Y = " "
      if (inIndex && !inWorktree) {
        Y = "D"
      } else if (!inIndex && inWorktree) {
        Y = "?"
      } else if (inIndex && inWorktree && indexContent !== worktreeContent) {
        Y = "M"
      }

      if (!inHead && !inIndex && inWorktree) {
        lines.push(`?? ${path}`)
        continue
      }

      if (X === " " && Y === " ") continue

      lines.push(`${X}${Y} ${path}`)
    }

    return lines.length > 0 ? lines.join("\n") + "\n" : ""
  }

  hasCommits(): boolean {
    return this.head !== null
  }

  // fallow-ignore-next-line complexity
  resolveRef(ref: string): string | null {
    if (ref.endsWith("^{commit}")) return this.resolveRef(ref.slice(0, -"^{commit}".length))
    if (ref === "MERGE_HEAD") return this.mergeHead
    if (/^[0-9a-f]{40}$/.test(ref)) {
      return this.commits.has(ref) ? ref : null
    }

    const second = /^(HEAD|[0-9a-f]{40})\^2$/.exec(ref)
    if (second) {
      const c = this.getCommit(second[1] === "HEAD" ? (this.head ?? "") : second[1]!)
      return c?.parent2 ?? null
    }

    const tildeMatch = /^(HEAD|[0-9a-f]{40})(~(\d+)|\^)?$/.exec(ref)
    if (tildeMatch) {
      const base = tildeMatch[1]!
      const steps =
        tildeMatch[3] !== undefined ? parseInt(tildeMatch[3], 10) : tildeMatch[2] === "^" ? 1 : 0
      let cur: string | null = base === "HEAD" ? this.head : this.commits.has(base) ? base : null
      for (let i = 0; i < steps; i++) {
        if (cur === null) return null
        cur = this.getCommit(cur)?.parent ?? null
      }
      return cur
    }

    const refHash = this.refs.get(ref)
    if (refHash !== undefined) return refHash

    // git's own short names: `origin/main` for refs/remotes/origin/main, …
    const short = this.refs.get(`refs/tags/${ref}`) ?? this.refs.get(`refs/remotes/${ref}`)
    if (short !== undefined) return short
    return this.branches.get(ref.replace(/^refs\/heads\//, "")) ?? null
  }

  lastCommitSubject(ref = "HEAD"): string | null {
    const hash = this.resolveRef(ref)
    const c = hash !== null ? this.getCommit(hash) : null
    if (!c) return null
    return c.message.split("\n")[0] ?? null
  }

  lastCommitMessage(ref?: string): string | null {
    const hash = ref === undefined ? this.head : this.resolveRef(ref)
    const c = hash === null ? null : this.getCommit(hash)
    return c === null ? null : c.message
  }

  branchName(): string {
    return this.currentBranch
  }

  /** `git branch <name> <ref>`. */
  createBranch(name: string, ref: string): void {
    if (this.branches.has(name)) throw new Error(`a branch named '${name}' already exists`)
    const hash = this.resolveRef(ref)
    if (hash === null) throw new Error(`not a valid object name: '${ref}'`)
    this.branches.set(name, hash)
  }

  /** `git checkout <name>`, refusing any uncommitted change rather than carrying it over. */
  checkoutBranch(name: string): void {
    const hash = this.branches.get(name)
    if (hash === undefined) throw new Error(`pathspec '${name}' did not match any branch`)
    if (this.statusPorcelain().trim() !== "") {
      throw new Error(`cannot check out '${name}': the working tree has uncommitted changes`)
    }
    const tree = this.getCommit(hash)?.files ?? new Map<string, string>()
    this.head = hash
    this.currentBranch = name
    this.worktree = new Map(tree)
    this.index = new Map(tree)
  }

  /** `git switch -C <name> [<start>]`: pending changes ride along only when the tip's tree is unchanged. */
  switchBranchTo(name: string, start?: string): void {
    const hash = start === undefined ? this.head : this.resolveRef(start)
    if (hash === null) throw new Error(`invalid reference: ${start ?? "HEAD"}`)
    this.moveToBranch(name, hash, true)
  }

  /** `git switch <name>`: a pending change rides along when its path is the same in both trees. */
  switchTo(name: string): void {
    const hash = this.branches.get(name)
    if (hash === undefined) throw new Error(`invalid reference: ${name}`)
    if (hash === this.head) return this.moveToBranch(name, hash, false)
    const from = this.headTree()
    const to = this.getCommit(hash)?.files ?? new Map<string, string>()
    const pending = [
      ...new Set([...from.keys(), ...this.index.keys(), ...this.worktree.keys()]),
    ].filter(
      (path) =>
        this.index.get(path) !== from.get(path) || this.worktree.get(path) !== from.get(path),
    )
    if (pending.some((path) => to.get(path) !== from.get(path))) {
      throw new Error(`cannot switch to '${name}': local changes would be overwritten`)
    }
    const carry = (side: Map<string, string>) => {
      const out = new Map(to)
      for (const path of pending) {
        const content = side.get(path)
        if (content === undefined) out.delete(path)
        else out.set(path, content)
      }
      return out
    }
    this.worktree = carry(this.worktree)
    this.index = carry(this.index)
    this.head = hash
    this.currentBranch = name
  }

  private moveToBranch(name: string, hash: string, reset: boolean): void {
    if (hash !== this.head) {
      if (this.statusPorcelain().trim() !== "") {
        throw new Error(`cannot switch to '${name}': the working tree has uncommitted changes`)
      }
      const tree = this.getCommit(hash)?.files ?? new Map<string, string>()
      this.head = hash
      this.worktree = new Map(tree)
      this.index = new Map(tree)
    }
    if (reset || !this.branches.has(name)) this.branches.set(name, hash)
    this.currentBranch = name
  }

  deleteBranch(name: string): void {
    if (name === this.currentBranch) throw new Error(`cannot delete branch '${name}' checked out`)
    if (!this.branches.delete(name)) throw new Error(`branch '${name}' not found`)
  }

  private remotes: Map<string, Map<string, string>> = new Map()

  /** Test setup: a remote that accepts pushes. */
  // fallow-ignore-next-line unused-class-member
  addRemote(name: string): void {
    this.remotes.set(name, new Map())
  }

  /** What a remote holds after pushes: ref → hash. */
  // fallow-ignore-next-line unused-class-member
  remoteRefs(name: string): ReadonlyMap<string, string> {
    return this.remotes.get(name) ?? new Map()
  }

  /** `git push --force <remote> <ref>:<ref>`; returns git's complaint, or `undefined`. */
  pushRef(remote: string, ref: string): string | undefined {
    const there = this.remotes.get(remote)
    if (there === undefined) {
      return `fatal: '${remote}' does not appear to be a git repository`
    }
    const hash = this.resolveRef(ref)
    if (hash === null) return `error: src refspec ${ref} does not match any`
    there.set(ref, hash)
    return undefined
  }

  /** Refs under `prefix`, newest tip first; the commit sequence number stands in for the committer date. */
  listRefs(prefix: string): Array<{ ref: string; hash: string; date: string }> {
    return [...this.refs.entries()]
      .filter(([ref]) => ref.startsWith(prefix))
      .map(([ref, hash]) => ({
        ref,
        hash,
        seq: this.getCommit(hash)?.seq ?? 0,
      }))
      .sort((a, b) => b.seq - a.seq)
      .map(({ ref, hash, seq }) => ({
        ref,
        hash,
        date: new Date(seq * 1000).toISOString().replace(/\.\d{3}Z$/, "Z"),
      }))
  }

  /**
   * `head` (default `this.head`, mirroring production's `"HEAD"` default) is
   * resolved through the SAME `resolveRef` logic as any other ref — so a
   * symbolic name, a hash, or a `~N` expression all work exactly as they
   * would for `head === undefined`. `Edge.ts`'s `restAt` passes the review
   * checkout window's saved-head hash here while the window is open.
   */
  commitHistory(
    base?: string,
    head?: string,
  ): Array<{
    hash: string
    message: string
    touched: ReadonlyArray<string>
  }> {
    const headHash = head !== undefined ? this.resolveRef(head) : this.head
    if (headHash === null) return []

    const chain: Commit[] = []
    let cur: string | null = headHash
    while (cur !== null) {
      const c = this.getCommit(cur)
      if (!c) break
      chain.push(c)
      cur = c.parent
    }

    chain.reverse()

    // Filter to base..HEAD range if base given — resolved through `resolveRef`
    // so a `<hash>~N`/`HEAD~N` base (not just an already-resolved hash) walks
    // the same range a real `git log <base>..<head>` would.
    let filtered = chain
    if (base !== undefined) {
      const resolvedBase = this.resolveRef(base)
      const baseIdx = resolvedBase === null ? -1 : chain.findIndex((c) => c.hash === resolvedBase)
      if (baseIdx === -1) {
        return []
      }
      filtered = chain.slice(baseIdx + 1)
    }

    // Counts every commit whose body/diff this call computes — the perf test
    // in Edge.test.ts pins this staying bounded (independent of repo age)
    // rather than growing with the total commit count.
    this.bodyReadCount += filtered.length

    return filtered.map((c) => {
      const parentTree = c.parent ? (this.getCommit(c.parent)?.files ?? new Map()) : new Map()
      const touched = diffTrees(parentTree, c.files).map((e) => e.path)
      return { hash: c.hash, message: c.message, touched }
    })
  }

  /** Total commits `commitHistory` has ever computed a body/diff for, across every call — see `commitHistory`'s own comment. */
  bodyReadCount = 0

  /**
   * `{ hash, subject }` pairs for one page of history — the fake's
   * counterpart to the real port's `git log --skip --max-count --reverse`:
   * walk backward (newest-first) from `head`, drop `skip`, keep at most
   * `pageSize`, then reverse the kept page to oldest→newest. Never touches
   * `bodyReadCount` — a subject-only read costs nothing to model as cheap.
   */
  subjectHistory(
    pageSize: number,
    skip: number,
    head?: string,
  ): Array<{ hash: string; subject: string }> {
    const headHash = head !== undefined ? this.resolveRef(head) : this.head
    if (headHash === null) return []

    const chain: Commit[] = []
    let cur: string | null = headHash
    while (cur !== null) {
      const c = this.getCommit(cur)
      if (!c) break
      chain.push(c)
      cur = c.parent
    }

    const page = chain.slice(skip, Number.isFinite(pageSize) ? skip + pageSize : undefined)
    page.reverse()
    return page.map((c) => ({
      hash: c.hash,
      subject: c.message.split("\n")[0] ?? "",
    }))
  }

  fileAtRef(ref: string, path: string): string | null {
    const hash = this.resolveRef(ref)
    if (!hash) return null
    const c = this.getCommit(hash)
    if (!c) return null
    const content = c.files.get(path)
    return content === undefined ? null : plain(content)
  }

  /**
   * `base` (default HEAD) mirrors the port's own optional base. Tree-vs-worktree
   * comparison already subsumes production's untracked-file filtering: a path
   * present at `base` with identical content is simply not a difference.
   */
  changedPathsWorktree(base?: string): Array<{ path: string; status: string }> {
    const baseTree = this.treeAt(base)
    const worktreeTree = new Map(this.worktree)
    return diffTrees(baseTree, worktreeTree)
  }

  /** Worktree paths the index does not carry. */
  untrackedPaths(): string[] {
    return [...this.worktree.keys()].filter((k) => !this.index.has(k))
  }

  /** The index vs HEAD — the port's `stagedPaths`. */
  stagedPaths(): Array<{ path: string; status: string }> {
    return diffTrees(this.treeAt(undefined), this.index)
  }

  diffPaths(base: string, tip: string): string[] {
    for (const ref of [base, tip]) {
      if (this.resolveRef(ref) === null) throw new Error(`Invalid ref: ${ref}`)
    }
    return diffTrees(this.treeAt(base), this.treeAt(tip)).map((e) => e.path)
  }

  /** The worktree content of `path`, or `undefined` when absent. A LIVE read — never a snapshot. */
  readFile(path: string): string | undefined {
    const content = this.worktree.get(path)
    return content === undefined ? undefined : plain(content)
  }

  /** `chmod +x` / `-x` on a working-tree file. */
  setExecutable(path: string, on: boolean): void {
    const content = this.readFile(path)
    if (content !== undefined) this.worktree.set(path, on ? EXEC + content : content)
  }

  /** Every path's file mode at `ref`, or in the working tree when `ref` is `undefined`. */
  modesAt(ref: string | undefined): Map<string, string> {
    const tree = ref === undefined ? this.worktree : this.treeAt(ref)
    return new Map([...tree].map(([path, c]) => [path, c.startsWith(EXEC) ? "100755" : "100644"]))
  }

  /** True when `path` is exactly a worktree file, or a directory prefix of one (any worktree key starts with `path/`). */
  hasPath(path: string): boolean {
    if (this.worktree.has(path)) return true
    const prefix = path.endsWith("/") ? path : `${path}/`
    for (const key of this.worktree.keys()) {
      if (key.startsWith(prefix)) return true
    }
    return false
  }

  /** Every worktree path under `prefix`, sorted. `prefix === ""` returns the whole worktree. */
  /** Every path committed at `ref`, sorted — empty when it resolves to nothing. */
  pathsAtRef(ref: string): ReadonlyArray<string> {
    return [...this.treeAt(ref).keys()].sort()
  }

  pathsUnder(prefix: string): ReadonlyArray<string> {
    if (prefix === "") return [...this.worktree.keys()].sort()
    const dirPrefix = prefix.endsWith("/") ? prefix : `${prefix}/`
    return [...this.worktree.keys()]
      .filter((key) => key === prefix || key.startsWith(dirPrefix))
      .sort()
  }

  /** Everything git would keep on disk, serialized — two snapshots compare equal exactly when nothing was written. */
  snapshot(): string {
    const sorted = (m: Map<string, string>) =>
      [...m.entries()].sort(([a], [b]) => a.localeCompare(b))
    return JSON.stringify({
      head: this.head,
      branch: this.currentBranch,
      commits: [...this.commits.keys()].sort(),
      branches: sorted(this.branches),
      refs: sorted(this.refs),
      index: sorted(this.index),
      worktree: sorted(this.worktree),
    })
  }

  /** Every ref name under `prefix` (`refs/…`), sorted — `git for-each-ref <prefix>`. */
  refNamesUnder(prefix: string): ReadonlyArray<string> {
    return [...this.refs.keys()].filter((ref) => ref.startsWith(prefix)).sort()
  }

  /** Whether `path` is in the index — what `git diff <commit> -- <path>` compares against the worktree. */
  isTracked(path: string): boolean {
    return this.index.has(path)
  }

  /** `git add <path>` — the index takes `path` as the worktree has it, or drops it. */
  stage(path: string): void {
    const content = this.worktree.get(path)
    if (content === undefined) this.index.delete(path)
    else this.index.set(path, content)
  }

  /** `git add -A` — the index becomes exactly the current worktree. */
  stageAll(): void {
    this.index = new Map(this.worktree)
  }

  /** Seeded failure modes (see `GitTierSeed`): a pre-commit hook printing this and exiting 1, and a signer that cannot write. */
  hookRejection: string | undefined = undefined
  signingFails = false
  signingEnabled = false
  /** Seeded: a pre-commit hook writing and staging this file. */
  hookStages: { readonly path: string; readonly content: string } | undefined = undefined

  /** Twin of `.git/MERGE_HEAD`: the next commit takes it as second parent; a rejected commit leaves it. */
  private mergeHead: string | null = null

  private writeCommit(message: string): void {
    const tree = new Map(this.index)
    const parent = this.head
    const parent2 = this.mergeHead ?? undefined
    this.mergeHead = null
    const hash = makeHash(parent2 === undefined ? message : `${message}\n${parent2}`, parent, tree)
    const commit: Commit = {
      hash,
      message,
      files: new Map(tree),
      parent,
      ...(parent2 !== undefined ? { parent2 } : {}),
      seq: this.nextSeq++,
      signed: this.signingEnabled,
    }
    this.commits.set(hash, commit)
    this.head = hash
    this.branches.set(this.currentBranch, hash)
  }

  /**
   * Twin of the emitted `git commit --allow-empty` if/case retry: a hook
   * rejection printing "empty git commit" retries without hooks, any other
   * rejection fails; a failing signer fails either attempt. Commits whatever is
   * staged verbatim, like `git commit` after a soft reset.
   */
  commitAsIs(message: string): string | undefined {
    if (this.hookRejection !== undefined && !this.hookRejection.includes("empty git commit")) {
      return this.hookRejection
    }
    if (this.signingFails) return "error: gpg failed to sign the data"
    if (this.hookStages !== undefined) {
      this.worktree.set(this.hookStages.path, this.hookStages.content)
      this.index.set(this.hookStages.path, this.hookStages.content)
    }
    this.writeCommit(message)
    return undefined
  }

  /** Twin of `GitScript.commitClean`: no hook runs, HEAD's tree is recorded; `undefined` on success, else the stderr text. */
  commitClean(message: string): string | undefined {
    if (this.head === null) return "fatal: Needed a single revision"
    if (this.statusPorcelain().trim() !== "") return CHANGED_SINCE_LAND
    if (this.signingFails) return "error: gpg failed to sign the data"
    this.removeDir(RUN_LOG_DIR)
    this.index = this.headTreeWithoutRunLogs()
    this.writeCommit(message)
    return undefined
  }

  private headTreeWithoutRunLogs(): Map<string, string> {
    return new Map([...this.headTree()].filter(([path]) => !path.startsWith(`${RUN_LOG_DIR}/`)))
  }

  headSigned(): boolean {
    return this.headCommit()?.signed === true
  }

  /** Setup commit: stages everything, and throws if a failure is seeded, as the Live tier's hooks and signer would. */
  seedCommit(message: string): void {
    if (this.hookRejection !== undefined || this.hookStages !== undefined || this.signingFails) {
      throw new Error("seedCommit after a seeded commit failure")
    }
    this.index = new Map(this.worktree)
    this.writeCommit(message)
  }

  /** Twin of `GitScript.carryPass`: the kept commit's diff against its parent, applied to the worktree only. */
  carryKept(hash: string, check?: "worktree" | "head"): string | undefined {
    const tip = this.getCommit(hash)
    const parent = this.getCommit(tip?.parent ?? "")
    if (tip === null || parent === null) return "fatal: bad revision"
    const paths = diffTrees(parent.files, tip.files).map((e) => e.path)
    const base = check === "head" ? this.headTree() : this.worktree
    const clash = paths.find((path) => base.get(path) !== parent.files.get(path))
    if (clash !== undefined)
      return `error: ${clash}: patch does not apply\ngtd: kept pass ${hash} does not apply to the working tree — restore it by hand or steer`
    if (check === undefined) this.writeWorktree(paths, tip.files)
    return undefined
  }

  private writeWorktree(paths: readonly string[], files: ReadonlyMap<string, string>): void {
    for (const path of paths) {
      const content = files.get(path)
      if (content === undefined) this.worktree.delete(path)
      else this.worktree.set(path, content)
    }
  }

  /** Twin of `GitScript.keepTurn`: no hook runs; `signingFails` fails the marker. */
  keepTurn(refPrefix: string, message: string): string | undefined {
    this.stageAll()
    this.removeDir(RUN_LOG_DIR)
    const tree = new Map(this.index)
    const parent = this.head
    const hash = makeHash(message, parent, tree)
    this.commits.set(hash, {
      hash,
      message,
      files: new Map(tree),
      parent,
      seq: this.nextSeq++,
      signed: false,
    })
    const ref = `${refPrefix}/${hash}`
    this.refs.set(ref, hash)
    this.index = this.headTreeWithoutRunLogs()
    if (this.signingFails) {
      this.refs.delete(ref)
      return "error: gpg failed to sign the data"
    }
    this.writeCommit(`${message}\nGtd-Kept: ${hash}`)
    this.index = new Map(tree)
    this.resetHard()
    return undefined
  }

  /** Twin of `GitScript.shipCommit`: the staged tree, with `.gtd/` as `branch` has it, onto `branch`, then the landing commit naming it. */
  shipCommit(
    branch: string,
    parent: string,
    shipMessage: string,
    message: string,
  ): string | undefined {
    this.stageAll()
    this.removeDir(RUN_LOG_DIR)
    if (this.head === null) return "fatal: Needed a single revision"
    if (this.signingFails) return "error: gpg failed to sign the data"
    const kept = [...(this.commits.get(parent)?.files ?? [])]
    const tree = new Map([
      ...[...this.index].filter(([path]) => !path.startsWith(".gtd/")),
      ...kept.filter(([path]) => path.startsWith(".gtd/")),
    ])
    const shipped = `${shipMessage}\n`
    const hash = makeHash(`${shipped}${this.head}`, parent, tree)
    if (this.branches.get(branch) !== parent) {
      return `fatal: update_ref failed for ref 'refs/heads/${branch}': cannot lock ref 'refs/heads/${branch}': is at ${this.branches.get(branch) ?? "nothing"} but expected ${parent}`
    }
    this.commits.set(hash, {
      hash,
      message: shipped,
      files: tree,
      parent,
      seq: this.nextSeq++,
      signed: this.signingEnabled,
    })
    this.branches.set(branch, hash)
    this.mergeHead = hash
    return this.commitAsIs(this.withExit(message, 0))
  }

  /** Discard every pending change, tracked or untracked: stage everything, then hard-reset (which drops the freshly-staged untracked paths too). */
  discardPending(): void {
    this.index = new Map(this.worktree)
    this.resetHard()
  }

  /** Twin of `GitScript.commitPath`: commits `path` as the worktree has it, every other staged change left staged. */
  commitPath(path: string, message: string): string | undefined {
    if (!this.worktree.has(path) && !this.headTree().has(path) && !this.index.has(path)) {
      return `error: pathspec '${path}' did not match any file(s) known to git`
    }
    this.removeDir(RUN_LOG_DIR)
    const staged = new Map(this.index)
    this.index = this.headTreeWithoutRunLogs()
    this.stage(path)
    const failure = this.commitAsIs(message)
    this.index = staged
    this.stage(path)
    return failure
  }

  /** The last run body's exit status, as the real exit file holds it until a landing reads it. */
  runExit: number | undefined

  /** `message` plus the pending `Gtd-Exit` trailer; reading it clears it. */
  withExit(message: string, fallback?: number): string {
    const status = this.runExit ?? fallback
    this.runExit = undefined
    return status === undefined ? message : `${message}\nGtd-Exit: ${status}`
  }

  commitAllWithPrefix(prefix: string): string | undefined {
    this.index = new Map(this.worktree)
    return this.commitAsIs(prefix)
  }

  // Git's empty-tree object SHA: used as squash base when there's no parent commit.
  private static readonly EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904"

  softResetTo(ref: string): void {
    if (ref === InMemRepo.EMPTY_TREE) {
      this.head = null
      this.branches.delete(this.currentBranch)
      return
    }
    const hash = this.resolveRef(ref)
    if (!hash) throw new Error(`Cannot resolve ref: ${ref}`)
    this.head = hash
    this.branches.set(this.currentBranch, hash)
  }

  /**
   * `git reset --hard <ref>` — move HEAD, the index, AND the worktree to
   * `ref`'s commit. Doubles as test-setup (a scenario simulating checking out
   * a DIFFERENT point in history — e.g. to build two diverging tips off one
   * shared base, so one of them is provably NOT an ancestor of the other,
   * `gtd review <commitish>`'s ancestor guard) and as this repo's backing for
   * the production `GitOperations.hardResetTo` (wired in `FakeGitOperations.ts`).
   */
  hardResetTo(ref: string): void {
    const hash = this.resolveRef(ref)
    if (!hash) throw new Error(`Cannot resolve ref: ${ref}`)
    this.head = hash
    this.branches.set(this.currentBranch, hash)
    const tree = this.getCommit(hash)?.files ?? new Map()
    this.index = new Map(tree)
    this.worktree = new Map(tree)
  }

  resetHard(): void {
    const headTree = this.headTree()
    // Snapshot the old index before resetting it (needed to identify staged-new files).
    const oldIndex = new Map(this.index)

    this.index = new Map(headTree)

    // Rebuild worktree: pure-untracked files (not in HEAD and not in old
    // index) survive; staged-new files (in old index but not in HEAD) are
    // removed; tracked files are restored to HEAD content.
    const newWorktree = new Map<string, string>()

    for (const [path, content] of this.worktree) {
      if (!headTree.has(path) && !oldIndex.has(path)) {
        newWorktree.set(path, content)
      }
    }

    for (const [path, content] of headTree) {
      newWorktree.set(path, content)
    }

    this.worktree = newWorktree
  }

  writeFile(path: string, content: string): void {
    // A live overwrite keeps the mode.
    const was = this.worktree.get(path)
    this.worktree.set(path, was?.startsWith(EXEC) ? EXEC + content : content)
  }

  /** `git rm -r -f -- <dir>`: the files under `dir` leave the working tree and the deletion is staged. */
  removeDir(dir: string): void {
    for (const map of [this.worktree, this.index]) {
      for (const path of map.keys()) if (path.startsWith(`${dir}/`)) map.delete(path)
    }
  }

  deleteFile(path: string): void {
    this.worktree.delete(path)
  }

  /** `git update-ref <ref> <hash>` — point a repo-local ref at a commit (resolves symbolic inputs first). */
  updateRef(ref: string, hash: string): void {
    this.refs.set(ref, this.resolveRef(hash) ?? hash)
  }

  /** `git update-ref -d <ref>` — idempotent removal of a repo-local ref. */
  deleteRef(ref: string): void {
    this.refs.delete(ref)
  }

  /**
   * `git reset --mixed <ref>` — move HEAD and the index to `ref`'s commit,
   * leaving the working tree untouched (so committed work re-surfaces as
   * pending changes).
   */
  mixedResetTo(ref: string): void {
    if (ref === InMemRepo.EMPTY_TREE) {
      this.head = null
      this.branches.delete(this.currentBranch)
      this.index = new Map()
      return
    }
    const hash = this.resolveRef(ref)
    if (!hash) throw new Error(`Cannot resolve ref: ${ref}`)
    this.head = hash
    this.branches.set(this.currentBranch, hash)
    this.index = new Map(this.getCommit(hash)?.files ?? new Map())
  }

  /** `hash` and all its ancestors, newest first. */
  private chainFrom(hash: string): string[] {
    const seen = new Set<string>()
    const todo = [hash]
    for (let cur = todo.pop(); cur !== undefined; cur = todo.pop()) {
      if (seen.has(cur)) continue
      seen.add(cur)
      const c = this.getCommit(cur)
      for (const p of [c?.parent, c?.parent2]) if (p) todo.push(p)
    }
    return [...seen].sort((a, b) => (this.getCommit(b)?.seq ?? 0) - (this.getCommit(a)?.seq ?? 0))
  }

  /** The nearest commit on both first-parent chains, or `null`. */
  mergeBase(a: string, b: string): string | null {
    const ha = this.resolveRef(a)
    const hb = this.resolveRef(b)
    if (!ha || !hb) return null
    const onA = new Set(this.chainFrom(ha))
    return this.chainFrom(hb).find((hash) => onA.has(hash)) ?? null
  }

  /** True iff `a` is an ancestor of (or equal to) `b`. */
  isAncestor(a: string, b: string): boolean {
    const ha = this.resolveRef(a)
    const hb = this.resolveRef(b)
    return !!ha && !!hb && this.chainFrom(hb).includes(ha)
  }
}

/**
 * Unlike production's `parseNameStatus` (`src/platform/Git.ts`), this never reports a
 * rename/copy (`R`/`C`) — every change is a plain add/delete/modify. A path
 * that git would show as a rename therefore surfaces here as a delete-of-old
 * plus an add-of-new, never as a rename, in either tier's contract tests.
 */
function diffTrees(
  treeA: Map<string, string>,
  treeB: Map<string, string>,
): Array<{ path: string; status: string }> {
  const result: Array<{ path: string; status: string }> = []
  const allPaths = new Set([...treeA.keys(), ...treeB.keys()])
  for (const path of allPaths) {
    const inA = treeA.has(path)
    const inB = treeB.has(path)
    if (!inA && inB) {
      result.push({ path, status: "A" })
    } else if (inA && !inB) {
      result.push({ path, status: "D" })
    } else if (inA && inB && treeA.get(path) !== treeB.get(path)) {
      result.push({ path, status: "M" })
    }
  }
  return result.sort((a, b) => a.path.localeCompare(b.path))
}
