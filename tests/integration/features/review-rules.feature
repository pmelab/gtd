@inmem
Feature: review rules live in the workflow kit, not in core

  A steering step checks the file's format. Whether a 🔍 pointer lies in the
  change since a base, and whether every changed range is listed, are the
  kit's `reviewPointers` and `reviewCoverage` validators.

  Scenario: a steering step with no validator accepts a pointer outside the diff
    Given a test project
    And a gtd config file at "gtd.config.ts" with:
      """
      export default async ({ human, scope }) => scope({}, async ({ agent }) => {
        await human("idle", { message: "write NOTE.md to start a process" })
        await agent("review", "write the review", { file: ".gtd/REVIEW.md", widgets: ["review-checklist"] })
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

  Scenario: reviewPointers refuses a pointer outside the diff
    Given a test project
    And a gtd config file at "gtd.config.ts" with:
      """
      import { start } from "@pmelab/gtd/flows"
      import { reviewPointers } from "@pmelab/gtd/workflow-kit"

      export default async ({ human, scope }) => scope({}, async ({ agent }) => {
        await human("idle", { message: "write NOTE.md to start a process" })
        await agent("review", "write the review", {
          file: ".gtd/REVIEW.md",
          widgets: ["review-checklist"],
          validate: reviewPointers(".gtd/REVIEW.md", start()),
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
      ## 🔍 Chunk

      - [ ] ./elsewhere.ts#10-12
      """
    When I run gtd land
    Then it succeeds
    When I run gtd next with "--json"
    Then stdout contains "./elsewhere.ts#10-12 is not part of the change under review: point at lines the diff changes"

  Scenario: reviewCoverage refuses an unlisted changed range
    Given a test project
    And a gtd config file at "gtd.config.ts" with:
      """
      import { start } from "@pmelab/gtd/flows"
      import { reviewCoverage, reviewPointers } from "@pmelab/gtd/workflow-kit"

      export default async ({ human, scope }) => scope({}, async ({ agent }) => {
        await human("idle", { message: "write NOTE.md to start a process" })
        await agent("review", "write the review", {
          file: ".gtd/REVIEW.md",
          widgets: ["review-checklist"],
          validate: reviewCoverage(".gtd/REVIEW.md", start()),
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
      ## 🔍 Chunk

      - [ ] ./elsewhere.ts#10-12
      """
    When I run gtd land
    Then it succeeds
    When I run gtd next with "--json"
    Then stdout contains "./NOTE.md#1-1 is changed but no 🔍 widget lists it"

  Scenario: a config that passes coverage is refused with the migration message
    Given a test project
    And a gtd config file at "gtd.config.ts" with:
      """
      export default async ({ human, scope }) => scope({}, async ({ agent }) => {
        await human("idle", { message: "write NOTE.md to start a process" })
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
    And stderr contains "add reviewCoverage(file, base) from @pmelab/gtd/workflow-kit"
