@live
Feature: a run step's output keeps stdout and stderr in order

  Real processes only: the merge order of the two streams is the shell's.

  Scenario: interleaved stdout and stderr keep their order
    Given a test project
    And a gtd config file at "gtd.config.ts" with:
      """
      import { agent, human, run } from "@pmelab/gtd/flows"

      export default async () => {
        await human("idle", { message: "write NOTE.md to start a process" })
        const result = await run("shipping", "echo out1; echo err1 >&2; echo out2; exit 2")
        await agent("after", `[${result.output}]`)
      }
      """
    And the working tree is committed as "chore: gtd config"
    And a file "NOTE.md" with:
      """
      Ship it.
      """
    And gtd lands "gtd(human): idle → shipping"
    And I run the pin beat
    When I run the script beat
    Then ".gtd/run/shipping#1.log" at "HEAD" reads:
      """
      out1
      err1
      out2
      """
