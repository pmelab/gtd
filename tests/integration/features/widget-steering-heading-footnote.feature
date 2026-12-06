@inmem
Feature: a footnote on a section heading comments on the whole section

  Headings are matched by their text without footnote markers, so a person
  can annotate a whole section at a gate whose file has a schema.

  Background:
    Given a test project
    And a gtd config file at "gtd.config.ts" with:
      """
      import { section, singleSelect, steeringFile } from "@pmelab/gtd/flows"

      const plan = steeringFile(".gtd/PLAN.md", { sections: [section("T1: Counter", singleSelect())] })

      export default async ({ human, scope }) => scope({}, async ({ agent }) => {
        await human("idle", "write NOTE.md to start a process")
        await agent("plan", "write the plan", { file: plan })
        await human("answer", "answer the plan", { file: plan })
        await human("done", "finished")
      })
      """
    And the working tree is committed as "chore: gtd config"
    And a file "NOTE.md" with:
      """
      Build a thing.
      """
    And gtd lands "gtd(human): idle → plan"
    And I run the pin beat
    And a file ".gtd/PLAN.md" with:
      """
      ## T1: Counter

      ## 🔘 Project

      - [ ] Portal
      - [ ] Shop
      """
    And gtd lands "gtd(agent): plan → answer"

  Scenario: a footnote marker on a declared heading still matches its section
    Given a file ".gtd/PLAN.md" with:
      """
      ## T1: Counter[^1]

      ## 🔘 Project

      - [ ] Portal
      - [ ] Shop

      [^1]: Split this ticket in two.
      """
    When I run gtd land
    Then it succeeds
    And the last commit subject is "gtd(human): answer → answer:revise"
