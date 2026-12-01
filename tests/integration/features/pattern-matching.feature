@inmem
Feature: Pattern-matching grammar — statuses, glob depth, declaration order, clean event

  A flow branches on what a landing changed with `changes()` — each path's
  status and its content before and after — optionally filtered by a glob
  (`*` stays within one path segment, `**` crosses them). Branches are plain code, so
  the first one that matches in code order wins; a landing no branch
  explains is refused with `refuse(message)`. A clean landing completes a
  human gate; at idle, where no process is underway, it is a silent no-op. Each scenario declares a minimal `gtd.config.ts` isolating one
  concern so the helper under test is the only thing that could make it pass
  or fail.

  Scenario: an "A" pattern matches only an added path
    Given a test project
    And a gtd config file at "gtd.config.ts" with:
      """
      import { changes, refuse } from "@pmelab/gtd/flows"

      export default async ({ human }) => {
        await human("start", "go")
        if (changes({ paths: "NOTE.md" }).some((c) => c.status === "added"))
          await human("added", "added")
        else if (changes({ paths: "NOTE.md" }).some((c) => c.status === "modified"))
          await human("modified", "modified")
        else if (changes({ paths: "NOTE.md" }).some((c) => c.status === "deleted"))
          await human("deleted", "deleted")
        else
          refuse(
            "gtd land: no declared pattern matches — declared patterns: A NOTE.md, M NOTE.md, D NOTE.md",
          )
      }
      """
    And a file "NOTE.md" with:
      """
      brand new
      """
    When I run gtd land
    Then it succeeds
    And the last commit subject is "gtd(human): start → added"

  Scenario: an "M" pattern matches only a modified path
    Given a test project
    And a gtd config file at "gtd.config.ts" with:
      """
      import { changes, refuse } from "@pmelab/gtd/flows"

      export default async ({ human }) => {
        await human("start", "go")
        if (changes({ paths: "NOTE.md" }).some((c) => c.status === "added"))
          await human("added", "added")
        else if (changes({ paths: "NOTE.md" }).some((c) => c.status === "modified"))
          await human("modified", "modified")
        else if (changes({ paths: "NOTE.md" }).some((c) => c.status === "deleted"))
          await human("deleted", "deleted")
        else
          refuse(
            "gtd land: no declared pattern matches — declared patterns: A NOTE.md, M NOTE.md, D NOTE.md",
          )
      }
      """
    And a commit "chore: seed" that adds "NOTE.md" with:
      """
      seed content
      """
    And "NOTE.md" is modified to:
      """
      changed content
      """
    When I run gtd land
    Then it succeeds
    And the last commit subject is "gtd(human): start → modified"

  Scenario: a "D" pattern matches only a deleted path
    Given a test project
    And a gtd config file at "gtd.config.ts" with:
      """
      import { changes, refuse } from "@pmelab/gtd/flows"

      export default async ({ human }) => {
        await human("start", "go")
        if (changes({ paths: "NOTE.md" }).some((c) => c.status === "added"))
          await human("added", "added")
        else if (changes({ paths: "NOTE.md" }).some((c) => c.status === "modified"))
          await human("modified", "modified")
        else if (changes({ paths: "NOTE.md" }).some((c) => c.status === "deleted"))
          await human("deleted", "deleted")
        else
          refuse(
            "gtd land: no declared pattern matches — declared patterns: A NOTE.md, M NOTE.md, D NOTE.md",
          )
      }
      """
    And a commit "chore: seed" that adds "NOTE.md" with:
      """
      seed content
      """
    And the file "NOTE.md" is deleted
    When I run gtd land
    Then it succeeds
    And the last commit subject is "gtd(human): start → deleted"

  Scenario: a "*" status pattern matches any change kind
    Given a test project
    And a gtd config file at "gtd.config.ts" with:
      """
      import { changes, refuse } from "@pmelab/gtd/flows"

      export default async ({ human }) => {
        await human("start", "go")
        if (changes({ paths: "NOTE.md" }).length === 0) {
          refuse("gtd land: no declared pattern matches — declared patterns: * NOTE.md")
        }
        await human("any-change", "matched")
      }
      """
    And a file "NOTE.md" with:
      """
      brand new
      """
    When I run gtd land
    Then it succeeds
    And the last commit subject is "gtd(human): start → any-change"

  Scenario: a single-segment glob does not cross a path separator
    Given a test project
    And a gtd config file at "gtd.config.ts" with:
      """
      import { changes, refuse } from "@pmelab/gtd/flows"

      export default async ({ human }) => {
        await human("start", "go")
        if (changes({ paths: ".gtd/*" }).length === 0) {
          refuse("gtd land: no declared pattern matches — declared patterns: * .gtd/*")
        }
        await human("shallow", "matched")
      }
      """
    And a file ".gtd/sub/DEEP.md" with:
      """
      nested
      """
    When I run gtd land
    Then it fails
    And stderr contains "no declared pattern matches"
    And stderr contains ".gtd/*"

  Scenario: "**" matches a nested path across segments
    Given a test project
    And a gtd config file at "gtd.config.ts" with:
      """
      import { changes, refuse } from "@pmelab/gtd/flows"

      export default async ({ human }) => {
        await human("start", "go")
        if (changes({ paths: ".gtd/**" }).length === 0) {
          refuse("gtd land: no declared pattern matches — declared patterns: * .gtd/**")
        }
        await human("deep", "matched")
      }
      """
    And a file ".gtd/sub/DEEP.md" with:
      """
      nested
      """
    When I run gtd land
    Then it succeeds
    And the last commit subject is "gtd(human): start → deep"

  Scenario: the first matching pattern in declaration order wins
    Given a test project
    And a gtd config file at "gtd.config.ts" with:
      """
      import { changes, refuse } from "@pmelab/gtd/flows"

      export default async ({ human }) => {
        await human("start", "go")
        if (changes({ paths: "NOTE.md" }).length > 0) await human("first-match", "matched first")
        else if (changes({ paths: "NOTE.md" }).some((c) => c.status === "added"))
          await human("second-match", "matched second")
        else refuse("gtd land: no declared pattern matches — declared patterns: * NOTE.md, A NOTE.md")
      }
      """
    And a file "NOTE.md" with:
      """
      brand new
      """
    When I run gtd land
    Then it succeeds
    And the last commit subject is "gtd(human): start → first-match"

  Scenario: the bare "C" token matches only a clean tree
    Given a test project
    And a gtd config file at "gtd.config.ts" with:
      """
      import { changes } from "@pmelab/gtd/flows"

      export default async ({ human }) => {
        await human("start", "go")
        // A landing that changes nothing completes the gate.
        await human("gate", "go")
        if (changes().length === 0) await human("settled", "clean")
      }
      """
    And a file "NOTE.md" with:
      """
      start
      """
    When I run gtd land
    And I run the pin beat
    And I run gtd land
    Then it succeeds
    And the last commit subject is "gtd(human): gate → settled"

  Scenario: a clean tree with no declared "C" event is a silent no-op
    Given a test project
    And a gtd config file at "gtd.config.ts" with:
      """
      export default async ({ human, scope }) => scope({}, async ({ agent }) => {
        // Idle: a clean landing has no process to complete.
        await human("start", "go")
        await agent("working", "...")
      })
      """
    And I record the commit count
    When I run gtd land
    Then it succeeds
    And the commit count is unchanged

  Scenario: a branch reads a change's content before and after the landing
    Given a test project
    And a commit "chore: add note" that adds "NOTE.md" with:
      """
      status: draft
      """
    And a gtd config file at "gtd.config.ts" with:
      """
      import { changes } from "@pmelab/gtd/flows"

      export default async ({ human }) => {
        await human("start", "go")
        const note = changes().get("NOTE.md")
        if (note?.before?.includes("draft") && note.after?.includes("final"))
          await human("promoted", "promoted")
        else await human("other", "other")
      }
      """
    And "NOTE.md" is modified to:
      """
      status: final
      """
    When I run gtd land
    Then it succeeds
    And the last commit subject is "gtd(human): start → promoted"
