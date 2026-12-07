@inmem
Feature: "--param" persistence across a whole process, pinned against the environment

  A `--param <name>=<value>` supplied at `gtd start <name>` is resolved with
  every other process setting (defaults, factory options, `--param`,
  `GTD_<NAME>`) and recorded as `Gtd-Param: <name>=<value>` trailers on the
  process's FIRST commit. Every later `gtd` call reads those trailers back, so
  a `GTD_<NAME>` exported afterwards does not change the running process.

  Background:
    Given a test project
    And a gtd config file at "gtd.config.ts" with:
      """
      import { params, workflow } from "@pmelab/gtd/flows"

      const defaults = { greeting: "hi" }

      const announce = ({ agent }) => agent("announcing", `Greeting: ${params.greeting}`)

      const work = ({ scope }) => scope({}, async ({ agent }) => {
        await agent("working", "do the work")
        await announce({ agent })
      })

      export default workflow(async (steps) => {
        await steps.human("idle", "start")
        await work(steps)
      }, { params: defaults })

      export const working = workflow(work, { params: defaults })

      export const announcing = workflow(({ scope }) => scope({}, announce), { params: defaults })
      """
  Scenario: a "--param" value supplied at start stays visible in a later turn's rendered prompt
    When I run gtd with args "start working --param greeting=hello"
    Then it succeeds
    And the last commit subject is "gtd(human): working"
    And I run the pin beat
    Given a file "work-output.txt" with:
      """
      the agent's work
      """
    When I run gtd land
    Then it succeeds
    And the last commit subject is "gtd(agent): working → announcing"
    When I run gtd next
    Then it succeeds
    And stdout contains "Greeting: hello"

  Scenario: a "GTD_" environment variable exported after the start does not override the pinned "--param" value
    When I run gtd with args "start announcing --param greeting=hello"
    Then it succeeds
    And the last commit subject is "gtd(human): announcing"
    And I run the pin beat
    Given an environment variable "GTD_GREETING" set to "fromenv"
    When I run gtd next
    Then it succeeds
    And stdout contains "Greeting: hello"
    And stdout does not contain "Greeting: fromenv"

  Scenario: a "GTD_" environment variable present at the start is pinned along with the other process settings
    Given an environment variable "GTD_GREETING" set to "fromenv"
    When I run gtd with args "start announcing --param greeting=hello"
    Then it succeeds
    And the last commit body contains "Gtd-Param: greeting=fromenv"
    And I run the pin beat
    Given an environment variable "GTD_GREETING" set to "later"
    When I run gtd next
    Then it succeeds
    And stdout contains "Greeting: fromenv"

  Scenario: only the opening pin beat carries the parameters a driver passes the next gate on
    When I run gtd with args "start working --param greeting=hello"
    And I run gtd next with "--json"
    Then stdout contains "\"params\":{\"greeting\":\"hello\"}"
    When I run the pin beat
    And the file ".gtd/process.gtdpin" is deleted
    And I run gtd land
    And I run gtd next with "--json"
    Then stdout contains "\"pin\":\"add\""
    And stdout does not contain "\"params\""
