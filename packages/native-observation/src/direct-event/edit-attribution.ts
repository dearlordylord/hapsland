/** Prototype facts for direct-root-selection. No source or patch text escapes this module. */
export type PostEditSnapshot = {
  readonly path: string
  readonly operation: "add" | "update"
  /** Stable captured source; the caller owns capture and path eligibility. */
  readonly source: string
}

/** One-based lines and UTF-16 code-unit columns, matching JavaScript and the Node parser binding. */
export type PostEditPosition = { readonly line: number; readonly column: number }
export type PostEditLocation = { readonly start: PostEditPosition; readonly end: PostEditPosition }
export type SupportedRootDeclaration = {
  readonly path: string
  readonly kind: "interface" | "type-alias" | "struct" | "enum" | "datatype" | "class" | "defined-type" | "function"
  readonly name: string
  /** Half-open range of the complete root, including signature/header. */
  readonly location: PostEditLocation
  readonly selectionLocations?: ReadonlyArray<PostEditLocation>
}
export type VerifiedPatchHunk = {
  readonly path: string
  /** Explicit adapter assertion: coordinates were checked against this snapshot. */
  readonly verified: true
  /** Changed post-edit range, half-open. Empty deletions cannot identify a root. */
  readonly location: PostEditLocation
}
export type SelectedRoot = Pick<SupportedRootDeclaration, "path" | "kind" | "name" | "location">
export type AmbiguousSpan = {
  readonly path: string
  readonly location: PostEditLocation
  /**
   * Why a span, or part of it, stays unreviewed; one span can carry several reasons and still
   * select roots. `outside-declaration`: the span touches no supported root, or holds
   * non-whitespace material outside the roots it touches (imports, comments, other top-level
   * statements). `crosses-declaration`: the span covers only part of a root and no root encloses
   * it. `ambiguous-attribution`: an empty deletion outside every selected root, a root without a
   * unique identity, or more than one equally small enclosing root.
   */
  readonly reason: "ambiguous-attribution" | "outside-declaration" | "crosses-declaration"
}
export type RootSelection = {
  readonly selected: ReadonlyArray<SelectedRoot>
  readonly ambiguous: ReadonlyArray<AmbiguousSpan>
}

const validPath = (path: string): boolean =>
  path.length > 0 &&
  !path.startsWith("/") &&
  !path.includes("\\") &&
  !path.includes("\0") &&
  !path.split("/").some((part) => part === "" || part === "." || part === "..")
const linesOf = (source: string): ReadonlyArray<number> => {
  const starts = [0]
  for (let index = 0; index < source.length; index += 1) if (source[index] === "\n") starts.push(index + 1)
  return starts
}
const offset = (position: PostEditPosition, starts: ReadonlyArray<number>, source: string): number | undefined => {
  const start = starts[position.line - 1]
  if (
    start === undefined ||
    !Number.isSafeInteger(position.line) ||
    !Number.isSafeInteger(position.column) ||
    position.column < 1
  )
    return undefined
  const next = starts[position.line]
  const end = next === undefined ? source.length : next - 1
  const result = start + position.column - 1
  return result <= end ? result : undefined
}
const range = (
  location: PostEditLocation,
  starts: ReadonlyArray<number>,
  source: string
): readonly [number, number] | undefined => {
  const start = offset(location.start, starts, source)
  const end = offset(location.end, starts, source)
  return start === undefined || end === undefined || end < start ? undefined : [start, end]
}
const frozenLocation = (location: PostEditLocation): PostEditLocation =>
  Object.freeze({ start: Object.freeze({ ...location.start }), end: Object.freeze({ ...location.end }) })

