@inmem
Feature: gtd drive passes the first gate of a run started with parameters

  A run that `gtd start` begins with a parameter set has what it needs: after
  its pin beat the driver lands the next gate without a press. A run started
  without parameters rests at that gate for a person, who writes the brief
  there.

  Background:
    Given a drive project with the workflow:
      """
      import { workflow } from "@pmelab/gtd/flows"

      export default workflow(async ({ human }) => {
        await human("idle", "start a process")
      })

      export const ticket = workflow(async ({ human }) => {
        await human("brief", "write the brief")
      }, { params: { key: "" } })
      """

  Scenario: a run started with a parameter goes past its pin without a press
    Given every drive project ran gtd with args "start ticket --param key=874"
    When every drive project runs gtd drive --proceed with its HEAD at once
    Then every drive process is idle

  Scenario: a run started without parameters rests at the gate after its pin
    Given every drive project ran gtd with args "start ticket"
    And I will press "q"
    When every drive project runs gtd drive --proceed with its HEAD at once
    Then the drive screen shows "write the brief"
    And gtd drive exits 130

  Scenario: two runs started with parameters at once both go past their pin
    Given another drive project with the same workflow
    And every drive project ran gtd with args "start ticket --param key=874"
    When every drive project runs gtd drive --proceed with its HEAD at once
    Then every drive process is idle
