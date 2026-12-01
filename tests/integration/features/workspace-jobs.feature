@inmem
Feature: jobs run scheduled work that starts nothing

  A job is a `job()` export of gtd.workspace.ts. Its `run` gets the context of
  a feed poll, runs once when the supervisor starts and then once per `every`.
  A job adds nothing to the Inbox or to dispatch. A throw fails the job like a
  failing feed, and a pause holds it.

  Background:
    Given the worktrees adapter reports these worktrees:
      | project | branch |
      | portal  | main   |
    And the command "deploy status" prints:
      """
      ok
      """

  Scenario: a job runs on its schedule and files nothing
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { job } from "@pmelab/gtd/workspace"

      export const deploys = job({
        project: "portal",
        every: "5m",
        run: async (ctx) => {
          await ctx.exec(["deploy", "status"])
        },
      })
      """
    When I start gtd workspace
    Then the command "deploy status" ran 1 time
    When the clock advances "5m"
    Then the command "deploy status" ran 2 times
    And the Inbox lists:
      | feed | key | title | state |

  Scenario: a job that throws is reported as a failing feed
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { job } from "@pmelab/gtd/workspace"

      export const deploys = job({
        project: "portal",
        every: "5m",
        run: async () => {
          throw new Error("deploy: unreachable")
        },
      })
      """
    When I start gtd workspace
    Then the Inbox reports these feeds:
      | feed    | project | mode    | failing            |
      | deploys | portal  | propose | deploy: unreachable |

  Scenario: a pause of the project holds the job until resume
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { job } from "@pmelab/gtd/workspace"

      export const deploys = job({
        project: "portal",
        every: "5m",
        run: async (ctx) => {
          await ctx.exec(["deploy", "status"])
        },
      })
      """
    When I start gtd workspace
    And I run "gtd workspace pause portal" in the workspace
    And the clock advances "10m"
    Then the command "deploy status" ran 1 time
    When I run "gtd workspace resume portal" in the workspace
    And the clock advances "5m"
    Then the command "deploy status" ran 2 times
