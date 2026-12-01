import { describe, expect, it } from "vitest"
import * as published from "./index.js"

describe("@pmelab/gtd/flows", () => {
  it("publishes exactly the authoring surface, no engine-only name among it", () => {
    expect(Object.keys(published).sort()).toEqual(
      [
        "FLOWS_PROTOCOL",
        "FlowsProtocolError",
        "bool",
        "many",
        "multiSelect",
        "reviewChecklist",
        "section",
        "singleSelect",
        "steeringFile",
        "changes",
        "changedRanges",
        "defineConfig",
        "glob",
        "head",
        "read",
        "params",
        "paramsOf",
        "start",
        "stop",
        "workflow",
      ].sort(),
    )
  })
})
