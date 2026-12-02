import { readFileSync } from "node:fs"
import ts from "typescript"
import { describe, expect, it } from "vitest"

const root = new URL("../../", import.meta.url).pathname

const hasJsDoc = (node: ts.Node): boolean =>
  ((node as { jsDoc?: readonly unknown[] }).jsDoc?.length ?? 0) > 0

const exported = (node: ts.Node): boolean =>
  ts.canHaveModifiers(node) &&
  (ts.getModifiers(node) ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword)

const nameOf = (statement: ts.Statement): string =>
  ts.isVariableStatement(statement)
    ? statement.declarationList.declarations.map((d) => d.name.getText()).join(",")
    : ((statement as { name?: ts.Node }).name?.getText() ?? statement.getText().slice(0, 30))

const missingMembers = (file: string, statement: ts.Statement, name: string): string[] =>
  ts.isInterfaceDeclaration(statement)
    ? statement.members
        .filter((member) => !hasJsDoc(member))
        .map((member) => `${file}: ${name}.${member.name?.getText() ?? "(call)"}`)
    : []

// Every export, and every member of an exported interface, with no JSDoc.
const undocumented = (file: string): string[] => {
  const source = ts.createSourceFile(
    file,
    readFileSync(`${root}${file}`, "utf8"),
    ts.ScriptTarget.ESNext,
    true,
  )
  return source.statements
    .filter((statement) => !ts.isImportDeclaration(statement) && exported(statement))
    .flatMap((statement) => {
      const name = nameOf(statement)
      return [
        ...(hasJsDoc(statement) ? [] : [`${file}: ${name}`]),
        ...missingMembers(file, statement, name),
      ]
    })
}

describe("the API files", () => {
  for (const file of ["src/flows/api.ts", "src/workspace/api.ts"]) {
    it(`${file} documents every export and every exported-interface field`, () => {
      expect(undocumented(file)).toEqual([])
    })

    it(`${file} imports nothing: the implementation imports it, never the reverse`, () => {
      const source = readFileSync(`${root}${file}`, "utf8")
      expect(source).not.toMatch(/^import\b/m)
    })

    it(`${file} holds types only`, () => {
      const source = readFileSync(`${root}${file}`, "utf8")
      expect(source).not.toMatch(/^export (const|function|class|enum|let|var)\b/m)
    })
  }
})
