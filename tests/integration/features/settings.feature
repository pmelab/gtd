@inmem
Feature: process settings are pinned at process start, environment settings are read live

  A process setting (`defaults`, or a workflow factory's option) changes which step comes
  next, so it is resolved once and recorded as `Gtd-Var:` trailers in the
  process's first commit; later edits and `GTD_<NAME>` exports are ignored for
  the running process. An environment setting (`envDefaults`, or a factory option)
  only changes how a step runs on this machine, so it is read fresh on every
  call and never recorded.

  Background:
    Given a test project
    And a gtd config file at "gtd.config.ts" with:
      """
      import { envSettings, params, workflow } from "@pmelab/gtd/flows"

      const defaults = { route: "fast" }
      const envDefaults = { checker: "make check" }

      export default workflow(async ({ human, scope }) => scope({}, async ({ agent }) => {
        await human("idle", { message: "start" })
        await agent("working", "do the work")
        if (params.route === "fast") {
          await agent("fast", `fast lane, check with ${envSettings.checker}`)
        } else {
          await agent("slow", `slow lane, check with ${envSettings.checker}`)
        }
      }), { params: defaults, envDefaults })
      """
    And a file "NOTE.md" with:
      """
      a note
      """
  Scenario: the landing that starts an ordinary process carries every process setting as a Gtd-Var trailer
    When I run gtd land
    Then it succeeds
    And the last commit subject is "gtd(human): idle → working"
    And the last commit body contains "Gtd-Var: route=fast"
    And the last commit body does not contain "Gtd-Var: checker"

  Scenario: a process setting edited in gtd.config.ts mid-process does not re-route the process
    Given gtd lands "gtd(human): idle → working"
    And I run the pin beat
    And a file "gtd.config.ts" with:
      """
      import { envSettings, params, workflow } from "@pmelab/gtd/flows"

      const defaults = { route: "slow" }
      const envDefaults = { checker: "make check" }

      export default workflow(async ({ human, scope }) => scope({}, async ({ agent }) => {
        await human("idle", { message: "start" })
        await agent("working", "do the work")
        if (params.route === "fast") {
          await agent("fast", `fast lane, check with ${envSettings.checker}`)
        } else {
          await agent("slow", `slow lane, check with ${envSettings.checker}`)
        }
      }), { params: defaults, envDefaults })
      """
    And a file "work.txt" with:
      """
      done
      """
    When I run gtd land
    Then it succeeds
    And the last commit subject is "gtd(agent): working → fast"
    When I run gtd next
    Then it succeeds
    And stdout contains "fast lane"

  Scenario: a pinned value survives a GTD_<NAME> export
    Given gtd lands "gtd(human): idle → working"
    And I run the pin beat
    And an environment variable "GTD_ROUTE" set to "slow"
    And a file "work.txt" with:
      """
      done
      """
    When I run gtd land
    Then it succeeds
    And the last commit subject is "gtd(agent): working → fast"

  Scenario: a process setting set through GTD_<NAME> at the start is the one pinned
    Given an environment variable "GTD_ROUTE" set to "slow"
    When I run gtd land
    Then it succeeds
    And the last commit body contains "Gtd-Var: route=slow"

  Scenario: an environment setting edited in gtd.config.ts mid-process shows on the next step
    Given gtd lands "gtd(human): idle → working"
    And I run the pin beat
    And a file "work.txt" with:
      """
      done
      """
    And gtd lands "gtd(agent): working → fast"
    When I run gtd next
    Then it succeeds
    And stdout contains "check with make check"
    Given a file "gtd.config.ts" with:
      """
      import { envSettings, params, workflow } from "@pmelab/gtd/flows"

      const defaults = { route: "fast" }
      const envDefaults = { checker: "just check" }

      export default workflow(async ({ human, scope }) => scope({}, async ({ agent }) => {
        await human("idle", { message: "start" })
        await agent("working", "do the work")
        if (params.route === "fast") {
          await agent("fast", `fast lane, check with ${envSettings.checker}`)
        } else {
          await agent("slow", `slow lane, check with ${envSettings.checker}`)
        }
      }), { params: defaults, envDefaults })
      """
    When I run gtd next
    Then it succeeds
    And stdout contains "check with just check"

  Scenario: GTD_<NAME> overrides an environment setting on any call
    Given gtd lands "gtd(human): idle → working"
    And I run the pin beat
    And a file "work.txt" with:
      """
      done
      """
    And gtd lands "gtd(agent): working → fast"
    And an environment variable "GTD_CHECKER" set to "ci check"
    When I run gtd next
    Then it succeeds
    And stdout contains "check with ci check"

  Scenario: a multi-line process setting refuses the first landing, naming the setting
    Given a file "gtd.config.ts" with:
      """
      import { envSettings, params, workflow } from "@pmelab/gtd/flows"

      const defaults = { route: "fast\nslow" }
      const envDefaults = { checker: "make check" }

      export default workflow(async ({ human, scope }) => scope({}, async ({ agent }) => {
        await human("idle", { message: "start" })
        await agent("working", "do the work")
        if (params.route === "fast") {
          await agent("fast", `fast lane, check with ${envSettings.checker}`)
        } else {
          await agent("slow", `slow lane, check with ${envSettings.checker}`)
        }
      }), { params: defaults, envDefaults })
      """
    When I run gtd land
    Then it fails
    And stderr contains "process setting \"route\" spans several lines"

  Scenario: a first step that branches on a process setting fails to load, naming it
    Given a gtd config file at "gtd.config.ts" with:
      """
      import { params, workflow } from "@pmelab/gtd/flows"

      const defaults = { route: "fast" }

      export default workflow(async ({ human }) => {
        await human(params.route === "fast" ? "fast-idle" : "slow-idle")
      }, { params: defaults })
      """
    When I run gtd land
    Then it fails
    And stderr contains "reads the process setting \"route\""
    And the last commit subject is "chore: add gtd.config.ts"

  Scenario: a first step that reads an environment setting fails to load, naming it
    Given a gtd config file at "gtd.config.ts" with:
      """
      import { envSettings, workflow } from "@pmelab/gtd/flows"

      const envDefaults = { checker: "make check" }

      export default workflow(async ({ human }) => {
        await human("idle", { message: `check with ${envSettings.checker}` })
      }, { envDefaults })
      """
    When I run gtd land
    Then it fails
    And stderr contains "reads the environment setting \"checker\""
    And the last commit subject is "chore: add gtd.config.ts"

  Scenario: a workflow defaults key outside the setting-name rule is refused
    Given a gtd config file at "gtd.config.ts" with:
      """
      import { workflow } from "@pmelab/gtd/flows"

      const defaults = { "a=b": "1" }

      export default workflow(async ({ human }) => {
        await human("idle")
      }, { params: defaults })
      """
    When I run gtd land
    Then it fails
    And stderr contains "workflow \"default\" declares params \"a=b\", not a valid setting name"
    And the last commit subject is "chore: add gtd.config.ts"

  Scenario: a --param name outside the setting-name rule is a usage error
    When I run gtd with "start" and "working" and "--param" and "a b=1"
    Then it fails
    And stderr contains "--param \"a b\" is not a valid setting name"
    And the last commit subject is "chore: add gtd.config.ts"
