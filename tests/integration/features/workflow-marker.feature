@inmem
Feature: workflow() makes an exported function a workflow

  Every export of gtd.config.ts except `config` is a workflow, named by its
  export. An export that is not a function fails the load. `workflow()`'s options are the keys a factory build returns
  (`defaults`, `envDefaults`, `base`, `skills`, `access`,
  `summary`), checked the same way. The file-level exports of
  those names are gone: exporting one fails the load, naming the
  replacement.

  Background:
    Given a test project

  Scenario: a plain exported function is a startable workflow
    Given a gtd config file at "gtd.config.ts" with:
      """
      import { human } from "@pmelab/gtd/flows"

      export const x = async () => {
        await human("helping")
      }

      export default async () => {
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
      import { human } from "@pmelab/gtd/flows"

      export default async () => {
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
      import { human, settings, workflow } from "@pmelab/gtd/flows"

      export const hotfix = workflow(
        async () => {
          await human("fixing", `ticket ${settings.ticket}`)
        },
        { defaults: { ticket: "none" } },
      )

      export default async () => {
        await human("idle")
      }
      """
    When I run gtd with args "start hotfix --var ticket=T-1"
    Then it succeeds
    And I run the pin beat
    When I run gtd next
    Then it succeeds
    And stdout contains "ticket T-1"

  Scenario: workflow() options are checked like a factory build's
    Given a gtd config file at "gtd.config.ts" with:
      """
      import { human, workflow } from "@pmelab/gtd/flows"

      export default workflow(
        async () => {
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
      import { human } from "@pmelab/gtd/flows"

      export default async () => {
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
      import { human } from "@pmelab/gtd/flows"

      export default async () => {
        await human("idle")
      }

      export const <name> = <value>
      """
    When I run gtd next
    Then it fails
    And stderr contains "<name>: the \"<name>\" export is no longer read — pass it to the workflow it configures: `workflow(flow, { <name> })`, or the build a workflow factory returns"

    Examples:
      | name        | value                                 |
      | defaults    | { ticket: "none" }                    |
      | envDefaults | { testCommand: "npm test" }           |
      | skills      | { build: ["tdd"] }                    |
      | access      | { build: { write: [] } }              |
      | summary     | () => "summary"                       |
      | base        | () => undefined                       |
