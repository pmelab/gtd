@inmem
Feature: gtd start — start a workflow by name

  `gtd start <name> [--var k=v]` starts a new process on the workflow of that
  name, its settings pinned by `--var`. Bare `gtd start` lists what it can
  start. A workflow takes no positional args.

  Background:
    Given a test project
    And a gtd config file at "gtd.config.ts" with:
      """
      import { refuse, settings, workflow } from "@pmelab/gtd/flows"

      export default async ({ human, scope }) => scope({}, async ({ agent }) => {
        await human("idle", { message: "go" })
        await agent("building", "Build it.")
      })

      export const hotfix = workflow(
        async ({ scope }) => scope({}, async ({ agent }) => {
          await agent("patch", "Patch it.")
        }),
        { defaults: { ticket: "", depth: "shallow" } },
      )

      export const review = workflow(
        async ({ scope }) => scope({}, async ({ agent }) => {
          if (settings.prNumber === "") refuse("gtd start review: needs a PR number — pass --var prNumber=<number>")
          await agent("reviewing", "Review it.")
        }),
        { defaults: { prNumber: "" } },
      )
      """
  Scenario: bare gtd start lists every workflow, writing nothing
    Given I record the commit count
    When I run gtd with args "start"
    Then it succeeds
    And stdout is:
      """
      workflow hotfix
      workflow review
      """
    And the commit count is unchanged

  Scenario: bare gtd start --json prints the list as one array of workflows
    When I run gtd with args "start --json"
    Then it succeeds
    And stdout contains "[{\"kind\":\"workflow\",\"name\":\"hotfix\"},{\"kind\":\"workflow\",\"name\":\"review\"}]"
    And stdout does not contain "door"

  Scenario: gtd start <workflow> starts it, pinning --var settings
    When I run gtd with args "start hotfix --var ticket=T-1 --var depth=deep"
    Then it succeeds
    And the last commit subject is "gtd(human): patch"
    And the last commit body contains "Gtd-Workflow: hotfix"
    And the last commit body contains "Gtd-Var: ticket=T-1"
    And the last commit body contains "Gtd-Var: depth=deep"

  Scenario: a workflow with a required setting starts once --var gives it
    When I run gtd with args "start review --var prNumber=123"
    Then it succeeds
    And the last commit body contains "Gtd-Var: prNumber=123"

  Scenario: a workflow with a required setting refuses to start without it, naming --var
    Given I record the commit count
    When I run gtd with args "start review"
    Then it fails
    And stderr contains "--var prNumber=<number>"
    And the commit count is unchanged

  Scenario: a --var the workflow does not declare is a usage error
    Given I record the commit count
    When I run gtd with args "start hotfix --var nope=1"
    Then the exit code is 2
    And stdout is empty
    And stderr contains "gtd start hotfix: --var name(s) not declared by this workflow: nope"
    And the commit count is unchanged

  Scenario Outline: the removed spellings are usage errors
    When I run gtd with args "<args>"
    Then the exit code is 2
    And stderr contains "<message>"

    Examples:
      | args               | message                      |
      | --workflow hotfix  | unknown option '--workflow'  |
      | door patch T-1     | unknown command 'door'       |
      | doors              | unknown command 'doors'      |
      | install            | unknown command 'install'    |

  Scenario: an unknown name is a usage error pointing at the list
    Given I record the commit count
    When I run gtd with args "start release"
    Then the exit code is 2
    And stdout is empty
    And stderr contains "gtd start release: no workflow is named \"release\" — run `gtd start` to list them"
    And the commit count is unchanged

  Scenario: positional args after a workflow name are refused, pointing at --var
    Given I record the commit count
    When I run gtd with args "start review 123"
    Then the exit code is 2
    And stderr contains "gtd start review: too many arguments — a workflow takes none — pass settings with --var <name>=<value>; got: 123"
    And the commit count is unchanged

  Scenario: --var with no name is a usage error
    When I run gtd with args "start --var ticket=T-1"
    Then the exit code is 2
    And stderr contains "gtd start: --var needs a <name>"

  Scenario: gtd start refuses while a process is already underway
    Given a file "NOTE.md" with:
      """
      a sketch
      """
    And I run gtd land
    And I record the commit count
    When I run gtd with args "start hotfix"
    Then it fails
    And stderr contains "gtd start hotfix: a process is already underway"
    And the commit count is unchanged

  Scenario: gtd start with a var makes the start itself
    Given I record the commit count
    When I run in the shell:
      """
      gtd start hotfix --var ticket=T-9
      """
    Then it succeeds
    And the commit count increased by 1
    And the last commit body contains "Gtd-Var: ticket=T-9"

  Scenario: a config with nothing to start by name says so on stderr
    Given a gtd config file at "gtd.config.ts" with:
      """
      export default async ({ human }) => {
        await human("idle", { message: "go" })
      }
      """
    When I run gtd with args "start"
    Then it succeeds
    And stdout is empty
    And stderr contains "gtd start: this config exports no workflow besides its default"

  Scenario: a workflow that still passes doors is refused when the config loads, naming --var
    Given a gtd config file at "gtd.config.ts" with:
      """
      import { workflow } from "@pmelab/gtd/flows"

      export default async ({ human }) => {
        await human("idle", { message: "go" })
      }

      export const hotfix = workflow(
        async ({ scope }) => scope({}, async ({ agent }) => {
          await agent("patch", "Patch it.")
        }),
        { defaults: { ticket: "" }, doors: { patch: {} } },
      )
      """
    When I run gtd with args "start hotfix"
    Then it fails
    And stderr contains "\"doors\", which no longer exists"
    And stderr contains "--var"
