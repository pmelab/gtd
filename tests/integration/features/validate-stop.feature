@inmem
Feature: validators — attempt, stop and human steps

  Scenario: stop resolves the step with the errors and the flow continues
    Given a test project
    And a gtd config file at "gtd.config.ts" with:
      """
      import { stop } from "@pmelab/gtd/flows"

      export default async ({ human, scope }) => scope({}, async ({ agent }) => {
        await human("idle", { message: "write NOTE.md to start a process" })
        const turn = await agent("work", "write src/a.ts", {
          validate: async ({ attempt }) => attempt >= 2 ? stop("giving up after " + attempt) : "try again",
        })
        await human("done", "stopped with: " + turn.errors?.join(","))
      })
      """
    And the working tree is committed as "chore: gtd config"
    And a file "NOTE.md" with:
      """
      Build a thing.
      """
    And gtd lands "gtd(human): idle → work"
    And I run the pin beat
    Given a file "src/a.ts" with:
      """
      export const a = 1
      """
    When I run gtd land
    Then it succeeds
    When I run gtd next with "--json"
    Then stdout contains "try again"
    Given a file "src/a.ts" with:
      """
      export const a = 2
      """
    When I run gtd land
    Then it succeeds
    When I run gtd next with "--json"
    Then stdout contains "stopped with: giving up after 2"

  Scenario: a rejected human turn rests at the retry showing the errors
    Given a test project
    And a gtd config file at "gtd.config.ts" with:
      """
      export default async ({ human }) => {
        await human("idle", { message: "write NOTE.md to start a process" })
        await human("review", {
          message: "write REVIEW.md",
          validate: async ({ changes }) =>
            changes.get("REVIEW.md")?.after?.includes("ok") ? undefined : "REVIEW.md must say ok",
        })
        await human("done", "finished")
      }
      """
    And the working tree is committed as "chore: gtd config"
    And a file "NOTE.md" with:
      """
      Build a thing.
      """
    And gtd lands "gtd(human): idle → review"
    And I run the pin beat
    Given a file "REVIEW.md" with:
      """
      nope
      """
    When I run gtd land
    Then it succeeds
    When I run gtd next with "--json"
    Then stdout contains "REVIEW.md must say ok"
    Given a file "REVIEW.md" with:
      """
      still nope
      """
    When I run gtd land
    Then it succeeds
    And the last commit body contains "Gtd-Step: review#2"
    Given a file "REVIEW.md" with:
      """
      ok
      """
    When I run gtd land
    Then it succeeds
    When I run gtd next with "--json"
    Then stdout contains "\"state\":\"done\""
