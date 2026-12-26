import { describe, expect, it } from "vitest"
import { compilerSyntaxErrors } from "@hapsland/build-tooling/test-support/typescript-syntax"
import { readFileSync } from "node:fs"
import { inspectTypeScriptSyntax, typeScriptRoot } from "@hapsland/source-analysis/direct-event/languages/native-parser"
import { analyzeFunctionFile } from "@hapsland/source-analysis/direct-event/languages/typescript-functions"
import {
  analyzeTypeFile,
  combinedAnalyzerMaterializationPreflight
} from "@hapsland/source-analysis/direct-event/analyzer"

const corpus = [
  'export type Generic = import("./model.ts").Model<string>',
  'export type ArrayModel = readonly import("./model.ts").Model[]',
  'export type Indexed = import("./model.ts").Model["name"]',
  'export type Keys = keyof import("./model.ts").Model',
  'export type IndexedQuery = (typeof import("./model.ts").values)[number]',
  'export type * from "./model.ts"',
  'export type * as models from "./model.ts"',
  'export type Rest = [...import("./model.ts").Model[]]',
  'export type NamedRest = [...models: import("./model.ts").Model[]]',
  "export interface State { readonly items: ReadonlyArray<string>; readonly selected?: string }",
  "export const identity = <T,>(value: T): T => value"
]

