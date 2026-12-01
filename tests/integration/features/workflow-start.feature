@inmem
Feature: gtd start <name> — start a brand new process on a named workflow

  `gtd start <name>` (always authenticated as `human`) starts a process on
  the named workflow; an ordinary start runs the default. Every
  `workflow()` export of a `gtd.config.ts` is a workflow named by its export. The
  workflow's name is recorded on the opening commit (`Gtd-Workflow:`), so every
  later command replays that workflow. Repeatable `--param <name>=<value>`
  supplies that process's fixed vars, which must already be declared by the
  workflow's `defaults` option (or its factory's options).

  A workflow's `base` option fixes its diff base: below, `review`'s is
  the merge-base of `--param reviewBase=<commitish>` and HEAD; the empty string
  means the default branch (`origin/HEAD`, else `main`). A base with nothing
  between it and HEAD is refused. `fix` has no base and needs no `--param`.

  Resting at the initial state is required — a process already underway
  refuses. The working tree need not be clean: whatever it carries is CAPTURED
  into the opening commit, exactly like an ordinary `gtd land`.

  Background:
    Given a test project
    And a gtd config file at "gtd.config.ts" with:
      """
      import { start, workflow } from "@pmelab/gtd/flows"

      const defaults = { reviewBase: "" }
      const base = (workflow, vars) =>
        workflow === "review" ? (vars.reviewBase ?? "") : undefined

      export default workflow(async function feature({ human, scope }) { return scope({}, async ({ agent }) => {
        await human("idle", { message: "write NOTE.md to start a process" })
        await agent("working", "develop the note")
      }) }, { params: defaults, base })

      export const review = workflow(async function review({ run, scope }) { return scope({}, async ({ agent }) => {
        await scope("review-gate", () => run("check", "true"))
        await scope("build", async ({ agent }) => {
          await scope("health", () => run("check", "true"))
          await scope("review", () => agent("reviewing", `Review everything since ${start()}.`))
        })
      }) }, { params: defaults, base })

      export const fix = workflow(async function fix({ run }) {
        await run("fix-precheck", "true")
      }, { params: defaults, base })
      """
  Scenario: happy path — a local branch started for review, gated then resting at build.review.reviewing
    And I mark the current commit as "base"
    And a commit "feat: add calculator" that adds "src/calc.ts" with:
      """
      export const add = (a: number, b: number) => a + b
      """
    When I run gtd with args "start review --param reviewBase=base"
    Then it succeeds
    And the last commit subject is "gtd(human): review-gate.check"
    When I run the pin beat
    And I run gtd land
    Then it succeeds
    And the last commit subject is "gtd(check): review-gate.check → build.health.check"
    When I run gtd land
    Then it succeeds
    And the last commit subject is "gtd(check): build.health.check → build.review.reviewing"
    When I run gtd next
    Then it succeeds
    # The reviewing prompt names the fixed base: `start()` is the review base.
    And stdout contains the hash of "base"
    And stdout does not contain "## Full diff under review"
    And stdout does not contain "diff --git"

  Scenario: a dirty working tree is captured into the opening commit, not refused
    Given I mark the current commit as "base"
    And a commit "feat: add calculator" that adds "src/calc.ts" with:
      """
      export const add = (a: number, b: number) => a + b
      """
    And a file "scratch.txt" with:
      """
      not committed yet
      """
    When I run gtd with args "start review --param reviewBase=base"
    Then it succeeds
    And the last commit subject is "gtd(human): review-gate.check"

  Scenario: an unknown workflow name is a usage error pointing at the list
    Given a gtd config file at "gtd.config.ts" with:
      """
      import { workflow } from "@pmelab/gtd/flows"

      export default async ({ human, scope }) => scope({}, async ({ agent }) => {
        await human("idle", { message: "go" })
        await agent("working", "do it")
      })

      export const hotfix = workflow(async ({ scope }) => scope({}, async ({ agent }) => {
        await agent("patch", "Patch it.")
      }))
      """
    And I record the commit count
    When I run gtd with args "start release"
    Then the exit code is 2
    And stderr contains "gtd start release: no workflow is named \"release\" — run `gtd start` to list them"
    And the commit count is unchanged

  Scenario: "default" is not a startable name
    When I run gtd with args "start default"
    Then the exit code is 2
    And stderr contains "no workflow is named \"default\""

  Scenario: "--entry" is gone — an ordinary unknown flag
    When I run gtd with args "--entry review-gate.check"
    Then the exit code is 2
    And stderr contains "unknown option '--entry'"

  Scenario: refuses when a gtd process is already underway
    Given a file "NOTE.md" with:
      """
      a sketch
      """
    And I run gtd land
    And I record the commit count
    When I run gtd with args "start review"
    Then it fails
    And stderr contains "a process is already underway"
    And the commit count is unchanged

  Scenario: an undeclared "--param" name is a usage error
    When I run gtd with args "start review --param bogus=1"
    Then the exit code is 2
    And stderr contains "--param name(s) not declared by this workflow"

  Scenario: a blank "reviewBase" reviews since the default branch's merge-base
    Given I mark the current commit as "main"
    And a commit "feat: add calculator" that adds "src/calc.ts" with:
      """
      export const add = (a: number, b: number) => a + b
      """
    When I run gtd with args "start review"
    Then it succeeds
    And the last commit body contains "Gtd-Review-Base: " followed by the hash of "main"
    And the last commit subject is "gtd(human): review-gate.check"

  Scenario: a blank "reviewBase" with nothing beyond the default branch is refused — nothing to review
    When I run gtd with args "start review"
    Then it fails
    And stderr contains "nothing to review: HEAD has no commits beyond main"

  Scenario: a "reviewBase" on a diverged branch pins the merge-base, not the named tip
    Given a commit "feat: shared work" that adds "shared.txt" with:
      """
      shared
      """
    And I mark the current commit as "shared"
    And a commit "feat: branch a work" that adds "a.txt" with:
      """
      a
      """
    And I mark the current commit as "branch-a"
    And I hard-reset to "shared"
    And a commit "feat: branch b work" that adds "b.txt" with:
      """
      b
      """
    When I run gtd with args "start review --param reviewBase=branch-a"
    Then it succeeds
    And the last commit body contains "Gtd-Review-Base: " followed by the hash of "shared"

  Scenario: refuses a "reviewBase" that does not resolve
    When I run gtd with args "start review --param reviewBase=no-such-ref"
    Then it fails
    And stderr contains "\"no-such-ref\" does not resolve to a commit"

  Scenario: refuses a "reviewBase" that resolves to HEAD — nothing to review
    Given I mark the current commit as "here"
    When I run gtd with args "start review --param reviewBase=here"
    Then it fails
    And stderr contains "nothing to review: HEAD has no commits beyond here"

  Scenario: two exported functions plus a default — "gtd start hotfix" starts hotfix, an ordinary start runs the default, and every later command replays on the pinned workflow
    Given a gtd config file at "gtd.config.ts" with:
      """
      import { workflow } from "@pmelab/gtd/flows"

      export default async ({ human }) => {
        await human("idle", { message: "go" })
      }

      export const hotfix = workflow(async ({ scope }) => scope({}, async ({ agent }) => {
        await agent("patch", "Patch the login.")
        await agent("verify", "Verify the patch.")
      }))

      export const release = workflow(async ({ scope }) => scope({}, async ({ agent }) => {
        await agent("tag", "Tag it.")
      }))
      """
    When I run gtd with args "start hotfix"
    Then it succeeds
    And the last commit subject is "gtd(human): patch"
    And the last commit body contains "Gtd-Workflow: hotfix"
    When I run the pin beat
    And I run gtd next
    Then it succeeds
    And stdout contains "Patch the login."
    When I run gtd next with "--json=workflow"
    Then it succeeds
    And stdout contains "hotfix"
    Given a file "fix.txt" with:
      """
      fixed
      """
    When I run gtd land
    Then it succeeds
    And the last commit subject is "gtd(agent): patch → verify"
    When I run gtd next
    Then it succeeds
    And stdout contains "Verify the patch."

  Scenario: an ordinary start runs the default export, and status names it "default"
    Given a gtd config file at "gtd.config.ts" with:
      """
      import { workflow } from "@pmelab/gtd/flows"

      export default async ({ human }) => {
        await human("idle", { message: "go" })
      }

      export const hotfix = workflow(async ({ human }) => {
        await human("patching", { message: "patch" })
      })
      """
    When I run gtd next
    Then it succeeds
    And stdout contains "State: idle"
    And stdout contains "Workflow: default"

  Scenario: a repo exporting only hotfix has no ordinary start — gtd says to export a default
    Given a gtd config file at "gtd.config.ts" with:
      """
      export const hotfix = async ({ scope }) => scope({}, async ({ agent }) => {
        await agent("patch", "Patch it.")
      })
      """
    When I run gtd next
    Then it fails
    And stderr contains "no default export"
    And stderr contains "write one"

  Scenario: a workflow re-exported from another module is startable
    Given a gtd config file at "helpers.ts" with:
      """
      import { workflow } from "@pmelab/gtd/flows"

      export const feature = async ({ human }) => {
        await human("idle", { message: "go" })
      }

      export const unwind = workflow(async ({ scope }) => scope({}, async ({ agent }) => {
        await agent("unwinding", "Unwind it.")
      }))
      """
    And a gtd config file at "gtd.config.ts" with:
      """
      export { feature as default, unwind } from "./helpers"
      """
    When I run gtd with args "start unwind"
    Then it succeeds
    And the last commit body contains "Gtd-Workflow: unwind"

  Scenario: removing the pinned export mid-process is refused with the abandon advice
    Given a gtd config file at "gtd.config.ts" with:
      """
      import { workflow } from "@pmelab/gtd/flows"

      export default async ({ human }) => {
        await human("idle", { message: "go" })
      }

      export const hotfix = workflow(async ({ scope }) => scope({}, async ({ agent }) => {
        await agent("patch", "Patch it.")
      }))
      """
    And I run gtd with args "start hotfix"
    And I run the pin beat
    And "gtd.config.ts" is modified to:
      """
      export default async ({ human }) => {
        await human("idle", { message: "go" })
      }
      """
    When I run gtd next
    Then it fails
    And stderr contains "runs workflow \"hotfix\", which gtd.config.ts no longer defines"
    And stderr contains "gtd abandon"

  Scenario: editing the default mid-process does not change the pinned workflow
    Given a gtd config file at "gtd.config.ts" with:
      """
      import { workflow } from "@pmelab/gtd/flows"

      export default async ({ human }) => {
        await human("idle", { message: "go" })
      }

      export const hotfix = workflow(async ({ scope }) => scope({}, async ({ agent }) => {
        await agent("patch", "Patch it.")
      }))
      """
    And I run gtd with args "start hotfix"
    And I run the pin beat
    And "gtd.config.ts" is modified to:
      """
      import { workflow } from "@pmelab/gtd/flows"

      export default async ({ human }) => {
        await human("something-else", { message: "go" })
      }

      export const hotfix = workflow(async ({ scope }) => scope({}, async ({ agent }) => {
        await agent("patch", "Patch it.")
      }))
      """
    When I run gtd next with "--json=state"
    Then it succeeds
    And stdout contains "patch"

  Scenario: an opening commit with no Gtd-Workflow trailer is a removed --entry process, refused with the abandon advice
    Given a gtd config file at "gtd.config.ts" with:
      """
      import { workflow } from "@pmelab/gtd/flows"

      export default async ({ human }) => {
        await human("idle", { message: "go" })
      }

      export const hotfix = workflow(async ({ scope }) => scope({}, async ({ agent }) => {
        await agent("patch", "Patch it.")
        await agent("verify", "Verify it.")
      }))
      """
    And a commit "gtd(human): patch" that adds "NOTE.md" with:
      """
      legacy
      """
    And a commit "gtd(agent): patch → verify\n\nGtd-Step: patch#1" that adds "other.txt" with:
      """
      other
      """
    When I run gtd next
    Then it fails
    And stderr contains "opened by `gtd --entry`"
    And stderr contains "gtd abandon"

  Scenario: a --entry opening at HEAD is refused too, not read as an idle repository
    Given a commit "gtd(human): fix-precheck" that adds "NOTE.md" with:
      """
      legacy
      """
    When I run gtd next
    Then it fails
    And stderr contains "opened by `gtd --entry`"
    When I run gtd with args "start fix"
    Then it fails
    When I run gtd with args "abandon"
    Then it succeeds

  Scenario: a named workflow cannot land on the default's first step — it would read back as finished
    Given a gtd config file at "gtd.config.ts" with:
      """
      import { workflow } from "@pmelab/gtd/flows"

      export default async ({ human }) => {
        await human("idle", { message: "go" })
      }

      export const hotfix = workflow(async ({ human, scope }) => scope({}, async ({ agent }) => {
        await agent("patch", "Patch it.")
        await human("idle", { message: "done?" })
        await agent("verify", "Verify it.")
      }))
      """
    And I run gtd with args "start hotfix"
    And I run the pin beat
    And a file "fix.txt" with:
      """
      fixed
      """
    When I run gtd land
    Then it fails
    And stderr contains "workflow \"hotfix\" reaches step \"idle\", the default workflow's first step"
