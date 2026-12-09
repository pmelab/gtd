import { defineConfig } from "vitest/config"
import { quickpickle } from "quickpickle"
import { rawMd } from "./tests/vitest.rawMd.js"
import { debarrel } from "./tests/vitest.debarrel.js"
import { ensureWebClient } from "./tests/vitest.ensureWebClient.js"
import { isolateGitConfig } from "./tests/vitest.gitConfig.js"
import { SETUP_FILES } from "./tests/integration/support/setup-files.js"

isolateGitConfig()

// Two projects, as in vitest.config.ts: the scenarios' setup files load the
// engine, and a unit test's vi.mock does not reach a module loaded before it.
// Unlike there, every file runs isolated: without isolation Stryker records
// no per-test coverage for a file, and its mutants score as survived or
// uncovered although tests kill them.
export default defineConfig({
  test: {
    projects: [
      {
        plugins: [rawMd(), debarrel(), ensureWebClient()],
        test: {
          name: "unit",
          include: ["src/**/*.test.ts"],
          exclude: ["**/*.integration.test.ts"],
          testTimeout: 300_000,
          hookTimeout: 30_000,
        },
      },
      {
        plugins: [
          rawMd(),
          debarrel(),
          ensureWebClient(),
          quickpickle({ stepTimeout: 30_000, skipTags: ["@skip", "@live"] }),
        ],
        test: {
          name: "scenarios",
          include: ["tests/integration/features/**/*.feature"],
          setupFiles: [...SETUP_FILES],
          testTimeout: 300_000,
          hookTimeout: 30_000,
        },
      },
    ],
  },
})
