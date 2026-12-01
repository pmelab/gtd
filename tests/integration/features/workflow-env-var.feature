@inmem
Feature: "--param" pins parameters only

  Background:
    Given a test project
    And a gtd config file at "gtd.config.ts" with:
      """
      import { workflow } from "@pmelab/gtd/flows"

      const defaults = { route: "fast" }
      const env = { checker: "make check" }

      export default workflow(async ({ human }) => {
        await human("idle", { message: "start" })
      }, { params: defaults, env })

      export const working = workflow(async ({ scope }) => scope({}, async ({ agent }) => {
        await agent("working", "do the work")
      }), { params: defaults, env })
      """

  Scenario: "--param" naming an environment setting is a usage error
    When I run gtd with args "start working --param checker=true"
    Then the exit code is 2
    And stderr contains "pins parameters only"
    And stderr contains "set it as a workflow option in gtd.config.ts"

  Scenario: "--param" naming an undeclared setting is a usage error too
    When I run gtd with args "start working --param nonsense=true"
    Then the exit code is 2
    And stderr contains "not declared by this workflow"

  Scenario: "--param" naming a process setting is pinned
    When I run gtd with args "start working --param route=slow"
    Then it succeeds
    And the last commit body contains "Gtd-Param: route=slow"
