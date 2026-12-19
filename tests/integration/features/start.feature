@inmem
Feature: gtd start — start a workflow by name

  `gtd start <name> [--param k=v]` starts a new process on the workflow of that
  name, its settings pinned by `--param`. Bare `gtd start` lists what it can
  start. A workflow takes no positional args.

  Background:
    Given a test project
    And a gtd config file at "gtd.config.ts" with:
      """
      import { workflow } from "@pmelab/gtd/flows"

      export default async ({ human, scope }) => scope({}, async ({ agent }) => {
        await human("idle", "go")
        await agent("building", "Build it.")
      })

      export const hotfix = workflow(
        async ({ scope }) => scope({}, async ({ agent }) => {
          await agent("patch", "Patch it.")
        }),
        { params: { ticket: "", depth: "shallow" } },
      )

      export const review = workflow(
        async ({ scope }) => scope({}, async ({ agent }) => {
          await agent("reviewing", "Review it.")
        }),
        { params: { prNumber: "", mode: "fast" }, required: ["prNumber"], checks: { prNumber: "number", mode: ["fast", "slow"] } },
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

  Scenario: gtd start <workflow> starts it, pinning --param settings
    When I run gtd with args "start hotfix --param ticket=T-1 --param depth=deep"
    Then it succeeds
    And the last commit subject is "gtd(human): patch"
    And the last commit body contains "Gtd-Workflow: hotfix"
    And the last commit body contains "Gtd-Param: ticket=T-1"
    And the last commit body contains "Gtd-Param: depth=deep"

  Scenario: a workflow with a required setting starts once --param gives it
    When I run gtd with args "start review --param prNumber=123"
    Then it succeeds
    And the last commit body contains "Gtd-Param: prNumber=123"

  Scenario: a workflow with a required parameter stops the start without it, naming --param
    Given I record the commit count
    When I run gtd with args "start review"
    Then the exit code is 2
    And stderr contains "parameter \"prNumber\" is required — pass --param prNumber=<value>"
    And the commit count is unchanged

  Scenario: a parameter that fails its check stops the start
    Given I record the commit count
    When I run gtd with args "start review --param prNumber=abc"
    Then the exit code is 2
    And stderr contains "parameter \"prNumber\" must be a number; got \"abc\""
    And the commit count is unchanged

  Scenario: a parameter outside its allowed values stops the start
    When I run gtd with args "start review --param prNumber=1 --param mode=medium"
    Then the exit code is 2
    And stderr contains "parameter \"mode\" must be one of fast, slow; got \"medium\""

  Scenario: a --param the workflow does not declare is a usage error
    Given I record the commit count
    When I run gtd with args "start hotfix --param nope=1"
    Then the exit code is 2
    And stdout is empty
    And stderr contains "gtd start hotfix: --param name(s) not declared by this workflow: nope"
    And the commit count is unchanged

  Scenario Outline: the removed spellings are usage errors
    When I run gtd with args "<args>"
    Then the exit code is 2
    And stderr contains "<message>"

    Examples:
      | args               | message                                         |
      | --workflow hotfix  | --workflow is only valid for `gtd workspace now` |
      | door patch T-1     | unknown command 'door'                          |
      | doors              | unknown command 'doors'                         |
      | install            | unknown command 'install'                       |

  Scenario: an unknown name is a usage error pointing at the list
    Given I record the commit count
    When I run gtd with args "start release"
    Then the exit code is 2
    And stdout is empty
    And stderr contains "gtd start release: no workflow is named \"release\" — run `gtd start` to list them"
    And the commit count is unchanged

  Scenario: positional args after a workflow name are refused, pointing at --param
    Given I record the commit count
    When I run gtd with args "start review 123"
    Then the exit code is 2
    And stderr contains "gtd start review: too many arguments — a workflow takes none — pass settings with --param <name>=<value>; got: 123"
    And the commit count is unchanged

  Scenario: --param with no name is a usage error
    When I run gtd with args "start --param ticket=T-1"
    Then the exit code is 2
    And stderr contains "gtd start: --param needs a <name>"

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
      gtd start hotfix --param ticket=T-9
      """
    Then it succeeds
    And the commit count increased by 1
    And the last commit body contains "Gtd-Param: ticket=T-9"

  Scenario: a config with nothing to start by name says so on stderr
    Given a gtd config file at "gtd.config.ts" with:
      """
      export default async ({ human }) => {
        await human("idle", "go")
      }
      """
    When I run gtd with args "start"
    Then it succeeds
    And stdout is empty
    And stderr contains "gtd start: this config exports no workflow besides its default"

  Scenario: a workflow that still passes doors is refused when the config loads, naming --param
    Given a gtd config file at "gtd.config.ts" with:
      """
      import { workflow } from "@pmelab/gtd/flows"

      export default async ({ human }) => {
        await human("idle", "go")
      }

      export const hotfix = workflow(
        async ({ scope }) => scope({}, async ({ agent }) => {
          await agent("patch", "Patch it.")
        }),
        { params: { ticket: "" }, doors: { patch: {} } },
      )
      """
    When I run gtd with args "start hotfix"
    Then it fails
    And stderr contains "\"doors\", which no longer exists"
    And stderr contains "--param"
