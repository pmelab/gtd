@inmem
Feature: review pointers and coverage are checked against `since`

  A steering schema's `reviewChecklist({ since, coverage })` part checks that
  every 🔍 pointer lies in the change since `since`, and, with `coverage`,
  that every changed range is listed. A step with no schema checks neither.

  Scenario: a steering step with no validator accepts a pointer outside the diff
    Given a test project
    And a gtd config file at "gtd.config.ts" with:
      """
      export default async ({ human, scope }) => scope({}, async ({ agent }) => {
        await human("idle", "write NOTE.md to start a process")
        await agent("review", "write the review", { file: ".gtd/REVIEW.md" })
        await human("done", "finished")
      })
      """
    And the working tree is committed as "chore: gtd config"
    And a file "NOTE.md" with:
      """
      Build a thing.
      """
    And gtd lands "gtd(human): idle → review"
    And I run the pin beat
    Given a file ".gtd/REVIEW.md" with:
      """
      ## 🔍 Chunk

      - [ ] ./elsewhere.ts#10-12
      """
    When I run gtd land
    Then it succeeds
    And the last commit subject is "gtd(agent): review → done"

  Scenario: a pointer outside the diff since `since` goes back to the agent
    Given a test project
    And a gtd config file at "gtd.config.ts" with:
      """
      import { many, reviewChecklist, section, start, steeringFile } from "@pmelab/gtd/flows"

      export default async ({ human, scope }) => scope({}, async ({ agent }) => {
        const review = steeringFile(".gtd/REVIEW.md", {
          sections: [section("Review", many(reviewChecklist({ since: start() })))],
        })
        await human("idle", "write NOTE.md to start a process")
        await agent("review", "write the review", {
          file: review,
        })
        await human("done", "finished")
      })
      """
    And the working tree is committed as "chore: gtd config"
    And a file "NOTE.md" with:
      """
      Build a thing.
      """
    And gtd lands "gtd(human): idle → review"
    And I run the pin beat
    Given a file ".gtd/REVIEW.md" with:
      """
      ## Review

      ## 🔍 Chunk

      - [ ] ./elsewhere.ts#10-12
      """
    When I run gtd land
    Then it succeeds
    When I run gtd next with "--json"
    Then stdout contains "./elsewhere.ts#10-12 is not part of the change since"

  Scenario: an unlisted changed range goes back to the agent when coverage is on
    Given a test project
    And a gtd config file at "gtd.config.ts" with:
      """
      import { many, reviewChecklist, section, start, steeringFile } from "@pmelab/gtd/flows"

      export default async ({ human, scope }) => scope({}, async ({ agent }) => {
        const review = steeringFile(".gtd/REVIEW.md", {
          sections: [section("Review", many(reviewChecklist({ since: start(), coverage: true })))],
        })
        await human("idle", "write NOTE.md to start a process")
        await agent("review", "write the review", {
          file: review,
        })
        await human("done", "finished")
      })
      """
    And the working tree is committed as "chore: gtd config"
    And a file "NOTE.md" with:
      """
      Build a thing.
      """
    And gtd lands "gtd(human): idle → review"
    And I run the pin beat
    Given a file ".gtd/REVIEW.md" with:
      """
      ## Review

      ## 🔍 Chunk

      - [ ] ./elsewhere.ts#10-12
      """
    When I run gtd land
    Then it succeeds
    When I run gtd next with "--json"
    Then stdout contains "./NOTE.md#1-1 is changed but no 🔍 widget lists it"

  Scenario: a config that passes coverage as a step option is refused
    Given a test project
    And a gtd config file at "gtd.config.ts" with:
      """
      export default async ({ human, scope }) => scope({}, async ({ agent }) => {
        await human("idle", "write NOTE.md to start a process")
        await agent("review", "write the review", { file: ".gtd/REVIEW.md", coverage: true } as never)
      })
      """
    And the working tree is committed as "chore: gtd config"
    And a file "NOTE.md" with:
      """
      Build a thing.
      """
    When I run gtd land
    Then it fails
    And stderr contains "unknown key(s) coverage"
