import { CHANGED_SINCE_LAND, EXIT_FILE, RUN_LOG_DIR } from "../platform/index.js"

export { CHANGED_SINCE_LAND, RUN_LOG_DIR }

// POSIX single-quote escaping for a shell command; every builder below routes its interpolated values through this.
export const shellQuote = (value: string): string => `'${value.replace(/'/g, "'\\''")}'`

// A run body leaves its exit status here, inside `.git`, for the landing to
// read as `Gtd-Exit`. Absolute: a body that runs `cd` would otherwise lose a relative path.
const EXIT_PATH = `gtd_exit_file=$(cd "$(git rev-parse --git-dir)" && pwd -P)/${EXIT_FILE} || exit 1`

/**
 * A `run()` body that records its exit status, however it ends, for the landing,
 * and its stdout and stderr, merged in order, in `logPath` for the landing to commit.
 */
export const recordExitScript = (body: string, logPath: string): string =>
  [
    EXIT_PATH,
    `rm -f -- "$gtd_exit_file"`,
    `gtd_log=$(git rev-parse --show-toplevel)/${shellQuote(logPath)} || exit 1`,
    `rm -rf -- "$(dirname -- "$gtd_log")"`,
    `mkdir -p -- "$(dirname -- "$gtd_log")"`,
    `exec 3>&1 4>&2 >"$gtd_log" 2>&1`,
    `trap 'gtd_rc=$?; exec >&3 2>&4; cat "$gtd_log"; printf "%s\\n" "$gtd_rc" | tee "$gtd_exit_file" >"$gtd_log.exit"' EXIT`,
    "",
    body,
  ].join("\n")

/**
 * `gtd repin`'s pin write. Other processes run what is at `path` at any moment, so
 * only a complete pin is renamed there; a failed `gtd bundle` leaves `path` as it was.
 */
export const repinScript = (path: string): string => {
  const p = shellQuote(path)
  const next = shellQuote(`${path}.new`)
  return `gtd bundle >${next} || { rm -f -- ${next}; exit 1; }\nmv -f -- ${next} ${p}`
}

/** A pin beat's script: `repinScript`, where the directory may not exist yet. */
export const pinScript = (path: string): string => {
  const slash = path.lastIndexOf("/")
  const mkdir = slash === -1 ? "" : `mkdir -p ${shellQuote(path.slice(0, slash))}\n`
  return `${mkdir}${repinScript(path)}`
}

/** An unpin beat's script, and `gtd abandon`'s removal of the pin. */
export const unpinScript = (path: string): string => `rm -f -- ${shellQuote(path)}`
