@inmem
Feature: a scenario controls the commands and the history a workflow sees

  A step's script may run programs the in-memory repository has none of: a
  canned command stands in for each, matched by the command as the script
  spells it. Branches and refs are set up before the process starts, so a
  workflow that reads another branch or a remote ref finds them.

  Background:
    Given a gtd config with:
      """
      import { head, read, workflow } from "@pmelab/gtd/flows"
      const check = async (run, name, command, report = ".gtd/FEEDBACK.md") => {
        const q = (v) => `'${v}'`
        const out = q(`${report}.output`)
        await run(name, [
          "#!/usr/bin/env sh",
          "set +e",
          `mkdir -p "$(dirname ${q(report)})"`,
          "(",
          command,
          `) > ${out} 2>&1`,
          "code=$?",
          'if [ "$code" -ne 0 ]; then',
          `  if [ -s ${out} ]; then`,
          `    mv ${out} ${q(report)}`,
          "  else",
          `    rm -f ${out}`,
          `    printf 'the test command failed with exit code %s and produced no output.' "$code" > ${q(report)}`,
          "  fi",
          `  printf '\\n<!-- gtd check %s -->\\n' ${q(head().slice(0, 7))} >> ${q(report)}`,
          "else",
          `  rm -f ${out} ${q(report)}`,
          "fi",
          "",
        ].join("\n"))
        return read(report) === undefined
      }

      export const tested = workflow(async ({ human, run }) => {
        const green = await check(run, "test", "npm test")
        await human(green ? "sign-off" : "red")
      })

      export const restored = workflow(async ({ human, run }) => {
        await run("restore", "#!/usr/bin/env sh\nset -e\ngit show 'origin/main:a.txt' > 'a.txt'\n")
        await human("done")
      })

      export default tested
      """
    And a file "a.txt" with:
      """
      base
      """
    And the working tree is committed as "chore: base"

  Scenario: a red canned command writes its output to the check's report
    Given the command "npm test" exits 1 with:
      """
      1 failing
      """
    And step "test" runs its script
    When gtd starts workflow "tested"
    And the process is driven
    Then the process rests at "red"
    And ".gtd/FEEDBACK.md" contains "1 failing"

  Scenario: a green canned command passes the check
    Given the command "npm test" exits 0
    And step "test" runs its script
    When gtd starts workflow "tested"
    And the process is driven
    Then the process rests at "sign-off"

  Scenario: a command no canned command matches fails the drive, naming it
    Given step "test" runs its script
    When gtd starts workflow "tested"
    Then driving the process is refused with "no canned command matches `npm test`"

  Scenario: a remote ref is read by its short name
    Given the ref "refs/remotes/origin/main" points at HEAD
    And a file "a.txt" with:
      """
      local
      """
    And the working tree is committed as "chore: local"
    And step "restore" runs its script
    When gtd starts workflow "restored"
    And the process is driven
    Then the process rests at "done"
    And "a.txt" contains "base"

  Scenario: a branch is checked out and back
    Given a branch "feature/x"
    And "feature/x" is checked out
    And a file "a.txt" with:
      """
      feature
      """
    And the working tree is committed as "feat: x"
    And "main" is checked out
    Then "a.txt" contains "base"
    And "a.txt" does not contain "feature"
