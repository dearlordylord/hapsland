import { describe, expect, it } from "vitest"
import {
  analyzeSingleType,
  analyzeTypeFile,
  combinedAnalyzerMaterializationPreflight,
  inspectGraphFile,
  MAX_REFERENCED_NAMES,
  MAX_TYPE_DECLARATIONS,
  readyTypeUnits
} from "@hapsland/source-analysis/direct-event/analyzer"

describe("initial direct-event TypeScript analyzer", () => {
  it.each([
    'import("./external").Remote<Local>',
    'import("./external").Remote[]',
    'import("./external").Remote["value"]',
    'keyof import("./external").Remote',
    '[...import("./external").Remote[]]',
    '(typeof import("./external").remote)[number]',
    'import("./external").Namespace.Remote<Local>',
    'typeof import("./external").remote<Local>'
  ])("keeps %s unsupported without binding its qualifier to a local type", (form) => {
    const source = [
      "interface Remote { unrelated: string }",
      "interface Local { value: string }",
      `type Selected = ${form};`,
      "export interface Neighbor { value: Local }"
    ].join("\n")
    const analysis = analyzeTypeFile("types.ts", source, true)
    expect(analysis.status).toBe("analyzed")
    if (analysis.status !== "analyzed") return
    const selected = analysis.units.find((unit) => unit.unit.root.artifact.name === "Selected")
    expect(selected).toMatchObject({ status: "unsupported", reason: "unsupported-reference" })
    expect(selected?.unit.root.references).toEqual([
      {
        kind: "omitted",
        site: { symbol: "import" },
        target: { kind: "unresolved", symbol: "import" },
        reason: "unsupported"
      },
      ...(form.includes("<Local>")
        ? [
            expect.objectContaining({
              kind: "expanded",
              node: expect.objectContaining({ artifact: expect.objectContaining({ name: "Local" }) })
            })
          ]
        : [])
    ])
    expect(analysis.units.find((unit) => unit.unit.root.artifact.name === "Neighbor")?.status).toBe("ready")
    const graph = inspectGraphFile("types.ts", source)
    expect(graph?.declarations.get("Selected")?.references).toEqual([
      { kind: "unsupported", name: "import" },
      ...(form.includes("<Local>") ? [{ kind: "named", name: "Local" }] : [])
    ])
    expect(graph?.declarations.get("Neighbor")?.references).toEqual([{ kind: "named", name: "Local" }])
  })

  it.each(['export type * from "./external";', 'export type * as External from "./external";'])(
    "keeps named declarations beside %s",
    (statement) => {
      const source = `${statement}\nexport interface Neighbor { value: string }`
      expect(analyzeSingleType("types.ts", source)?.name).toBe("Neighbor")
      expect([...inspectGraphFile("types.ts", source)!.declarations.keys()]).toEqual(["Neighbor"])
    }
  )

  it.each(['const loaded = import("./external");', 'import External = require("./external");', 'import "./external";'])(
    "keeps unsupported imports conservative for %s",
    (statement) => {
      expect(inspectGraphFile("types.ts", `${statement}\ninterface Neighbor { value: string }`)).toBeUndefined()
    }
  )

  it.each(["types.ts", "types.tsx"])("refuses malformed import types in %s", (path) => {
    const source = 'type Broken = import("./external").Remote<;'
    expect(analyzeTypeFile(path, source, true)).toMatchObject({ status: "unsupported", reason: "parse" })
    expect(inspectGraphFile(path, source)).toBeUndefined()
    expect(combinedAnalyzerMaterializationPreflight(path, source)).toMatchObject({
      status: "unsupported",
      reason: "parse"
    })
  })

  it.each(["types.ts", "types.tsx"])("keeps a sound sibling beside a malformed import type in %s", (path) => {
    const source = 'type Broken = import("./external").Remote<;\ninterface Neighbor { value: string }'
    const analysis = analyzeTypeFile(path, source, true)
    expect(analysis.status).toBe("analyzed")
    if (analysis.status !== "analyzed") return
    expect(analysis.units.map(({ unit }) => unit.root.artifact.name)).toEqual(["Neighbor"])
    expect(analysis.units[0]).toMatchObject({ status: "ready" })
    expect(analyzeSingleType(path, source)).toMatchObject({
      name: "Neighbor",
      source: "interface Neighbor { value: string }"
    })
    const graph = inspectGraphFile(path, source)
    expect([...graph!.declarations.keys()]).toEqual(["Neighbor"])
    expect(graph?.declarations.get("Neighbor")?.references).toEqual([])
    expect(combinedAnalyzerMaterializationPreflight(path, source)).toMatchObject({ declarations: 1 })
  })

  it("distinguishes Python files without supported type roots from parse failures", () => {
    expect(
      combinedAnalyzerMaterializationPreflight("a.py", "def run(value: str) -> str:\n    return value\n")
    ).toMatchObject({ status: "unsupported", reason: "no-declarations" })
    expect(combinedAnalyzerMaterializationPreflight("a.py", "class Broken(:\n")).toMatchObject({
      status: "unsupported",
      reason: "parse"
    })
  })

  it("measures zero supported roots without treating them as an unknown parse", () => {
    expect(combinedAnalyzerMaterializationPreflight("a.ts", "const value = 1")).toEqual({
      declarations: 0,
      expandedUnitBytes: 0,
      hasImports: false
    })
    expect(combinedAnalyzerMaterializationPreflight("a.ts", "import './other'; const value = 1")).toEqual({
      declarations: 0,
      expandedUnitBytes: 0,
      hasImports: true
    })
    expect(analyzeTypeFile("a.ts", "const run = () => 1")).toMatchObject({
      status: "unsupported",
      reason: "no-declarations"
    })
    expect(combinedAnalyzerMaterializationPreflight("a.ts", "const run = ( {")).toMatchObject({ status: "unsupported" })
  })

  it("reserves const-arrow and Effect callable units without coupling capture caps to unknown fallback", () => {
    for (const source of [
      "export const run = (value: number) => value;",
      'import { Effect } from "effect"; export const run = Effect.fn("run")(function* (value: number) { return value });'
    ]) {
      const measured = combinedAnalyzerMaterializationPreflight("a.ts", source)
      if ("status" in measured) throw new Error(measured.reason)
      expect(measured.declarations).toBe(1)
      expect(measured.expandedUnitBytes).toBeGreaterThan(0)
    }
    const many = Array.from({ length: MAX_TYPE_DECLARATIONS + 1 }, (_, i) => `const f${i} = () => ${i};`).join("\n")
    expect(combinedAnalyzerMaterializationPreflight("a.ts", many)).toMatchObject({ status: "unsupported" })
  })

  it("reserves all type and function roots in a mixed file", () => {
    const oneType = "interface Account { id: string }"
    const functions = Array.from(
      { length: MAX_TYPE_DECLARATIONS - 1 },
      (_, index) => `function f${index}() { return ${index} }`
    )
    const mixed = combinedAnalyzerMaterializationPreflight("a.ts", [oneType, ...functions].join("\n"))
    const typeOnly = combinedAnalyzerMaterializationPreflight("a.ts", oneType)
    if ("status" in mixed || "status" in typeOnly) throw new Error("preflight failed")
    expect(mixed.declarations).toBe(MAX_TYPE_DECLARATIONS)
    expect(mixed.expandedUnitBytes).toBeGreaterThan(typeOnly.expandedUnitBytes)
    expect(
      combinedAnalyzerMaterializationPreflight("a.ts", [oneType, ...functions, "function extra() {}"].join("\n"))
    ).toMatchObject({ status: "unsupported" })
  })

  it("reserves function-only input and rejects malformed source", () => {
    expect(combinedAnalyzerMaterializationPreflight("a.ts", "function run() { return 1 }")).toMatchObject({
      declarations: 1
    })
    expect(combinedAnalyzerMaterializationPreflight("a.ts", "function run( {")).toMatchObject({ status: "unsupported" })
  })

  it.each(["ts", "tsx", "mts", "cts"])("accepts one named reference-free .%s declaration", (extension) => {
    expect(analyzeSingleType(`a.${extension}`, "interface Account { count: number }")).toMatchObject({
      kind: "interface",
      name: "Account"
    })
  })

  it("accepts a BOM and extracts only the declaration", () => {
    const result = analyzeSingleType("a.ts", "\ufeff// sibling comment\ntype OrderCount = number\n")
    expect(result?.source).toBe("type OrderCount = number")
  })

  it.each([
    ["unsupported extension", "a.js", "interface A { x: number }"],
    ["no type", "a.ts", "const value = 1"],
    ["two roots", "a.ts", "interface A {}\ninterface B {}"],
    ["merged root", "a.ts", "interface A {}\ninterface A { x: number }"],
    ["required reference", "a.ts", "interface A { child: B }"],
    ["qualified reference", "a.ts", "interface A { child: NS.B }"],
    ["qualified extension", "a.ts", "interface A extends NS.B { count: number }"],
    ["value type query", "a.ts", "type A = typeof external"],
    ["qualified value type query", "a.ts", "type A = typeof NS.external"],
    ["computed external name", "a.ts", "interface A { [external]: string }"],
    ["qualified computed name", "a.ts", "interface A { [NS.key]: string }"],
    ["unsupported nested generic scope", "a.ts", "interface A { value: T; fn: <T>() => T }"],
    ["imported reference", "a.ts", "import type { B } from './b'; interface A { child: B }"],
    ["imports", "a.ts", "import './side-effect'; interface A { count: number }"],
    ["parse failure", "a.ts", "interface A {"]
  ])("quietly rejects %s", (_label, path, source) => {
    expect(analyzeSingleType(path, source)).toBeUndefined()
  })

  it("contains deeply nested bounded input without recursive traversal", () => {
    const depth = 8_000
    const source = `type Deep = ${"(".repeat(depth)}number${")".repeat(depth)}`
    expect(Buffer.byteLength(source)).toBeLessThan(32_768)
    expect(() => analyzeSingleType("deep.ts", source)).not.toThrow()
  })

  it("accepts references bound by the declaration's own generic scope", () => {
    expect(analyzeSingleType("generic.ts", "interface Box<T> { value: T }")).toMatchObject({ name: "Box" })
  })

  it("extracts independent roots with finite recursive expanded and included evidence", () => {
    const analysis = analyzeTypeFile(
      "types.ts",
      "interface A { child: B }\ninterface B { parent: A }\ninterface C { value: string }"
    )
    expect(analysis.status).toBe("analyzed")
    if (analysis.status !== "analyzed") return
    const a = analysis.units.find((item) => item.status === "ready" && item.unit.root.artifact.name === "A")
    expect(a?.status).toBe("ready")
    if (a?.status !== "ready") return
    expect(a.unit.root.references).toHaveLength(1)
    const toB = a.unit.root.references[0]
    expect(toB?.kind).toBe("expanded")
    if (toB?.kind !== "expanded") return
    expect(toB.node.artifact.name).toBe("B")
    expect(toB.node.references).toEqual([{ kind: "included", site: { symbol: "A" }, target: "types.ts:interface:A" }])
    expect(a.unit.root.artifact.name).toBe("A")
  })

  it("records omitted evidence and never promotes missing or unsupported references", () => {
    for (const source of [
      "interface A { child: Missing }",
      "interface A { child: NS.B }",
      "type A = typeof external",
      "interface A { [external]: string }"
    ]) {
      const analysis = analyzeTypeFile("types.ts", source)
      expect(analysis.status).toBe("analyzed")
      if (analysis.status !== "analyzed") continue
      expect(analysis.units[0]?.status).toBe("unsupported")
      const outcome = analysis.units[0]
      if (outcome?.status !== "unsupported") continue
      expect(outcome.unit.root.references.some(({ kind }) => kind === "omitted")).toBe(true)
      expect(readyTypeUnits("types.ts", source)).toEqual([])
    }
  })

  it("accepts exactly the declaration limit and rejects the next declaration", () => {
    const declarations = Array.from(
      { length: MAX_TYPE_DECLARATIONS },
      (_, index) => `interface T${index} { value: string }`
    )
    expect(readyTypeUnits("types.ts", declarations.join("\n"))).toHaveLength(MAX_TYPE_DECLARATIONS)
    const above = analyzeTypeFile("types.ts", [...declarations, "interface TooMany {}"].join("\n"))
    expect(above).toEqual({ status: "unsupported", reason: "declaration-limit", units: [] })
  })

  it("accepts exactly 16 referenced names excluding the root and rejects the 17th", () => {
    const declarations = Array.from(
      { length: MAX_REFERENCED_NAMES + 1 },
      (_, index) => `interface T${index} { next: ${index === MAX_REFERENCED_NAMES ? "string" : `T${index + 1}`} }`
    )
    const exact = readyTypeUnits("types.ts", declarations.slice(0, MAX_REFERENCED_NAMES + 1).join("\n"))
    expect(exact.some(({ root }) => root.artifact.name === "T0")).toBe(true)

    const aboveSource = [
      `interface Root { ${Array.from({ length: MAX_REFERENCED_NAMES + 1 }, (_, index) => `p${index}: T${index}`).join("; ")} }`,
      ...Array.from({ length: MAX_REFERENCED_NAMES + 1 }, (_, index) => `interface T${index} { value: string }`)
    ].join("\n")
    const above = analyzeTypeFile("types.ts", aboveSource)
    expect(above.status).toBe("analyzed")
    if (above.status !== "analyzed") return
    expect(
      above.units.find((item) => (item.status === "ready" ? item.unit.root.artifact.name : item.root.name) === "Root")
        ?.status
    ).toBe("unsupported")
  })

  it("rejects imports, declaration merging, and unsupported schema-only files", () => {
    expect(analyzeTypeFile("a.ts", "import type { B } from './b'; interface A { b: B }")).toMatchObject({
      status: "unsupported",
      reason: "import"
    })
    expect(analyzeTypeFile("a.ts", "interface A {}\ninterface A { x: string }")).toMatchObject({
      status: "unsupported",
      reason: "declaration-merge"
    })
    expect(analyzeTypeFile("a.ts", "const A = Schema.Struct({ value: Schema.String })")).toMatchObject({
      status: "unsupported",
      reason: "no-declarations"
    })
  })

  it.each([
    "type A = import('./b').B",
    "export import A = B.C",
    "type A = typeof import('./b')",
    "interface A { value: import('./b').B }",
    "import A = require('./b'); type B = A.Value"
  ])("rejects every import syntax/evidence form: %s", (source) => {
    expect(analyzeTypeFile("a.ts", source)).toEqual({ status: "unsupported", reason: "import", units: [] })
  })
})
