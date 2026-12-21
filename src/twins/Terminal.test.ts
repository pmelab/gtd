import { describe, expect, it } from "vitest"
import { terminalContract } from "../workspace-testkit/index.js"
import { inMemoryTerminal, inMemoryTerminalHarness } from "./Terminal.js"

describe("the in-memory terminal twin passes the terminal contract", () => {
  for (const contractCase of terminalContract(inMemoryTerminalHarness)) {
    it(contractCase.name, contractCase.run)
  }
})

describe("a stranded pane", () => {
  it("is neither alive, busy nor exited", async () => {
    const twin = inMemoryTerminal()
    const handle = await twin.adapter.run("proj", "/wt", ["gtd", "drive"], {})
    twin.panes()[0]!.busy = true
    twin.strand(handle)
    expect(await twin.adapter.status(handle)).toEqual({
      record: undefined,
      alive: false,
      busy: false,
      exit: null,
    })
  })

  it("wakes a watch with its handle", async () => {
    const twin = inMemoryTerminal()
    const handle = await twin.adapter.run("proj", "/wt", ["gtd", "drive"], {})
    const iterator = twin.adapter.watch!()[Symbol.asyncIterator]()
    try {
      const next = iterator.next()
      twin.strand(handle)
      expect(await next).toEqual({ done: false, value: handle })
    } finally {
      await iterator.return?.()
    }
  })
})
