import { physicalNativeBindings, configureNativeBindings, sourceNativeParserRoot } from "./native-bindings.ts"
import { assertReviewEngineBoundary } from "@hapsland/runtime-environment/runtime/review-engine-boundary"
import { packageAssetPath, packageRoot, standalone } from "@hapsland/runtime-environment/runtime/package-runtime"
import { extname } from "node:path"
assertReviewEngineBoundary("native-parser")

const profile = `${process.platform}-${process.arch}`
const nativeRoot = standalone
  ? packageAssetPath("native", "prebuilt", profile)
  : sourceNativeParserRoot(packageRoot, profile)
if (!standalone && typeof Bun !== "undefined") Bun.plugin(physicalNativeBindings(JSON.stringify(nativeRoot), true))
configureNativeBindings(nativeRoot)
export const { default: Parser } = await import("tree-sitter")
export const { default: TypeScript } = await import("tree-sitter-typescript-next")
export const { default: Python } = await import("tree-sitter-python")
export const { default: Go } = await import("tree-sitter-go")
export const { default: Rust } = await import("tree-sitter-rust")

/** The pinned Node binding exposes indices and columns in UTF-16 code units. */
export type SyntaxNode = {
  readonly type: string
  readonly startIndex: number
  readonly endIndex: number
  childForFieldName(name: string): SyntaxNode | null
  readonly text: string
  readonly namedChildren: ReadonlyArray<SyntaxNode>
  readonly startPosition: { readonly row: number; readonly column: number }
  readonly endPosition: { readonly row: number; readonly column: number }
  readonly parent?: SyntaxNode | null
  readonly hasError?: boolean
  readonly isMissing?: boolean
  readonly children?: ReadonlyArray<SyntaxNode>
  /** Faulty declarations retain their binding footprint for ambiguity checks. */
  readonly omittedDeclarations?: ReadonlyArray<SyntaxNode>
}

export type SyntaxDiagnostic = {
  readonly path: string
  readonly line: number
  readonly column: number
  readonly scope: "file" | "declaration"
  readonly shape: readonly string[]
}

const rawTypeScriptRoot = (path: string, source: string): SyntaxNode => {
  const parser = new Parser()
  parser.setLanguage(extname(path).toLowerCase() === ".tsx" ? TypeScript.tsx : TypeScript.typescript)
  return (parser.parse(source) as unknown as { rootNode: SyntaxNode }).rootNode
}

const recoverableDeclarationKinds = new Set([
  "type_alias_declaration",
  "interface_declaration",
  "function_declaration",
  "function_signature",
  "generator_function_declaration",
  "lexical_declaration",
  "variable_declaration",
  "class_declaration",
  "abstract_class_declaration",
  "enum_declaration"
])
/** Only single declarations have a bounded binding footprint; ambient blocks remain file refusals. */
export const typeScriptDeclarationNode = (node: SyntaxNode): SyntaxNode | undefined => {
  let declaration = node
  for (const wrapper of ["export_statement", "ambient_declaration"]) {
    if (declaration.type !== wrapper) continue
    const children = declaration.namedChildren.filter((child) => child.type !== "comment")
    if (children.length !== 1) return undefined
    declaration = children[0]!
  }
  return recoverableDeclarationKinds.has(declaration.type) ? declaration : undefined
}
const recoverableDeclaration = (node: SyntaxNode): boolean => typeScriptDeclarationNode(node) !== undefined

const canRecoverDeclarations = (root: SyntaxNode): boolean =>
  root.hasError === true &&
  root.namedChildren.some((node) => node.hasError !== true) &&
  root.namedChildren.every((node) => node.hasError !== true || recoverableDeclaration(node))

const syntaxDiagnostics = (path: string, root: SyntaxNode): readonly SyntaxDiagnostic[] => {
  if (root.hasError !== true) return []
  const scope = canRecoverDeclarations(root) ? "declaration" : "file"
  const diagnostics: SyntaxDiagnostic[] = []
  const pending: { node: SyntaxNode; shape: readonly string[] }[] = [{ node: root, shape: [] }]
  while (pending.length > 0) {
    const entry = pending.pop()!
    const { node } = entry
    const shape = [...entry.shape.slice(-7), node.isMissing === true ? `MISSING(${node.type})` : node.type]
    if (node.type === "ERROR" || node.isMissing === true) {
      diagnostics.push({ path, line: node.startPosition.row + 1, column: node.startPosition.column + 1, scope, shape })
    }
    const children = node.children ?? node.namedChildren
    for (let index = children.length - 1; index >= 0; index -= 1) {
      const child = children[index]!
      if (child.hasError === true || child.type === "ERROR" || child.isMissing === true)
        pending.push({ node: child, shape })
    }
  }
  return diagnostics
}

/** Source-free syntax gaps, including tokens missing from otherwise recognized declarations. */
export const inspectTypeScriptSyntax = (path: string, source: string): readonly SyntaxDiagnostic[] =>
  syntaxDiagnostics(path, rawTypeScriptRoot(path, source))

/** Faults confined to declarations leave sound siblings available; faulty imports and loose errors refuse the file. */
export const typeScriptRoot = (path: string, source: string): SyntaxNode => {
  const root = rawTypeScriptRoot(path, source)
  if (!canRecoverDeclarations(root)) return root
  const sound = root.namedChildren.filter((child) => child.hasError !== true)
  return {
    type: root.type,
    startIndex: root.startIndex,
    endIndex: root.endIndex,
    startPosition: root.startPosition,
    endPosition: root.endPosition,
    text: root.text,
    parent: null,
    hasError: false,
    namedChildren: sound,
    omittedDeclarations: root.namedChildren.filter((child) => child.hasError === true),
    childForFieldName: (name) => root.childForFieldName(name)
  }
}

export const descendants = (
  node: SyntaxNode,
  childrenOf: (node: SyntaxNode) => ReadonlyArray<SyntaxNode> = (node) => node.namedChildren
): ReadonlyArray<SyntaxNode> => {
  const result: Array<SyntaxNode> = []
  const pending = [...childrenOf(node)].reverse()
  while (pending.length > 0) {
    const current = pending.pop()
    if (current === undefined) continue
    result.push(current)
    const children = childrenOf(current)
    for (let index = children.length - 1; index >= 0; index -= 1) {
      const child = children[index]
      if (child !== undefined) pending.push(child)
    }
  }
  return result
}

/** Native bindings may return different JS wrappers for the same syntax node. */
export const sameSyntaxNode = (left: SyntaxNode | null | undefined, right: SyntaxNode | null | undefined): boolean =>
  left !== null &&
  left !== undefined &&
  right !== null &&
  right !== undefined &&
  left.type === right.type &&
  left.startIndex === right.startIndex &&
  left.endIndex === right.endIndex
