import { describe, expect, it } from "vitest"
import * as published from "./index.js"

describe("@pmelab/gtd/flows", () => {
  it("publishes exactly the authoring surface, no engine-only name among it", () => {
    expect(Object.keys(published).sort()).toEqual(
      [
        "FLOWS_PROTOCOL",
        "FlowsProtocolError",
        "accessFor",
        "annotations",
        "agent",
        "answered",
        "applyScript",
        "changes",
        "changedRanges",
        "changesSince",
        "check",
        "checkScript",
        "codeChanges",
        "commit",
        "defineConfig",
        "defineWorkflow",
        "displayPath",
        "envSettings",
        "envSettingsOf",
        "glob",
        "head",
        "human",
        "judge",
        "judgeDiffShape",
        "kept",
        "mark",
        "matches",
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
        "run",
        "scope",
        "seamGate",
        "sectionBodies",
        "sections",
        "settings",
        "settingsOf",
        "ship",
        "showScript",
        "skillsFor",
        "start",
        "unanswered",
        "wait",
        "widgets",
        "workflow",
        "writeScript",
        "wrote",
      ].sort(),
    )
  })

  it("keeps ship as a deprecated alias of commit", () => {
    expect(published.ship).toBe(published.commit)
  })
})
