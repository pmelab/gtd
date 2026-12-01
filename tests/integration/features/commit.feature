@inmem
Feature: commit() squashes the process onto the user's branch

  A `commit(name, message)` step lands like a check: its landing first commits
  the tree, with `.gtd/` as `<b>` has it, onto `<b>` as one commit carrying
  only the commit's message, and moves `<b>` there. HEAD stays on `gtd/<b>`. The step
  resolves to `{ shipped, landing }`: `shipped` is the new commit's hash, or `undefined` when nothing was committed.

  Background:
    Given a test project
    And a gtd config file at "gtd.config.ts" with:
      """
      export default async ({ commit, human, scope }) => scope({}, async ({ agent }) => {
        await human("idle", { message: "write NOTE.md to start a process" })
        await agent("building", "build it")
        const shipped = (await commit("shipping", "feat: a thing")).shipped
        await agent(shipped === undefined ? "unshipped" : "shipped", "report")
      })

      export const config = { historyRemote: "origin" }
      """
    And the working tree is committed as "chore: gtd config"
    And I mark the current commit as "base"
    And a remote "origin" that accepts pushes

  Scenario: the commit step's beat is a commit beat carrying the message
    Given a file "NOTE.md" with:
      """
      Build a thing.
      """
    And gtd lands "gtd(human): idle → building"
    And I run the pin beat
    And a file "src/a.ts" with:
      """
      export const a = 1
      """
    And gtd lands "gtd(agent): building → shipping"
    When I run gtd next with "--json"
    Then stdout contains "\"kind\":\"commit\""
    And stdout contains "\"content\":\"feat: a thing\""
    And stdout contains "\"actor\":\"commit\""
    When I run gtd next
    Then stdout contains "Awaits: commit"

  Scenario: landing the commit step squashes the tree, with .gtd/ as <b> has it, onto <b>
    Given a file "NOTE.md" with:
      """
      Build a thing.
      """
    And gtd lands "gtd(human): idle → building"
    And I mark the current commit as "entry"
    And I run the pin beat
    And a file "src/a.ts" with:
      """
      export const a = 1
      """
    And a file ".gtd/notes.md" with:
      """
      process only
      """
    And gtd lands "gtd(agent): building → shipping"
    And I mark the current commit as "before"
    When I run the commit beat
    Then it succeeds
    And the last commit subject is "gtd(commit): shipping → shipped"
    And the last commit's first parent is at "before"
    And the last commit's second parent is the tip of "main"
    And the branch "main" tip message does not contain "Gtd-"
    And no ref starts with "refs/gtd/shipped/"
    And the process rests at "shipped"
    And the current branch is "gtd/main"
    And the branch "main" tip's parent is at "base"
    And the branch "main" tip message is "feat: a thing"
    And the branch "main" holds "src/a.ts" with:
      """
      export const a = 1
      """
    And the branch "main" holds no ".gtd/notes.md"
    When I mark the current commit as "landed"
    Then the history ref of "entry" points at "landed"
    And the remote "origin" holds the history ref of "entry" at "landed"

  Scenario: the ship keeps the .gtd/ files <b> tracks as <b> has them
    Given a file ".gtd/keep.md" with:
      """
      tracked on main
      """
    And the working tree is committed as "chore: track a gtd file"
    And I mark the current commit as "tracked"
    And a file "NOTE.md" with:
      """
      Build a thing.
      """
    And gtd lands "gtd(human): idle → building"
    And I run the pin beat
    And a file "src/a.ts" with:
      """
      export const a = 1
      """
    And a file ".gtd/keep.md" with:
      """
      edited by the process
      """
    And gtd lands "gtd(agent): building → shipping"
    When I run the commit beat
    Then it succeeds
    And the process rests at "shipped"
    And the branch "main" tip's parent is at "tracked"
    And the branch "main" holds "src/a.ts" with:
      """
      export const a = 1
      """
    And the branch "main" holds ".gtd/keep.md" with:
      """
      tracked on main
      """
  Scenario: a tree <b> already has ships nothing and resolves to undefined
    Given a file ".gtd/NOTE.md" with:
      """
      Nothing for the branch.
      """
    And gtd lands "gtd(human): idle → building"
    And I run the pin beat
    And a file ".gtd/done.md" with:
      """
      Built nothing for the branch.
      """
    And gtd lands "gtd(agent): building → shipping"
    When I run the commit beat
    Then it succeeds
    And the last commit subject is "gtd(commit): shipping → unshipped"
    And the last commit has no second parent
    And the process rests at "unshipped"
    And the branch "main" is at "base"

  Scenario: a process on a branch with no user branch ships nothing
    Given a branch "gtd/solo" at the current commit
    And the branch "gtd/solo" is checked out
    And a file "NOTE.md" with:
      """
      Build a thing.
      """
    And gtd lands "gtd(human): idle → building"
    And I run the pin beat
    And a file "src/a.ts" with:
      """
      export const a = 1
      """
    And gtd lands "gtd(agent): building → shipping"
    When I run the commit beat
    Then it succeeds
    And the last commit subject is "gtd(commit): shipping → unshipped"
    And the branch "main" is at "base"

  Scenario: a change on <b> the ship would revert stalls the step until the tree carries it
    Given a file "NOTE.md" with:
      """
      Build a thing.
      """
    And gtd lands "gtd(human): idle → building"
    And I run the pin beat
    And a file "src/a.ts" with:
      """
      export const a = 1
      """
    And gtd lands "gtd(agent): building → shipping"
    And the branch "main" is checked out
    And a file "README.md" with:
      """
      changed on main
      """
    And the working tree is committed as "docs: readme"
    And I mark the current commit as "moved"
    And the branch "gtd/main" is checked out
    When I run gtd next with "--json"
    Then stdout contains "\"kind\":\"stalled\""
    And stdout contains "main changed outside this process"
    And stdout contains "README.md"
    Given a file "README.md" with:
      """
      changed on main
      """
    When I run the commit beat
    Then it succeeds
    And the last commit subject is "gtd(commit): shipping → shipped"
    And the branch "main" tip's parent is at "moved"
    And the branch "main" holds "README.md" with:
      """
      changed on main
      """
    And the branch "main" holds "src/a.ts" with:
      """
      export const a = 1
      """
  Scenario: a path both changed ships once the working tree carries <b>'s change
    Given a file "NOTE.md" with:
      """
      Build a thing.
      """
    And gtd lands "gtd(human): idle → building"
    And I run the pin beat
    And a file "README.md" with:
      """
      from the process
      """
    And gtd lands "gtd(agent): building → shipping"
    And the branch "main" is checked out
    And a file "README.md" with:
      """
      from main
      """
    And the working tree is committed as "docs: readme"
    And the branch "gtd/main" is checked out
    When I run gtd next with "--json"
    Then stdout contains "\"kind\":\"stalled\""
    Given a file "README.md" with:
      """
      from main
      from the process
      """
    When I run the commit beat
    Then it succeeds
    And the last commit subject is "gtd(commit): shipping → shipped"
    And the branch "main" holds "README.md" with:
      """
      from main
      from the process
      """
  Scenario: finishing switches back to <b>, leaving work after the last ship on gtd/<b>
    Given a file "NOTE.md" with:
      """
      Build a thing.
      """
    And gtd lands "gtd(human): idle → building"
    And I mark the current commit as "entry"
    And I run the pin beat
    And a file "src/a.ts" with:
      """
      export const a = 1
      """
    And gtd lands "gtd(agent): building → shipping"
    And I run the commit beat
    And I mark the current commit as "shipped"
    And a file "src/b.ts" with:
      """
      export const b = 2
      """
    And gtd lands "gtd(agent): shipped → gtd:unpin"
    When I run the script beat
    Then it succeeds
    And the current branch is "main"
    And the branch "main" holds "src/a.ts" with:
      """
      export const a = 1
      """
    And the branch "main" holds no "src/b.ts"
    And "src/b.ts" does not exist
    And the branch "gtd/main" tip message contains "gtd(check): gtd:unpin → idle"
    When I run gtd next
    Then it succeeds
    And stdout contains "State: idle"

  Scenario: history show names the commit at its commit step
    Given a file "NOTE.md" with:
      """
      Build a thing.
      """
    And gtd lands "gtd(human): idle → building"
    And I run the pin beat
    And a file "src/a.ts" with:
      """
      export const a = 1
      """
    And gtd lands "gtd(agent): building → shipping"
    And I run the commit beat
    And a file "src/b.ts" with:
      """
      export const b = 2
      """
    And gtd lands "gtd(agent): shipped → gtd:unpin"
    And I run the script beat
    When I run gtd with args "history show main"
    Then it succeeds
    And stdout contains "  committed "
    And stdout contains " feat: a thing"
    When I run gtd with args "history show main --json"
    Then it succeeds
    And stdout contains "\"committed\""
    And stdout contains "feat: a thing"

  Scenario: abandoning after a ship rewinds to the last ship and switches back to <b>
    Given a file "NOTE.md" with:
      """
      Build a thing.
      """
    And gtd lands "gtd(human): idle → building"
    And I run the pin beat
    And a file "src/a.ts" with:
      """
      export const a = 1
      """
    And gtd lands "gtd(agent): building → shipping"
    And I run the commit beat
    And a file "src/b.ts" with:
      """
      export const b = 2
      """
    When I run gtd with args "abandon"
    Then it succeeds
    And the current branch is "main"
    And the branch "gtd/main" does not exist
    And the git status contains "src/b.ts"
    And the git status does not contain "src/a.ts"

  Scenario: abandoning after a ship only the older ref links rewinds to that ship
    Given a file "NOTE.md" with:
      """
      Build a thing.
      """
    And gtd lands "gtd(human): idle → building"
    And I run the pin beat
    And a file "src/a.ts" with:
      """
      export const a = 1
      """
    And gtd lands "gtd(agent): building → shipping"
    And I mark the current commit as "process-tip"
    And the branch "main" is checked out
    And a file "src/a.ts" with:
      """
      export const a = 1
      """
    And the working tree is committed as "feat: old ship"
    And I mark the current commit as "old-ship"
    And the branch "gtd/main" is checked out
    And an older gtd linked the ship "old-ship" to the process commit "process-tip"
    And a file "src/b.ts" with:
      """
      export const b = 2
      """
    When I run gtd with args "abandon"
    Then it succeeds
    And the current branch is "main"
    And the git status contains "src/b.ts"

  Scenario: restore after abandoning following a ship returns to the retained process tip
    Given a file "NOTE.md" with:
      """
      Build a thing.
      """
    And gtd lands "gtd(human): idle → building"
    And I run the pin beat
    And a file "src/a.ts" with:
      """
      export const a = 1
      """
    And gtd lands "gtd(agent): building → shipping"
    And I run the commit beat
    And I mark the current commit as "tip"
    And I run gtd with args "abandon"
    When I run gtd with args "restore"
    Then the current branch is "gtd/main"
    And the current commit is the same as "tip"

  Scenario: restore after abandoning following a ship refuses once <b> carries a user commit on top
    Given a file "NOTE.md" with:
      """
      Build a thing.
      """
    And gtd lands "gtd(human): idle → building"
    And I run the pin beat
    And a file "src/a.ts" with:
      """
      export const a = 1
      """
    And gtd lands "gtd(agent): building → shipping"
    And I run the commit beat
    And I run gtd with args "abandon"
    And a file "src/user.ts" with:
      """
      export const u = 1
      """
    And the working tree is committed as "feat: user"
    When I run gtd with args "restore"
    Then it fails
    And stderr contains "HEAD has advanced past the retained tip"

  Scenario: retrying a landing whose hook rejected after the ship records that ship
    Given a file "NOTE.md" with:
      """
      Build a thing.
      """
    And gtd lands "gtd(human): idle → building"
    And I run the pin beat
    And a file "src/a.ts" with:
      """
      export const a = 1
      """
    And gtd lands "gtd(agent): building → shipping"
    And a pre-commit hook rejecting every commit with "lint error"
    When I run the commit beat
    Then it fails
    Given the pre-commit hook rejection is lifted
    When I run the commit beat
    Then it succeeds
    And the last commit subject is "gtd(commit): shipping → shipped"
    And the last commit's second parent is the tip of "main"
    And the process rests at "shipped"

  Scenario: retrying a hook-rejected landing after an edit ships the edit
    Given a file "NOTE.md" with:
      """
      Build a thing.
      """
    And gtd lands "gtd(human): idle → building"
    And I run the pin beat
    And a file "src/a.ts" with:
      """
      export const a = 1
      """
    And gtd lands "gtd(agent): building → shipping"
    And a pre-commit hook rejecting every commit with "lint error"
    When I run the commit beat
    Then it fails
    Given the pre-commit hook rejection is lifted
    And a file "src/a.ts" with:
      """
      export const a = 2
      """
    When I run the commit beat
    Then it succeeds
    And the branch "main" holds "src/a.ts" with:
      """
      export const a = 2
      """
  Scenario: a process whose only change is an executable bit ships it
    Given a file "run.sh" with:
      """
      echo hi
      """
    And the working tree is committed as "chore: add run.sh"
    And a file "NOTE.md" with:
      """
      Build a thing.
      """
    And gtd lands "gtd(human): idle → building"
    And I run the pin beat
    And the file "run.sh" is executable
    And gtd lands "gtd(agent): building → shipping"
    When I run the commit beat
    Then it succeeds
    And the last commit subject is "gtd(commit): shipping → shipped"
    And the last commit's second parent is the tip of "main"
    And the branch "main" holds "run.sh" as executable

  Scenario: a mode change on <b> the ship would revert stalls the step
    Given a file "run.sh" with:
      """
      echo hi
      """
    And the working tree is committed as "chore: add run.sh"
    And a file "NOTE.md" with:
      """
      Build a thing.
      """
    And gtd lands "gtd(human): idle → building"
    And I run the pin beat
    And a file "src/a.ts" with:
      """
      export const a = 1
      """
    And gtd lands "gtd(agent): building → shipping"
    And the branch "main" is checked out
    And the file "run.sh" is executable
    And the working tree is committed as "chore: make run.sh executable"
    And the branch "gtd/main" is checked out
    When I run gtd next with "--json"
    Then stdout contains "\"kind\":\"stalled\""
    And stdout contains "main changed outside this process"
    And stdout contains "run.sh"
