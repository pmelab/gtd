/**
 * One committed (or about-to-be-committed) tree, read synchronously: flow code
 * calls helpers between two awaits and cannot wait on IO. A git-backed view
 * reads objects on demand; `id` lets `diffTrees` compare blob ids instead of
 * contents, and a path whose id is `undefined` is compared by contents.
 */
export interface TreeView {
  readonly paths: () => readonly string[]
  readonly read: (path: string) => string | undefined
  readonly id?: (path: string) => string | undefined
  /** Git file mode; when both sides give one, a differing mode is a modification even with equal content. */
  readonly mode?: (path: string) => string | undefined
}

export const treeFromRecord = (files: Readonly<Record<string, string>>): TreeView => ({
  paths: () => Object.keys(files).sort(),
  read: (path) => (Object.hasOwn(files, path) ? files[path] : undefined),
})

export interface TreeDiff {
  readonly added: readonly string[]
  readonly modified: readonly string[]
  readonly deleted: readonly string[]
}

export const diffTrees = (before: TreeView, after: TreeView): TreeDiff => {
  // Blob ids only compare against blob ids; otherwise fall back to contents.
  const same = (path: string): boolean => {
    if (before.mode !== undefined && after.mode !== undefined) {
      if (before.mode(path) !== after.mode(path)) return false
    }
    const a = before.id?.(path)
    const b = after.id?.(path)
    return a !== undefined && b !== undefined ? a === b : before.read(path) === after.read(path)
  }
  const beforePaths = new Set(before.paths())
  const afterPaths = new Set(after.paths())
  const added: string[] = []
  const modified: string[] = []
  const deleted: string[] = []
  for (const path of afterPaths) {
    if (!beforePaths.has(path)) added.push(path)
    else if (!same(path)) modified.push(path)
  }
  for (const path of beforePaths) if (!afterPaths.has(path)) deleted.push(path)
  return { added: added.sort(), modified: modified.sort(), deleted: deleted.sort() }
}

export const isEmptyDiff = (diff: TreeDiff): boolean =>
  diff.added.length === 0 && diff.modified.length === 0 && diff.deleted.length === 0

export const withoutPaths = (tree: TreeView, hidden: (path: string) => boolean): TreeView => {
  let paths: readonly string[] | undefined
  return {
    paths: () => (paths ??= tree.paths().filter((path) => !hidden(path))),
    read: (path) => (hidden(path) ? undefined : tree.read(path)),
    ...(tree.id !== undefined
      ? { id: (path: string) => (hidden(path) ? undefined : tree.id!(path)) }
      : {}),
  }
}
