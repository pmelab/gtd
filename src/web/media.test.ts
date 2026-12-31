import { describe, expect, it } from "vitest"
import { isVideo, mediaRoute, mediaSrc } from "./media.js"

const base = { route: mediaRoute("/portal/plan/gate/trpc"), filePath: ".gtd/UI_REVIEW.md" }

describe("mediaSrc", () => {
  it.each([
    ["ui-review/a.png", "/portal/plan/gate/file/.gtd/ui-review/a.png"],
    ["./ui-review/a b.png", "/portal/plan/gate/file/.gtd/ui-review/a%20b.png"],
    ["../docs/v.mp4#t=5", "/portal/plan/gate/file/docs/v.mp4#t=5"],
  ])("resolves %s against the folder of the shown file", (src, url) => {
    expect(mediaSrc(src, base)).toBe(url)
  })

  it("resolves against a folder whose name needs escaping", () => {
    expect(mediaSrc("a.png", { ...base, filePath: "a #1/x.md" })).toBe(
      "/portal/plan/gate/file/a%20%231/a.png",
    )
  })

  it.each(["https://example.com/a.png", "//example.com/a.png", "/a.png", "http://["])(
    "keeps %s, which is not relative",
    (src) => {
      expect(mediaSrc(src, base)).toBe(src)
    },
  )

  it("gives nothing for a path out of the worktree", () => {
    expect(mediaSrc("../../etc/passwd.png", base)).toBeUndefined()
  })

  it("keeps every source without a media route", () => {
    expect(mediaSrc("a.png", undefined)).toBe("a.png")
  })
})

describe("isVideo", () => {
  it("tells a video by its extension", () => {
    expect(["a.mp4", "a.WEBM", "a.mov?v=1", "a.mp4#t=5"].filter(isVideo)).toHaveLength(4)
    expect(["a.png", "mp4", "a.mp4.png"].filter(isVideo)).toEqual([])
  })
})
