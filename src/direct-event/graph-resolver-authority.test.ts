import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { vi } from "vitest"
import { makeGitFixture, put, addEvent, graphUnit } from "@hapsland/build-tooling/test-support/test-fixtures"
import { adaptCodexDirectEvent } from "@hapsland/native-observation/direct-event/adapter"
import { captureStable } from "@hapsland/native-observation/direct-event/capture"
import { resolveGraphUnit } from "@hapsland/source-analysis/direct-event/graph-resolver"
import { DEFAULT_DIRECT_FILE_POLICY, eligibleNamedPath } from "@hapsland/native-observation/direct-event/selection"
import { GRAPH_LIMIT_CEILINGS } from "@hapsland/canonical-policy/canonical/graph-limits"

const gate = vi.hoisted(() => ({
  denyAtLocalWork: 0,
  denyAtDepth: 0,
  observedWork: [] as number[],
  observedDepth: [] as number[],
  measuredCaptures: [] as { sourceBytes: number; reason: string | undefined }[]
}))

vi.mock("@hapsland/canonical-policy/canonical/graph-adapter", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@hapsland/canonical-policy/canonical/graph-adapter")>()
  return {
    ...actual,
    permitLocalGraphFacts: (...args: Parameters<typeof actual.permitLocalGraphFacts>) => {
      gate.observedWork.push(args[1])
      gate.observedDepth.push(args[2])
      return (gate.denyAtLocalWork > 0 && args[1] >= gate.denyAtLocalWork) ||
        (gate.denyAtDepth > 0 && args[2] >= gate.denyAtDepth)
        ? false
        : actual.permitLocalGraphFacts(...args)
    },
    stepImportGraph: (...args: Parameters<typeof actual.stepImportGraph>) => {
      const result = actual.stepImportGraph(...args)
      if (args[1].kind === "captured")
        gate.measuredCaptures.push({
          sourceBytes: args[1].sourceBytes,
          reason: result.command.kind === "unitIncomplete" ? result.command.reason : undefined
        })
      return result
    }
  }
})