type RootBounds = {
  readonly declaration: SupportedRootDeclaration
  readonly bounds: readonly [number, number]
  /** Absent when a change anywhere in the root selects it. */
  readonly defining: ReadonlyArray<readonly [number, number]> | undefined
}
type IdentifiedRoot = RootBounds & { readonly unique: boolean }
const declarationKey = (declaration: SupportedRootDeclaration): string => `${declaration.kind}:${declaration.name}`
const boundedDeclaration = (
  snapshot: PostEditSnapshot,
  starts: ReadonlyArray<number>,
  declaration: SupportedRootDeclaration
): RootBounds => {
  if (declaration.path !== snapshot.path || !validPath(declaration.path) || declaration.name.length === 0)
    throw new Error("invalid declaration identity")
  const bounds = range(declaration.location, starts, snapshot.source)
  if (bounds === undefined || bounds[0] === bounds[1]) throw new Error("invalid declaration range")
  const defining = declaration.selectionLocations
    ?.map((location) => range(location, starts, snapshot.source))
    .filter((span) => span !== undefined)
  return { declaration, bounds, defining }
}
const identifiedRoots = (roots: ReadonlyArray<RootBounds>): ReadonlyArray<IdentifiedRoot> => {
  const identities = new Map<string, number>()
  for (const { declaration } of roots) {
    const key = declarationKey(declaration)
    identities.set(key, (identities.get(key) ?? 0) + 1)
  }
  return roots.map((root) => ({ ...root, unique: identities.get(declarationKey(root.declaration)) === 1 }))
}
const ambiguousSpan = (path: string, location: PostEditLocation, reason: AmbiguousSpan["reason"]): AmbiguousSpan =>
  Object.freeze({ path, location: frozenLocation(location), reason })
const selectedDeclaration = (declaration: SupportedRootDeclaration): SelectedRoot =>
  Object.freeze({
    path: declaration.path,
    kind: declaration.kind,
    name: declaration.name,
    location: frozenLocation(declaration.location)
  })
const hunkBounds = (
  snapshot: PostEditSnapshot,
  starts: ReadonlyArray<number>,
  hunk: VerifiedPatchHunk
): readonly [number, number] => {
  if (hunk.verified !== true || hunk.path !== snapshot.path) throw new Error("unverified or mismatched patch hunk")
  const bounds = range(hunk.location, starts, snapshot.source)
  if (bounds === undefined) throw new Error("invalid patch hunk range")
  return bounds
}
const hunkContentEnd = (source: string, bounds: readonly [number, number]): number =>
  bounds[1] > bounds[0] && source[bounds[1] - 1] === "\n" ? bounds[1] - 1 : bounds[1]
const boundsWidth = (root: RootBounds): number => root.bounds[1] - root.bounds[0]
type SpanAttribution = {
  readonly selected: ReadonlyArray<SupportedRootDeclaration>
  readonly reasons: ReadonlyArray<AmbiguousSpan["reason"]>
}
const unattributed = (reason: AmbiguousSpan["reason"]): SpanAttribution => ({ selected: [], reasons: [reason] })
const definedBy = (root: RootBounds, [start, end]: readonly [number, number]): boolean =>
  root.defining === undefined || root.defining.some((span) => span[0] < end && start < span[1])
