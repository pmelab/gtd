Feature: each worktree shows its service chips

  The services adapter reports the services of each worktree: name, URL,
  running, error. The Projects view shows them next to the worktree, and each
  URL is a link, so the app opens with one tap. gtd owns no DNS: it links to
  the URLs the adapter reports. gtd lists a worktree's services once, when it
  first sees the worktree or brings its services up, and again when a person
  holds or releases them, never on a timer. Scenarios run the supervisor
  in-process with the services adapter's twin.

  @inmem
  Scenario: each worktree shows the services the adapter reports for it
    Given a workspace file "gtd.workspace.ts" with:
      """
      export const workspace = {}
      """
    And the worktrees adapter reports these worktrees:
      | project | branch |
      | portal  | main   |
      | portal  | login  |
      | api     | main   |
    And the services adapter reports these services:
      | worktree     | service | url                                | running | error       |
      | portal/main  | web     | https://web.portal.example.ts.net  | yes     |             |
      | portal/login | web     | https://web.login.portal.example.ts.net | no |             |
      | portal/login | jobs    |                                    | no      | exit code 3 |
    When I start gtd workspace
    Then the Projects view shows these service chips:
      | worktree     | service | url                                     | running | error       |
      | portal/main  | web     | https://web.portal.example.ts.net       | yes     |             |
      | portal/login | web     | https://web.login.portal.example.ts.net | no      |             |
      | portal/login | jobs    |                                         | no      | exit code 3 |

  @inmem
  Scenario: a started space process registers the stack of each main checkout of a project with services
    Given a workspace file "gtd.workspace.ts" with:
      """
      export const workspace = {
        projects: {
          notes: { services: {} },
          shop: { services: { template: "~/stacks/shop.toml" } },
        },
      }
      """
    And the worktrees adapter reports these worktrees:
      | project | branch |
      | notes   | main   |
      | shop    | main   |
      | shop    | login  |
      | portal  | main   |
    And the services adapter reports these services:
      | worktree   | service | url | running | error       |
      | notes/main | web     |     | no      | exit code 3 |
    When I start gtd workspace
    Then gtd made these adapter calls:
      | call        | worktree   |
      | services.up | notes/main |
      | services.up | shop/main  |
    And the supervisor printed:
      """
      space gtd:box: services.up of notes: web did not start
      """
    And the Projects view lists:
      | project | worktree | status | label |
      | notes   | main     | idle   | Idle  |
      | portal  | main     | idle   | Idle  |
      | shop    | main     | idle   | Idle  |
      | shop    | login    | idle   | Idle  |

  @inmem
  Scenario: a main checkout's services are listed again once its stack is registered
    Given a workspace file "gtd.workspace.ts" with:
      """
      export const workspace = { projects: { portal: { services: {} } } }
      """
    And the worktrees adapter reports these worktrees:
      | project | branch |
      | portal  | main   |
    And the services adapter holds its ups
    When I start gtd workspace
    And the services adapter reports these services:
      | worktree    | service | url                                      | running | error |
      | portal/main | web     | https://web.main.portal.example.ts.net | yes     |       |
    And the services adapter finishes its ups
    And 1 second passes
    Then the Projects view shows these service chips:
      | worktree    | service | url                                      | running | error |
      | portal/main | web     | https://web.main.portal.example.ts.net | yes     |       |

  @inmem
  Scenario: the services are listed once per worktree, never on a timer
    Given a workspace file "gtd.workspace.ts" with:
      """
      export const workspace = { pollEvery: "20s" }
      """
    And the worktrees adapter reports these worktrees:
      | project | branch |
      | portal  | main   |
    When I start gtd workspace
    And the services adapter reports these services:
      | worktree    | service | url | running | error |
      | portal/main | web     |     | yes     |       |
    And 700 seconds pass
    Then the Projects view shows these service chips:
      | worktree | service | url | running | error |
    And gtd listed the services of:
      | worktree    |
      | portal/main |

  @inmem
  Scenario: a new worktree's and the main checkout's services are listed once they are up
    Given a workspace file "gtd.workspace.ts" with:
      """
      export const workspace = {}
      """
    And the worktrees adapter reports these worktrees:
      | project | branch |
      | portal  | main   |
    When I start gtd workspace
    And I create the worktree "login" in "portal"
    And 1 second passes
    Then gtd made these adapter calls:
      | call             | worktree     |
      | worktrees.create | portal/login |
      | services.up      | portal/login |
    And gtd listed the services of:
      | worktree     |
      | portal/main  |
      | portal/main  |
      | portal/login |

  @inmem
  Scenario: a services adapter that fails keeps the worktrees and says so
    Given a workspace file "gtd.workspace.ts" with:
      """
      export const workspace = {}
      """
    And the worktrees adapter reports these worktrees:
      | project | branch |
      | portal  | main   |
    And the services adapter fails with "the pitchfork supervisor is not running"
    When I start gtd workspace
    Then the Projects view lists:
      | project | worktree | status | label |
      | portal  | main     | idle   | Idle  |
    And the Projects view shows "portal/main" with services unavailable: "the pitchfork supervisor is not running"

  @inmem
  Scenario: a failed listing is tried again on the next read of the worktree
    Given a workspace file "gtd.workspace.ts" with:
      """
      export const workspace = {}
      """
    And the worktrees adapter reports these worktrees:
      | project | branch |
      | portal  | main   |
    And the services adapter reports these services:
      | worktree    | service | url | running | error |
      | portal/main | web     |     | yes     |       |
    And the services adapter fails with "the pitchfork supervisor is not running"
    When I start gtd workspace
    And the services adapter answers again
    And a commit lands on "portal/main"
    And 1 second passes
    Then the Projects view shows these service chips:
      | worktree    | service | url | running | error |
      | portal/main | web     |     | yes     |       |

  @inmem
  Scenario: the end of a drive tells the services adapter, and a running drive does not
    Given a workspace file "gtd.workspace.ts" with:
      """
      export const workspace = {}
      """
    And the worktrees adapter reports these worktrees:
      | project | branch |
      | portal  | main   |
      | portal  | login  |
      | portal  | signup |
    And the services adapter reports these services:
      | worktree      | service | url | running | error |
      | portal/login  | web     |     | yes     |       |
      | portal/signup | web     |     | yes     |       |
    And gtd next --json in "portal/login" prints:
      """
      { "kind": "prompt", "actor": "agent", "idle": false, "label": "Build" }
      """
    And gtd next --json in "portal/signup" prints:
      """
      { "kind": "prompt", "actor": "agent", "idle": false, "label": "Build" }
      """
    And a driver that an earlier supervisor started runs in "portal/login"
    And a driver that an earlier supervisor started runs in "portal/signup"
    When I start gtd workspace
    And the driver in "portal/login" exits 0
    Then gtd made these adapter calls:
      | call          | worktree     |
      | services.idle | portal/login |
    And the driver in "portal/signup" still runs

  @inmem
  Scenario: a run that reaches a human gate tells the services adapter, while its driver waits
    Given a workspace file "gtd.workspace.ts" with:
      """
      export const workspace = {}
      """
    And the worktrees adapter reports these worktrees:
      | project | branch |
      | portal  | main   |
      | portal  | login  |
      | portal  | signup |
    And gtd next --json in "portal/login" prints:
      """
      { "kind": "prompt", "actor": "agent", "idle": false, "label": "Build" }
      """
    And gtd next --json in "portal/signup" prints:
      """
      { "kind": "prompt", "actor": "agent", "idle": false, "label": "Build" }
      """
    And a driver that an earlier supervisor started runs in "portal/login"
    And a driver that an earlier supervisor started runs in "portal/signup"
    When I start gtd workspace
    And gtd next --json in "portal/login" prints:
      """
      { "kind": "review", "actor": "human", "idle": false, "label": "Review", "file": "REVIEW.md" }
      """
    And the .gtd files of "portal/login" change
    And 1 second passes
    Then gtd made these adapter calls:
      | call          | worktree     |
      | services.idle | portal/login |
    And the driver in "portal/login" still runs

  @inmem
  Scenario: a run that waits for a signal tells the services adapter, while its driver waits
    Given a workspace file "gtd.workspace.ts" with:
      """
      export const workspace = {}
      """
    And the worktrees adapter reports these worktrees:
      | project | branch |
      | portal  | main   |
      | portal  | login  |
      | portal  | signup |
    And gtd next --json in "portal/login" prints:
      """
      { "kind": "prompt", "actor": "agent", "idle": false, "label": "Build" }
      """
    And gtd next --json in "portal/signup" prints:
      """
      { "kind": "prompt", "actor": "agent", "idle": false, "label": "Build" }
      """
    And a driver that an earlier supervisor started runs in "portal/login"
    And a driver that an earlier supervisor started runs in "portal/signup"
    And the command "git log -1 --format=%ct" prints:
      """
      0
      """
    When I start gtd workspace
    And gtd next --json in "portal/login" prints:
      """
      { "kind": "capture", "actor": "signal", "idle": false, "label": "Wait for merge", "signal": { "kinds": ["merged"] } }
      """
    And the .gtd files of "portal/login" change
    And 1 second passes
    Then gtd made these adapter calls:
      | call          | worktree     |
      | services.idle | portal/login |
    And the driver in "portal/login" still runs

  @inmem
  Scenario: a driver that already waits at a human gate when gtd workspace starts tells the services adapter when it exits
    Given a workspace file "gtd.workspace.ts" with:
      """
      export const workspace = {}
      """
    And the worktrees adapter reports these worktrees:
      | project | branch |
      | portal  | main   |
      | portal  | login  |
    And gtd next --json in "portal/login" prints:
      """
      { "kind": "review", "actor": "human", "idle": false, "label": "Review", "file": "REVIEW.md" }
      """
    And a driver that an earlier supervisor started runs in "portal/login"
    When I start gtd workspace
    And the driver in "portal/login" exits 0
    Then gtd made these adapter calls:
      | call          | worktree     |
      | services.idle | portal/login |

  @inmem
  Scenario: a person holds a worktree's services and releases the hold
    Given a workspace file "gtd.workspace.ts" with:
      """
      export const workspace = {}
      """
    And the worktrees adapter reports these worktrees:
      | project | branch |
      | portal  | main   |
      | portal  | login  |
    And the services adapter reports these services:
      | worktree     | service | url | running | error |
      | portal/login | web     |     | no      |       |
    When I start gtd workspace
    Then the Projects view shows "portal/login" with services not held
    When I hold the services of "portal/login"
    Then the Projects view shows "portal/login" with services held
    And the Projects view shows these service chips:
      | worktree     | service | url | running | error |
      | portal/login | web     |     | yes     |       |
    When I release the services of "portal/login"
    Then the Projects view shows "portal/login" with services not held
    And gtd made these adapter calls:
      | call             | worktree     |
      | services.hold    | portal/login |
      | services.release | portal/login |
    And gtd listed the services of:
      | worktree     |
      | portal/main  |
      | portal/login |
      | portal/login |
      | portal/login |
