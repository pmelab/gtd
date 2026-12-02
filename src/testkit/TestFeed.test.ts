import { describe, expect, it } from "vitest"
import { feed } from "../workspace/index.js"
import { testFeed } from "./TestFeed.js"

const issues = feed({
  project: "portal",
  every: "5m",
  poll: async (ctx) => {
    const out = await ctx.exec(["gh", "issue", "list"])
    ctx.log(`found ${out.stdout.trim()}`)
    return out.stdout
      .trim()
      .split(",")
      .filter(Boolean)
      .map((n) => ({
        key: n,
        title: `Issue ${n}`,
        workflow: "feature",
        params: { issue: n },
      }))
  },
})

describe("testFeed", () => {
  it("shows the items a poll returns, in the order the feed ranks them", async () => {
    const run = testFeed(issues, { exec: () => ({ status: 0, stdout: "3,1\n", stderr: "" }) })

    const { items, failure, logs } = await run.poll()

    expect(failure).toBeUndefined()
    expect(logs).toEqual(["found 3,1"])
    expect(items).toEqual([
      { key: "3", title: "Issue 3", workflow: "feature", params: { issue: "3" } },
      { key: "1", title: "Issue 1", workflow: "feature", params: { issue: "1" } },
    ])
  })

  it("replaces the items with those of the next good poll", async () => {
    let stdout = "1,2"
    const run = testFeed(issues, { exec: () => ({ status: 0, stdout, stderr: "" }) })
    await run.poll()
    stdout = "2,4"

    expect((await run.poll()).items.map((i) => i.key)).toEqual(["2", "4"])
  })

  it("reports a throwing poll as the feed failing and keeps the last good poll", async () => {
    let fail = false
    const run = testFeed(issues, {
      exec: () => {
        if (fail) throw new Error("gh: not logged in")
        return { status: 0, stdout: "1", stderr: "" }
      },
    })
    await run.poll()
    fail = true

    const { items, failure } = await run.poll()

    expect(failure).toBe("gh: not logged in")
    expect(items.map((i) => i.key)).toEqual(["1"])
  })

  it("reports a malformed item as the feed failing", async () => {
    const broken = feed({
      project: "portal",
      every: "1m",
      poll: () => [{ key: "1", title: "", workflow: "x", params: {} }],
    })

    expect((await testFeed(broken).poll()).failure).toBe(
      "item 0: title: must be a non-empty string",
    )
  })

  it("reports params that are not strings as the feed failing", async () => {
    const broken = feed({
      project: "portal",
      every: "1m",
      poll: () => [{ key: "1", title: "One", workflow: "x", params: { n: 1 } } as never],
    })

    expect((await testFeed(broken).poll()).failure).toBe(
      "item 0: params: must be an object of strings",
    )
  })

  it("fails a poll that runs a command the test did not script", async () => {
    expect((await testFeed(issues).poll()).failure).toBe(
      "testFeed: no exec given for gh issue list",
    )
  })

  it("returns the signals of a poll beside its items", async () => {
    const run = testFeed(
      feed({
        project: "portal",
        every: "5m",
        poll: () => [
          { kind: "review", branch: "feat", fingerprint: "r1", data: { pr: 7 } },
          { key: "1", title: "One", workflow: "feature", params: {} },
        ],
      }),
    )
    const { items, signals, failure } = await run.poll()
    expect(failure).toBeUndefined()
    expect(items.map((i) => i.key)).toEqual(["1"])
    expect(signals).toEqual([
      { kind: "review", branch: "feat", fingerprint: "r1", data: { pr: 7 } },
    ])
  })

  it("fails a poll whose signal names no fingerprint", async () => {
    const run = testFeed(
      feed({
        project: "portal",
        every: "5m",
        poll: () => [{ kind: "review", branch: "feat" } as never],
      }),
    )
    expect((await run.poll()).failure).toContain("signal 0: fingerprint: is required")
  })
})
