@inmem
Feature: GTD_FLAG_* variables belong to feature flags, not to settings

  Background:
    Given a test project
    And a gtd config file at "gtd.config.ts" with:
      """
      import { workflow } from "@pmelab/gtd/flows"

      const defaults = { flag_beta: "off" }

      export default workflow(async ({ human, scope }) => scope({}, async ({ agent }) => {
        await human("idle", { message: "start" })
        await agent("working", "do the work")
      }), { params: defaults })

      export const working = workflow(async ({ scope }) => scope({}, async ({ agent }) => {
        await agent("working", "do the work")
      }), { params: defaults })
      """
    And a file "NOTE.md" with:
      """
      a note
      """
  Scenario: a flag_* setting loads and ignores a GTD_FLAG_* export
    Given an environment variable "GTD_FLAG_BETA" set to "on"
    When I run gtd land
    Then it succeeds
    And the last commit body contains "Gtd-Param: flag_beta=off"
