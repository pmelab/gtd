@inmem
Feature: Usage errors on "gtd start" arguments

  Scenario: a duplicate "--param" name is a usage error, not last-wins
    Given a test project
    When I run gtd with args "start review --param ticket=a --param ticket=b"
    Then the exit code is 2
    And stderr contains "specified more than once"

  Scenario: "--param" outside "gtd start" is a usage error
    Given a test project
    When I run gtd with args "--param ticket=a"
    Then the exit code is 2
    And stderr contains "--param is only valid for `gtd start <name>`"

  Scenario: "--cost" on "gtd start" is a usage error
    Given a test project
    When I run gtd with args "start review --cost=5"
    Then the exit code is 2
    And stderr contains "is only valid for `gtd land`"

  Scenario: "--model" on "gtd start" is a usage error
    Given a test project
    When I run gtd with args "start review --cost=5 --model=gpt"
    Then the exit code is 2
    And stderr contains "is only valid for `gtd land`"
