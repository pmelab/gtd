import { describe, expect, it } from "vitest"
import * as published from "./index.js"

describe("@pmelab/gtd/flows", () => {
  it("publishes exactly the authoring surface, no engine-only name among it", () => {
    expect(Object.keys(published).sort()).toEqual(
      [
        "FLOWS_PROTOCOL",
        "FlowsProtocolError",
        "answered",
        "bool",
        "many",
        "multiSelect",
        "reviewChecklist",
        "section",
        "singleSelect",
        "steeringFile",
        "applyScript",
        "changes",
        "changedRanges",
        "check",
        "checkScript",
        "defineConfig",
        "displayPath",
        "glob",
        "head",
        "judgeDiffShape",
        "moveScript",
        "numeric",
        "progressErrors",
        "quote",
        "read",
        "refuse",
        "removeScript",
        "requireProgress",
        "requireRevert",
        "restart",
        "restoreScript",
        "revertErrors",
        "revertScript",
        "seamGate",
        "params",
        "paramsOf",
        "showScript",
        "start",
        "stop",
        "workflow",
        "writeScript",
      ].sort(),
    )
  })
})