describe("TypeScript syntax coverage and recovery", () => {
  it("keeps syntax errors visible on the compiler side of the comparison", () => {
    expect(compilerSyntaxErrors("invalid.ts", "type Broken = @@fault").length).toBeGreaterThan(0)
  })
  it.each(["queue.ts.txt", "checkers-core.ts.txt"])("agrees with the compiler on the real %s corpus", (name) => {
    const source = readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8")
    expect(compilerSyntaxErrors("corpus.ts", source)).toEqual([])
    const diagnostics = inspectTypeScriptSyntax("corpus.ts", source)
    expect(diagnostics, diagnostics.map((item) => item.shape.join(" > ")).join("\n")).toEqual([])
  })
  it.each(corpus)("agrees with the compiler for valid TS and TSX syntax %s", (source) => {
    for (const path of ["corpus.ts", "corpus.tsx"]) {
      expect(compilerSyntaxErrors(path, source)).toEqual([])
      const diagnostics = inspectTypeScriptSyntax(path, source)
      expect(diagnostics, diagnostics.map((item) => item.shape.join(" > ")).join("\n")).toEqual([])
      expect(typeScriptRoot(path, source).hasError).toBe(false)
    }
  })
  it("keeps sound declarations when another declaration contains an unknown syntax fault", () => {
    const source =
      "type Broken = { value: @@PrivateSource };\nexport function usable(value: number) { return value }\ninterface Sound { value: number }"
    const diagnostics = inspectTypeScriptSyntax("mixed.ts", source)
    expect(diagnostics.length).toBeGreaterThan(0)
    expect(diagnostics.every((item) => item.scope === "declaration")).toBe(true)
    expect(diagnostics[0]).toMatchObject({ path: "mixed.ts", line: 1 })
    expect(diagnostics.some((item) => item.shape.includes("ERROR"))).toBe(true)
    expect(JSON.stringify(diagnostics)).not.toContain("PrivateSource")
    expect([...analyzeFunctionFile("mixed.ts", source)!.functions.keys()]).toEqual(["usable"])
    const types = analyzeTypeFile("mixed.ts", source, true)
    expect(types.status).toBe("analyzed")
    if (types.status === "analyzed") expect(types.units.map(({ unit }) => unit.root.artifact.name)).toEqual(["Sound"])
    expect(combinedAnalyzerMaterializationPreflight("mixed.ts", source)).toMatchObject({ declarations: 2 })
  })
  it.each([
    'import { @@Invalid } from "./model";\nfunction usable() { return 1 }',
    "@@Loose;\nfunction usable() { return 1 }"
  ])("refuses the whole file for an import or loose syntax fault", (source) => {
    expect(inspectTypeScriptSyntax("broken.ts", source).every((item) => item.scope === "file")).toBe(true)
    expect(typeScriptRoot("broken.ts", source).hasError).toBe(true)
    expect(analyzeFunctionFile("broken.ts", source)).toBeUndefined()
  })
  it("records missing syntax tokens as well as ERROR nodes", () => {
    const diagnostics = inspectTypeScriptSyntax("missing.ts", "type Broken = ;\nfunction usable() { return 1 }")
    expect(diagnostics.length).toBeGreaterThan(0)
    expect(diagnostics.some((item) => item.shape.includes("MISSING(type_identifier)"))).toBe(true)
  })
  it.each([
    "const [first, ...rest] = names;",
    "const { name: renamed, nested: { value }, ...rest } = record;",
    "const [first = fallback, , ...rest] = names;",
    "const { value = fallback } = record;",
    "const [/* hole */ , first] = names;"
  ])("keeps functions beside destructured constants %s", (binding) => {
    const source = `${binding}\nexport function usable(value: number) { return value }`
    expect(compilerSyntaxErrors("bindings.ts", source)).toEqual([])
    expect([...analyzeFunctionFile("bindings.ts", source)!.functions.keys()]).toEqual(["usable"])
  })
  it.each([
    "const [clash] = names;",
    "const { key: clash } = record;",
    "const { nested: { clash } } = record;",
    "const { clash = fallback } = record;",
    "const [...clash] = names;"
  ])("refuses a destructured binding that clashes with an import %s", (binding) => {
    expect(
      analyzeFunctionFile("bindings.ts", `import { clash } from "./model";\n${binding}\nfunction usable() { return 1 }`)
    ).toBeUndefined()
  })
  it("does not treat property keys or default expressions as newly bound names", () => {
    const source =
      'import { key, fallback } from "./model";\nconst { key: renamed = fallback } = record;\nfunction usable() { return 1 }'
    expect([...analyzeFunctionFile("bindings.ts", source)!.functions.keys()]).toEqual(["usable"])
  })
  it.each([
    'import { helper } from "./model";\nfunction helper() { @@fault }\nfunction usable() { return helper() }',
    "function helper() { @@fault }\nfunction helper() { return 1 }\nfunction usable() { return helper() }",
    'import { helper } from "./model";\nconst [helper] = @@fault;\nfunction usable() { return helper() }'
  ])("does not resolve a name shadowed by an omitted broken declaration", (source) => {
    expect(analyzeFunctionFile("shadowed.ts", source)).toBeUndefined()
  })
  it("does not substitute a sound type for a broken declaration of the same name", () => {
    expect(
      analyzeTypeFile("shadowed.ts", "type Helper = { value: @@fault };\ntype Helper = string", true)
    ).toMatchObject({ status: "unsupported", reason: "declaration-merge" })
  })
  it("keeps the separate type and value namespaces when recovering declarations", () => {
    const brokenType = "type Shared = { value: @@fault };\nexport function Shared() { return 1 }"
    expect([...analyzeFunctionFile("namespaces.ts", brokenType)!.functions.keys()]).toEqual(["Shared"])
    const brokenFunction = "function Shared() { @@fault }\nexport type Shared = string"
    const types = analyzeTypeFile("namespaces.ts", brokenFunction, true)
    expect(types.status).toBe("analyzed")
    if (types.status === "analyzed") expect(types.units[0]).toMatchObject({ status: "ready" })
  })
  it.each(["Array", "ReadonlyArray", "Readonly"])("keeps omitted custom %s bindings distinct from builtins", (name) => {
    const source = `type ${name}<T> = { value: @@fault };\nexport type Use = ${name}<string>;\nexport function usable(value: ${name}<string>) { return value }`
    expect(inspectTypeScriptSyntax("shadowed.ts", source).length).toBeGreaterThan(0)
    const types = analyzeTypeFile("shadowed.ts", source, true)
    expect(types.status).toBe("analyzed")
    if (types.status === "analyzed") {
      expect(types.units[0]).toMatchObject({ status: "unsupported", reason: "missing-evidence" })
      expect(types.units[0]?.unit.root.references).toContainEqual(
        expect.objectContaining({ kind: "omitted", site: { symbol: name }, reason: "unresolved" })
      )
    }
    expect(analyzeFunctionFile("shadowed.ts", source)?.functions.get("usable")?.references).toContainEqual({
      kind: "named-type",
      name
    })
  })
  it.each(["Array", "ReadonlyArray", "Readonly"])("retains broken ambient %s type bindings", (name) => {
    const source = `declare class ${name}<T> { value: @@fault };\nexport type Use = ${name}<string>;\nexport function usable(value: ${name}<string>) { return value }`
    expect(inspectTypeScriptSyntax("ambient.ts", source).every((item) => item.scope === "declaration")).toBe(true)
    const types = analyzeTypeFile("ambient.ts", source, true)
    expect(types.status).toBe("analyzed")
    if (types.status === "analyzed")
      expect(types.units[0]).toMatchObject({ status: "unsupported", reason: "missing-evidence" })
    expect(analyzeFunctionFile("ambient.ts", source)?.functions.get("usable")?.references).toContainEqual({
      kind: "named-type",
      name
    })
  })
  it.each([
    'import { Shared } from "./model";\ndeclare class Shared { value: @@fault };\nfunction usable() { return Shared }',
    "export declare class Shared { value: @@fault };\nclass Shared {}\nfunction usable() { return Shared }"
  ])("refuses collisions with omitted named ambient declarations", (source) => {
    expect(analyzeFunctionFile("ambient.ts", source)).toBeUndefined()
  })
  it.each([
    "declare global { class Broken { value: @@fault } }\nfunction usable() { return 1 }",
    "declare namespace Models { class Broken { value: @@fault } }\nfunction usable() { return 1 }"
  ])("refuses ambiguous ambient blocks as a whole file", (source) => {
    expect(inspectTypeScriptSyntax("ambient.ts", source).every((item) => item.scope === "file")).toBe(true)
    expect(typeScriptRoot("ambient.ts", source).hasError).toBe(true)
    expect(analyzeFunctionFile("ambient.ts", source)).toBeUndefined()
  })
})
