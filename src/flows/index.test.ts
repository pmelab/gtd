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
        "defineWorkflow",
        "displayPath",
        "envSettings",
        "envSettingsOf",
        "glob",
        "head",
        "judgeDiffShape",
        "kept",
        "mark",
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
        "sectionBodies",
        "sections",
        "settings",
        "settingsOf",
        "showScript",
        "start",
        "unanswered",
        "widgets",
        "workflow",
        "writeScript",
      ].sort(),
    )
  })
})
