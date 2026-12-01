import { afterEach, describe, expect, it } from "vitest"
import { check } from "./helpers.js"
import { installContext, type FlowContext, type StepRequest } from "./internal.js"

afterEach(() => installContext(undefined))

const recording = () => {
  const requests: StepRequest[] = []
  installContext({
    step: async (request: StepRequest) => {
      requests.push(request)
    },
    head: () => "abcdef1234",
    changes: () => [],
    matches: (path: string, pattern: string) => path === pattern,
  } as unknown as FlowContext)
  return requests
}

describe("check()", () => {
  it("takes the report positionally and renders a run step", async () => {
    const requests = recording()
    expect(await check("suite", "npm test", ".gtd/FEEDBACK.md", { label: "Tests" })).toBe(true)
    expect(requests).toHaveLength(1)
    expect(requests[0]).toMatchObject({
      kind: "run",
      name: "suite",
      options: { label: "Tests" },
    })
  })

  it("derives the step's name from the calling function when none is given", async () => {
    const requests = recording()
    const suite = async () => check("npm test", ".gtd/FEEDBACK.md")
    await suite()
    await suite()
    expect(requests.map((r) => ("name" in r ? r.name : ""))).toEqual([
      "suite:check",
      "suite:check-2",
    ])
  })
})
