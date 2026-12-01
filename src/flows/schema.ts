// A step's steering schema: plain data, so it travels with the step request.
// Validation, the prompt text and the typed read live here; the facade in
// `runtime.ts` supplies the widgets and the changed ranges.
import type { ChangedRange, Widget } from "./runtime.js"

type InputKind = Exclude<Widget["kind"], "static">

/** One widget part of a section: a single widget, or `many` of them. */
export interface Part {
  readonly kind: InputKind
  readonly many: boolean
  /** Review checklists only: the commit whose change the pointers must stay inside. */
  readonly since?: string
  /** Review checklists only: every changed range since `since` must be listed. */
  readonly coverage?: boolean
  /** Review checklists only: `false` skips the pointer check, for a `since` outside this run. */
  readonly pointers?: false
}

export interface SectionSpec {
  readonly heading: string
  readonly parts: readonly Part[]
}

export interface Schema {
  readonly steeringFile: string
  readonly sections: readonly SectionSpec[]
}

const one = (kind: InputKind): Part => ({ kind, many: false })

export const singleSelect = (): Part => one("single-select")
export const multiSelect = (): Part => one("multi-select")
export const bool = (): Part => one("boolean")
export const reviewChecklist = (options: {
  readonly since: string
  readonly coverage?: boolean
  readonly pointers?: false
}): Part => ({
  kind: "review-checklist",
  many: false,
  since: options.since,
  ...(options.coverage === undefined ? {} : { coverage: options.coverage }),
  ...(options.pointers === false ? { pointers: false as const } : {}),
})

/** Any number of `part` in a row. */
export const many = (part: Part): Part => ({ ...part, many: true })

/** A fixed section: its heading text is matched, and its parts follow in order. */
export const section = (heading: string, ...parts: Part[]): SectionSpec => ({
  heading,
  parts,
})

export const steeringFile = (
  path: string,
  options: { readonly sections: readonly SectionSpec[] },
): Schema => ({ steeringFile: path, sections: options.sections })

export const isSchema = (value: unknown): value is Schema =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as Schema).steeringFile === "string" &&
  Array.isArray((value as Schema).sections)

const EMOJI: Readonly<Record<InputKind, string>> = {
  "review-checklist": "🔍",
  "single-select": "🔘",
  "multi-select": "☑️",
  boolean: "❔",
}

const NAME: Readonly<Record<InputKind, string>> = {
  "review-checklist": "review checklist",
  "single-select": "single select",
  "multi-select": "multi select",
  boolean: "boolean",
}

const partText = (part: Part): string =>
  `${part.many ? "any number of" : "one"} ${EMOJI[part.kind]} ${NAME[part.kind]}${
    part.since === undefined
      ? ""
      : ` (pointers inside the change since ${part.since}${part.coverage === true ? "; every changed range listed" : ""})`
  }`

/** The structure a step's file must have, as markdown for a prompt or a gate page. */
export const describeSchema = (schema: Schema): string =>
  [
    `${schema.steeringFile} must have exactly these sections, headings spelled as given:`,
    ...schema.sections.flatMap((s) => [
      `- ## ${s.heading}`,
      ...s.parts.map((part) => `  - ${partText(part)}`),
    ]),
  ].join("\n")

/** The typed document: the widgets of each declared section, by heading. */
export interface SteeringDocument {
  readonly sections: Readonly<Record<string, readonly Widget[]>>
  readonly widgets: readonly Widget[]
  /** Whether the person left an annotation marker anywhere. */
  readonly annotated: boolean
  readonly unanswered: readonly Widget[]
}

const headingsOf = (markdown: string): string[] =>
  markdown.split(/\r?\n/).flatMap((line) => {
    const m = /^#{1,6}\s+(.*?)\s*#*\s*$/.exec(line)
    return m === null ? [] : [m[1]!]
  })

