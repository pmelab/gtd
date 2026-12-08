@inmem
Feature: New worktree from the command line

  `gtd workspace new <project> "<text>"` makes a worktree as the dashboard's
  New worktree does: `nameWorktree` names it from the text when configured,
  else the text is the branch. It prints only the new worktree's path.

  Background:
    Given the worktrees adapter reports these worktrees:
      | project | branch |
      | portal  | main   |
      | portal  | login  |

  Scenario: the hook names the worktree from the text and the project
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({
        nameWorktree: async (text, { project }) => {
          return { branch: `${project}-${text.toLowerCase().replace(/ /g, "-")}`, description: `About: ${text}` }
        },
      })
      """
    When I start gtd workspace
    And I run "gtd workspace new portal 'Fix Login'" in the workspace
    Then the command exits 0
    And the command printed only the path of "portal/portal-fix-login"
    And gtd made these adapter calls:
      | call             | worktree                |
      | worktrees.create | portal/portal-fix-login |
      | services.up      | portal/portal-fix-login |
    And the worktree "portal/portal-fix-login" was created with the description "About: Fix Login"
    And the audit log reads:
      | identity | endpoint | project | worktree         | action         | outcome  |
      | -        | cli      | portal  | portal-fix-login | createWorktree | accepted |

  Scenario: a hook error exits 1 with its message
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({
        nameWorktree: async () => {
          throw new Error("no name for boom")
        },
      })
      """
    When I start gtd workspace
    And I run "gtd workspace new portal boom" in the workspace
    Then the command exits 1, printing:
      """
      gtd workspace new: no name for boom
      """
    And gtd made no adapter calls

  Scenario: without nameWorktree the text is the branch, as on the dashboard
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({})
      """
    When I start gtd workspace
    And I run "gtd workspace new portal signup" in the workspace
    Then the command exits 0
    And the command printed only the path of "portal/signup"
    And gtd made these adapter calls:
      | call             | worktree      |
      | worktrees.create | portal/signup |
      | services.up      | portal/signup |

  Scenario: an unknown project exits 1
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({})
      """
    When I start gtd workspace
    And I run "gtd workspace new nowhere signup" in the workspace
    Then the command exits 1, printing:
      """
      gtd workspace new: no project nowhere
      """
    And gtd made no adapter calls

  Scenario: an adapter error exits 1 with its message
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { defineWorkspace } from "@pmelab/gtd/workspace"

      export const workspace = defineWorkspace({})
      """
    And the worktrees adapter adds the worktree "portal/signup"
    And "portal/signup" has a commit that is on no remote
    And the worktree "portal/signup" is gone but its branch stays
    When I start gtd workspace
    And I run "gtd workspace new portal signup" in the workspace
    Then the command exits 1, printing:
      """
      gtd workspace new: a branch named signup exists
      """

  Scenario: the project and the text are both required
    When I run "gtd workspace new portal" in the workspace
    Then the command exits 2, printing:
      """
      gtd workspace new: missing text argument
      """
