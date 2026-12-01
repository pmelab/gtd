@inmem
Feature: gtd next --json — an agent turn that changes nothing

  A no-change agent turn completes its step like any other; `gtd next --json`
  never reports `kind: "stalled"` for it.

  Background:
    Given a test project
    And a gtd config file at "gtd.config.ts" with:
      """
      export default async ({ human, run, scope }) => scope({}, async ({ agent }) => {
        await human("idle", "write NOTE.md to start a process")
        await agent(
          "working",
          "Build the package described below: write src/calc.ts exporting add(a, b).",
        )
        await run("checking", "true")
      })
      """
    And a commit "chore: add README.md" that adds "README.md" with:
      """
      # a project
      """
  Scenario: the beat before the agent turn reports no stall
    Given a file "NOTE.md" with:
      """
      Build a calculator.
      """
    And gtd lands "gtd(human): idle → working"
    And I run the pin beat
    When I run gtd next with "--json"
    Then it succeeds
    And stdout does not contain "stalled"

  Scenario: an empty agent turn commits its C target — never stalled
    Given a gtd config file at "gtd.config.ts" with:
      """
      export default async ({ human, run, scope }) => scope({}, async ({ agent }) => {
        await human("idle", "write NOTE.md to start a process")
        await agent(
          "working",
          "Build the package described below: write src/calc.ts exporting add(a, b).",
        )
        await run("checking", "true")
      })
      """
    And a file "NOTE.md" with:
      """
      Build a calculator.
      """
    And gtd lands "gtd(human): idle → working"
    And I run the pin beat
    When I run gtd land
    Then it succeeds
    And the last commit subject is "gtd(agent): working → checking"
    When I run gtd next with "--json"
    Then it succeeds
    And stdout does not contain "stalled"

  Scenario: a script rest's clean step is still a plain no-op — never an attempt, never stalled
    Given a gtd config file at "gtd.config.ts" with:
      """
      import { changes } from "@pmelab/gtd/flows"

      export default async ({ human, run, scope }) => scope({}, async ({ agent }) => {
        await human("idle", "write NOTE.md to start a process")
        for (;;) {
          await agent(
            "working",
            "Build the package described below: write src/calc.ts exporting add(a, b).",
          )
          do {
            await run("checking", "true")
          } while (!changes({ paths: "FEEDBACK.md" }).some((c) => c.status === "added"))
        }
      })
      """
    And a file "NOTE.md" with:
      """
      Build a calculator.
      """
    And gtd lands "gtd(human): idle → working"
    And I run the pin beat
    And a file "src/calc.ts" with:
      """
      export const add = (a, b) => a + b
      """
    And gtd lands "gtd(agent): working → checking"
    When I run gtd land
    Then it settles
    And stdout contains "nothing to do at \"checking\""
    And the last commit subject is "gtd(agent): working → checking"
    When I run gtd next with "--json"
    Then it succeeds
    And stdout does not contain "stalled"

  Scenario: a message rest's clean step is still a plain no-op — never an attempt, never stalled
    When I run gtd land
    Then it succeeds
    And stdout contains "nothing to do at \"idle\""
    And the last commit subject is "chore: add README.md"
    When I run gtd next with "--json"
    Then it succeeds
    And stdout does not contain "stalled"