const textOutsideRoots = (
  source: string,
  roots: ReadonlyArray<RootBounds>,
  [start, end]: readonly [number, number]
): boolean => {
  let cursor = start
  for (const { bounds: root } of roots.toSorted((a, b) => a.bounds[0] - b.bounds[0])) {
    if (source.slice(cursor, Math.max(cursor, root[0])).trim() !== "") return true
    cursor = Math.max(cursor, root[1])
  }
  return source.slice(cursor, Math.max(cursor, end)).trim() !== ""
}
const enclosedAttribution = (
  enclosing: ReadonlyArray<IdentifiedRoot>,
  bounds: readonly [number, number]
): SpanAttribution => {
  const [smallest, next] = enclosing.toSorted((a, b) => boundsWidth(a) - boundsWidth(b))
  if (smallest === undefined || !smallest.unique || (next !== undefined && boundsWidth(next) <= boundsWidth(smallest)))
    return unattributed("ambiguous-attribution")
  return { selected: definedBy(smallest, bounds) ? [smallest.declaration] : [], reasons: [] }
}
const containedAttribution = (
  source: string,
  touched: ReadonlyArray<IdentifiedRoot>,
  span: readonly [number, number]
): SpanAttribution => {
  const contained = touched.filter(({ bounds: root }) => span[0] <= root[0] && root[1] <= span[1])
  const reasons: AmbiguousSpan["reason"][] = []
  if (contained.length < touched.length) reasons.push("crosses-declaration")
  if (contained.some((root) => !root.unique)) reasons.push("ambiguous-attribution")
  if (textOutsideRoots(source, touched, span)) reasons.push("outside-declaration")
  const selected = contained.filter((root) => root.unique && definedBy(root, span)).map((root) => root.declaration)
  return { selected, reasons }
}
const attributeSpan = (
  source: string,
  roots: ReadonlyArray<IdentifiedRoot>,
  bounds: readonly [number, number]
): SpanAttribution => {
  // Line spans include a final line break; parser declaration spans do not.
  const contentEnd = hunkContentEnd(source, bounds)
  const enclosing = roots.filter(({ bounds: root }) => root[0] <= bounds[0] && contentEnd <= root[1])
  if (enclosing.length > 0) return enclosedAttribution(enclosing, bounds)
  const touched = roots.filter(({ bounds: root }) => root[0] < contentEnd && bounds[0] < root[1])
  if (touched.length === 0) return unattributed("outside-declaration")
  return containedAttribution(source, touched, [bounds[0], contentEnd])
}
/** Select uniquely identified roots from verified coordinates only. Invalid facts fail closed. */
export const selectEditedRoots = (
  snapshot: PostEditSnapshot,
  patchHunks: ReadonlyArray<VerifiedPatchHunk>,
  declarations: ReadonlyArray<SupportedRootDeclaration>
): RootSelection => {
  if (!validPath(snapshot.path)) throw new Error("invalid snapshot path")
  const starts = linesOf(snapshot.source)
  const roots = identifiedRoots(declarations.map((declaration) => boundedDeclaration(snapshot, starts, declaration)))
  const selected = new Map<string, SelectedRoot>()
  const ambiguous: AmbiguousSpan[] = []
  const select = (declaration: SupportedRootDeclaration): void => {
    selected.set(declarationKey(declaration), selectedDeclaration(declaration))
  }
  if (snapshot.operation === "add") {
    for (const { declaration, unique } of roots) {
      if (unique) select(declaration)
      else ambiguous.push(ambiguousSpan(snapshot.path, declaration.location, "ambiguous-attribution"))
    }
  } else {
    const deletions: Array<{ readonly hunk: VerifiedPatchHunk; readonly at: number }> = []
    for (const hunk of patchHunks) {
      const bounds = hunkBounds(snapshot, starts, hunk)
      if (bounds[0] === hunkContentEnd(snapshot.source, bounds)) {
        deletions.push({ hunk, at: bounds[0] })
        continue
      }
      const attribution = attributeSpan(snapshot.source, roots, bounds)
      for (const declaration of attribution.selected) select(declaration)
      for (const reason of attribution.reasons) ambiguous.push(ambiguousSpan(snapshot.path, hunk.location, reason))
    }
    // A deletion strictly inside a declaration that another span selects is reviewed with it.
    for (const { hunk, at } of deletions) {
      const reviewed = roots.some(
        ({ declaration, bounds: [start, end] }) => selected.has(declarationKey(declaration)) && start < at && at < end
      )
      if (!reviewed) ambiguous.push(ambiguousSpan(snapshot.path, hunk.location, "ambiguous-attribution"))
    }
  }
  return Object.freeze({ selected: Object.freeze([...selected.values()]), ambiguous: Object.freeze(ambiguous) })
}
