import { globSync, readFileSync } from "node:fs"

// Unit tests that mock a module run isolated: a mock cannot reach a module an
// earlier file already loaded. Matched by content so a new one is caught.
export const MOCKING_TESTS: readonly string[] = [
  ...globSync("src/**/*.test.ts"),
  ...globSync("claude/**/*.test.ts"),
].filter((path) => /\bvi\.(mock|doMock)\(/.test(readFileSync(path, "utf8")))
