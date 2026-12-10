import { describe, expect, it } from "vitest"
import { ambientFlagEnv } from "./Ports.js"

describe("ambientFlagEnv", () => {
  it("picks only GTD_FLAG_* keys", () => {
    expect(ambientFlagEnv({ GTD_FLAG_X: "1", PATH: "/bin", GTD_FLAG_U: undefined })).toEqual({
      GTD_FLAG_X: "1",
    })
  })
})
