@inmem
Feature: gtd drive asks the judge each time a process reaches a judge state

  A judge state reached again at a new commit, after a handoff to a person, gets
  a verdict again. The person is not asked to wait for a judge that never ran.

  Scenario: the same judge is asked again after a human handoff
    Given a drive project with the workflow:
      """
      import { workflow } from "@pmelab/gtd/flows"

      export default workflow(async ({ human, judge }) => {
        await human("idle", { message: "write .gtd/NEXT.md to start" })
        for (;;) {
          const { answers } = await judge("check", {
            questions: [{ id: "ready", primitive: "noul", instructions: "Ready?", criteria: "" }],
            evidence: { note: "n" },
            message: "the judge decides",
          })
          if (answers.ready?.answer === "yes") break
          await human("handoff", { file: ".gtd/HANDOFF.md", message: "add what is missing" })
        }
        await human("done", { message: "finished", acceptClean: true })
      })
      """
    And the drive file ".gtd/NEXT.md" holds:
      """
      go
      """
    And the judge answers "no" the first time
    And I will press "e"
    And I will press "p"
    When I run gtd drive
    Then the judge was asked 2 times
    And the drive screen shows "finished"
    And gtd drive exits 0
