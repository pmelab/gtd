import { describe, expect, it } from "vitest"
import type { WorkspaceSettings } from "../workspace/index.js"
import { machineOf, placement, servedSpaces } from "./Machines.js"

const workspace: WorkspaceSettings = {
  box: "workbench",
  machines: {
    workbench: { rex: "unix:///box" },
    mbp: { rex: "unix:///mbp", maxDrives: 1, capabilities: ["xcode", "ios-device"] },
  },
  projects: {
    portal: {},
    any: { needs: [] },
    leyden: { needs: ["xcode"], workflows: { "device-install": { needs: ["ios-device"] } } },
  },
}

describe("placement", () => {
  it("places a project without needs on the box only", () => {
    expect(placement(workspace, "portal", "lean")).toEqual({
      needs: ["workbench"],
      machines: ["workbench"],
    })
  })

  it("places a project with empty needs on every machine", () => {
    expect(placement(workspace, "any", undefined).machines).toEqual(["workbench", "mbp"])
  })

  it("places leyden, which needs xcode, on mbp and not on the box", () => {
    expect(placement(workspace, "leyden", "lean")).toEqual({
      needs: ["xcode"],
      machines: ["mbp"],
    })
  })

  it("adds the needs of the process's workflow to the project's", () => {
    expect(placement(workspace, "leyden", "device-install")).toEqual({
      needs: ["xcode", "ios-device"],
      machines: ["mbp"],
    })
  })

  it("fits no machine when none has every need", () => {
    const settings = { ...workspace, projects: { p: { needs: ["xcode", "linux"] } } }
    expect(placement(settings, "p", undefined).machines).toEqual([])
  })

  it("names the bare box gtd:box in a config without machines", () => {
    expect(placement({}, "portal", undefined)).toEqual({
      needs: ["gtd:box"],
      machines: ["gtd:box"],
    })
  })
})

describe("box", () => {
  it("serves the projects without a space on the machine `box` names, though another one has no transport", () => {
    const settings: WorkspaceSettings = {
      box: "workbench",
      machines: { mbp: { rex: "unix:///mbp" }, workbench: { rex: "unix:///box" } },
    }
    expect(machineOf(settings, "portal")).toBe("workbench")
    expect(servedSpaces(settings).get("gtd:box")).toEqual({
      name: "gtd:box",
      machine: "workbench",
      rex: "unix:///box",
    })
  })

  it("is the first machine without ssh or command when `box` is absent", () => {
    const settings: WorkspaceSettings = {
      machines: { mbp: { ssh: "me@mbp", rex: "r" }, here: { rex: "unix:///here" } },
    }
    expect(machineOf(settings, "portal")).toBe("here")
  })
})
