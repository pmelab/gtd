Feature: gtd base — prints the review anchor hash, writing nothing

  `gtd base` prints the review base bare and newline-terminated —
  the `since` of the resting step's review checklist, or the process's diff
  base when it names none. It exists so an external
  tool (a diff, a PR tool, another agent) can be pointed at the range under
  review; gtd never reads the result back. Shaped like `next`:
  one `Rest` resolved, nothing written. It refuses (exit 1) when no process
  is underway — the only case where the hash would name a range that
  corresponds to no review.

  @inmem
  Scenario: gtd base prints the resting review step's since, else the process's diff base
    Given a test project
    And a gtd config file at "gtd.config.ts" with:
      """
      import { changes, head, many, refuse, reviewChecklist, section, start, steeringFile } from "@pmelab/gtd/flows"

      const reviewSince = (since) =>
        steeringFile(".gtd/REVIEW.md", { sections: [section("Review", many(reviewChecklist({ since })))] })

      export default async ({ human, scope }) => scope({}, async ({ agent }) => {
        await human("idle", "write NOTE.md to start a process")
        let base = start()
        for (;;) {
          await agent("building", "build it")
          await human("awaiting-review", "leave FEEDBACK.md for changes, or touch SIGNOFF.md to sign off", {
            label: "Awaiting your review",
            file: reviewSince(base),
          })
          base = head()
          await human("deciding", "sign off (clean tree) or send back for changes", {
            acceptClean: true,
          })
          if (changes({ paths: "FEEDBACK.md" }).some((c) => c.status === "added")) continue
          if (changes().length === 0) return
        }
      })
      """
    And I mark the current commit as "boundary"
    And a file "NOTE.md" with:
      """
      Build a thing.
      """
    When I run gtd land
    Then it succeeds
    And the last commit subject is "gtd(human): idle → building"
    And I run the pin beat

    # Before the first review round: gtd base names the process's diff base.
    When I run gtd with args "base"
    Then it succeeds
    And stdout contains the hash of "boundary"

    Given a file "src/a.ts" with:
      """
      export const a = 1
      """
    And a file ".gtd/REVIEW.md" with:
      """
      ## Review

      ## 🔍 Chunk

      - [ ] ./src/a.ts#1
      """
    When I run gtd land
    Then it succeeds
    And the last commit subject is "gtd(agent): building → awaiting-review"

    # Resting at `awaiting-review`: the review's `since`, the process's diff
    # base on the first round.
    When I run gtd with args "base"
    Then it succeeds
    And stdout contains the hash of "boundary"

    # Sign off — touch a file to leave a pending change (the resting state
    # declares no `C` row, so a genuinely clean tree would be a no-op here)
    # and land the round's own `deciding` commit.
    Given a file "SIGNOFF.md" with:
      """
      looks good
      """
    And a file ".gtd/REVIEW.md" with:
      """
      ## Review

      ## 🔍 Chunk

      - [x] ./src/a.ts#1
      """
    When I run gtd land
    Then it succeeds
    And the last commit subject is "gtd(human): awaiting-review → deciding"
    And I mark the current commit as "first-round"

    # `deciding` names no review: the process's diff base again.
    When I run gtd with args "base"
    Then it succeeds
    And stdout contains the hash of "boundary"

    # A second, incremental round: request changes via FEEDBACK.md.
    Given a file "FEEDBACK.md" with:
      """
      please tweak this
      """
    When I run gtd land
    Then it succeeds
    And the last commit subject is "gtd(human): deciding → building"

    # Back in `building`: no review, the process's diff base.
    When I run gtd with args "base"
    Then it succeeds
    And stdout contains the hash of "boundary"

    Given a file "src/a.ts" with:
      """
      export const a = 2
      """
    When I run gtd land
    Then it succeeds
    And the last commit subject is "gtd(agent): building → awaiting-review"

    # The second round's review starts from the previous round's boundary.
    When I run gtd with args "base"
    Then it succeeds
    And stdout contains the hash of "first-round"
    And stdout does not contain the hash of "boundary"

    Given a file "SIGNOFF2.md" with:
      """
      looks good this time too
      """
    When I run gtd land
    Then it succeeds
    And the last commit subject is "gtd(human): awaiting-review → deciding"
    And I mark the current commit as "second-round"

    # Sign off for good — the process closes, the unpin beat lands the
    # closing commit, and HEAD rests at the initial state again.
    When I run gtd land
    Then it succeeds
    And the last commit subject is "gtd(human): deciding → gtd:unpin"
    And I run the unpin beat
    And the current branch is "main"
    And the branch "gtd/main" tip subject is "gtd(check): gtd:unpin → idle"

    When I run gtd with args "base"
    Then it fails
    And stdout is empty
    And stderr contains "gtd base: refused"

  @inmem
  Scenario: gtd base refuses on a fresh idle repo — no process underway
    Given a test project
    And a gtd config file at "gtd.config.ts" with:
      """
      export default async ({ human, scope }) => scope({}, async ({ agent }) => {
        await human("idle", "write NOTE.md to start a process")
        await agent("building", "build it")
      })
      """
    When I run gtd with args "base"
    Then it fails
    And stdout is empty
    And stderr contains "gtd base: refused"

  @inmem
  Scenario: gtd base names the diff base a run step computed with git merge-base, and that range is the reviewed one
    Given a test project
    And a gtd config file at "gtd.config.ts" with:
      """
      import { changes, many, reviewChecklist, section, steeringFile, workflow } from "@pmelab/gtd/flows"

      export default workflow(async ({ human }) => {
        await human("idle", "write NOTE.md to start a process")
      })

      export const review = workflow(async function review({ human, run, scope }) {
        const base = (await run("merge-base", "git merge-base HEAD main")).output.trim()
        const files = changes({ since: base }).map((c) => c.path)
        const file = steeringFile("REVIEW.md", { sections: [section("Review", many(reviewChecklist({ since: base })))] })
        await scope({}, ({ agent }) => agent("reviewing", `review ${files.join(" and ")} into REVIEW.md`, { file }))
        await human("await-review", "read REVIEW.md", { file })
      })
      """
    And I mark the current commit as "boundary"
    And the shell command "git merge-base HEAD main" prints the hash of "boundary"
    And a commit "feat: add calculator" that adds "src/calc.ts" with:
      """
      export const add = (a: number, b: number) => a + b
      """
    And a commit "feat: add helper" that adds "src/other.ts" with:
      """
      export const untouched = () => true
      """
    When I run gtd with args "start review"
    Then it succeeds
    And the last commit subject is "gtd(human): merge-base"
    And I run the pin beat
    When I run the script beat
    Then it succeeds
    And the last commit subject is "gtd(check): merge-base → reviewing"
    When I run gtd next
    Then stdout contains "review src/calc.ts and src/other.ts into REVIEW.md"

    When I run gtd with args "base"
    Then it succeeds
    And stdout contains the hash of "boundary"
    And git diff --name-only against "boundary" names exactly:
      """
      src/calc.ts
      src/other.ts
      """
    Given a file "REVIEW.md" with:
      """
      ## Review

      ## Review

      ## 🔍 Chunk

      - [ ] ./src/calc.ts#1
      """
    When I run gtd land
    Then it succeeds
    And the last commit subject is "gtd(agent): reviewing → await-review"
    When I run gtd with args "base"
    Then it succeeds
    And stdout contains the hash of "boundary"

  @inmem
  Scenario: gtd base writes nothing — the repository is byte-identical before and after the call
    Given a test project
    And a gtd config file at "gtd.config.ts" with:
      """
      export default async ({ human, scope }) => scope({}, async ({ agent }) => {
        await human("idle", "write NOTE.md to start a process")
        await agent("building", "build it")
      })
      """
    And a file "NOTE.md" with:
      """
      Build a thing.
      """
    When I run gtd land
    Then it succeeds
    And the last commit subject is "gtd(human): idle → building"

    Given the git index has settled
    And I snapshot the repository
    When I run gtd with args "base"
    Then it succeeds
    And the repository snapshot is unchanged

  @inmem
  Scenario: gtd base prints exactly one hash plus a newline — no label, no surrounding text
    Given a test project
    And a gtd config file at "gtd.config.ts" with:
      """
      export default async ({ human, scope }) => scope({}, async ({ agent }) => {
        await human("idle", "write NOTE.md to start a process")
        await agent("building", "build it")
      })
      """
    And a file "NOTE.md" with:
      """
      Build a thing.
      """
    When I run gtd land
    Then it succeeds

    When I run gtd with args "base"
    Then it succeeds
    And stdout matches "^[0-9a-f]{7,40}\n$"
