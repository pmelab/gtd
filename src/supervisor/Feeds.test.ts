import { describe, expect, it } from "vitest"
import { feed, type WorktreesAdapter } from "../workspace/index.js"
import { feedRunner } from "./Feeds.js"

/** The cwds of the `ctx.exec` calls of the first polls of a feed of `portal` and one of `shop`, sorted. */
const cwdsOf = async (onSpace: (project: string) => boolean): Promise<string[]> => {
  const cwds: string[] = []
  const worktrees = {
    projects: async () => [
      { id: "portal", path: "/Users/me/Workbench/portal/main" },
      { id: "shop", path: "/srv/shop/main" },
    ],
  } as unknown as WorktreesAdapter
  const polls: Promise<void>[] = []
  feedRunner({
    feeds: new Map(
      ["portal", "shop"].map((project) => [
        project,
        feed({
          project,
          every: "5m",
          poll: async (ctx) => {
            await ctx.exec(["gh", "issue", "list"])
            return []
          },
        }),
      ]),
    ),
    root: "/srv/workspace",
    worktrees,
    onSpace,
    exec: async (_, cwd) => {
      cwds.push(cwd)
      return { status: 0, stdout: "", stderr: "" }
    },
    fetch: globalThis.fetch,
    every: (_, task) => {
      polls.push(task())
      return () => {}
    },
    claimed: () => new Set(),
    log: () => {},
  }).start()
  await Promise.all(polls)
  return cwds.sort()
}

describe("feedRunner", () => {
  it("runs a feed's commands in its project's main checkout", async () => {
    expect(await cwdsOf(() => false)).toEqual(["/Users/me/Workbench/portal/main", "/srv/shop/main"])
  })

  it("runs the commands of a feed of a project on a space in the workspace root", async () => {
    expect(await cwdsOf((project) => project === "portal")).toEqual([
      "/srv/shop/main",
      "/srv/workspace",
    ])
  })
})
