import { describe, expect, it } from "vitest"
import { inMemoryServices, inMemoryWorktrees } from "../twins/index.js"
import type { TerminalAdapter, WorktreesAdapter } from "../workspace/index.js"
import { ownedWorktree, titledTerminal, userView, worktreeOn } from "./OwnedWorktree.js"

const world = () => {
  const twin = inMemoryWorktrees()
  twin.addProject("demo", "/w/demo")
  const services = inMemoryServices()
  const deps = { worktrees: userView(twin.adapter), services: services.adapter }
  const on = async (branch: string) =>
    (await deps.worktrees.list("demo")).find((w) => w.branch === branch)
  return { twin, services, deps, on }
}

describe("ownedWorktree", () => {
  it("creates a worktree on a new branch, owns and claims it, and brings its services up", async () => {
    const { deps, on, services } = world()
    services.define("/w/demo.wt/feat", "web")
    const made = await ownedWorktree(deps, "demo", "feat", { claim: "feed/1" })
    expect(made).toEqual({ path: "/w/demo.wt/feat" })
    expect(await on("feat")).toMatchObject({ owned: true, claim: "feed/1" })
    expect((await services.adapter.list("demo", made.path))[0]?.running).toBe(true)
  })

  it("reuses a leftover branch that has no unpushed commits", async () => {
    const { deps, on, twin } = world()
    twin.addWorktree("demo", "feat")
    twin.leave("demo", "feat")
    const made = await ownedWorktree(deps, "demo", "feat")
    expect(made.path).toBe("/w/demo.wt/feat")
    expect(await on("feat")).toMatchObject({ owned: true })
  })

  it("does not take a leftover branch with unpushed commits", async () => {
    const { deps, twin } = world()
    twin.addWorktree("demo", "feat")
    twin.commit("demo", "feat")
    twin.leave("demo", "feat")
    await expect(ownedWorktree(deps, "demo", "feat")).rejects.toThrow("a branch named feat exists")
  })

  it("takes a free worktree to reuse as it is: no create, no new owned mark", async () => {
    const { deps, on, twin } = world()
    const path = twin.addWorktree("demo", "feat")
    expect(await ownedWorktree(deps, "demo", "feat", { reuse: path, claim: "feed/1" })).toEqual({
      path,
    })
    expect(await on("feat")).toMatchObject({ claim: "feed/1" })
    expect((await on("feat"))?.owned).toBeUndefined()
  })

  it("answers why the services did not come up, with the path", async () => {
    const { deps, services } = world()
    services.define("/w/demo.wt/feat", "web", { fails: "port taken" })
    const made = await ownedWorktree(deps, "demo", "feat")
    expect(made.path).toBe("/w/demo.wt/feat")
    expect(made.failure).toContain("web")
  })
})

describe("userView", () => {
  it("gives a worktree that moved to gtd/<b> the claim and owned mark of <b>, shown as <b>", async () => {
    const { deps, on, twin } = world()
    await ownedWorktree(deps, "demo", "feat", { claim: "feed/1" })
    twin.rename("demo", "feat", "gtd/feat")
    expect(await on("gtd/feat")).toMatchObject({
      foreground: "feat",
      claim: "feed/1",
      owned: true,
    })
    expect(worktreeOn(await deps.worktrees.list("demo"), "feat")?.branch).toBe("gtd/feat")
  })

  it("keeps an owned worktree made before the upgrade owned: the mark on <b>, the worktree on gtd/<b>", async () => {
    const { on, twin } = world()
    twin.addWorktree("demo", "feat")
    twin.own("demo", "feat")
    twin.rename("demo", "feat", "gtd/feat")
    expect((await on("gtd/feat"))?.owned).toBe(true)
  })

  it("leaves a gtd/<b> worktree whose <b> is no branch as the adapter lists it", async () => {
    const { on, twin } = world()
    twin.addWorktree("demo", "gtd/solo")
    expect(await on("gtd/solo")).not.toHaveProperty("foreground")
  })
})

describe("titledTerminal", () => {
  const opened = async (
    settings: Parameters<typeof titledTerminal>[2],
    description?: string,
  ): Promise<unknown> => {
    const path = "/w/demo.wt/feat"
    const worktrees: WorktreesAdapter = {
      projects: async () => [],
      list: async () => [
        {
          path,
          branch: "feat",
          head: "abc",
          main: false,
          integrated: false,
          ...(description === undefined ? {} : { description }),
        },
      ],
    }
    const given: unknown[] = []
    const terminal: TerminalAdapter = {
      run: async (...args) => {
        given.push(args[4])
        return "pane"
      },
      status: async () => undefined,
      close: async () => {},
    }
    await titledTerminal(terminal, worktrees, settings).run("demo", path, ["true"], {})
    return given[0]
  }

  it("titles the pane with the worktree's description and opens it on the rex server of the project's machine", async () => {
    const machines = { mbp: { ssh: "me@mbp", rex: "unix:///mbp", maxDrives: 2 } }
    const spaces = { work: { machine: "mbp" } }
    expect(
      await opened(
        () => ({ machines, spaces, projects: { demo: { space: "work" } } }),
        "Add signup",
      ),
    ).toEqual({
      title: "Add signup",
      space: { name: "work", machine: "mbp", rex: "unix:///mbp" },
    })
  })

  it("opens a pane on the space's own rex server when it has one", async () => {
    const machines = { mbp: { ssh: "me@mbp", rex: "unix:///mbp" } }
    const projects = { demo: { space: "work" } }
    expect(
      await opened(() => ({
        machines,
        spaces: { work: { machine: "mbp", rex: "unix:///work" } },
        projects,
      })),
    ).toEqual({ space: { name: "work", machine: "mbp", rex: "unix:///work" } })
  })

  it("opens a pane of a project without a space on the box's rex server", async () => {
    expect(await opened(() => ({ machines: { box: { rex: "unix:///box" } } }))).toEqual({
      space: { name: "gtd:box", machine: "box", rex: "unix:///box" },
    })
  })

  it("gives neither without a description or a configured box", async () => {
    expect(await opened(() => ({}))).toEqual({})
  })
})
