import { Given, When } from "quickpickle"
import { execFile as execFileCb } from "node:child_process"
import { promisify } from "node:util"
import { writeFileSync, mkdtempSync, chmodSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import assert from "node:assert"
import type { GtdWorld } from "../world.js"
import { extractBashBlock } from "../../helpers/doc-blocks.js"

const execFile = promisify(execFileCb)

const PROJECT_ROOT = resolve(import.meta.dirname, "../../../..")

// Extracts one doc's bash paste and writes it to a fresh temp dir OUTSIDE the
// repo — proving the paste needs nothing inside the project it drives.
function extractPaste(world: GtdWorld, file: string, heading: string): void {
  const script = extractBashBlock(readFileSync(join(PROJECT_ROOT, file), "utf-8"), heading)
  const dir = mkdtempSync(join(tmpdir(), "gtd-doc-paste-"))
  const scriptPath = join(dir, "paste.sh")
  writeFileSync(scriptPath, script)
  chmodSync(scriptPath, 0o755)
  world.pasteDir = dir
  world.pastePath = scriptPath
}

Given(
  "the bash block under {string} in {string}",
  (world: GtdWorld, heading: string, file: string) => extractPaste(world, file, heading),
)

function toFailedResult(err: unknown): { exitCode: number; stdout: string; stderr: string } {
  const e = err as { code?: unknown; stdout?: string; stderr?: string }
  const exitCode = typeof e.code === "number" ? e.code : 1
  return { exitCode, stdout: e.stdout ?? "", stderr: e.stderr ?? "" }
}

// The MINIMAL env the driver spawns with — PATH (the shim dir first, so
// `gtd` and `claude` resolve to this build's bundle and the stub) and HOME,
// nothing else. That absence is itself the copy-paste-complete proof: no
// $GTD_* var, no $NODE_*, no test-harness leak. The exceptions parameterize
// the WORKFLOW under test, not the paste: an `an environment variable` step,
// and the release-flag state `npm test` runs this pass under.
// The git config isolation (vitest.config.ts) is harness, not a driver
// dependency: without it the driver's commits read the developer's ~/.gitconfig.
const inheritedEnv = Object.fromEntries(
  Object.entries(process.env).filter(
    ([key]) => key.startsWith("GIT_CONFIG_") || key.startsWith("GTD_FLAG_"),
  ),
)

function driverEnv(world: GtdWorld): Record<string, string> {
  return {
    PATH: `${world.pathShimDir}:${process.env["PATH"] ?? ""}`,
    HOME: process.env["HOME"] ?? "",
    ...inheritedEnv,
    ...world.envVars,
  }
}

// Spawned via its own path (not `sh <path>` or `bash <path>`) so the
// driver's `#!/usr/bin/env sh` shebang is the thing actually resolving and
// running it — the most faithful proof the ported script's shebang is
// correct, not just that *some* shell can execute the paste.
When("I run the pasted script", async (world: GtdWorld) => {
  const path = world.pastePath
  assert.ok(path, "no paste — extract one from a doc first")
  try {
    // 120s, matching e2e-live's own `stepTimeout` (see vitest.config.ts):
    // the reference driver now issues one real subprocess per field read
    // (`gtd next --json=<path>`/`gtd land --json=<path>`) instead of one
    // combined `--sh` read per beat, so a multi-beat scenario spawns several
    // times as many processes.
    const { stdout, stderr } = await execFile(path, [], {
      cwd: world.repoDir,
      env: driverEnv(world),
      encoding: "utf-8",
      timeout: 120_000,
    })
    world.lastResult = { exitCode: 0, stdout, stderr }
  } catch (err: unknown) {
    world.lastResult = toFailedResult(err)
  }
})
