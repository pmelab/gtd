@inmem
Feature: "vars" and "env" — the merged setting maps every workflow sees

  Pins the merged `vars` map: a workflow's own `defaults` option, overridden by
  a `GTD_<NAME>` environment variable — later wins, as of the process's start
  (it is pinned then). The `env` map layers the same way from `envDefaults`,
  but is read live on every call. Flow
  code reads the results through `vars` and `env`, for prompt text and for a
  step's `model` alike.

  Scenario: a workflow-declared "vars:" value renders into a prompt through `vars`
    Given a test project
    And a gtd config file at "gtd.config.ts" with:
      """
      import { params, workflow } from "@pmelab/gtd/flows"

      const defaults = { reviewer: "alice" }

      export default workflow(async ({ human, scope }) => scope({}, async ({ agent }) => {
        await human("idle", { message: "start" })
        await agent("working", `Assigned reviewer: ${params.reviewer}`)
      }), { params: defaults })
      """
    And a file "NOTE.md" with:
      """
      a note
      """
    And gtd lands "gtd(human): idle → working"
    And I run the pin beat
    When I run gtd next
    Then it succeeds
    And stdout contains "Assigned reviewer: alice"

  Scenario: a "GTD_" environment variable beats the workflow default
    Given a test project
    And a gtd config file at "gtd.config.ts" with:
      """
      import { params, workflow } from "@pmelab/gtd/flows"

      const defaults = { reviewer: "alice" }

      export default workflow(async ({ human, scope }) => scope({}, async ({ agent }) => {
        await human("idle", { message: "start" })
        await agent("working", `Assigned reviewer: ${params.reviewer}`)
      }), { params: defaults })
      """
    And a file "NOTE.md" with:
      """
      a note
      """
    And an environment variable "GTD_REVIEWER" set to "carol"
    And gtd lands "gtd(human): idle → working"
    And I run the pin beat
    When I run gtd next
    Then it succeeds
    And stdout contains "Assigned reviewer: carol"
    And stdout does not contain "alice"

  Scenario: an environment variable matching no declared var name is ignored, not introduced
    Given a test project
    And a gtd config file at "gtd.config.ts" with:
      """
      import { params } from "@pmelab/gtd/flows"

      export default async ({ human, scope }) => scope({}, async ({ agent }) => {
        await human("idle", { message: "start" })
        await agent("working", `Brand new: ${params.brandNew}`)
      })
      """
    And a file "NOTE.md" with:
      """
      a note
      """
    And gtd lands "gtd(human): idle → working"
    And I run the pin beat
    And an environment variable "GTD_BRANDNEW" set to "hello"
    When I run gtd next
    Then it succeeds
    And stdout does not contain "hello"

  Scenario: a "GTD_" variable overrides the workflow's own testCommand default
    Given a test project
    And a gtd config file at "gtd.config.ts" with:
      """
      import { params, workflow } from "@pmelab/gtd/flows"

      const defaults = { testCommand: "npm test" }

      export default workflow(async ({ human, run, scope }) => scope({}, async ({ agent }) => {
        await human("idle", { message: "start" })
        await agent("building", "build")
        await run("checking", `${params.testCommand} > .gtd/.check-output 2>&1`)
      }), { params: defaults })
      """
    And an environment variable "GTD_TESTCOMMAND" set to "echo overridden"
    And a file "NOTE.md" with:
      """
      a note
      """
    And gtd lands "gtd(human): idle → building"
    And I run the pin beat
    And a file "src/thing.ts" with:
      """
      export const thing = 1
      """
    And gtd lands "gtd(agent): building → checking"
    When I run gtd next
    Then it succeeds
    And stdout contains "echo overridden"
    And stdout does not contain "npm test >"

  Scenario: an agent step's "model" read from "vars" shows in "gtd next --json"
    Given a test project
    And a gtd config file at "gtd.config.ts" with:
      """
      import { params, workflow } from "@pmelab/gtd/flows"

      const defaults = { reviewModel: "opus" }

      export default workflow(async ({ human, scope }) => scope({}, async ({ agent }) => {
        await human("idle", { message: "start" })
        await scope({ model: params.reviewModel }, () => agent("working", "do the work"))
      }), { params: defaults })
      """
    And a file "NOTE.md" with:
      """
      a note
      """
    And gtd lands "gtd(human): idle → working"
    And I run the pin beat
    When I run gtd next with "--json"
    Then it succeeds
    And stdout contains "\"state\":\"working\""
    And stdout contains "\"model\":\"opus\""

  Scenario: a templated "model:" render failure fails "gtd next" the same way a content render failure would
    # The model expression throws (an undeclared var has no `.deeper`) the
    # moment replay reaches the step — here the default entry's first step,
    # so the very first read fails.
    Given a test project
    And a gtd config file at "gtd.config.ts" with:
      """
      import { params } from "@pmelab/gtd/flows"

      export default async ({ scope }) => {
        const nope = params.nope as unknown as { deeper: string }
        await scope({ model: nope.deeper }, ({ agent }) => agent("working", "do the work"))
      }
      """
    When I run gtd next
    Then it fails

  Scenario: "env" layers envDefaults, then "GTD_<NAME>", live on every call
    Given a test project
    And a gtd config file at "gtd.config.ts" with:
      """
      import { envSettings, workflow } from "@pmelab/gtd/flows"

      const envDefaults = { runner: "alice" }

      export default workflow(async ({ human, scope }) => scope({}, async ({ agent }) => {
        await human("idle", { message: "start" })
        await agent("working", `Runner: ${envSettings.runner}`)
      }), { envDefaults })
      """
    And a file "NOTE.md" with:
      """
      a note
      """
    And gtd lands "gtd(human): idle → working"
    And I run the pin beat
    When I run gtd next
    Then it succeeds
    And stdout contains "Runner: alice"
    Given a file "gtd.config.ts" with:
      """
      import { envSettings, workflow } from "@pmelab/gtd/flows"

      const envDefaults = { runner: "bob" }

      export default workflow(async ({ human, scope }) => scope({}, async ({ agent }) => {
        await human("idle", { message: "start" })
        await agent("working", `Runner: ${envSettings.runner}`)
      }), { envDefaults })
      """
    When I run gtd next
    Then it succeeds
    And stdout contains "Runner: bob"
    Given an environment variable "GTD_RUNNER" set to "carol"
    When I run gtd next
    Then it succeeds
    And stdout contains "Runner: carol"
    And stdout does not contain "bob"
