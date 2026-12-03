@live
Feature: a run step's output decides the next step the same way live and in replay

  Real git only: whether `.gtd/run/` logs are ignored is git's decision.

  Scenario Outline: the branch taken on a run step's output survives replay (<ignore>)
    Given a test project
    And a file ".gitignore" with:
      """
      node_modules
      <ignore>
      """
    And a gtd config file at "gtd.config.ts" with:
      """
      export default async ({ human, run }) => {
        await human("idle", "write NOTE.md to start a process")
        const since = (await run("last-reviewed", "printf 1f9b405")).output.trim()
        if (since === "") await run("base", "printf base")
        else await human("review", `review since ${since}`)
      }
      """
    And the working tree is committed as "chore: gtd config"
    And a file "NOTE.md" with:
      """
      Review it.
      """
    And gtd lands "gtd(human): idle → last-reviewed"
    And I run the pin beat
    When I run the script beat
    Then the last commit subject is "gtd(check): last-reviewed → review"
    When I run gtd with "next"
    Then it succeeds
    And stdout contains "review since 1f9b405"

    Examples:
      | ignore    |
      | # nothing |
      | *.log     |
