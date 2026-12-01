@inmem
Feature: steps for checks, stalls, beat fields, commit bodies and the environment

  Background:
    Given a gtd config with:
      """
      import { head, params, read, workflow } from "@pmelab/gtd/flows"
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

      const defaults = { title: "untitled" }
      const env = { greeting: "hi" }

      export const tested = workflow(async ({ human, run, scope }) => scope({}, async ({ agent }) => {
        await scope({ name: "build", model: "smart" }, async ({ agent }) => {
          await agent("plan", "Plan.")
        })
        const green = await check(run, "test", "npm test")
        await agent(green ? "ship" : "repair", `Say {{env.greeting}} to ${params.title}.`)
        await human("done")
      }), { params: defaults, env })

      export default tested
      """
  Scenario: the resting step's fields are read by name
    When gtd starts workflow "tested"
    And the process is driven
    Then the process rests at "build.plan"
    And the resting step's model is "smart"
    And the resting step's idle is "false"
    And the resting step's content includes "Plan"

  Scenario: a quoted argument keeps its spaces
    Given step "build.plan" writes "PLAN.md" with:
      """
      add two numbers
      """
    And check step "test" passes
    When gtd starts workflow "tested" with "--param 'title=a calculator'"
    And the process is driven
    Then the resting step's content contains "Say {{env.greeting}} to a calculator."

  Scenario: a passing check step goes on, and a variable changed mid-process never changes what gtd prints
    Given step "build.plan" writes "PLAN.md" with:
      """
      add two numbers
      """
    And check step "test" passes
    When gtd starts workflow "tested"
    And the process is driven
    Then the process rests at "ship"
    And the resting step's content contains "Say {{env.greeting}} to untitled."
    Given from now on the environment variable "GTD_GREETING" is "hello"
    Then the resting step's content contains "Say {{env.greeting}} to untitled."

  Scenario: a failing check step writes its report
    Given the environment variable "GTD_GREETING" is "hey"
    And step "build.plan" writes "PLAN.md" with:
      """
      add two numbers
      """
    And check step "test" fails with:
      """
      1 test failing
      """
    When gtd starts workflow "tested"
    And the process is driven
    Then the process rests at "repair"
    And ".gtd/FEEDBACK.md" contains "1 test failing"
    And the resting step's content contains "Say {{env.greeting}} to untitled."

  Scenario: a check step scripted at a step that is no check refuses the drive
    Given check step "build.plan" passes
    When gtd starts workflow "tested"
    Then driving the process is refused with 'step "build.plan" is no check step; its actor is agent'

  Scenario: commit bodies are read whole, every commit of a subject at once
    Given the working tree is committed with the message:
      """
      chore: seed

      Seeded by hand.

      Refs: #1
      """
    And step "build.plan" writes "PLAN.md" with:
      """
      add two numbers
      """
    And check step "test" passes
    When gtd starts workflow "tested"
    And the process is driven
    Then the last commit body contains "Gtd-Step: test#1"
    And the commit "gtd(agent): build.plan → test" has a body containing "Gtd-Step: build.plan#1"
    And the commit "chore: seed" has a body containing "Seeded by hand."
    And no commit body contains "never written"

  Scenario: a canned command matched by pattern, a branch at a ref, and a file as committed there
    Given a file "a.txt" with:
      """
      one
      """
    And the working tree is committed as "chore: one"
    And a file "a.txt" with:
      """
      two
      """
    And the working tree is committed as "chore: two"
    And a branch "old" at "HEAD~1"
    And the command matching "^npm (test|run)" exits 1 with:
      """
      red
      """
    And step "build.plan" writes "PLAN.md" with:
      """
      add two numbers
      """
    And step "test" runs its script
    When gtd starts workflow "tested"
    And the process is driven
    Then the process rests at "repair"
    And "a.txt" as committed at "old" contains "one"
    And ".gtd/FEEDBACK.md" contains "red"

  Scenario: text is appended to a file, and a step overwrites one only if it exists
    Given a file "NOTES.md" with:
      """
      first
      """
    And text is appended to "NOTES.md":
      """
      second
      """
    And step "build.plan" overwrites "PLAN.md", if it exists, with:
      """
      never written
      """
    And step "build.plan" overwrites "NOTES.md", if it exists, with:
      """
      rewritten
      """
    And step "test" runs its script
    And the command "npm test" exits 0
    When gtd starts workflow "tested"
    And the process is driven
    Then the process rests at "ship"
    And "NOTES.md" contains "rewritten"
    And "PLAN.md" does not exist

  Scenario: a config given as source imports a module the scenario names
    Given the module "src/gherkin/tiny.fixture.ts" is importable as "#workflow"
    And a gtd config with:
      """
      export { tiny, tiny as default } from "#workflow"
      """
    And a file "IDEA.md" with:
      """
      a calculator
      """
    And step "plan" writes "PLAN.md" with:
      """
      add two numbers
      """
    When the process is driven
    Then the process rests at "sign-off"
