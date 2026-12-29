@inmem
Feature: gtd drive drives a leased process only as the leg that holds the lease

  While a lease is open, only the driver of the leg it names drives the
  process: the supervisor names that leg in `GTD_LEG`. A driver without it
  stops. After the hand-back, any driver drives again.

  Background:
    Given a drive project with the workflow:
      """
      import { workflow } from "@pmelab/gtd/flows"

      export default workflow(async ({ human, scope }) => scope({}, async ({ agent }) => {
        await human("idle", "write .gtd/NEXT.md to start")
        await agent("build", "Build it.")
        await human("review", "read the result")
      }))
      """
    And the drive file ".gtd/NEXT.md" holds:
      """
      build it
      """
    And the agent writes "built" into "out.txt"
    And a driver stands at the gate
    And the drive repository is committed with message:
      """
      gtd(check): leg → m1

      Gtd-Leg: {"kind":"lease","id":"leg-1","machine":"m1"}
      Gtd-Format: 7
      """

  Scenario: a driver without the leased leg refuses to start
    When I run gtd drive
    Then gtd drive exits 1
    And the drive screen shows "this process is leased to leg leg-1 on m1"

  Scenario: a driver of another leg refuses to start
    Given the driver runs as leg "leg-2"
    When I run gtd drive
    Then gtd drive exits 1
    And the drive screen shows "this process is leased to leg leg-1 on m1"

  Scenario: the driver of the leased leg starts
    Given the driver runs as leg "leg-1"
    When I run gtd drive
    Then the drive process is idle

  Scenario: after the hand-back a driver without a leg starts again
    Given the drive repository is committed with message:
      """
      gtd(check): m1 → leg

      Gtd-Leg: {"kind":"handback","id":"leg-1","machine":"m1"}
      Gtd-Format: 7
      """
    When I run gtd drive
    Then the drive process is idle
