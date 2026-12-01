@inmem
Feature: a workflow factory's build carries a summary

  A factory's build may return `summary`
  beside its flow, so `export default feature()` is a whole config. They are
  checked when the config loads, like every other build key.

  Background:
    Given a test project

  Scenario Outline: a build-carried <option> option is refused at load
    Given a gtd config file at "gtd.config.ts" with:
      """
      import { defineWorkflow } from "@pmelab/gtd/flows"

      const any = { "~standard": { version: 1, vendor: "test", validate: (value) => ({ value }) } }

      export default defineWorkflow(any, () => ({
        flow: async ({ human }) => { await human("idle") },
        <option>: {},
      }))()
      """
    When I run gtd next
    Then it fails
    And stderr contains "unknown option(s) \"<option>\""

    Examples:
      | option |
      | skills |
      | access |

  Scenario: a build-carried summary is what gtd summary prints
    Given a gtd config file at "gtd.config.ts" with:
      """
      import { defineWorkflow } from "@pmelab/gtd/flows"

      const any = { "~standard": { version: 1, vendor: "test", validate: (value) => ({ value }) } }

      const feature = defineWorkflow(any, () => ({
        flow: async ({ human, scope }) => scope({}, async ({ agent }) => {
          await human("idle", { message: "write NOTE.md to start a process" })
          await agent("building", "build it")
        }),
        summary: (it) => `Built summary for ${it.entryCommit}.`,
      }))

      export default feature()
      """
    And a file "NOTE.md" with:
      """
      Build a thing.
      """
    When I run gtd land
    Then it succeeds
    And I run the pin beat
    Given a file "src/a.ts" with:
      """
      export const a = 1
      """
    When I run gtd land
    Then it succeeds
    And the last commit subject is "gtd(agent): building → gtd:unpin"
    And I run the unpin beat
    And the current branch is "main"
    And the branch "gtd/main" tip subject is "gtd(check): gtd:unpin → idle"
    When I run gtd with args "summary"
    Then it succeeds
    And stdout contains "Built summary for"
