Feature: a leased gtd drive pushes to the box and hands back at its rest

  A leg drives a process on another machine than its worktree: it pushes to the
  box after each landing, never waits at a gate, and closes its lease with a
  hand-back. A push the box refuses ends the leg.

  @inmem
  Scenario Outline: at a human gate the leg hands back and exits instead of waiting
    Given a leased drive project of leg "leg-1" with the workflow:
      """
      import { workflow } from "@pmelab/gtd/flows"

      export default workflow(async ({ human, scope }) => scope({}, async ({ agent }) => {
        await human("idle", "write .gtd/NEXT.md to start")
        await agent("build", "Build it.")
        await agent("polish", "Polish it.")
        await human("review", "read the result")
      }))
      """
    And the agent writes "built" into "out.txt"
    And the agent writes "polished" into "out.txt"
    When I run <command>
    Then gtd drive exits 11
    And the drive screen shows "read the result"
    And the drive screen does not show "p proceed"
    And the leg pushed:
      """
      gtd(agent): build → polish
      gtd(agent): polish → review
      gtd(check): m1 → leg
      """

    Examples:
      | command          |
      | gtd drive        |
      | gtd drive --wait |

  @inmem
  Scenario: a refused push ends the leg, which writes nothing more
    Given a leased drive project of leg "leg-1" with the workflow:
      """
      import { workflow } from "@pmelab/gtd/flows"

      export default workflow(async ({ human, scope }) => scope({}, async ({ agent }) => {
        await human("idle", "write .gtd/NEXT.md to start")
        await agent("build", "Build it.")
        await agent("polish", "Polish it.")
      }))
      """
    And the agent writes "built" into "out.txt"
    And the box refuses push 1 of the leg
    When I run gtd drive --wait
    Then gtd drive exits 1
    And the drive screen shows "the box refused the push — this leg has ended"
    And the agent ran 1 turns
    And the leg pushed nothing
    And no drive commit is titled "gtd(check): m1 → leg"

  @inmem
  Scenario: a failed agent turn hands back too
    Given a leased drive project of leg "leg-1" with the workflow:
      """
      import { workflow } from "@pmelab/gtd/flows"

      export default workflow(async ({ human, scope }) => scope({}, async ({ agent }) => {
        await human("idle", "write .gtd/NEXT.md to start")
        await agent("build", "Build it.")
      }))
      """
    And the agent fails its turn
    When I run gtd drive --wait
    Then gtd drive exits 1
    And the leg pushed:
      """
      gtd(check): m1 → leg
      """

  @inmem
  Scenario: an agent that throws hands back too, without the commits it made
    Given a leased drive project of leg "leg-1" with the workflow:
      """
      import { workflow } from "@pmelab/gtd/flows"

      export default workflow(async ({ human, scope }) => scope({}, async ({ agent }) => {
        await human("idle", "write .gtd/NEXT.md to start")
        await agent("build", "Build it.")
      }))
      """
    And the agent commits "feat: half", then throws
    When I run gtd drive --wait
    Then gtd drive exits 1
    And the drive screen shows "the log is gone"
    And no drive commit is titled "feat: half"
    And the leg pushed:
      """
      gtd(check): m1 → leg
      """

  @inmem
  Scenario: a leg whose lease the box has closed drives nothing
    Given a leased drive project of leg "leg-1" with the workflow:
      """
      import { workflow } from "@pmelab/gtd/flows"

      export default workflow(async ({ human, scope }) => scope({}, async ({ agent }) => {
        await human("idle", "write .gtd/NEXT.md to start")
        await agent("build", "Build it.")
      }))
      """
    And the drive repository is committed with message:
      """
      gtd(check): m1 → leg

      Gtd-Leg: {"kind":"handback","id":"leg-1","machine":"m1"}
      Gtd-Format: 7
      """
    When I run gtd drive --wait
    Then gtd drive exits 1
    And the drive screen shows "the box has taken this leg back"
    And the agent ran 0 turns

  @live
  Scenario: two landings reach the box one by one, then the commit, the history and the hand-back
    Given a test project
    And a gtd config file at "gtd.config.ts" with:
      """
      export default async ({ human, scope, commit }) => {
        await scope({}, async ({ agent }) => {
          await human("idle", "write NOTE.md to start")
          await agent("build", "Build it.")
          await agent("polish", "Polish it.")
        })
        await commit("save", "feat: build it")
      }
      """
    And the box repository keeps "gtd.config.ts" out of git
    And a file "NOTE.md" with:
      """
      build it
      """
    And gtd lands "gtd(human): idle → build"
    And I run the pin beat
    And the box leases the process to leg "leg-1" on "m1"
    And a claude on the machine that runs:
      """
      git -C "$BOX" log -1 --format=%s gtd/main >> "$SEEN"
      echo turn >> out.txt
      """
    When the machine drives leg "leg-1" of branch "main"
    Then the exit code is 0
    And stderr does not contain "the live config differs"
    And at each turn the box's tip was:
      """
      gtd(check): leg → m1
      gtd(agent): build → polish
      """
    And the box's branch "gtd/main" ends with:
      """
      gtd(agent): build → polish
      gtd(agent): polish → save
      gtd(commit): save → gtd:unpin
      gtd(check): gtd:unpin → idle
      gtd(check): m1 → leg
      """
    And the box's branch "main" ends with:
      """
      feat: build it
      """
    And the box holds 1 ref below "refs/gtd/history/"
    And the machine keeps no worktree

  @live
  Scenario: the box takes the leg back, so the next push is refused and the leg ends
    Given a test project
    And a gtd config file at "gtd.config.ts" with:
      """
      export default async ({ human, scope }) => scope({}, async ({ agent }) => {
        await human("idle", "write NOTE.md to start")
        await agent("build", "Build it.")
        await agent("polish", "Polish it.")
      })
      """
    And the working tree is committed as "chore: gtd config"
    And a file "NOTE.md" with:
      """
      build it
      """
    And gtd lands "gtd(human): idle → build"
    And I run the pin beat
    And the box leases the process to leg "leg-1" on "m1"
    And a claude on the machine that runs:
      """
      git -C "$BOX" log -1 --format=%s gtd/main >> "$SEEN"
      echo built > out.txt
      printf '%s\n' 'gtd(check): m1 → leg' '' \
        'Gtd-Leg: {"kind":"handback","id":"leg-1","machine":"m1"}' 'Gtd-Format: 7' |
        git -C "$BOX" commit -q --allow-empty -F -
      """
    When the machine drives leg "leg-1" of branch "main"
    Then the exit code is 1
    And stdout contains "the box refused the push — this leg has ended"
    And at each turn the box's tip was:
      """
      gtd(check): leg → m1
      """
    And the box's branch "gtd/main" ends with:
      """
      gtd(check): leg → m1
      gtd(check): m1 → leg
      """
    And the machine keeps no worktree

  @live
  Scenario: a leg reaches a human gate with the skills the box copied, and the box rests there
    Given a test project
    And a gtd config file at "gtd.config.ts" with:
      """
      export default async ({ human, scope }) => scope({}, async ({ agent }) => {
        await human("idle", "write NOTE.md to start")
        await agent("build", "Build it.")
        await human("review", "read the result")
      })
      """
    And the box repository keeps "gtd.config.ts" out of git
    And a file "NOTE.md" with:
      """
      build it
      """
    And gtd lands "gtd(human): idle → build"
    And I run the pin beat
    And the box leases the process to leg "leg-1" on "m1"
    And the box copied the skill "gtd-leg-proof" to the machine:
      """
      ---
      name: gtd-leg-proof
      ---
      Prove it.
      """
    And a claude on the machine that runs:
      """
      cat .claude/skills/gtd-leg-proof/SKILL.md > out.txt
      """
    When the machine drives leg "leg-1" of branch "main"
    Then the exit code is 11
    And stdout contains "read the result"
    And the box's branch "gtd/main" ends with:
      """
      gtd(agent): build → review
      gtd(check): m1 → leg
      """
    And the machine keeps no worktree
    When I run gtd with args "next --json=state"
    Then stdout contains "review"
    And the box's file "out.txt" contains "Prove it."