/** Splits `widgets` at the declared headings; widgets before the first one go to `outside`. */
const split = (
  schema: Schema,
  widgets: readonly Widget[],
): {
  readonly found: ReadonlySet<string>
  readonly bySection: Map<string, Widget[]>
  readonly outside: Widget[]
} => {
  const declared = new Set(schema.sections.map((s) => s.heading))
  const found = new Set<string>()
  const bySection = new Map<string, Widget[]>(schema.sections.map((s) => [s.heading, []]))
  const outside: Widget[] = []
  let current: string | undefined
  for (const w of widgets) {
    if (w.kind === "static") {
      for (const h of headingsOf(w.markdown)) {
        if (declared.has(h)) {
          current = h
          found.add(h)
        }
      }
    } else if (current === undefined) outside.push(w)
    else bySection.get(current)!.push(w)
  }
  return { found, bySection, outside }
}

const overlaps = (a: { start: number; end: number }, b: { start: number; end: number }): boolean =>
  a.start <= b.end && b.start <= a.end

const normalize = (path: string): string => path.replace(/^\.\//, "")

const rangeFindings = (
  part: SectionSpec["parts"][number],
  matched: readonly Widget[],
  ranges: readonly ChangedRange[],
): string[] => {
  const out: string[] = []
  const changed = ranges.filter((r) => r.path !== ".gtd" && !r.path.startsWith(".gtd/"))
  const hunks = matched.flatMap((w) => (w.kind === "review-checklist" ? w.hunks : []))
  for (const hunk of hunks)
    if (!changed.some((r) => r.path === normalize(hunk.path) && overlaps(r, hunk)))
      out.push(
        `${hunk.pointer} is not part of the change since ${part.since}: point at lines the diff changes`,
      )
  if (part.coverage === true)
    for (const r of changed)
      if (!hunks.some((h) => normalize(h.path) === r.path && overlaps(r, h)))
        out.push(`./${r.path}#${r.start}-${r.end} is changed but no 🔍 widget lists it`)
  return out
}

const partFindings = (
  spec: SectionSpec,
  inputs: readonly Widget[],
  ranges: ((since: string) => readonly ChangedRange[]) | undefined,
): string[] => {
  const out: string[] = []
  const matched: Widget[][] = spec.parts.map(() => [])
  let i = 0
  for (const w of inputs) {
    while (i < spec.parts.length && spec.parts[i]!.many && spec.parts[i]!.kind !== w.kind) i++
    const part = spec.parts[i]
    if (part === undefined) {
      out.push(
        `section "${spec.heading}": "${w.title}" is a ${NAME[w.kind as InputKind]} the schema does not allow here`,
      )
    } else if (part.kind !== w.kind) {
      out.push(
        `section "${spec.heading}": "${w.title}" is a ${NAME[w.kind as InputKind]}, but a ${NAME[part.kind]} is due`,
      )
    } else {
      matched[i]!.push(w)
      if (!part.many) i++
    }
  }
  spec.parts.forEach((part, j) => {
    if (!part.many && matched[j]!.length === 0)
      out.push(`section "${spec.heading}": missing ${EMOJI[part.kind]} ${NAME[part.kind]} widget`)
    if (part.since !== undefined && part.pointers !== false && ranges !== undefined)
      out.push(...rangeFindings(part, matched[j]!, ranges(part.since)))
  })
  return out
}

/**
 * What is wrong with `widgets` against `schema`, one line each. Without
 * `ranges` the review pointers and coverage are not checked.
 */
export const schemaFindings = (
  schema: Schema,
  widgets: readonly Widget[],
  ranges?: (since: string) => readonly ChangedRange[],
): string[] => {
  const { found, bySection, outside } = split(schema, widgets)
  return [
    ...schema.sections.flatMap((s) =>
      found.has(s.heading)
        ? partFindings(s, bySection.get(s.heading)!, ranges)
        : [`missing section "${s.heading}" (headings are matched by their text)`],
    ),
    ...(schema.sections.length === 0 ? [] : outside).map(
      (w) => `"${w.title}" sits outside every declared section`,
    ),
  ]
}

export const documentOf = (schema: Schema, widgets: readonly Widget[]): SteeringDocument => ({
  sections: Object.fromEntries(split(schema, widgets).bySection),
  widgets,
  annotated: widgets.some((w) => w.annotations.length > 0),
  unanswered: widgets.filter((w) => !w.answered),
})