describe("checked local graph budget authority", () => {
  it.effect("counts the root within the sixteen-file capture boundary", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(makeGitFixture)
      for (let index = 0; index < 16; index++)
        yield* Effect.promise(() => put(root, `part${index}.ts`, `export interface Part${index} { value: string }`))
      for (const count of [15, 16]) {
        const source =
          Array.from({ length: count }, (_, index) => `import type { Part${index} } from "./part${index}"`).join("\n") +
          "\nexport interface Root {\n" +
          Array.from({ length: count }, (_, index) => `  value${index}: Part${index}`).join("\n") +
          "\n}"
        yield* Effect.promise(() => put(root, "root.ts", source))
        const observation = yield* adaptCodexDirectEvent(addEvent(root, ["root.ts"]))
        if (!observation) throw new Error("fixture adaptation failed")
        const selected = yield* eligibleNamedPath(root, "root.ts", DEFAULT_DIRECT_FILE_POLICY, observation.rootIdentity)
        if (!selected) throw new Error("root not selected")
        const capture = yield* captureStable(root, selected, {}, observation.rootIdentity)
        if (capture.status !== "captured") throw new Error("root not captured")
        const unit = graphUnit(
          yield* resolveGraphUnit("root.ts", capture.capture, "Root", {
            root,
            rootIdentity: observation.rootIdentity,
            policy: DEFAULT_DIRECT_FILE_POLICY
          })
        )
        expect(unit).toBeDefined()
        const references = unit!.root.references
        expect(references.filter((ref) => ref.kind === "expanded")).toHaveLength(15)
        expect(references.filter((ref) => ref.kind === "omitted")).toHaveLength(count === 15 ? 0 : 1)
      }
    })
  )

  it.effect("does not use a partial root when Bend rejects the root capture", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(makeGitFixture)
      yield* Effect.promise(() => put(root, "a.ts", "interface A { missing: Missing }"))
      const observation = yield* adaptCodexDirectEvent(addEvent(root, ["a.ts"]))
      if (observation === undefined) throw new Error("fixture adaptation failed")
      const selected = yield* eligibleNamedPath(root, "a.ts", DEFAULT_DIRECT_FILE_POLICY, observation.rootIdentity)
      if (selected === undefined) throw new Error("root was not eligible")
      const captureResult = yield* captureStable(root, selected, {}, observation.rootIdentity)
      if (captureResult.status !== "captured") throw new Error("root capture failed")
      const capture = captureResult.capture
      const unit = graphUnit(
        yield* resolveGraphUnit("a.ts", capture, "A", {
          root,
          rootIdentity: observation.rootIdentity,
          policy: DEFAULT_DIRECT_FILE_POLICY,
          limits: { ...GRAPH_LIMIT_CEILINGS, sourceBytes: 1 }
        })
      )
      expect(unit).toBeUndefined()
    })
  )

  it.effect("obeys a Bend gate denial at measured local work before recursing", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(makeGitFixture)
      yield* Effect.promise(() =>
        put(root, "a.ts", "interface A { b: B } interface B { c: C } interface C { value: string }")
      )
      const observation = yield* adaptCodexDirectEvent(addEvent(root, ["a.ts"]))
      if (observation === undefined) throw new Error("fixture adaptation failed")
      const selected = yield* eligibleNamedPath(root, "a.ts", DEFAULT_DIRECT_FILE_POLICY, observation.rootIdentity)
      if (selected === undefined) throw new Error("root was not eligible")
      const captureResult = yield* captureStable(root, selected, {}, observation.rootIdentity)
      if (captureResult.status !== "captured") throw new Error("root capture failed")
      const capture = captureResult.capture
      const context = {
        root,
        rootIdentity: observation.rootIdentity,
        policy: DEFAULT_DIRECT_FILE_POLICY,
        limits: GRAPH_LIMIT_CEILINGS
      }
      gate.observedWork.length = 0
      gate.denyAtLocalWork = 1
      try {
        const denied = yield* resolveGraphUnit("a.ts", capture, "A", context)
        expect(denied).toEqual({ status: "refused", reason: "reference-limit" })
        expect(gate.observedWork.length).toBeGreaterThan(0)
        expect(gate.observedWork.every((work) => work === 1)).toBe(true)
      } finally {
        gate.denyAtLocalWork = 0
        gate.observedWork.length = 0
        gate.observedDepth.length = 0
      }
      const allowed = graphUnit(yield* resolveGraphUnit("a.ts", capture, "A", context))
      expect(allowed?.root.references[0]?.kind).toBe("expanded")
      expect(gate.observedWork).toContain(2)
    })
  )

  it.effect("obeys a Bend depth denial before a supporting-file read", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(makeGitFixture)
      yield* Effect.promise(() => put(root, "a.ts", "import type { B } from './b'; interface A { b: B }"))
      yield* Effect.promise(() => put(root, "b.ts", "export interface B { value: string }"))
      const observation = yield* adaptCodexDirectEvent(addEvent(root, ["a.ts"]))
      if (observation === undefined) throw new Error("fixture adaptation failed")
      const selected = yield* eligibleNamedPath(root, "a.ts", DEFAULT_DIRECT_FILE_POLICY, observation.rootIdentity)
      if (selected === undefined) throw new Error("root was not eligible")
      const captureResult = yield* captureStable(root, selected, {}, observation.rootIdentity)
      if (captureResult.status !== "captured") throw new Error("root capture failed")
      const capture = captureResult.capture
      const reads: string[] = []
      gate.observedWork.length = 0
      gate.observedDepth.length = 0
      gate.denyAtDepth = 1
      try {
        const denied = yield* resolveGraphUnit("a.ts", capture, "A", {
          root,
          rootIdentity: observation.rootIdentity,
          policy: DEFAULT_DIRECT_FILE_POLICY,
          limits: GRAPH_LIMIT_CEILINGS,
          captureHooks: {
            sourceRead: (path) => {
              reads.push(path)
            }
          }
        })
        expect(denied).toEqual({ status: "refused", reason: "reference-limit" })
        expect(gate.observedDepth.length).toBeGreaterThan(0)
        expect(gate.observedDepth.every((depth) => depth === 1)).toBe(true)
        expect(reads).toEqual([])
      } finally {
        gate.denyAtDepth = 0
        gate.observedDepth.length = 0
      }
    })
  )

  it.effect("keeps counting work after a supporting declaration exceeds a local limit", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(makeGitFixture)
      yield* Effect.promise(() =>
        put(
          root,
          "a.ts",
          "import type { Deep } from './deep'; import type { Next } from './next'; interface A { deep: Deep; next: Next }"
        )
      )
      yield* Effect.promise(() =>
        put(
          root,
          "deep.ts",
          "export interface Deep { one: One } interface One { two: Two } interface Two { three: Three } interface Three { value: string }"
        )
      )
      yield* Effect.promise(() => put(root, "next.ts", "export interface Next { value: string }"))
      const observation = yield* adaptCodexDirectEvent(addEvent(root, ["a.ts"]))
      if (observation === undefined) throw new Error("fixture adaptation failed")
      const selected = yield* eligibleNamedPath(root, "a.ts", DEFAULT_DIRECT_FILE_POLICY, observation.rootIdentity)
      if (selected === undefined) throw new Error("root was not eligible")
      const captureResult = yield* captureStable(root, selected, {}, observation.rootIdentity)
      if (captureResult.status !== "captured") throw new Error("root capture failed")
      const unit = graphUnit(
        yield* resolveGraphUnit("a.ts", captureResult.capture, "A", {
          root,
          rootIdentity: observation.rootIdentity,
          policy: DEFAULT_DIRECT_FILE_POLICY,
          limits: { ...GRAPH_LIMIT_CEILINGS, depth: 3 }
        })
      )
      expect(unit?.root.references.map(({ kind, site }) => [site.symbol, kind])).toEqual([
        ["Deep", "omitted"],
        ["Next", "expanded"]
      ])
    })
  )

  it.effect("sends measured oversized supporting bytes to Bend before parsing", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(makeGitFixture)
      yield* Effect.promise(() => put(root, "a.ts", "import type { B } from './b'; interface A { b: B }"))
      yield* Effect.promise(() => put(root, "b.ts", "export interface B { value: string }".padEnd(127, " ")))
      const observation = yield* adaptCodexDirectEvent(addEvent(root, ["a.ts"]))
      if (observation === undefined) throw new Error("fixture adaptation failed")
      const selected = yield* eligibleNamedPath(root, "a.ts", DEFAULT_DIRECT_FILE_POLICY, observation.rootIdentity)
      if (selected === undefined) throw new Error("root was not eligible")
      const captureResult = yield* captureStable(root, selected, {}, observation.rootIdentity)
      if (captureResult.status !== "captured") throw new Error("root capture failed")
      const capture = captureResult.capture
      const reads: string[] = []
      gate.measuredCaptures.length = 0
      const result = graphUnit(
        yield* resolveGraphUnit("a.ts", capture, "A", {
          root,
          rootIdentity: observation.rootIdentity,
          policy: DEFAULT_DIRECT_FILE_POLICY,
          limits: { ...GRAPH_LIMIT_CEILINGS, sourceBytes: 80 },
          captureHooks: {
            sourceRead: (path) => {
              reads.push(path)
            }
          },
          captureSource: ((...args: Parameters<typeof captureStable>) =>
            Effect.gen(function* () {
              // Fixture-only capture deliberately bypasses the native configured cap
              // so this test can exercise Bend's measured-overlimit decision.
              const result = yield* captureStable(args[0], args[1], args[2], args[3])
              if (result.status === "unavailable") return result
              return {
                status: "captured",
                capture: {
                  ...result.capture,
                  get text(): string {
                    throw new Error("oversized source was parsed")
                  }
                }
              }
            })) as typeof captureStable
        })
      )
      expect(result?.root.references[0]).toMatchObject({ kind: "omitted" })
      expect(reads).toEqual(["b.ts", "b.ts"])
      expect(gate.measuredCaptures).toEqual([{ sourceBytes: 127, reason: "ReadLimit" }])
    })
  )
})
