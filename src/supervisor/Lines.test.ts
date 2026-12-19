import { PassThrough } from "node:stream"
import { expect, it } from "vitest"
import { eachLine } from "./Lines.js"

it("calls line for each newline-ended line across chunks, and ended at the end", async () => {
  const stream = new PassThrough()
  const lines: string[] = []
  const ended = new Promise<void>((resolve) =>
    eachLine(stream, (text) => lines.push(text), resolve),
  )
  stream.write("first\nsec")
  stream.write("ond\n\nthird\nunfinished")
  stream.end()
  await ended
  expect(lines).toEqual(["first", "second", "", "third"])
})
