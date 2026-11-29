@live
Feature: gtd drive runs a real process against a claude on PATH

  The bundled binary, a real repository, a real shell and a `claude` stand-in
  on PATH: `gtd drive` lands the opening beat, hands over to the pin, runs the
  agent turn and lands it, and exits 0 once the process is idle: the finished process is in the history.

  Scenario: gtd drive runs a process from start to idle
    Given a test project
    And a gtd config file at "gtd.config.ts" with:
      """
      import { agent, human } from "@pmelab/gtd/flows"

      export default async () => {
        await human("idle", { message: "write .gtd/NEXT.md to start" })
        await agent("build", "Build it.")
      }
      """
    And a file ".gtd/NEXT.md" with:
      """
      build it
      """
    And a claude stand-in on PATH that writes "built" into "out.txt"
    When I run gtd with "drive"
    Then it succeeds
    And stdout contains "write .gtd/NEXT.md to start"
    When I run gtd with "history list"
    Then stdout contains "gtd(human): idle → build"
