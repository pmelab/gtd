@inmem
Feature: a steering file lands in its canonical form, and rewrapping it is no edit

  gtd rewraps a steering file's paragraphs when it lands. That rewrap never
  refuses a landing and never counts as a person's edit.

  Background:
    Given a test project
    And a gtd config file at "gtd.config.ts" with:
      """
      import { singleSelect, section, steeringFile } from "@pmelab/gtd/flows"

      const doc = steeringFile(".gtd/DOC.md", {
        sections: [section("Next step", singleSelect())],
      })

      export default async ({ human, scope }) => scope({}, async ({ agent }) => {
        await human("idle", "write NOTE.md to start a process")
        await agent("write", "write the doc")
        await human("gate", "read the doc", { file: doc })
        await human("done", "finished")
      })
      """
    And the working tree is committed as "chore: gtd config"
    And a file "NOTE.md" with:
      """
      Build a thing.
      """
    And gtd lands "gtd(human): idle → write"
    And I run the pin beat

  Scenario: an agent step leaves the next step's steering file in canonical form
    Given a file ".gtd/DOC.md" with:
      """
      # Next step

      This paragraph is far longer than eighty characters, so gtd wraps it when the agent's turn lands.

      ## 🔘 What now?

      - [ ] Ship it
      - [ ] Leave it open
      """
    When I run gtd land
    Then it succeeds
    And the last commit subject is "gtd(agent): write → gate"
    And the file ".gtd/DOC.md" reads:
      """
      # Next step

      This paragraph is far longer than eighty characters, so gtd wraps it when the
      agent's turn lands.

      ## 🔘 What now?

      - [ ] Ship it
      - [ ] Leave it open
      """
    And the git status is clean

  Scenario: a gate whose file has over-long lines lands on the first try
    Given a file ".gtd/DOC.md" with:
      """
      # Next step

      This paragraph is far longer than eighty characters, so gtd wraps it when the gate lands.

      ## 🔘 What now?

      - [ ] Ship it
      - [x] Leave it open
      """
    And the working tree is committed with message:
      """
      gtd(agent): write → gate

      Gtd-Step: write#1
      """
    When I run gtd land
    Then it succeeds
    And the last commit subject is "gtd(human): gate → done"
    And the file ".gtd/DOC.md" reads:
      """
      # Next step

      This paragraph is far longer than eighty characters, so gtd wraps it when the
      gate lands.

      ## 🔘 What now?

      - [ ] Ship it
      - [x] Leave it open
      """
    And the git status is clean

  Scenario: a landing that only rewraps the file is clean, not an edit
    Given a file ".gtd/DOC.md" with:
      """
      # Next step

      This paragraph is far longer than eighty characters, so gtd wraps it when the gate lands.

      ## 🔘 What now?

      - [ ] Ship it
      - [x] Leave it open
      """
    And the working tree is committed with message:
      """
      gtd(agent): write → gate

      Gtd-Step: write#1
      """
    And a file ".gtd/DOC.md" with:
      """
      # Next step

      This paragraph is far longer than eighty characters,
      so gtd wraps it when the gate lands.

      ## 🔘 What now?

      - [ ] Ship it
      - [x] Leave it open
      """
    When I run gtd land
    Then it succeeds
    And the last commit subject is "gtd(human): gate → done"
    And the git status is clean
