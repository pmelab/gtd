// The engine scenarios load only the core steps, so a change to the workspace
// side (supervisor, ui, adapters) does not select them.
export const CORE_SETUP_FILES: readonly string[] = ["./tests/integration/support/core.setup.ts"]

export const SETUP_FILES: readonly string[] = ["./tests/integration/support/all.setup.ts"]
