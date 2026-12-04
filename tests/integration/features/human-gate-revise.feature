@inmem
Feature: human gates on a steering file — edits and footnotes go to a revise turn

  At a human gate with a `file`, a landing that changes nothing, or only widget
  answers, moves on. Any other change — a prose edit, a footnote — runs the
  revise turn `<gate>:revise`, then shows the same gate again. A file the
  person creates at a gate is their answer: the idle gate below moves on.

  Background:
    Given a test project
    And a gtd config file at "gtd.config.ts" with:
      """
      export default async ({ human, scope }) => scope({}, async ({ agent }) => {
        await human("idle", "write NOTE.md to start a process", { file: "NOTE.md" })
        await agent("plan", "write the plan", { file: ".gtd/PLAN.md" })
        await human("answer", "answer the plan", {
          file: ".gtd/PLAN.md",
          revise: { context: "Keep it short.", model: "opus", rounds: 1 },
        })
        await human("reply", "edit the reply", { file: ".gtd/REPLY.md", revise: false })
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
      # Plan

      The counter needs a home.

      ## ☑️ Where is the counter stored?

      - [ ] Redis
      - [ ] Memory
      - [ ] ✏️
      """
    And gtd lands "gtd(agent): plan → answer"

  Scenario: a landing with only widget answers moves on
    Given a file ".gtd/PLAN.md" with:
      """
      # Plan

      The counter needs a home.

      ## ☑️ Where is the counter stored?

      - [ ] Redis
      - [ ] Memory
      - [x] ✏️ On disk
      """
    When I run gtd land
    Then it succeeds
    And the last commit subject is "gtd(human): answer → reply"

  Scenario: a landing that changes nothing moves on
    When I run gtd land
    Then it succeeds
    And the last commit subject is "gtd(human): answer → reply"

  Scenario: a footnote runs the revise turn, then shows the gate again
    Given a file ".gtd/PLAN.md" with:
      """
      # Plan

      The counter needs a home.[^1]

      ## ☑️ Where is the counter stored?

      - [x] Redis
      - [ ] Memory
      - [ ] ✏️

      [^1]: Why store a counter at all?
      """
    When I run gtd land
    Then it succeeds
    And the last commit subject is "gtd(human): answer → answer:revise"
    When I run gtd next with "--json"
    Then stdout contains "Work each of their prose edits and what each footnote"
    And stdout contains "Keep it short."
    And stdout contains "\"model\":\"opus\""
    Given a file ".gtd/PLAN.md" with:
      """
      # Plan

      The counter limits requests per token.

      ## ☑️ Where is the counter stored?

      - [x] Redis
      - [ ] Memory
      - [ ] ✏️
      """
    When I run gtd land
    Then it succeeds
    And the last commit subject is "gtd(agent): answer:revise → answer"
    When I run gtd land
    Then it succeeds
    And the last commit subject is "gtd(human): answer → reply"

  Scenario: a prose edit runs the revise turn
    Given a file ".gtd/PLAN.md" with:
      """
      # Plan

      The counter needs a home, and fast.

      ## ☑️ Where is the counter stored?

      - [x] Redis
      - [ ] Memory
      - [ ] ✏️
      """
    When I run gtd land
    Then it succeeds
    And the last commit subject is "gtd(human): answer → answer:revise"

  Scenario: after the cap on revise rounds, an edit shows the gate again without a revise turn
    Given a file ".gtd/PLAN.md" with:
      """
      # Plan

      The counter needs a home, and fast.

      ## ☑️ Where is the counter stored?

      - [x] Redis
      - [ ] Memory
      - [ ] ✏️
      """
    And gtd lands "gtd(human): answer → answer:revise"
    And a file ".gtd/PLAN.md" with:
      """
      # Plan

      The counter needs a fast home.

      ## ☑️ Where is the counter stored?

      - [x] Redis
      - [ ] Memory
      - [ ] ✏️
      """
    And gtd lands "gtd(agent): answer:revise → answer"
    Given a file ".gtd/PLAN.md" with:
      """
      # Plan

      The counter needs a fast home, really.

      ## ☑️ Where is the counter stored?

      - [x] Redis
      - [ ] Memory
      - [ ] ✏️
      """
    When I run gtd land
    Then it succeeds
    And the last commit subject is "gtd(human): answer"
    When I run gtd next
    Then stdout contains "revise turns are used up"
    When I run gtd land
    Then it succeeds
    And the last commit subject is "gtd(human): answer → reply"

  Scenario: a gate with revise off takes the person's prose as the answer
    Given gtd lands "gtd(human): answer → reply"
    And a file ".gtd/REPLY.md" with:
      """
      # Reply

      Thanks, merged.
      """
    When I run gtd land
    Then it succeeds
    And the last commit subject is "gtd(human): reply → done"
