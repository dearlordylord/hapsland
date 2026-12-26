import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { addEvent, makeGitFixture, put, graphUnit } from "@hapsland/build-tooling/test-support/test-fixtures"
import { adaptCodexDirectEvent } from "@hapsland/native-observation/direct-event/adapter"
import { captureStable } from "@hapsland/native-observation/direct-event/capture"
import { resolveGraphUnit } from "@hapsland/source-analysis/direct-event/graph-resolver"
import { DEFAULT_DIRECT_FILE_POLICY, eligibleNamedPath } from "@hapsland/native-observation/direct-event/selection"

describe("bounded function graph candidate", () => {
  it.effect("omits inline import qualifiers while expanding real local generic arguments", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(makeGitFixture)
      const source = [
        "interface Remote { unrelated: string }",
        "interface Local { value: string }",
        "function Namespace() { return 1 }",
        'export type Selected = import("./external").Namespace.Remote<Local>;',
        'export function selected(value: import("./external").Namespace.Remote<Local>) { return value }'
      ].join("\n")
      yield* Effect.promise(() => put(root, "a.ts", source))
      const observation = yield* adaptCodexDirectEvent(addEvent(root, ["a.ts"]))
      if (observation === undefined) throw new Error("fixture adaptation failed")
      const selected = yield* eligibleNamedPath(root, "a.ts", DEFAULT_DIRECT_FILE_POLICY, observation.rootIdentity)
      if (selected === undefined) throw new Error("root selection failed")
      const captured = yield* captureStable(root, selected, undefined, observation.rootIdentity)
      if (captured.status !== "captured") throw new Error("capture failed")
      for (const branch of ["type", "function"] as const) {
        const reads: string[] = []
        const unit = graphUnit(
          yield* resolveGraphUnit("a.ts", captured.capture, branch === "type" ? "Selected" : "selected", {
            root,
            rootIdentity: observation.rootIdentity,
            policy: DEFAULT_DIRECT_FILE_POLICY,
            branch,
            captureHooks: {
              sourceRead: (path) => {
                reads.push(path)
              }
            }
          })
        )
        expect(unit?.root.references).toEqual([
          {
            kind: "omitted",
            site: { symbol: "import" },
            target: { kind: "unresolved", symbol: "import" },
            reason: "unsupported"
          },
          expect.objectContaining({
            kind: "expanded",
            node: expect.objectContaining({ artifact: expect.objectContaining({ id: "a.ts:interface:Local" }) })
          })
        ])
        expect(reads).toEqual([])
      }
    })
  )

  it.effect("keeps same-spelling type and function artifacts distinct", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(makeGitFixture)
      yield* Effect.promise(() =>
        put(
          root,
          "a.ts",
          "type Foo = string; function Foo(): Foo { return 'x' } export function run(): Foo { return Foo() }"
        )
      )
      const observation = yield* adaptCodexDirectEvent(addEvent(root, ["a.ts"]))
      if (observation === undefined) throw new Error("fixture adaptation failed")
      const selected = yield* eligibleNamedPath(root, "a.ts", DEFAULT_DIRECT_FILE_POLICY, observation.rootIdentity)
      if (selected === undefined) throw new Error("root selection failed")
      const captureResult = yield* captureStable(root, selected, undefined, observation.rootIdentity)
      if (captureResult.status !== "captured") throw new Error("capture failed")
      const capture = captureResult.capture
      const unit = graphUnit(
        yield* resolveGraphUnit("a.ts", capture, "run", {
          root,
          rootIdentity: observation.rootIdentity,
          policy: DEFAULT_DIRECT_FILE_POLICY,
          branch: "function"
        })
      )
      expect(
        unit?.root.references.map((edge) => (edge.kind === "expanded" ? edge.node.artifact.id : undefined))
      ).toEqual(["a.ts:type-alias:Foo", "a.ts:function:Foo"])
      const functionEdge = unit?.root.references[1]
      expect(functionEdge?.kind).toBe("expanded")
      if (functionEdge?.kind === "expanded") {
        expect(functionEdge.node.references).toMatchObject([{ kind: "included", target: "a.ts:type-alias:Foo" }])
      }
    })
  )

  it.effect("expands a bound imported function through the Bend graph", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(makeGitFixture)
      yield* Effect.promise(() =>
        put(root, "a.ts", "import { helper } from './b'; export function run(): number { return helper() }")
      )
      yield* Effect.promise(() => put(root, "b.ts", "export function helper(): number { return 1 }"))
      const observation = yield* adaptCodexDirectEvent(addEvent(root, ["a.ts"]))
      if (observation === undefined) throw new Error("fixture adaptation failed")
      const selected = yield* eligibleNamedPath(root, "a.ts", DEFAULT_DIRECT_FILE_POLICY, observation.rootIdentity)
      if (selected === undefined) throw new Error("root selection failed")
      const captureResult = yield* captureStable(root, selected, undefined, observation.rootIdentity)
      if (captureResult.status !== "captured") throw new Error("capture failed")
      const capture = captureResult.capture
      const unit = graphUnit(
        yield* resolveGraphUnit("a.ts", capture, "run", {
          root,
          rootIdentity: observation.rootIdentity,
          policy: DEFAULT_DIRECT_FILE_POLICY,
          branch: "function"
        })
      )
      expect(unit?.root.artifact.kind).toBe("function")
      expect(unit?.root.references[0]).toMatchObject({
        kind: "expanded",
        node: { artifact: { id: "b.ts:function:helper", kind: "function" } }
      })
    })
  )

  it.effect("rejects a type-only function call before a supporting read", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(makeGitFixture)
      yield* Effect.promise(() =>
        put(root, "a.ts", "import type { helper } from './b'; export function run(): number { return helper() }")
      )
      yield* Effect.promise(() => put(root, "b.ts", "export function helper(): number { return 1 }"))
      const observation = yield* adaptCodexDirectEvent(addEvent(root, ["a.ts"]))
      if (observation === undefined) throw new Error("fixture adaptation failed")
      const selected = yield* eligibleNamedPath(root, "a.ts", DEFAULT_DIRECT_FILE_POLICY, observation.rootIdentity)
      if (selected === undefined) throw new Error("root selection failed")
      const captureResult = yield* captureStable(root, selected, undefined, observation.rootIdentity)
      if (captureResult.status !== "captured") throw new Error("capture failed")
      const capture = captureResult.capture
      const reads: string[] = []
      const unit = graphUnit(
        yield* resolveGraphUnit("a.ts", capture, "run", {
          root,
          rootIdentity: observation.rootIdentity,
          policy: DEFAULT_DIRECT_FILE_POLICY,
          branch: "function",
          captureHooks: {
            sourceRead: (path) => {
              reads.push(path)
            }
          }
        })
      )
      expect(unit?.root.references[0]).toMatchObject({ kind: "omitted", reason: "unsupported" })
      expect(reads).toEqual([])
    })
  )
})
