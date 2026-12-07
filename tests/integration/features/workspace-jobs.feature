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
      | feed    | project | failing             |
      | deploys | portal  | deploy: unreachable |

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

  Scenario: the dashboard shows the notices a job returns now
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { job } from "@pmelab/gtd/workspace"

      export const strays = job({
        project: "portal",
        every: "5m",
        run: async (ctx) => JSON.parse((await ctx.exec(["tracker", "strays"])).stdout),
      })
      """
    And the command "tracker strays" prints:
      """
      [
        { "title": "PROJ-1", "url": "https://tracker.example/PROJ-1", "reason": "no feed picks it up" },
        { "title": "PROJ-2", "url": "https://tracker.example/PROJ-2", "reason": "no feed picks it up" }
      ]
      """
    When I start gtd workspace
    Then the dashboard shows these job notices:
      | job    | title  | url                           | reason              |
      | strays | PROJ-1 | https://tracker.example/PROJ-1 | no feed picks it up |
      | strays | PROJ-2 | https://tracker.example/PROJ-2 | no feed picks it up |
    When the command "tracker strays" prints:
      """
      [{ "title": "PROJ-2", "url": "https://tracker.example/PROJ-2", "reason": "no feed picks it up" }]
      """
    And the clock advances "5m"
    Then the dashboard shows these job notices:
      | job    | title  | url                           | reason              |
      | strays | PROJ-2 | https://tracker.example/PROJ-2 | no feed picks it up |

  Scenario: a job that returns nothing shows no notices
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
    Then the dashboard shows these job notices:
      | job | title | url | reason |
    And the Inbox reports these feeds:
      | feed    | project | failing |
      | deploys | portal  |         |
    And gtd sent no notification

  Scenario: a job that returns something other than notices is reported as a failing feed
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { job } from "@pmelab/gtd/workspace"

      export const strays = job({
        project: "portal",
        every: "5m",
        run: () => [{ title: "PROJ-1" }] as never,
      })
      """
    When I start gtd workspace
    Then the Inbox reports these feeds:
      | feed   | project | failing                                                       |
      | strays | portal  | notice 0: url: is required; notice 0: reason: is required |

  Scenario: a new notice is pushed once, also across a restart, and again when it comes back
    Given a workspace file "gtd.workspace.ts" with:
      """
      import { job } from "@pmelab/gtd/workspace"

      export const strays = job({
        project: "portal",
        every: "5m",
        run: async (ctx) => JSON.parse((await ctx.exec(["tracker", "strays"])).stdout),
      })
      """
    And the command "tracker strays" prints:
      """
      []
      """
    When I start gtd workspace
    And the command "tracker strays" prints:
      """
      [{ "title": "PROJ-1", "url": "https://tracker.example/PROJ-1", "reason": "no feed picks it up" }]
      """
    And the clock advances "5m"
    And the clock advances "5m"
    And I stop gtd workspace
    And I start gtd workspace
    Then gtd sent these notifications:
      | key                                                 | kind   | title  | body                | link                          | priority |
      | notice:strays:https://tracker.example/PROJ-1:PROJ-1 | notice | PROJ-1 | no feed picks it up | /PROJ-1                       | default  |
    When the command "tracker strays" prints:
      """
      []
      """
    And the clock advances "5m"
    And the command "tracker strays" prints:
      """
      [{ "title": "PROJ-1", "url": "https://tracker.example/PROJ-1", "reason": "no feed picks it up" }]
      """
    And the clock advances "5m"
    Then gtd sent these notifications:
      | key                                                 |
      | notice:strays:https://tracker.example/PROJ-1:PROJ-1 |
      | notice:strays:https://tracker.example/PROJ-1:PROJ-1 |
