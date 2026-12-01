@inmem
Feature: steering steps — a validator can stop a steering step that keeps failing

  gtd's own steering check does not end the retries. The workflow's validator
  sees its findings as `turn.steering` and may return `stop`.

  Background:
    Given a test project
    And a gtd config file at "gtd.config.ts" with:
      """
      import { stop } from "@pmelab/gtd/flows"

      export default async ({ human, scope }) => scope({}, async ({ agent }) => {
        await human("idle", { message: "write NOTE.md to start a process" })
        await agent("plan", "write the plan", {
          file: ".gtd/PLAN.md",
          widgets: ["single-select"],
          validate: async (turn) => turn.steering.length > 0 && turn.attempt >= 2 ? stop(turn.steering) : undefined,
        })
        await human("done", "finished")
      })
      """
    And the working tree is committed as "chore: gtd config"
    And a file "NOTE.md" with:
      """
      Build a thing.
      """
    And gtd lands "gtd(human): idle → plan"
    And I run the pin beat

  Scenario: a steering step that keeps failing is stopped by its validator
    Given a file ".gtd/PLAN.md" with:
      """
      # Plan

      ## 🔘 Where is the counter stored?

      Redis or memory?
      """
    When I run gtd land
    Then it succeeds
    When I run gtd next with "--json"
    Then stdout contains "a 🔘 widget needs its checkbox list"
    Given a file ".gtd/PLAN.md" with:
      """
      # Plan

      ## 🔘 Where is the counter stored?

      Still unsure.
      """
    When I run gtd land
    Then it succeeds
    And the last commit subject is "gtd(agent): plan → done"
