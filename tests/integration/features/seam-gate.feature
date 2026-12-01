Feature: seamGate — a refactor-first judgment rests at a human approval gate

  `seamGate(name, shape)` rests at a human step `name` only when the judged
  shape is `refactor-first`; `land` and `reject` reach no step. The gate's
  message is the seam report. A clean `gtd land` approves it and the commit
  records `Gtd-Approved`; a landing with an edit is sent back and the gate
  rests again at `name#2`.

  Background:
    Given a test project
    And a gtd config file at "gtd.config.ts" with:
      """
      import { judgeDiffShape, seamGate } from "@pmelab/gtd/flows"

      export default async ({ human, scope }) => scope({}, async ({ agent }) => {
        await human("idle", "write NOTE.md to start a process")
        const first = await judgeDiffShape("shape", {
          changes: [
            { path: "z/new.ts", status: "added", before: undefined, after: "z" },
            { path: "a/old.ts", status: "deleted", before: "a", after: undefined },
          ],
          allow: [],
        })
        await seamGate("gate", first)
        const second = await judgeDiffShape("again", {
          changes: [{ path: "m/new.ts", status: "added", before: undefined, after: "m" }],
          allow: [],
        })
        await seamGate("gate", second)
        await agent("after", "carry on")
      })
      """
    And the working tree is committed as "chore: gtd config"
    And a file "NOTE.md" with:
      """
      Build a thing.
      """
  @inmem
  Scenario Outline: a <answer> judgment skips the gate
    Given gtd lands "gtd(human): idle → shape"
    And I run the pin beat
    And gtd lands "gtd(judge): shape → again" judging:
      """
      [{"id":"shape","answer":"<answer>","p":0.9}]
      """
    Then the last commit body does not contain "Gtd-Approved:"
    And the process rests at "again"

    Examples:
      | answer |
      | land   |
      | reject |

  @inmem
  Scenario: a refactor-first judgment rests at the gate with the seam report
    Given gtd lands "gtd(human): idle → shape"
    And I run the pin beat
    And gtd lands "gtd(judge): shape → gate" judging:
      """
      [{"id":"shape","answer":"refactor-first","p":0.9}]
      """
    When I run gtd next with "--json=kind"
    Then stdout is:
      """
      message
      """
    When I run gtd next with "--json=content"
    Then stdout lists "a/old.ts" before "z/new.ts"
    And stdout contains "gtd land"
    And stdout contains "gtd abandon"
    And stdout does not contain "unreadable"

  @inmem
  Scenario: an unreadable stray reaches the gate marked as unreadable
    Given a gtd config file at "gtd.config.ts" with:
      """
      import { judgeDiffShape, seamGate } from "@pmelab/gtd/flows"

      export default async ({ human, scope }) => scope({}, async ({ agent }) => {
        await human("idle", "write NOTE.md to start a process")
        const shape = await judgeDiffShape("shape", {
          changes: [{ path: "vendor/big.bin", status: "modified", before: undefined, after: "x" }],
          allow: [],
        })
        await seamGate("gate", shape)
        await agent("after", "carry on")
      })
      """
    And gtd lands "gtd(human): idle → gate"
    And I run the pin beat
    When I run gtd next with "--json=content"
    Then stdout contains "vendor/big.bin (unreadable — not judged)"

  @inmem
  Scenario: a clean land approves the gate and records who approved it
    Given gtd lands "gtd(human): idle → shape"
    And I run the pin beat
    And gtd lands "gtd(judge): shape → gate" judging:
      """
      [{"id":"shape","answer":"refactor-first","p":0.9}]
      """
    When I run gtd land
    Then it succeeds
    And the last commit subject is "gtd(human): gate → again"
    And the last commit body contains 'Gtd-Approved: {"step":"gate#1","name":"Test","email":"test@test.com"}'
    And the last commit body does not contain "Signed-off-by:"
    And the last commit body contains "Gtd-Format: 7"

  @inmem
  Scenario: a staging hook does not reach the approval
    Given gtd lands "gtd(human): idle → shape"
    And I run the pin beat
    And gtd lands "gtd(judge): shape → gate" judging:
      """
      [{"id":"shape","answer":"refactor-first","p":0.9}]
      """
    And a pre-commit hook that writes "hooked" to "NOTE.md" and stages it
    When I run gtd land
    Then it succeeds
    And the last commit subject is "gtd(human): gate → again"
    And the last commit body contains "Gtd-Approved: "
    And "NOTE.md" at "HEAD" contains "Build a thing."
    And the git status is clean

  @inmem
  Scenario: a rejecting hook does not stop the approval
    Given gtd lands "gtd(human): idle → shape"
    And I run the pin beat
    And gtd lands "gtd(judge): shape → gate" judging:
      """
      [{"id":"shape","answer":"refactor-first","p":0.9}]
      """
    And a pre-commit hook rejecting every commit with "lint error"
    When I run gtd land
    Then it succeeds
    And the last commit body contains "Gtd-Approved: "

  @inmem
  Scenario: a land with an edit is rejected and the gate rests at #2
    Given gtd lands "gtd(human): idle → shape"
    And I run the pin beat
    And gtd lands "gtd(judge): shape → gate" judging:
      """
      [{"id":"shape","answer":"refactor-first","p":0.9}]
      """
    And a file "src/edit.ts" with:
      """
      export const edit = 1
      """
    When I run gtd land
    Then it succeeds
    And the last commit body contains "Gtd-Step: gate#1"
    And the process rests at "gate"
    When I run gtd next with "--json=content"
    Then stdout contains "revert your edits"

  @inmem
  Scenario: an edit staged and then reverted is not a clean landing at a human gate
    Given gtd lands "gtd(human): idle → shape"
    And I run the pin beat
    And gtd lands "gtd(judge): shape → gate" judging:
      """
      [{"id":"shape","answer":"refactor-first","p":0.9}]
      """
    And a file "src/edit.ts" with:
      """
      export const edit = 2
      """
    And "src/edit.ts" is staged
    And a file "src/edit.ts" with:
      """
      export const edit = 1
      """
    When I run gtd land
    Then it succeeds
    And the process rests at "gate"
    When I run gtd next with "--json=content"
    Then stdout contains "revert your edits"

  @inmem
  Scenario: after approval the process rests past the gate and a second refactor-first rests as #2
    Given gtd lands "gtd(human): idle → shape"
    And I run the pin beat
    And gtd lands "gtd(judge): shape → gate" judging:
      """
      [{"id":"shape","answer":"refactor-first","p":0.9}]
      """
    When I run gtd land
    Then it succeeds
    And the process rests at "again"
    Given gtd lands "gtd(judge): again → gate" judging:
      """
      [{"id":"shape","answer":"refactor-first","p":0.9}]
      """
    Then the process rests at "gate"
    When I run gtd land
    Then it succeeds
    And the last commit subject is "gtd(human): gate → after"
    And the last commit body contains 'Gtd-Approved: {"step":"gate#2","name":"Test","email":"test@test.com"}'
    And the process rests at "after"

  @inmem
  Scenario: approving a gate whose name contains a step-id separator lands clean and reads back
    Given a gtd config file at "gtd.config.ts" with:
      """
      export default async ({ human, scope }) => scope({}, async ({ agent }) => {
        await human("idle", "write NOTE.md to start a process")
        await human("phase#1 review", "sign off")
        await agent("after", "carry on")
      })
      """
    And the working tree is committed as "chore: gtd config"
    And a file "NOTE.md" with:
      """
      Build another thing.
      """
    And gtd lands "gtd(human): idle → phase#1 review"
    And I run the pin beat
    When I run gtd land
    Then it succeeds
    And the last commit body contains '"step":"phase#1 review#1"'
    And the process rests at "after"
    When I run gtd next with "--json=approvals.1.step"
    Then stdout is:
      """
      phase#1 review#1
      """
  @inmem
  Scenario: gtd next lists the approval only after the gate is approved
    Given gtd lands "gtd(human): idle → shape"
    And I run the pin beat
    And gtd lands "gtd(judge): shape → gate" judging:
      """
      [{"id":"shape","answer":"refactor-first","p":0.9}]
      """
    When I run gtd next with "--json"
    Then stdout does not contain "gate#1"
    When I run gtd land
    Then it succeeds
    When I run gtd next with "--json=approvals.1.step"
    Then stdout is:
      """
      gate#1
      """
    When I run gtd next with "--json=approvals.1.name"
    Then stdout is:
      """
      Test
      """
    When I run gtd next with "--json=approvals.1.email"
    Then stdout is:
      """
      test@test.com
      """
    When I run gtd next with "--json=approvals.1.commit"
    Then stdout matches "^[0-9a-f]{40}\n$"

  @inmem
  Scenario: a finished process shows who approved the gate in gtd history show
    Given gtd lands "gtd(human): idle → shape"
    And I run the pin beat
    And gtd lands "gtd(judge): shape → gate" judging:
      """
      [{"id":"shape","answer":"refactor-first","p":0.9}]
      """
    And I run gtd land
    And gtd lands "gtd(judge): again → after" judging:
      """
      [{"id":"shape","answer":"land","p":0.9}]
      """
    And a file "src/done.ts" with:
      """
      export const done = 1
      """
    When I run gtd land
    Then it succeeds
    When I run the unpin beat
    And I run gtd with args "history show main"
    Then it succeeds
    And stdout contains "  approved gate#1 by Test <test@test.com>"
    When I run gtd with args "history show main --json=steps.2.approval.step"
    Then stdout is:
      """
      gate#1
      """
