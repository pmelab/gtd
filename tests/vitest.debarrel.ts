import { existsSync, readFileSync } from "node:fs"
import { dirname, relative, resolve } from "node:path"
import ts from "typescript"
import { type Plugin } from "vitest/config"

// The boundary rules make every cross-boundary import go through a barrel, so
// vitest's module graph links each test to whole boundaries and `--changed`
// selects far more than it must. In the test pipeline only, a named import from
// a barrel becomes one import per declaring module. Lines are kept, so stack
// traces and coverage stay exact.

interface Target {
  readonly file: string
  readonly name: string
}

const BARREL = /\/src\/(?:[^/]+\/)+(?:index|internal)\.tsx?$/

const sourceOf = (spec: string, from: string): string | undefined => {
  if (!spec.startsWith(".")) return undefined
  const base = resolve(dirname(from), spec).replace(/\.(m?js|tsx?)$/, "")
  return [".ts", ".tsx", "/index.ts"].map((ext) => base + ext).find((f) => existsSync(f))
}

const parse = (file: string): ts.SourceFile =>
  ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, false)

const hasExport = (node: ts.Node): boolean =>
  ts.canHaveModifiers(node) &&
  (ts.getModifiers(node) ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword)

const declaredNames = (st: ts.Statement): string[] => {
  if (!hasExport(st)) return []
  if (ts.isVariableStatement(st))
    return st.declarationList.declarations.flatMap((d) =>
      ts.isIdentifier(d.name) ? [d.name.text] : [],
    )
  const name = (st as { readonly name?: ts.Node }).name
  return name && ts.isIdentifier(name) ? [name.text] : []
}

const fromOf = (st: ts.ExportDeclaration, file: string): string | undefined =>
  st.moduleSpecifier && ts.isStringLiteral(st.moduleSpecifier)
    ? sourceOf(st.moduleSpecifier.text, file)
    : undefined

type Lookup = (file: string, name: string) => Target
type Table = Map<string, Target>

export const exportMap = (): Lookup => {
  const tables = new Map<string, Table>()
  const lookup: Lookup = (file, name) => table(file).get(name) ?? { file, name }

  const named = (out: Table, file: string, from: string | undefined, clause: ts.NamedExports) => {
    for (const el of clause.elements) {
      const name = el.name.text
      out.set(name, from ? lookup(from, (el.propertyName ?? el.name).text) : { file, name })
    }
  }

  const reexport = (out: Table, file: string, st: ts.ExportDeclaration) => {
    const from = fromOf(st, file)
    const clause = st.exportClause
    if (clause && ts.isNamedExports(clause)) return named(out, file, from, clause)
    if (clause) return void out.set(clause.name.text, { file, name: clause.name.text })
    for (const [name, target] of from ? table(from) : []) if (!out.has(name)) out.set(name, target)
  }

  // Cached before it is filled, so a re-export cycle ends instead of recursing.
  const table = (file: string): Table => {
    const cached = tables.get(file)
    if (cached) return cached
    const out: Table = new Map()
    tables.set(file, out)
    for (const st of parse(file).statements) {
      if (ts.isExportDeclaration(st)) reexport(out, file, st)
      else for (const name of declaredNames(st)) out.set(name, { file, name })
    }
    return out
  }

  return lookup
}

const specifierFor = (from: string, to: string): string => {
  const rel = relative(dirname(from), to).replace(/\.tsx?$/, ".js")
  return rel.startsWith(".") ? rel : `./${rel}`
}

const namedValueImports = (clause: ts.ImportClause | undefined) =>
  clause &&
  !clause.isTypeOnly &&
  !clause.name &&
  clause.namedBindings &&
  ts.isNamedImports(clause.namedBindings)
    ? clause.namedBindings.elements
    : undefined

/** The named, value-carrying import of a barrel, if `st` is one. */
const barrelImport = (st: ts.Statement, id: string) => {
  if (!ts.isImportDeclaration(st) || !ts.isStringLiteral(st.moduleSpecifier)) return undefined
  const elements = namedValueImports(st.importClause)
  const barrel = elements && sourceOf(st.moduleSpecifier.text, id)
  return barrel && BARREL.test(barrel) ? { barrel, elements: elements! } : undefined
}

const byDeclaringFile = (
  barrel: string,
  elements: readonly ts.ImportSpecifier[],
  lookup: Lookup,
): Map<string, string[]> => {
  const groups = new Map<string, string[]>()
  for (const el of elements) {
    const target = lookup(barrel, (el.propertyName ?? el.name).text)
    const named = target.name === el.name.text ? target.name : `${target.name} as ${el.name.text}`
    groups.set(target.file, [
      ...(groups.get(target.file) ?? []),
      (el.isTypeOnly ? "type " : "") + named,
    ])
  }
  return groups
}

export const debarrelSource = (code: string, id: string, lookup: Lookup): string | undefined => {
  const sf = ts.createSourceFile(id, code, ts.ScriptTarget.Latest, true)
  const edits: { start: number; end: number; text: string }[] = []
  for (const st of sf.statements) {
    const found = barrelImport(st, id)
    if (!found) continue
    const groups = byDeclaringFile(found.barrel, found.elements, lookup)
    if (groups.size === 1 && groups.has(found.barrel)) continue
    const start = st.getStart(sf)
    const imports = [...groups].map(
      ([file, names]) =>
        `import { ${names.join(", ")} } from ${JSON.stringify(specifierFor(id, file))};`,
    )
    const lines = code.slice(start, st.getEnd()).split("\n").length - 1
    edits.push({ start, end: st.getEnd(), text: imports.join(" ") + "\n".repeat(lines) })
  }
  if (edits.length === 0) return undefined
  return edits.reduceRight((out, e) => out.slice(0, e.start) + e.text + out.slice(e.end), code)
}

export const debarrel = (): Plugin => {
  let lookup = exportMap()
  return {
    name: "debarrel",
    enforce: "pre",
    watchChange() {
      lookup = exportMap()
    },
    transform(code, id) {
      const file = id.split("?")[0]!
      if (!/\.tsx?$/.test(file) || file.includes("/node_modules/")) return undefined
      const out = debarrelSource(code, file, lookup)
      return out === undefined ? undefined : { code: out, map: null }
    },
  }
}
