# The API files are the canonical authoring surface

Status: accepted.

Every type an author can name, receive or return is declared, with its
documentation, in one types-only file per surface: `src/flows/api.ts` for
`@pmelab/gtd/flows` and `src/workspace/api.ts` for `@pmelab/gtd/workspace`. The
package entry points re-export the file and add the runtime functions. The
implementation imports from the API files, never the reverse. The docs link to
them instead of listing exports.

The interfaces are written by hand, not derived from a schema. Readable hover
documentation in the author's editor is worth more than one source for both the
checks and the types. Drift between a hand-written runtime check and its
interface is a compile error instead: each check table is declared
`satisfies Record<keyof Interface, …>`.

This is hard to reverse because [COMPATIBILITY.md](../../COMPATIBILITY.md) puts
every export of these surfaces under SemVer: the shapes are public, and moving
to a schema-derived form would change the types authors see.

## Considered options

- **Schema-derived types and checks.** One source, but the hover text is the
  generator's, and it adds a schema library.
- **Types beside the implementation (before).** Authors re-derived shapes gtd
  owned and could not import the ones the step API uses.
