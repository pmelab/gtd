@inmem
Feature: signals — a fingerprint lands once per process

  gtd reads the fingerprints a process landed from its history, at any wait.

  Background:
    Given a test project
    And a gtd config file at "gtd.config.ts" with:
      """
      export default async ({ human, scope, wait }) => scope({}, async ({ agent }) => {
        await human("idle", "write NOTE.md to start a process")
        await agent("building", "build it")
        await wait("first", { kinds: ["review"] })
        await agent("fixing", "address the review")
        await wait("second", { kinds: ["review"] })
        await agent("fixing again", "address the next review")
      })
      """
    And the working tree is committed as "chore: gtd config"
    And a file "NOTE.md" with:
      """
      Build a thing.
      """
    And gtd lands "gtd(human): idle → building"
    And I run the pin beat
    And a file "src/built.ts" with:
      """
      export const built = 1
      """
    And gtd lands "gtd(agent): building → first"

  Scenario: a fingerprint landed at an earlier wait is not delivered at a later one
    When I run gtd with args "signal . review --fingerprint r1"
    Then it succeeds
    When I run gtd land
    And gtd lands "gtd(agent): fixing → second"
    And I run gtd with args "signal . review --fingerprint r1"
    Then stdout contains "was delivered to \"second\" already"

  Scenario: a fingerprint is delivered again to a new process on the same branch
    When I run gtd with args "signal . review --fingerprint r1"
    And I run gtd land
    And gtd lands "gtd(agent): fixing → second"
    And I run gtd with args "signal . review --fingerprint r2"
    And I run gtd land
    And gtd lands "gtd(agent): fixing again → gtd:unpin"
    And I run the unpin beat
    And a file "NOTE.md" with:
      """
      Build another thing.
      """
    And gtd lands "gtd(human): idle → building"
    And I run the pin beat
    And a file "src/built.ts" with:
      """
      export const built = 2
      """
    And gtd lands "gtd(agent): building → first"
    And I run gtd with args "signal . review --fingerprint r1"
    Then stdout contains "written to .gtd/SIGNAL.json"
