Feature: a lease hands a process to a leg, and a hand-back takes it back

  A lease commit (`gtd(check): leg → <machine>`) gives the process to one leg;
  the hand-back (`gtd(check): <machine> → leg`) closes it. Neither is a step:
  replay steps over both, and the process rests where it would without them.

  Background:
    Given a test project
    And a gtd config file at "gtd.config.ts" with:
      """
      export default async ({ human, scope }) => scope({}, async ({ agent }) => {
        await human("idle", "write NOTE.md to start a process")
        await agent("building", "build it")
      })
      """
    And the working tree is committed as "chore: gtd config"
    And a file "NOTE.md" with:
      """
      Build a thing.
      """
    And gtd lands "gtd(human): idle → building"
    And I run the pin beat
    And the working tree is committed with message:
      """
      gtd(check): leg → m1

      Gtd-Leg: {"kind":"lease","id":"leg-1","machine":"m1"}
      Gtd-Format: 7
      """

  @inmem
  Scenario: an open lease shows in gtd next and leaves the rest where it was
    When I run gtd with args "next --json=state"
    Then it succeeds
    And stdout contains "building"
    When I run gtd with args "next --json=lease"
    Then it succeeds
    And stdout contains "{\"id\":\"leg-1\",\"machine\":\"m1\"}"

  @inmem
  Scenario: a lease and its hand-back show in the step list and the history, and are no steps
    Given the working tree is committed with message:
      """
      gtd(check): m1 → leg

      Gtd-Leg: {"kind":"handback","id":"leg-1","machine":"m1"}
      Gtd-Format: 7
      """
    When I run gtd with args "next --json"
    Then it succeeds
    And stdout contains "\"state\":\"building\""
    And stdout does not contain "\"lease\""
    When I run gtd with args "history branch --json"
    Then it succeeds
    And stdout contains "\"actor\":\"check\",\"from\":\"leg\",\"to\":\"m1\""
    And stdout contains "\"actor\":\"check\",\"from\":\"m1\",\"to\":\"leg\""
    Given a file "src/a.ts" with:
      """
      export const a = 1
      """
    And gtd lands "gtd(agent): building → gtd:unpin"
    And I run the unpin beat
    When I run gtd with args "history show main"
    Then it succeeds
    And stdout contains "gtd(check): leg → m1"
    And stdout contains "gtd(check): m1 → leg"
    And stdout contains "gtd(agent): building → gtd:unpin"

  @inmem
  Scenario: a second lease while one is open is an error in the history
    Given the working tree is committed with message:
      """
      gtd(check): leg → m2

      Gtd-Leg: {"kind":"lease","id":"leg-2","machine":"m2"}
      Gtd-Format: 7
      """
    When I run gtd with args "next"
    Then it fails
    And stderr contains "leases the process to leg leg-2, but leg leg-1 still holds the lease"

  @inmem
  Scenario: a hand-back with no lease open is an error in the history
    Given the working tree is committed with message:
      """
      gtd(check): m1 → leg

      Gtd-Leg: {"kind":"handback","id":"leg-1","machine":"m1"}
      Gtd-Format: 7
      """
    And the working tree is committed with message:
      """
      gtd(check): m1 → leg

      Gtd-Leg: {"kind":"handback","id":"leg-1","machine":"m1"}
      Gtd-Format: 7
      """
    When I run gtd with args "next"
    Then it fails
    And stderr contains "hands leg leg-1 back, but no lease is open"

  @inmem
  Scenario: a hand-back from an earlier leg does not close the current lease
    Given the working tree is committed with message:
      """
      gtd(check): m1 → leg

      Gtd-Leg: {"kind":"handback","id":"leg-1","machine":"m1"}
      Gtd-Format: 7
      """
    And the working tree is committed with message:
      """
      gtd(check): leg → m2

      Gtd-Leg: {"kind":"lease","id":"leg-2","machine":"m2"}
      Gtd-Format: 7
      """
    And the working tree is committed with message:
      """
      gtd(check): m1 → leg

      Gtd-Leg: {"kind":"handback","id":"leg-1","machine":"m1"}
      Gtd-Format: 7
      """
    When I run gtd with args "next"
    Then it fails
    And stderr contains "hands leg leg-1 on m1 back, but leg leg-2 on m2 holds the lease"

  @inmem
  Scenario: a hand-back naming another machine does not close the lease
    Given the working tree is committed with message:
      """
      gtd(check): m2 → leg

      Gtd-Leg: {"kind":"handback","id":"leg-1","machine":"m2"}
      Gtd-Format: 7
      """
    When I run gtd with args "next"
    Then it fails
    And stderr contains "hands leg leg-1 on m2 back, but leg leg-1 on m1 holds the lease"

  @inmem
  Scenario: a leg hands the process back after driving it to its end
    Given a file "src/a.ts" with:
      """
      export const a = 1
      """
    And gtd lands "gtd(agent): building → gtd:unpin"
    And I run the unpin beat
    And the working tree is committed with message:
      """
      gtd(check): m1 → leg

      Gtd-Leg: {"kind":"handback","id":"leg-1","machine":"m1"}
      Gtd-Format: 7
      """
    When I run gtd with args "next --json"
    Then it succeeds
    And stdout contains "\"state\":\"idle\""
    And stdout does not contain "\"lease\""
    Given a file "NOTE.md" with:
      """
      Build another thing.
      """
    And gtd lands "gtd(human): idle → building"
    And I run the pin beat
    When I run gtd with args "next --json=state"
    Then it succeeds
    And stdout contains "building"

  @inmem
  Scenario: after a finished process, its hand-back is no process in the history
    Given a file "src/a.ts" with:
      """
      export const a = 1
      """
    And gtd lands "gtd(agent): building → gtd:unpin"
    And I run the unpin beat
    And the working tree is committed with message:
      """
      gtd(check): m1 → leg

      Gtd-Leg: {"kind":"handback","id":"leg-1","machine":"m1"}
      Gtd-Format: 7
      """
    When I run gtd with args "history branch"
    Then it succeeds
    And stdout contains " finished "
    And stdout does not contain " underway "

  @inmem
  Scenario: the process after a hand-back starts at its own first commit
    Given a file "src/a.ts" with:
      """
      export const a = 1
      """
    And gtd lands "gtd(agent): building → gtd:unpin"
    And I run the unpin beat
    And the working tree is committed with message:
      """
      gtd(check): m1 → leg

      Gtd-Leg: {"kind":"handback","id":"leg-1","machine":"m1"}
      Gtd-Format: 7
      """
    Given a file "NOTE.md" with:
      """
      Build another thing.
      """
    And gtd lands "gtd(human): idle → building"
    And I mark the current commit as "second"
    And I run the pin beat
    And a file "src/b.ts" with:
      """
      export const b = 1
      """
    And gtd lands "gtd(agent): building → gtd:unpin"
    And I run the unpin beat
    And I mark the branch "gtd/main" tip as "tip"
    Then the history ref of "second" points at "tip"

  @inmem
  Scenario: a hand-back right after the closing commit closes the lease of that process
    Given a file "src/a.ts" with:
      """
      export const a = 1
      """
    And gtd lands "gtd(agent): building → gtd:unpin"
    And I run the unpin beat
    And the branch "gtd/main" is checked out
    And the working tree is committed with message:
      """
      gtd(check): m1 → leg

      Gtd-Leg: {"kind":"handback","id":"leg-1","machine":"m1"}
      Gtd-Format: 7
      """
    When I run gtd with args "next --json=state"
    Then it succeeds
    And stdout contains "idle"

  @inmem
  Scenario: a hand-back right after the closing commit must name the lease that was open
    Given a file "src/a.ts" with:
      """
      export const a = 1
      """
    And gtd lands "gtd(agent): building → gtd:unpin"
    And I run the unpin beat
    And the branch "gtd/main" is checked out
    And the working tree is committed with message:
      """
      gtd(check): m2 → leg

      Gtd-Leg: {"kind":"handback","id":"leg-1","machine":"m2"}
      Gtd-Format: 7
      """
    When I run gtd with args "next"
    Then it fails
    And stderr contains "hands leg leg-1 on m2 back, but leg leg-1 on m1 holds the lease"

  @inmem
  Scenario: a hand-back right after the closing commit fails when the process was handed back before
    Given the working tree is committed with message:
      """
      gtd(check): m1 → leg

      Gtd-Leg: {"kind":"handback","id":"leg-1","machine":"m1"}
      Gtd-Format: 7
      """
    Given a file "src/a.ts" with:
      """
      export const a = 1
      """
    And gtd lands "gtd(agent): building → gtd:unpin"
    And I run the unpin beat
    And the branch "gtd/main" is checked out
    And the working tree is committed with message:
      """
      gtd(check): m1 → leg

      Gtd-Leg: {"kind":"handback","id":"leg-1","machine":"m1"}
      Gtd-Format: 7
      """
    When I run gtd with args "next"
    Then it fails
    And stderr contains "hands leg leg-1 back, but no lease is open"
