import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, it, vi } from "vitest"
import { supervisorLink } from "../platform/index.js"
import { serveLinks } from "./Links.js"

const cleanups: (() => unknown)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

it("ignores a released leg that reconnects after a restart, and takes its replacement", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gtd-links-"))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const serve = () =>
    serveLinks(
      dir,
      () => {},
      () => () => {},
    )
  const connect = (path: string, leg: string, title: string) => {
    const link = supervisorLink(path, "/w", leg)
    cleanups.push(link.close)
    link.send({ record: { state: "working", title } })
    return link
  }
  const first = await serve()
  const old = connect(first.path, "leg-1", "old")
  await vi.waitFor(() => expect(first.status("/w")?.record?.title).toBe("old"))
  first.release("/w", "leg-1")
  expect(first.status("/w")).toBeUndefined()
  await first.close()

  const second = await serve()
  cleanups.push(second.close)
  connect(second.path, "leg-2", "new")
  await vi.waitFor(() => expect(second.status("/w")?.record?.title).toBe("new"))
  // Longer than the first retries, so the old leg is back and reports.
  await new Promise((resolve) => setTimeout(resolve, 500))
  old.send({ record: { state: "working", title: "old again" } })
  await new Promise((resolve) => setTimeout(resolve, 50))
  expect(second.status("/w")?.record?.title).toBe("new")
})
