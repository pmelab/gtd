import { globSync, readFileSync } from "node:fs"
import { defineConfig } from "vitest/config"
import { quickpickle } from "quickpickle"
import { storybookTest } from "@storybook/addon-vitest/vitest-plugin"
import tailwindcss from "@tailwindcss/vite"
import react from "@vitejs/plugin-react"
import { playwright } from "@vitest/browser-playwright"
import { rawMd } from "./tests/vitest.rawMd.js"
import { ensureWebClient } from "./tests/vitest.ensureWebClient.js"
import { isolateGitConfig } from "./tests/vitest.gitConfig.js"
import { SETUP_FILES } from "./tests/integration/support/setup-files.js"

// Reuses stryker.config.json's `mutate` array as the coverage `include` list
// so the coverage scope can't drift from the mutation scope.
const strykerConfig = JSON.parse(readFileSync("./stryker.config.json", "utf8"))

isolateGitConfig()

const featuresTagged = (tag: string): string[] =>
  globSync("tests/integration/features/**/*.feature").filter((path) =>
    new RegExp(`^\\s*${tag}\\b`, "m").test(readFileSync(path, "utf8")),
  )

export default defineConfig({
  test: {
    reporters: ["./tests/vitest.reporter.ts"],
    coverage: {
      provider: "v8",
      reporter: ["text", "json-summary"],
      include: strykerConfig.mutate,
    },
    projects: [
      {
        plugins: [rawMd(), ensureWebClient()],
        test: {
          name: "unit",
          include: ["src/**/*.test.ts", "tests/tooling/*.test.ts", "claude/**/*.test.ts"],
          exclude: ["**/*.integration.test.ts"],
          testTimeout: 30_000,
          hookTimeout: 30_000,
        },
      },
      {
        plugins: [
          rawMd(),
          ensureWebClient(),
          quickpickle({ stepTimeout: 30_000, skipTags: ["@skip", "@live"] }),
        ],
        test: {
          name: "e2e-inmem",
          // quickpickle bakes skipTags into the rendered module; a shared cache
          // would let one project's render decide the other's skips.
          fsModuleCachePath: "node_modules/.vitest-cache-e2e-inmem",
          pool: "threads",
          include: featuresTagged("@inmem"),
          setupFiles: [...SETUP_FILES],
          testTimeout: 300_000,
        },
      },
      {
        // Workflow `.feature` files beside their workflow, and the gherkin steps' own,
        // run in-process against an in-memory repository: no build needed.
        plugins: [
          rawMd(),
          ensureWebClient(),
          quickpickle({ stepTimeout: 30_000, skipTags: ["@skip"] }),
        ],
        test: {
          name: "workflows",
          include: ["src/**/*.feature"],
          // The testkit's gherkin steps first: a workflow's own steps build on them.
          setupFiles: ["./src/gherkin/index.ts"],
          testTimeout: 120_000,
        },
      },
      {
        // 120s, not 30s: package 02's driver rewrite reads each field as its
        // own `gtd next --json=<path>`/`gtd land --json=<path>` call rather
        // than one combined `--sh` read — the reference driver now spawns
        // roughly 6x as many real subprocesses per beat, and its multi-beat
        // scenarios crossed 60s under `npm test`'s concurrent task load. Keep this
        // and `driver-doc.steps.ts`'s own execFile timeout equal, and both
        // below `testTimeout`, so a slow step fails as a step, not a test.
        plugins: [
          rawMd(),
          ensureWebClient(),
          quickpickle({ stepTimeout: 120_000, skipTags: ["@skip", "@inmem"] }),
        ],
        test: {
          name: "e2e-live",
          fsModuleCachePath: "node_modules/.vitest-cache-e2e-live",
          pool: "forks",
          // pool:'forks' + the package.json script's `--no-file-parallelism`
          // flag prevents cross-step IPC stalls in the @live tier (each
          // scenario spawns real git/the gtd bundle) — a constraint the
          // @inmem project no longer pays for. `fileParallelism` can no
          // longer live here: vitest resolves it before projects split, so
          // it can only be set root-level (which would also slow down
          // e2e-inmem) or, as here, per npm-script CLI flag.
          // Only the files carrying a live scenario: each file pays the world's
          // setup before quickpickle skips its @inmem scenarios.
          include: featuresTagged("@live"),
          setupFiles: [...SETUP_FILES],
          testTimeout: 300_000,
        },
      },
      {
        // Separate project: the layout audit needs the Tailwind plugin.
        plugins: [react(), tailwindcss()],
        test: {
          name: "layout",
          include: ["src/web/testing/browserContext.test.tsx"],
          testTimeout: 30_000,
          browser: {
            enabled: true,
            headless: true,
            provider: playwright(),
            instances: [{ browser: "chromium" }],
          },
        },
      },
      {
        // Storybook's vitest addon turns each src/web/**/*.stories.tsx file
        // into vitest test cases, run for real in a headless Chromium via
        // @vitest/browser — vitest already brings vite, so no second
        // bundler enters the repo for this.
        plugins: [react(), storybookTest({ configDir: ".storybook" })],
        test: {
          name: "storybook",
          // Package 02's own save-indicator stories drive a REAL 5000ms
          // auto-collapse timer (never faked — mixing fake timers with the
          // browser's real microtask-scheduled mock writes risks a hang), so
          // the default 5000ms test timeout would race it. 30s, not 15s: an
          // otherwise-unrelated story ("Double Tap And Enter…") flaked past
          // 15s under concurrent load from other sessions sharing this
          // machine — its own work has nothing to do with the 5s timer, it
          // was just caught by too tight a global ceiling.
          testTimeout: 30_000,
          browser: {
            enabled: true,
            headless: true,
            provider: playwright(),
            instances: [{ browser: "chromium" }],
          },
        },
      },
    ],
  },
})
