const REF = /\{\{\s*env\.([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g

/** The `GTD_<NAME>` variable a workflow's environment name is exported as. */
export const envVariable = (name: string): string => `GTD_${name.toUpperCase()}`

/** The environment names a text refers to as `{{env.<name>}}`. */
export const envRefs = (text: string): string[] => [...text.matchAll(REF)].map((m) => m[1]!)

/** Each declared name with its live `GTD_<NAME>` value, else its default. */
export const resolveEnv = (
  declared: Readonly<Record<string, string>>,
  host: Readonly<Record<string, string | undefined>>,
): Record<string, string> =>
  Object.fromEntries(
    Object.entries(declared).map(([name, fallback]) => [name, host[envVariable(name)] ?? fallback]),
  )

/** `text` with every `{{env.<name>}}` replaced by its value. */
export const expandEnv = (text: string, values: Readonly<Record<string, string>>): string =>
  text.replace(REF, (whole, name: string) => values[name] ?? whole)
