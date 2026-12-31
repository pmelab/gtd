import { open, realpath, stat } from "node:fs/promises"
import { extname, isAbsolute } from "node:path"
import type { MediaSlice, UiHostOps } from "./Ports.js"
import { resolveWithinRoot } from "./SafePath.js"

const MEDIA_TYPES: ReadonlyMap<string, string> = new Map([
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".gif", "image/gif"],
  [".webp", "image/webp"],
  [".mp4", "video/mp4"],
  [".webm", "video/webm"],
  [".mov", "video/quicktime"],
])

const mediaTypeOf = (path: string): string | undefined =>
  MEDIA_TYPES.get(extname(path).toLowerCase())

/** Bounds what one read holds in memory, and one line of the space protocol. */
const CHUNK_BYTES = 1024 * 1024

export const liveReadMedia = async (
  root: string,
  path: string,
  start: number,
  length: number,
): Promise<MediaSlice | undefined> => {
  const inside = resolveWithinRoot(root, path)
  if (inside === undefined) return undefined
  try {
    const real = await realpath(inside)
    // A link named `a.png` must not serve a file of another type. Opening a FIFO would block.
    if (mediaTypeOf(real) === undefined || !(await stat(real)).isFile()) return undefined
    const file = await open(real)
    try {
      const { size } = await file.stat()
      const buffer = Buffer.alloc(Math.max(0, Math.min(length, size - start)))
      const { bytesRead } = await file.read(buffer, 0, buffer.length, start)
      return { size, base64: buffer.subarray(0, bytesRead).toString("base64") }
    } finally {
      await file.close()
    }
  } catch {
    return undefined
  }
}

/** `end` is exclusive. A header that is not one byte range is ignored, as RFC 9110 allows. */
const rangeOf = (
  header: string | null,
  size: number,
): { readonly start: number; readonly end: number } | "unsatisfiable" | undefined => {
  const match = /^bytes=(?:(\d+)-(\d*)|-(\d+))$/.exec(header ?? "")
  if (match === null) return undefined
  const [, first, last, suffix] = match
  const start = suffix === undefined ? Number(first) : Math.max(0, size - Number(suffix))
  if (start >= size) return "unsatisfiable"
  const end = last ? Math.min(size, Number(last) + 1) : size
  return end > start ? { start, end } : undefined
}

const notFound = (): Response =>
  new Response("not found\n", { status: 404, headers: { "content-type": "text/plain" } })

const decoded = (path: string): string | undefined => {
  try {
    return decodeURIComponent(path)
  } catch {
    return undefined
  }
}

/** Answers a request for the image or video at `encodedPath`, relative to the worktree `root`. */
export const mediaResponse = async (
  host: Pick<UiHostOps, "readMedia">,
  root: string,
  encodedPath: string,
  request: Request,
): Promise<Response> => {
  const path = decoded(encodedPath)
  if (path === undefined || isAbsolute(path) || path.split("/").includes("..")) return notFound()
  const type = mediaTypeOf(path)
  if (type === undefined) return notFound()
  const found = await host.readMedia(root, path, 0, 0)
  if (found === undefined) return notFound()

  const { size } = found
  const range = rangeOf(request.headers.get("range"), size)
  if (range === "unsatisfiable") {
    return new Response(null, { status: 416, headers: { "content-range": `bytes */${size}` } })
  }
  const { start, end } = range ?? { start: 0, end: size }
  let at = start
  const body = new ReadableStream<Uint8Array>(
    {
      pull: async (controller) => {
        if (at >= end) return controller.close()
        const slice = await host.readMedia(root, path, at, Math.min(CHUNK_BYTES, end - at))
        const bytes = Buffer.from(slice?.base64 ?? "", "base64")
        // The content length is already sent: ending early must break the connection.
        if (bytes.length === 0) throw new Error(`${path} changed while it was read`)
        at += bytes.length
        controller.enqueue(new Uint8Array(bytes))
      },
    },
    { highWaterMark: 0 },
  )
  return new Response(request.method === "HEAD" ? null : body, {
    status: range === undefined ? 200 : 206,
    headers: {
      "content-type": type,
      "content-length": String(end - start),
      "accept-ranges": "bytes",
      // An agent rewrites a screenshot under the same name.
      "cache-control": "no-cache",
      "x-content-type-options": "nosniff",
      ...(range === undefined ? {} : { "content-range": `bytes ${start}-${end - 1}/${size}` }),
    },
  })
}
