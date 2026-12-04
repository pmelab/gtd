import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { widgetFormat } from "../steering/index.js"
import { readSteeringFile } from "./ReadSteeringFile.js"
import { contentHashOf, liveReadFile } from "./index.js"

const PLAN = "# Plan\n\n## 🔘 Store?\n\n- [ ] Redis\n- [ ] Memory\n"

const depsFor = (files: Readonly<Record<string, string>>, headSha: string | undefined) => ({
  headSha: () => Promise.resolve(headSha),
  readFile: (absPath: string) =>
    Promise.resolve(
      absPath in files
        ? { kind: "content" as const, content: files[absPath]! }
        : { kind: "absent" as const },
    ),
})

describe("readSteeringFile", () => {
  it("reads the file, resolving path against worktreePath, and returns its content/headSha/contentHash/view together", async () => {
    const result = await readSteeringFile(
      { worktreePath: "/repo", filePath: ".gtd/PLAN.md" },
      depsFor({ "/repo/.gtd/PLAN.md": PLAN }, "abc123"),
    )
    expect(result).toEqual({
      ok: true,
      content: PLAN,
      headSha: "abc123",
      contentHash: contentHashOf(PLAN),
      view: widgetFormat.view(PLAN),
      problems: [
        {
          line: 3,
          node: 1,
          message: '"Store?": pick one option, or add an annotation to send it back',
        },
      ],
    })
  })

  it("places each landing problem at its section, and drops it once the file can land", async () => {
    const review = (...hunks: string[]): string =>
      ["# Review", "", "## 🔍 Chunk", "", ...hunks, ""].join("\n")
    const committed = review("- [ ] ./a.ts#1-2", "- [ ] ./b.ts#3-4")
    const problemsOf = async (content: string) => {
      const result = await readSteeringFile(
        { worktreePath: "/repo", filePath: "R.md" },
        { ...depsFor({ "/repo/R.md": content }, "abc"), committed: async () => committed },
      )
      return result.ok ? result.problems : undefined
    }
    expect(await problemsOf(review("- [x] ./a.ts#1-2", "- [ ] ./b.ts#3-4"))).toEqual([
      {
        line: 3,
        node: 1,
        message: '"Chunk": tick every hunk (1 unticked), or add an annotation to send it back',
      },
    ])
    expect(await problemsOf(review("- [x] ./a.ts#1-2", "- [x] ./b.ts#3-4"))).toEqual([])
    expect(
      await problemsOf(
        review("- [ ] ./a.ts#1-2", "- [ ] ./b.ts#3-4").replace("# Review", "# Redo"),
      ),
    ).toEqual([])
  })

  it("reads a missing served file as an empty document, rather than refusing", async () => {
    const result = await readSteeringFile(
      { worktreePath: "/repo", filePath: "missing.md" },
      depsFor({}, "abc123"),
    )
    expect(result).toEqual({
      ok: true,
      content: "",
      headSha: "abc123",
      contentHash: contentHashOf(""),
      view: widgetFormat.view(""),
      problems: [],
    })
  })

  it("refuses a filePath that escapes the worktree root, as file-vanished, never reaching readFile with a path outside it", async () => {
    let readCalled = false
    const result = await readSteeringFile(
      { worktreePath: "/repo", filePath: "../../../etc/passwd" },
      {
        headSha: () => Promise.resolve("abc123"),
        readFile: () => {
          readCalled = true
          return Promise.resolve({ kind: "absent" as const })
        },
      },
    )
    expect(result).toEqual({ ok: false, reason: "file-vanished" })
    expect(readCalled).toBe(false)
  })

  it("T3: refuses a symlink inside the worktree root whose real target lands outside it, real on-disk, through the actual readFile", async () => {
    const root = mkdtempSync(join(tmpdir(), "gtd-readsteering-"))
    const outside = mkdtempSync(join(tmpdir(), "gtd-readsteering-outside-"))
    try {
      writeFileSync(join(outside, "secret.md"), "top secret")
      symlinkSync(join(outside, "secret.md"), join(root, "escape.md"))
      const result = await readSteeringFile(
        { worktreePath: root, filePath: "escape.md" },
        { headSha: () => Promise.resolve("abc123"), readFile: liveReadFile },
      )
      expect(result).toEqual({ ok: false, reason: "file-vanished" })
    } finally {
      rmSync(root, { recursive: true, force: true })
      rmSync(outside, { recursive: true, force: true })
    }
  })

  it("refuses as file-vanished when the read fails (EISDIR, permission error, …), never falling back to an empty document", async () => {
    const result = await readSteeringFile(
      { worktreePath: "/repo", filePath: "x.md" },
      {
        headSha: () => Promise.resolve("abc123"),
        readFile: () => Promise.resolve({ kind: "unreadable" as const }),
      },
    )
    expect(result).toEqual({ ok: false, reason: "file-vanished" })
  })

  it("refuses as head-unresolved when headSha resolves undefined, never an ok:true carrying an empty headSha", async () => {
    const result = await readSteeringFile(
      { worktreePath: "/repo", filePath: "x.md" },
      depsFor({ "/repo/x.md": "Just prose.\n" }, undefined),
    )
    expect(result).toEqual({ ok: false, reason: "head-unresolved" })
  })

  describe("marks of blocks changed since the last landing", () => {
    const LANDED = "# Doc\n\nFirst paragraph.\n\nSecond paragraph.\n"
    const read = (content: string, landed: string | undefined) =>
      readSteeringFile(
        { worktreePath: "/repo", filePath: "d.md" },
        {
          ...depsFor({ "/repo/d.md": content }, "abc"),
          lastLanding: () => Promise.resolve(landed),
        },
      )
    const changedTitles = (result: Awaited<ReturnType<typeof read>>): string[] =>
      result.ok ? result.view.nodes.filter((n) => n.changed).map((n) => n.title) : []

    it("marks only the block that differs from the last landing", async () => {
      const now = "# Doc\n\nFirst paragraph.\n\nSecond paragraph, reworded.\n"
      expect(changedTitles(await read(now, LANDED))).toEqual(["Second paragraph, reworded."])
    })

    it("marks nothing for whitespace-only changes", async () => {
      const now = "# Doc\n\nFirst   paragraph. \n\n\nSecond\nparagraph.\n"
      expect(changedTitles(await read(now, LANDED))).toEqual([])
    })

    it("marks nothing at the first gate, when no landing exists", async () => {
      expect(changedTitles(await read(LANDED, undefined))).toEqual([])
    })

    it("leaves the content and its hash untouched", async () => {
      const now = "# Doc\n\nNew.\n"
      const result = await read(now, LANDED)
      expect(result).toMatchObject({ ok: true, content: now, contentHash: contentHashOf(now) })
    })
  })
})
