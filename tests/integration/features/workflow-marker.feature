@inmem
Feature: workflow() makes an exported function a workflow

  Every export of gtd.config.ts except `config` is a workflow, named by its
  export. An export that is not a function fails the load. `workflow()`'s options are the keys a factory build returns
  (`defaults`, `envDefaults`, `base`),
  checked the same way. The file-level exports of
  those names are gone: exporting one fails the load, naming the
  replacement.

  Background:
    Given a test project

  Scenario: a plain exported function is a startable workflow
    Given a gtd config file at "gtd.config.ts" with:
      """
      export const x = async ({ human }) => {
        await human("helping")
      }

      export default async ({ human }) => {
        await human("idle")
      }
      """
    When I run gtd with args "start"
    Then it succeeds
    And stdout contains "x"
    When I run gtd with args "start x"
    Then it succeeds

  Scenario: an export that is not a function fails the load, naming it
    Given a gtd config file at "gtd.config.ts" with:
      """
      export default async ({ human }) => {
        await human("idle")
      }

      export const testCommand = "npm test"
      """
    When I run gtd next
    Then it fails
    And stderr contains "the \"testCommand\" export is not a function"

  Scenario: workflow() carries the settings a factory build declares
    Given a gtd config file at "gtd.config.ts" with:
      """
      import { params, workflow } from "@pmelab/gtd/flows"

      export const hotfix = workflow(
        async ({ human }) => {
          await human("fixing", `ticket ${params.ticket}`)
        },
        { params: { ticket: "none" } },
      )

      export default async ({ human }) => {
        await human("idle")
      }
      """
    When I run gtd with args "start hotfix --param ticket=T-1"
    Then it succeeds
    And I run the pin beat
    When I run gtd next
    Then it succeeds
    And stdout contains "ticket T-1"

  Scenario: workflow() options are checked like a factory build's
    Given a gtd config file at "gtd.config.ts" with:
      """
      import { workflow } from "@pmelab/gtd/flows"

      export default workflow(
        async ({ human }) => {
          await human("idle")
        },
        { defualts: {} },
      )
      """
    When I run gtd next
    Then it fails
    And stderr contains "workflow \"default\" has unknown option(s) \"defualts\""

  Scenario: a file-level steering export fails the load: a step's file is enough
    Given a gtd config file at "gtd.config.ts" with:
      """
      export default async ({ human }) => {
        await human("idle")
      }

      export const steering = { ".gtd/PLAN.md": "qa" }
      """
    When I run gtd next
    Then it fails
    And stderr contains "steering: the \"steering\" export is no longer read — a step's `file` is all gtd needs to know a steering file"

  Scenario Outline: a file-level <name> export fails the load, naming its replacement
    Given a gtd config file at "gtd.config.ts" with:
      """
      export default async ({ human }) => {
        await human("idle")
      }

      export const <name> = <value>
      """
    When I run gtd next
    Then it fails
    And stderr contains "<name>: the \"<name>\" export is no longer read — pass it to the workflow it configures: `workflow(flow, { <target> })`"

    Examples:
      | name        | target      | value                                 |
      | defaults    | params      | { ticket: "none" }                    |
      | envDefaults | env         | { testCommand: "npm test" }           |
      | base        | base        | () => undefined                       |

  Scenario: a file-level summary export fails the load as removed
    Given a gtd config file at "gtd.config.ts" with:
      """
      export default async ({ human }) => {
        await human("idle")
      }

      export const summary = () => "summary"
      """
    When I run gtd next
    Then it fails
    And stderr contains "summary: the \"summary\" export was removed — see docs/configuration.md#a-closing-prompt-from-landings"
