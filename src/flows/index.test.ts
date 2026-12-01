import { describe, expect, it } from "vitest"
import * as published from "./index.js"

describe("@pmelab/gtd/flows", () => {
  it("publishes exactly the authoring surface, no engine-only name among it", () => {
    expect(Object.keys(published).sort()).toEqual(
      [
        "FLOWS_PROTOCOL",
        "FlowsProtocolError",
        "annotations",
        "answered",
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
        "removeScript",
        "restoreScript",
        "revertErrors",
        "revertScript",
        "seamGate",
        "sectionBodies",
        "sections",
        "params",
        "paramsOf",
        "showScript",
        "start",
        "stop",
        "unanswered",
        "widgets",
        "workflow",
        "writeScript",
      ].sort(),
    )
  })
})
