@inmem
Feature: a commit without gtd trailers on top of an unfinished process is refused

  gtd commits each step itself. A commit someone else makes on top of an
  unfinished process (a fix, a merge of the base branch) would hide the
  process: gtd would read the branch as a fresh process at the first step, and
  a workspace would end the run and delete its branch. gtd refuses instead,
  and tells the person to put the change back into the working tree and land.

  Background:
    Given a test project
    And a gtd config file at "gtd.config.ts" with:
      """
      export default async ({ human, scope }) => scope({}, async ({ agent }) => {
        await human("idle", "write NOTE.md to start a process", { file: "NOTE.md" })
        await agent("build", "build it")
        await human("review", "The tests stay red. Fix them or say what to do, then land.")
      })
      """
    And the working tree is committed as "chore: gtd config"
    And a file "NOTE.md" with:
      """
      Build a thing.
      """
    And gtd lands "gtd(human): idle → build"
    And I run the pin beat
    And a file "build.txt" with:
      """
      built
      """
    And gtd lands "gtd(agent): build → review"
    And I mark the current commit as "review"

  Scenario: a plain commit at a human step is refused
    Given a file "fix.txt" with:
      """
      fixed
      """
    And the working tree is committed as "fix: make the tests green"
    When I run gtd next
    Then it fails
    And stderr contains "a commit without gtd trailers sits on top of an unfinished process"
    And stderr contains the hash of "review"

  Scenario: an uncommitted change at a human step lands at that step
    Given a file "fix.txt" with:
      """
      fixed
      """
    When I run gtd land
    Then it succeeds
    And the last commit subject is "gtd(human): review → gtd:unpin"

  Scenario: a plain commit after the process finished starts nothing new
    Given gtd lands "gtd(human): review → gtd:unpin"
    And I run the unpin beat
    And a file "later.txt" with:
      """
      later
      """
    And the working tree is committed as "feat: later work"
    When I run gtd next
    Then it succeeds
