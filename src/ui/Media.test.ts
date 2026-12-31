import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import * as http from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect } from "effect"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { gateHandler, UiListener, type UiHostOps } from "./index.js"
import { liveReadMedia } from "./Media.js"

// More than two of the chunks a file is read in.
const VIDEO = Buffer.from(Array.from({ length: 2_500_000 }, (_, i) => (i * 7 + (i >> 8)) % 256))

let dir: string
let root: string

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "gtd-media-")))
  root = join(dir, "wt")
  mkdirSync(join(root, "shots"), { recursive: true })
  writeFileSync(join(root, "shots/v.mp4"), VIDEO)
  writeFileSync(join(root, "shots/small.png"), "0123456789")
})

afterEach(() => rmSync(dir, { recursive: true, force: true }))

const handler = (host: Pick<UiHostOps, "readMedia"> = { readMedia: liveReadMedia }) =>
  gateHandler({
    root,
    host: host as UiHostOps,
    endpoint: "/p/w/gate/trpc",
    clientHtml: "<html><head></head></html>",
    readStep: () => Promise.reject(new Error("unused")),
    servedFile: async () => undefined,
  })

const get = (path: string, init: RequestInit = {}): Promise<Response> =>
  handler()(new Request(`http://x/p/w/gate/file/${path}`, init), () => {})

const range = (path: string, value: string): Promise<Response> =>
  get(path, { headers: { range: value } })

const bytesOf = async (response: Response): Promise<Buffer> =>
  Buffer.from(await response.arrayBuffer())

describe("a gate page's media route", () => {
  it.each([
    ["a.png", "image/png"],
    ["a.jpg", "image/jpeg"],
    ["a.jpeg", "image/jpeg"],
    ["a.gif", "image/gif"],
    ["a.webp", "image/webp"],
    ["a.mp4", "video/mp4"],
    ["a.webm", "video/webm"],
    ["a.mov", "video/quicktime"],
    ["A.PNG", "image/png"],
  ])("serves %s as %s", async (name, type) => {
    writeFileSync(join(root, name), "x")
    const response = await get(name)
    expect(response.status).toBe(200)
    expect(response.headers.get("content-type")).toBe(type)
    expect(await response.text()).toBe("x")
  })

  it("serves a whole file larger than one read", async () => {
    const response = await get("shots/v.mp4")
    expect(response.headers.get("accept-ranges")).toBe("bytes")
    expect(response.headers.get("content-length")).toBe(String(VIDEO.length))
    expect((await bytesOf(response)).equals(VIDEO)).toBe(true)
  })

  it("decodes the path", async () => {
    writeFileSync(join(root, "a #1.png"), "x")
    expect((await get("a%20%231.png")).status).toBe(200)
    expect((await get("%E0%A4%A.png")).status).toBe(404)
  })

  it("answers HEAD without a body", async () => {
    const response = await get("shots/small.png", { method: "HEAD" })
    expect(response.headers.get("content-length")).toBe("10")
    expect(await response.text()).toBe("")
  })

  it("refuses what is no media file inside the worktree", async () => {
    writeFileSync(join(dir, "secret.png"), "secret")
    writeFileSync(join(root, "notes.txt"), "secret")
    mkdirSync(join(root, "dir.png"))
    symlinkSync(join(dir, "secret.png"), join(root, "out.png"))
    symlinkSync(dir, join(root, "outdir"))
    symlinkSync(join(root, "notes.txt"), join(root, "disguised.png"))
    for (const path of [
      "..%2Fsecret.png",
      "shots%2F..%2F..%2Fsecret.png",
      "..%2F..%2Fetc%2Fpasswd",
      "/etc/passwd",
      join(dir, "secret.png"),
      join(root, "shots/small.png"),
      "out.png",
      "outdir/secret.png",
      "notes.txt",
      "disguised.png",
      "dir.png",
      "missing.png",
      "",
    ]) {
      expect([path, (await get(path)).status]).toEqual([path, 404])
    }
  })

  it("serves a link that stays inside the worktree", async () => {
    symlinkSync(join(root, "shots/small.png"), join(root, "in.png"))
    expect(await (await get("in.png")).text()).toBe("0123456789")
  })

  it.each([
    ["bytes=2-5", "bytes 2-5/10", "2345"],
    ["bytes=0-0", "bytes 0-0/10", "0"],
    ["bytes=7-", "bytes 7-9/10", "789"],
    ["bytes=-3", "bytes 7-9/10", "789"],
    ["bytes=-99", "bytes 0-9/10", "0123456789"],
    ["bytes=8-99", "bytes 8-9/10", "89"],
  ])("answers %s with 206", async (value, contentRange, body) => {
    const response = await range("shots/small.png", value)
    expect(response.status).toBe(206)
    expect(response.headers.get("content-range")).toBe(contentRange)
    expect(response.headers.get("content-length")).toBe(String(body.length))
    expect(await response.text()).toBe(body)
  })

  it("answers a range that spans several reads", async () => {
    const response = await range("shots/v.mp4", "bytes=100-2300000")
    expect((await bytesOf(response)).equals(VIDEO.subarray(100, 2_300_001))).toBe(true)
  })

  it.each(["bytes=10-", "bytes=-0"])("answers %s, past the end, with 416", async (value) => {
    const response = await range("shots/small.png", value)
    expect(response.status).toBe(416)
    expect(response.headers.get("content-range")).toBe("bytes */10")
  })

  it.each(["bytes=5-2", "bytes=-", "bytes=0-1,3-4", "lines=0-1"])(
    "ignores the range %s",
    async (value) => {
      const response = await range("shots/small.png", value)
      expect(response.status).toBe(200)
      expect(await response.text()).toBe("0123456789")
    },
  )

  it("breaks off when the file ends before its announced size", async () => {
    const shrunk: UiHostOps["readMedia"] = async (_root, _path, _start, length) =>
      length === 0 ? { size: 10, base64: "" } : undefined
    const response = await handler({ readMedia: shrunk })(
      new Request("http://x/p/w/gate/file/a.png"),
      () => {},
    )
    await expect(response.text()).rejects.toThrow("changed while it was read")
  })

  it("reaches a client over HTTP, and outlives one that leaves early", async () => {
    const bound = await Effect.runPromise(
      Effect.gen(function* () {
        const listener = yield* UiListener
        return yield* listener.listen({ host: "127.0.0.1", port: 0, handler: handler() })
      }).pipe(Effect.provide(UiListener.Live)),
    )
    try {
      const request = (headers: http.OutgoingHttpHeaders): Promise<http.IncomingMessage> =>
        new Promise((resolve, reject) => {
          http
            .get(
              { port: bound.port, host: "127.0.0.1", path: "/p/w/gate/file/shots/v.mp4", headers },
              resolve,
            )
            .on("error", reject)
        })
      ;(await request({})).destroy()
      const response = await request({ range: "bytes=1000000-2200000" })
      expect(response.statusCode).toBe(206)
      const chunks: Buffer[] = []
      for await (const chunk of response) chunks.push(chunk as Buffer)
      expect(Buffer.concat(chunks).equals(VIDEO.subarray(1_000_000, 2_200_001))).toBe(true)
    } finally {
      bound.close()
    }
  })
})
