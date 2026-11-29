import type { Reporter } from "vitest/node"

type TestCase = Parameters<NonNullable<Reporter["onTestCaseResult"]>>[0]
type RunEnd = Parameters<NonNullable<Reporter["onTestRunEnd"]>>
type ReportedError = { message?: string; stack?: string }

const errorLines = (err: ReportedError): string[] => {
  const firstLine = err.stack?.split("\n")[0]
  return [err.message, firstLine !== err.message ? firstLine : undefined].filter(
    (line): line is string => !!line,
  )
}

const writeFailure = (title: string, errors: ReadonlyArray<ReportedError>): void => {
  if (errors.length === 0) return
  process.stderr.write(`\n${title}\n`)
  for (const line of errors.flatMap(errorLines)) process.stderr.write(`  ${line}\n`)
}

const TIER_OF_PROJECT: Record<string, string> = { "e2e-live": "@live", "e2e-inmem": "@inmem" }

// A tier module must run scenarios of its own tier and none of the other:
// a leaked cache render silently runs the wrong tier, or skips every scenario.
export const tierViolations = (modules: RunEnd[0]): string[] => {
  const out: string[] = []
  for (const module of modules) {
    const name = module.project.name
    const tier = TIER_OF_PROJECT[name]
    if (!tier) continue
    const other = Object.values(TIER_OF_PROJECT).find((t) => t !== tier) as string
    const ran = [...module.children.allTests()].filter((t) => t.result().state !== "skipped")
    const tagged = (t: string) =>
      ran.filter((x) => new RegExp(`\\([^)]*${t}\\b[^)]*\\)$`).test(x.name)).length
    if (tagged(tier) === 0) out.push(`${name} ${module.moduleId} ran no ${tier} scenario`)
    if (tagged(other) > 0) out.push(`${name} ${module.moduleId} ran ${other} scenarios`)
  }
  return out
}

export default class SilentReporter implements Reporter {
  private failures: TestCase[] = []

  onTestCaseResult(testCase: TestCase): void {
    if (testCase.result().state === "failed") {
      this.failures.push(testCase)
    }
  }

  // Vitest fails a run on errors outside any test case too (a file that fails
  // to load, a hook, an unhandled rejection); staying quiet about them turns a
  // red run into an exit 1 with no output.
  // fallow-ignore-next-line complexity
  onTestRunEnd(testModules: RunEnd[0], unhandledErrors: RunEnd[1]): void {
    // Sorted: completion order varies across parallel files and would defeat failure dedupe.
    const sorted = [...this.failures].sort((a, b) => a.fullName.localeCompare(b.fullName))
    for (const test of sorted) writeFailure(`FAIL ${test.fullName}`, test.result().errors ?? [])
    for (const module of testModules) writeFailure(`FAIL ${module.moduleId}`, module.errors())
    writeFailure("Unhandled errors", unhandledErrors)
    for (const violation of tierViolations(testModules)) {
      process.stderr.write(`\nFAIL ${violation}\n`)
      process.exitCode = 1
    }
    if (this.failures.length > 0) {
      process.stderr.write(`\n${this.failures.length} test(s) failed\n`)
    }
  }
}
