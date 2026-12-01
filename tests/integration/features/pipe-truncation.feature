@live
Feature: A large prompt survives its exit through a pipe

  `nodeCliIo.exit` used to call `process.exit(code)` right after
  `process.stdout.write(chunk)`. Whenever stdout is a pipe — the normal case,
  since the whole protocol is a driver piping gtd's output into a shell — that
  write is asynchronous, and `process.exit` tears the process down before Node
  drains whatever is still queued in its internal buffer. A prompt small
  enough to fit inside the OS pipe buffer (64 KiB on Linux, smaller on macOS)
  never exercises this: the write completes synchronously and there is nothing
  left to discard. This scenario sizes the fixture well past that buffer and
  pipes `gtd next`'s output into a consumer that deliberately sleeps before
  reading, forcing the write to queue — then compares its byte count against
  the same command redirected straight to a file. `@live` only: the in-memory
  tier never spawns a real process or a real pipe for either half of that
  comparison.

  Scenario: gtd next's large prompt is not truncated when piped into a slow consumer
    Given a test project
    And a gtd config file at "gtd.config.ts" with:
      """
      import { read } from "@pmelab/gtd/flows"

      export default async ({ human, scope }) => scope({}, async ({ agent }) => {
        await human("idle", { message: "write .gtd/NEXT.md to start" })
        await agent("building", `Implement:\n${read(".gtd/NEXT.md") ?? ""}`)
      })
      """
    And a file ".gtd/NEXT.md" padded to at least 200000 bytes with a repeating line
    And gtd lands "gtd(human): idle → building"
    And I run the pin beat
    When I run gtd next redirected to a file and through a slow pipe
    Then it succeeds
    And the direct byte count exceeds 65536 bytes
    And the direct and piped byte counts are equal
