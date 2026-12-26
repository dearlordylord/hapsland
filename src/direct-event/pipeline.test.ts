import { recordSyntaxSkips, readActivity, type SyntaxSkipRecord } from "@hapsland/activity-observation/activity/status"
import { describe, expect, it } from "@effect/vitest"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as TestClock from "effect/testing/TestClock"
import type * as DecisionModel from "effect/ai/DecisionModel"
import { execFileAsync } from "../../scripts/test-harness/process.mjs"
import { readFile, writeFile, rm, symlink, rename, mkdir } from "node:fs/promises"
import { join } from "node:path"
import { configuredRules } from "@hapsland/build-tooling/test-support/default-rules"
import { DEFAULT_BACKEND, DEFAULT_DESTINATION } from "@hapsland/review-definition/runtime/review-config"
import {
  controlledDecisionModelLayer,
  type ControlledDecisionModelOptions
} from "@hapsland/review-execution/review-execution/controlled-decision-model"
import {
  DIRECT_EVENT_DEADLINE_MS,
  encodedPreparedProviderInputBytes,
  evaluatePrepared,
  prepareObservation,
  revalidateEvaluations,
  reviewCodexDirectEvent,
  reviewObservation,
  type DirectReviewContext,
  type EvaluationEvidence
} from "@hapsland/review-execution/direct-event/pipeline"
import {
  claimDemoBudget,
  readDemoBudgetUsage,
  writeDemoBudget
} from "@hapsland/activity-observation/activity/demo-budget"
import { attemptCodexHostOutput } from "@hapsland/delivery-output/direct-event/writer"
import { Writable } from "node:stream"
import { addEvent, makeGitFixture, put, advicee, updateEvent } from "@hapsland/build-tooling/test-support/test-fixtures"
import { adaptCodexDirectEvent } from "@hapsland/native-observation/direct-event/adapter"
import { GRAPH_LIMIT_CEILINGS } from "@hapsland/canonical-policy/canonical/graph-limits"
import { TYPE_INPUT_CONTRACT } from "@hapsland/review-definition/rules/targets"
import { compileRule } from "@hapsland/review-definition/rules/compiler"

const findingAnswers = (): Readonly<Record<string, DecisionModel.ProviderAnswer>> =>
  Object.fromEntries(configuredRules.map((rule) => [rule.id, { _tag: "Probability" as const, probability: 0.91 }]))

const settings = { backend: DEFAULT_BACKEND, destination: DEFAULT_DESTINATION }
const currentResidentPublication = { isCurrentWork: () => Effect.succeed(true) } as const

const enabledReview = (
  root: string,
  event: unknown,
  modelOptions: ControlledDecisionModelOptions = { answers: findingAnswers() },
  extend: (base: DirectReviewContext) => DirectReviewContext = (base) => base
) =>
  Effect.gen(function* () {
    return yield* reviewCodexDirectEvent(
      event,
      extend({ controlledWriter: true, advicee: advicee(), settings, rules: configuredRules })
    )
  }).pipe(Effect.provide(controlledDecisionModelLayer(modelOptions)))

describe("direct-event vertical slice", () => {
  it.effect("selects an exact TSX type beside newly parsed import forms and type reexports", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(makeGitFixture)
      const selected = "export interface Selected { value: Local }"
      const source = [
        'export type * from "./external";',
        'export type * as External from "./external";',
        'type Imported = import("./external").Remote<Local>;',
        'type ArrayImport = import("./external").Remote[];',
        'type LookupImport = import("./external").Remote["value"];',
        'type KeysImport = keyof import("./external").Remote;',
        'type TupleImport = [...import("./external").Remote[]];',
        'type QueryImport = (typeof import("./external").remote)[number];',
        "interface Local { value: string }",
        "interface Remote { unrelated: string }",
        selected,
        "const view = <section />;"
      ].join("\n")
      yield* Effect.promise(() => put(root, "a.tsx", source))
      const observation = yield* adaptCodexDirectEvent(updateEvent(root, "a.tsx", [selected]))
      if (observation === undefined) throw new Error("fixture adaptation failed")
      const prepared = yield* prepareObservation(observation, {
        controlledWriter: true,
        advicee: observation.advicee,
        settings,
        rules: configuredRules
      })
      const ready = prepared.outcomes.flatMap((outcome) => (outcome.status === "ready" ? [outcome.prepared.input] : []))
      expect(ready).toHaveLength(1)
      expect(ready[0]?.declaration).toMatchObject({ name: "Selected", source: selected })
      expect(ready[0]?.completeness).toBe("complete")
      const encoded = JSON.stringify(ready)
      expect(encoded).toContain("interface Local { value: string }")
      expect(encoded).not.toContain("interface Remote")
      expect(encoded).not.toContain("./external")
      expect(encoded).not.toContain("<section")
    })
  )

  it.effect("keeps selected import evidence incomplete and applies each rule's evidence requirements", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(makeGitFixture)
      const selected = 'export type Selected = import("./external").Remote<Local>;'
      yield* Effect.promise(() =>
        put(
          root,
          "a.ts",
          ["interface Local { value: string }", "interface Remote { unrelated: string }", selected].join("\n")
        )
      )
      const observation = yield* adaptCodexDirectEvent(updateEvent(root, "a.ts", [selected]))
      if (observation === undefined) throw new Error("fixture adaptation failed")
      const rule = (id: string, requires: ["root-declaration"] | ["root-declaration", "resolved-outbound-types"]) =>
        compileRule(
          {
            version: 1,
            id,
            question: "Is the type clear?",
            criteria: { false: "No", true: "Yes" },
            message: "Clarify type",
            inputs: [{ languages: ["typescript"], kind: "type", requires }]
          },
          "fixture-current"
        )
      const prepared = yield* prepareObservation(observation, {
        controlledWriter: true,
        advicee: observation.advicee,
        settings,
        rules: [
          rule("root-only", ["root-declaration"]),
          rule("resolved", ["root-declaration", "resolved-outbound-types"])
        ]
      })
      const ready = prepared.outcomes.flatMap((outcome) => (outcome.status === "ready" ? [outcome.prepared.input] : []))
      expect(ready).toHaveLength(1)
      expect(ready[0]?.declaration).toMatchObject({ name: "Selected", source: selected })
      expect(ready[0]?.completeness).toBe("incomplete-irrelevant")
      expect(ready[0]?.rules.map((rule) => rule.id)).toEqual(["root-only"])
      const encoded = JSON.stringify(ready)
      expect(encoded).toContain("interface Local { value: string }")
      expect(encoded).not.toContain("interface Remote")
      expect(encoded).toContain('"symbol":"import"')
    })
  )

  it.effect("reports root and supporting syntax skips once across function and type preparation and status", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(makeGitFixture)
      yield* Effect.promise(() =>
        put(
          root,
          "gap.ts",
          'import { helper } from "./support"\ntype Broken = { value: @@private_source_marker };\nexport function sound() { return helper() }\n'
        )
      )
      yield* Effect.promise(() =>
        put(
          root,
          "support.ts",
          "type Hidden = { value: @@private_source_marker };\nexport function helper() { return 1 }\n"
        )
      )
      const observation = yield* adaptCodexDirectEvent(addEvent(root, ["gap.ts"]))
      if (observation === undefined) throw new Error("fixture adaptation failed")
      const diagnostics: SyntaxSkipRecord[] = []
      const prepared = yield* prepareObservation(observation, {
        controlledWriter: true,
        advicee: observation.advicee,
        settings,
        rules: configuredRules,
        observeSyntaxDiagnostic: (diagnostic) => diagnostics.push(diagnostic)
      })
      expect(new Set(diagnostics.map((diagnostic) => diagnostic.path))).toEqual(new Set(["gap.ts", "support.ts"]))
      expect(new Set(diagnostics.map((item) => JSON.stringify(item))).size).toBe(diagnostics.length)
      expect(JSON.stringify(diagnostics)).not.toContain("private_source_marker")
      expect(
        prepared.outcomes.some(
          (outcome) => outcome.status === "ready" && outcome.prepared.input.declaration.name === "sound"
        )
      ).toBe(true)
      const statePath = join(root, ".activity")
      recordSyntaxSkips({
        statePath,
        root,
        advicee: observation.advicee,
        lifetime: "fixture",
        path: "gap.ts",
        diagnostics
      })
      const status = readActivity({
        statePath,
        root,
        sessionId: observation.advicee.sessionId,
        resident: { available: true, lifetime: "fixture" }
      })
      expect(status.syntaxSkips?.errors).toBe(diagnostics.length)
      for (const diagnostic of diagnostics)
        expect(status.syntaxSkips?.byShape[diagnostic.shape.join(" > ")]).toBeGreaterThan(0)
    })
  )

  it.effect("prepares compact Bend roots and follows sibling aliases with measured reservations", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(makeGitFixture)
      yield* Effect.promise(() => put(root, "receipt.bend", "import Base\ntype Receipt is Data: Receipt{id: U32}\n"))
      const source = "import receipt.bend as R\ntype Delivery is Data: Waiting{} Delivered{receipt: R.Receipt}\n"
      yield* Effect.promise(() => put(root, "delivery.bend", source))
      const observation = yield* adaptCodexDirectEvent(addEvent(root, ["delivery.bend"]))
      if (observation === undefined) throw new Error("fixture adaptation failed")
      const prepared = yield* prepareObservation(observation, {
        controlledWriter: true,
        advicee: observation.advicee,
        settings,
        rules: configuredRules,
        inputContract: TYPE_INPUT_CONTRACT,
        beforeAnalyze: (path, sourceBytes, bounds) =>
          Effect.sync(() => {
            expect(path).toBe("delivery.bend")
            expect(sourceBytes).toBe(Buffer.byteLength(source))
            expect(bounds.declarations).toBe(1)
            expect(bounds.expandedUnitBytes).toBeLessThan(10_000)
            return { status: "admitted" as const }
          })
      })
      const ready = prepared.outcomes.filter((outcome) => outcome.status === "ready")
      expect(ready).toHaveLength(1)
      expect(prepared.observation.status).toBe("complete")
      expect(JSON.stringify(ready)).toContain("Receipt{id: U32}")
    })
  )

  it.effect("reports unsupported Bend syntax before requesting a materialization reservation", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(makeGitFixture)
      yield* Effect.promise(() => put(root, "model.bend", "type Broken is Data ???\n"))
      const observation = yield* adaptCodexDirectEvent(addEvent(root, ["model.bend"]))
      if (observation === undefined) throw new Error("fixture adaptation failed")
      let admissions = 0
      const prepared = yield* prepareObservation(observation, {
        controlledWriter: true,
        advicee: observation.advicee,
        settings,
        rules: configuredRules,
        beforeAnalyze: () =>
          Effect.sync(() => {
            admissions += 1
            return { status: "admitted" as const }
          })
      })
      expect(admissions).toBe(0)
      expect(prepared.observation.outcomes).toEqual([
        {
          status: "incomplete",
          path: "model.bend",
          diagnostic: { stage: "preparation", code: "preparation-analysis-unavailable", args: { reason: "parse" } }
        }
      ])
      expect(prepared.outcomes.every((outcome) => outcome.status === "skipped")).toBe(true)
    })
  )

  it.effect("does not call a function-only edit ambiguous in the type branch", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(makeGitFixture)
      yield* Effect.promise(() =>
        put(
          root,
          "mixed.ts",
          "export type Label = { value: string }\nexport function title(value: string): string { return value + '!'; }\n"
        )
      )
      const observation = yield* adaptCodexDirectEvent(
        updateEvent(root, "mixed.ts", ["export function title(value: string): string { return value + '!'; }"])
      )
      if (observation === undefined) throw new Error("fixture adaptation failed")
      const result = yield* prepareObservation(observation, {
        controlledWriter: true,
        advicee: observation.advicee,
        settings,
        rules: configuredRules
      })
      expect(
        result.outcomes.some(
          (outcome) => outcome.status === "ready" && outcome.prepared.input.declaration.name === "title"
        )
      ).toBe(true)
      expect(
        result.observation.outcomes.flatMap((outcome) =>
          outcome.status === "observed" && outcome.analysis.status === "incomplete"
            ? outcome.analysis.failures.map((failure) => failure.reason)
            : []
        )
      ).not.toContain("ambiguous-update")
    })
  )

  it.effect("does not report a supported type import as a file omission beside a reviewed function", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(makeGitFixture)
      yield* Effect.promise(() => put(root, "task.ts", "export type Task = { title: string }"))
      yield* Effect.promise(() =>
        put(
          root,
          "title.ts",
          "import type { Task } from './task';\nexport function title(task: Task): string { return task.title; }"
        )
      )
      const observation = yield* adaptCodexDirectEvent(addEvent(root, ["title.ts"]))
      if (observation === undefined) throw new Error("fixture adaptation failed")
      const result = yield* prepareObservation(observation, {
        controlledWriter: true,
        advicee: observation.advicee,
        settings,
        rules: configuredRules
      })
      expect(
        result.outcomes.some(
          (outcome) => outcome.status === "ready" && outcome.prepared.input.declaration.name === "title"
        )
      ).toBe(true)
      expect(
        result.observation.outcomes.flatMap((outcome) =>
          outcome.status === "observed" && outcome.analysis.status === "incomplete"
            ? outcome.analysis.failures.map((failure) => failure.reason)
            : []
        )
      ).not.toContain("import")
    })
  )

  it.effect("keeps type and function roots with the same name distinct on Update", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(makeGitFixture)
      const declaration = "export function Label(value: string): string { return value + '!'; }"
      yield* Effect.promise(() => put(root, "mixed.ts", `export type Label = { value: string }\n${declaration}\n`))
      const observation = yield* adaptCodexDirectEvent(updateEvent(root, "mixed.ts", [declaration]))
      if (observation === undefined) throw new Error("fixture adaptation failed")
      const result = yield* prepareObservation(observation, {
        controlledWriter: true,
        advicee: observation.advicee,
        settings,
        rules: configuredRules
      })
      expect(
        result.outcomes.flatMap((outcome) =>
          outcome.status === "ready" ? [outcome.prepared.input.declaration.kind] : []
        )
      ).toEqual(["function"])
    })
  )

  it.effect("refuses aggregate capture bytes before reading the next candidate", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(makeGitFixture)
      const sourceBytes = 2_097_152
      const paths = Array.from({ length: 9 }, (_, index) => `root-${index}.ts`)
      const source = `//${"x".repeat(sourceBytes - 2)}`
      for (const path of paths) yield* Effect.promise(() => put(root, path, source))
      const observation = yield* adaptCodexDirectEvent(addEvent(root, paths))
      if (observation === undefined) throw new Error("fixture adaptation failed")
      const reads: string[] = []
      let admissions = 0
      const prepared = yield* prepareObservation(observation, {
        controlledWriter: true,
        advicee: observation.advicee,
        settings,
        rules: configuredRules,
        captureHooks: { sourceRead: (path) => reads.push(path) },
        beforeAnalyze: () =>
          Effect.sync(() => {
            admissions += 1
            return {
              status: "refused" as const,
              diagnostic: {
                stage: "preparation" as const,
                code: "preparation-resource-refused" as const,
                args: { phase: "materialization" as const, requestedBytes: 40_000_000 }
              }
            }
          })
      })
      expect(reads).toHaveLength(16)
      expect(new Set(reads)).toEqual(new Set(paths.slice(0, 8)))
      expect(admissions).toBe(8)
      expect(prepared.observation.outcomes.find((outcome) => outcome.path === paths[8])).toEqual({
        status: "incomplete",
        path: paths[8],
        diagnostic: {
          stage: "capture",
          code: "capture-budget-limit",
          args: { resource: "bytes", used: 8 * sourceBytes, requested: sourceBytes, limit: 8 * sourceBytes }
        }
      })
      expect(prepared.outcomes.every((outcome) => outcome.status === "skipped")).toBe(true)
    })
  )

  it.effect("keeps successful capture distinct from materialization refusal without a classifier call", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(makeGitFixture)
      yield* Effect.promise(() => put(root, "type.ts", "export interface A { value: string }"))
      const observation = yield* adaptCodexDirectEvent(addEvent(root))
      if (observation === undefined) throw new Error("fixture adaptation failed")
      let reads = 0
      let admissions = 0
      let calls = 0
      const diagnostic = {
        stage: "preparation",
        code: "preparation-resource-refused",
        args: { phase: "materialization", requestedBytes: 40_000_000, constraint: "partitionBytes" }
      } as const
      const context: DirectReviewContext = {
        controlledWriter: true,
        advicee: observation.advicee,
        settings,
        rules: configuredRules,
        captureHooks: {
          sourceRead: () => {
            reads += 1
          }
        },
        beforeAnalyze: () =>
          Effect.sync(() => {
            admissions += 1
            return { status: "refused" as const, diagnostic }
          })
      }
      const prepared = yield* prepareObservation(observation, context)
      expect(reads).toBe(2)
      expect(admissions).toBe(1)
      expect(prepared.observation.outcomes).toEqual([{ status: "incomplete", path: "type.ts", diagnostic }])
      const result = yield* reviewObservation(observation, context).pipe(
        Effect.provide(
          controlledDecisionModelLayer({
            onRequest: Effect.sync(() => {
              calls += 1
            })
          })
        )
      )
      expect(result.status).toBe("no-advice")
      expect(reads).toBe(4)
      expect(admissions).toBe(2)
      expect(calls).toBe(0)
    })
  )

  it.effect("reviews queue types alongside functions when a native Add includes unrelated value imports", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(makeGitFixture)
      const source = yield* Effect.promise(() => readFile(new URL("./fixtures/queue.ts.txt", import.meta.url), "utf8"))
      yield* Effect.promise(() => put(root, "src/queue.ts", source))
      const command = [
        "*** Begin Patch",
        "*** Add File: src/queue.ts",
        ...source
          .trimEnd()
          .split("\n")
          .map((line) => `+${line}`),
        "*** End Patch"
      ].join("\n")
      const states: Array<unknown> = []
      const result = yield* enabledReview(root, addEvent(root, ["src/queue.ts"], { tool_input: { command } }), {
        answers: findingAnswers(),
        inspectRequest: (request) =>
          Effect.sync(() => {
            states.push(request.state)
          })
      })
      expect(result.status).toBe("ready")
      expect(states).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ artifact: expect.objectContaining({ name: "nonempty" }) }),
          expect.objectContaining({ artifact: expect.objectContaining({ name: "load" }) }),
          expect.objectContaining({ artifact: expect.objectContaining({ name: "save" }) }),
          expect.objectContaining({ artifact: expect.objectContaining({ name: "change" }) })
        ])
      )
      expect(states).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ artifact: expect.objectContaining({ kind: "type-alias", name: "Base" }) }),
          expect.objectContaining({ artifact: expect.objectContaining({ kind: "type-alias", name: "Job" }) }),
          expect.objectContaining({ artifact: expect.objectContaining({ kind: "type-alias", name: "Command" }) })
        ])
      )
    })
  )

  it.effect("sends all checkers domain types and rule questions through the provider boundary", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(makeGitFixture)
      const source = yield* Effect.promise(() =>
        readFile(new URL("./fixtures/checkers-core.ts.txt", import.meta.url), "utf8")
      )
      yield* Effect.promise(() => put(root, "src/core.ts", source))
      const requests: Array<{ state: unknown; decisions: unknown }> = []
      yield* enabledReview(root, addEvent(root, ["src/core.ts"]), {
        answers: findingAnswers(),
        inspectRequest: (request) =>
          Effect.sync(() => {
            requests.push({ state: request.state, decisions: request.decisions })
          })
      })
      for (const name of ["Player", "Piece", "Board", "Move", "Game"]) {
        expect(requests).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              state: expect.objectContaining({ artifact: expect.objectContaining({ name }) }),
              decisions: expect.objectContaining({ meaningless_combinations: expect.anything() })
            })
          ])
        )
      }
    })
  )

  it.effect("sends Readonly supporting types without false missing evidence", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(makeGitFixture)
      const source =
        "type Piece = Readonly<{ value: number }>; export function identity(piece: Piece): Piece { return piece }"
      yield* Effect.promise(() => put(root, "piece.ts", source))
      const states: unknown[] = []
      yield* enabledReview(root, addEvent(root, ["piece.ts"]), {
        answers: findingAnswers(),
        inspectRequest: (request) =>
          Effect.sync(() => {
            states.push(request.state)
          })
      })
      expect(states).toContainEqual(
        expect.objectContaining({
          artifact: expect.objectContaining({
            name: "identity",
            source: "export function identity(piece: Piece): Piece { return piece }"
          }),
          inputContract: expect.objectContaining({ completeness: "complete" })
        })
      )
    })
  )

  it.effect("reviews separately attributed roots beside a native end-of-file README hunk", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(makeGitFixture)
      yield* Effect.promise(() =>
        put(
          root,
          "core.ts",
          [
            "export type Game = {",
            "  readonly board: number;",
            "}",
            "export function playMove(game: Game): Game {",
            "  // Preserve the current game.",
            "  return game;",
            "}",
            ""
          ].join("\n")
        )
      )
      yield* Effect.promise(() => put(root, "README.md", "Game rules are tested.\n"))
      const event = {
        ...addEvent(root),
        tool_input: {
          command: [
            "*** Begin Patch",
            "*** Update File: core.ts",
            "@@",
            "-  board: number;",
            "+  readonly board: number;",
            "@@",
            " export function playMove(game: Game): Game {",
            "+  // Preserve the current game.",
            "   return game;",
            "*** Update File: README.md",
            "@@",
            "+Game rules are tested.",
            "*** End of File",
            "*** End Patch"
          ].join("\n")
        },
        tool_response:
          "Exit code: 0\nWall time: 0 seconds\nOutput:\nSuccess. Updated the following files:\nM core.ts\nM README.md\n"
      }
      const requests: unknown[] = []
      yield* enabledReview(root, event, {
        answers: findingAnswers(),
        inspectRequest: (request) =>
          Effect.sync(() => {
            requests.push(request.state)
          })
      })
      for (const name of ["Game", "playMove"]) {
        expect(requests).toContainEqual(expect.objectContaining({ artifact: expect.objectContaining({ name }) }))
      }
    })
  )

  it.effect("sends a function whose direct and transitive imports share a supporting type", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(makeGitFixture)
      yield* Effect.promise(() =>
        put(
          root,
          "core.ts",
          "export type Player = 'black' | 'red'; export type Game = Readonly<{ winner: Player | null }>;"
        )
      )
      yield* Effect.promise(() =>
        put(
          root,
          "winner.ts",
          "import type { Game, Player } from './core'; export function winningPlayer(game: Game): Player | null { return game.winner }"
        )
      )
      const requests: unknown[] = []
      yield* enabledReview(root, addEvent(root, ["winner.ts"]), {
        answers: findingAnswers(),
        inspectRequest: (request) =>
          Effect.sync(() => {
            requests.push(request.state)
          })
      })
      expect(requests).toContainEqual(
        expect.objectContaining({
          artifact: expect.objectContaining({ name: "winningPlayer" }),
          inputContract: expect.objectContaining({ completeness: "complete" }),
          evidence: expect.objectContaining({
            nodes: [expect.objectContaining({ name: "Game" }), expect.objectContaining({ name: "Player" })]
          })
        })
      )
    })
  )

  it.effect("reports duplicate supporting evidence as an input build error before dispatch", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(makeGitFixture)
      yield* Effect.promise(() =>
        put(root, "types.ts", "type Player = 'black' | 'red'; type Game = { winner: Player | null };")
      )
      const observation = yield* adaptCodexDirectEvent(addEvent(root, ["types.ts"]))
      if (observation === undefined) throw new Error("fixture adaptation failed")
      const prepared = yield* prepareObservation(observation, {
        controlledWriter: true,
        advicee: observation.advicee,
        settings,
        rules: configuredRules
      })
      const ready = prepared.outcomes.find(
        (outcome) => outcome.status === "ready" && outcome.prepared.input.declaration.name === "Game"
      )
      if (ready?.status !== "ready") throw new Error("fixture preparation failed")
      const references = ready.prepared.input.unit.root.references
      const broken = {
        ...ready.prepared,
        input: {
          ...ready.prepared.input,
          unit: {
            ...ready.prepared.input.unit,
            root: { ...ready.prepared.input.unit.root, references: [...references, references[0]!] }
          }
        }
      }
      const evidence: EvaluationEvidence[] = []
      let calls = 0
      const result = yield* evaluatePrepared(broken, Effect.void, (event) => evidence.push(event)).pipe(
        Effect.provide(
          controlledDecisionModelLayer({
            onRequest: Effect.sync(() => {
              calls += 1
            })
          })
        )
      )
      expect(calls).toBe(0)
      expect(result.status).toBe("input-invalid")
      expect(evidence).toEqual([
        {
          kind: "diagnostic",
          path: "types.ts",
          declaration: "Game",
          diagnostic: {
            stage: "provider-input",
            code: "review-input-invalid",
            args: { reason: "duplicate-expanded-target" }
          }
        },
        { kind: "evaluation-outcome", outcome: "input-invalid" }
      ])
    })
  )

  it.effect("reports an unsupported prepared input contract without calling the classifier", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(makeGitFixture)
      yield* Effect.promise(() => put(root, "types.ts", "type Count = number"))
      const observation = yield* adaptCodexDirectEvent(addEvent(root, ["types.ts"]))
      if (observation === undefined) throw new Error("fixture adaptation failed")
      const prepared = yield* prepareObservation(observation, {
        controlledWriter: true,
        advicee: observation.advicee,
        settings,
        rules: configuredRules
      })
      const ready = prepared.outcomes.find((outcome) => outcome.status === "ready")
      if (ready?.status !== "ready") throw new Error("fixture preparation failed")
      const invalid = { ...ready.prepared, input: { ...ready.prepared.input, contract: "direct-event/unknown/v1" } }
      const evidence: EvaluationEvidence[] = []
      let calls = 0
      const result = yield* evaluatePrepared(invalid, Effect.void, (event) => evidence.push(event)).pipe(
        Effect.provide(
          controlledDecisionModelLayer({
            onRequest: Effect.sync(() => {
              calls += 1
            })
          })
        )
      )
      expect(calls).toBe(0)
      expect(result.status).toBe("input-invalid")
      expect(evidence).toEqual([
        {
          kind: "diagnostic",
          path: "types.ts",
          declaration: "Count",
          diagnostic: { stage: "provider-input", code: "review-input-invalid", args: { reason: "projection-invalid" } }
        },
        { kind: "evaluation-outcome", outcome: "input-invalid" }
      ])
    })
  )

  it.effect("rejects a prepared unit with no decision rules before provider dispatch", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(makeGitFixture)
      yield* Effect.promise(() => put(root, "types.ts", "type Count = number"))
      const observation = yield* adaptCodexDirectEvent(addEvent(root, ["types.ts"]))
      if (observation === undefined) throw new Error("fixture adaptation failed")
      const prepared = yield* prepareObservation(observation, {
        controlledWriter: true,
        advicee: observation.advicee,
        settings,
        rules: configuredRules
      })
      const ready = prepared.outcomes.find((outcome) => outcome.status === "ready")
      if (ready?.status !== "ready") throw new Error("fixture preparation failed")
      const invalid = { ...ready.prepared, input: { ...ready.prepared.input, rules: [] } }
      const evidence: EvaluationEvidence[] = []
      let calls = 0
      const result = yield* evaluatePrepared(invalid, Effect.void, (event) => evidence.push(event)).pipe(
        Effect.provide(
          controlledDecisionModelLayer({
            onRequest: Effect.sync(() => {
              calls += 1
            })
          })
        )
      )
      expect(calls).toBe(0)
      expect(result.status).toBe("input-invalid")
      expect(evidence).toEqual([
        {
          kind: "diagnostic",
          path: "types.ts",
          declaration: "Count",
          diagnostic: { stage: "provider-input", code: "review-input-invalid", args: { reason: "request-invalid" } }
        },
        { kind: "evaluation-outcome", outcome: "input-invalid" }
      ])
    })
  )

  it.effect("reports an actual review tree byte limit with measured sizes", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(makeGitFixture)
      yield* Effect.promise(() => put(root, "types.ts", "type Player = 'black' | 'red';"))
      const observation = yield* adaptCodexDirectEvent(addEvent(root, ["types.ts"]))
      if (observation === undefined) throw new Error("fixture adaptation failed")
      const prepared = yield* prepareObservation(observation, {
        controlledWriter: true,
        advicee: observation.advicee,
        settings,
        rules: configuredRules
      })
      const ready = prepared.outcomes.find((outcome) => outcome.status === "ready")
      if (ready?.status !== "ready") throw new Error("fixture preparation failed")
      const limited = {
        ...ready.prepared,
        input: { ...ready.prepared.input, graphLimits: { ...GRAPH_LIMIT_CEILINGS, treeBytes: 1 } }
      }
      const evidence: EvaluationEvidence[] = []
      let calls = 0
      const result = yield* evaluatePrepared(limited, Effect.void, (event) => evidence.push(event)).pipe(
        Effect.provide(
          controlledDecisionModelLayer({
            onRequest: Effect.sync(() => {
              calls += 1
            })
          })
        )
      )
      expect(calls).toBe(0)
      expect(result.status).toBe("input-limit")
      expect(evidence).toEqual([
        {
          kind: "diagnostic",
          path: "types.ts",
          declaration: "Player",
          diagnostic: {
            stage: "provider-input",
            code: "review-input-limit",
            args: { constraint: "tree-bytes", observedBytes: expect.any(Number), limitBytes: 1 }
          }
        },
        { kind: "evaluation-outcome", outcome: "input-limit" }
      ])
      const diagnostic = evidence[0]
      if (diagnostic?.kind === "diagnostic" && diagnostic.diagnostic.code === "review-input-limit")
        expect(diagnostic.diagnostic.args.observedBytes).toBeGreaterThan(diagnostic.diagnostic.args.limitBytes)
    })
  )

  it.effect("charges recursively expanded evidence and rejects over-budget input before dispatch", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(makeGitFixture)
      const leaves = Array.from(
        { length: 8 },
        (_, index) =>
          `interface Leaf${index} { ${Array.from(
            { length: 24 },
            (_unused, field) => `field${field}: "${"x".repeat(20)}"`
          ).join("; ")} }`
      )
      const source = [
        ...leaves,
        `interface Root { ${leaves.map((_unused, index) => `leaf${index}: Leaf${index}`).join("; ")} }`
      ].join("\n")
      yield* Effect.promise(() => put(root, "type.ts", source))
      const observation = yield* adaptCodexDirectEvent(addEvent(root))
      expect(observation).toBeDefined()
      if (observation === undefined) return
      const prepared = yield* prepareObservation(observation, {
        controlledWriter: true,
        advicee: observation.advicee,
        settings,
        rules: configuredRules
      })
      const rootUnit = prepared.outcomes.find(
        (outcome) => outcome.status === "ready" && outcome.prepared.input.declaration.name === "Root"
      )
      expect(rootUnit?.status).toBe("ready")
      if (rootUnit?.status !== "ready") return
      const bytes = encodedPreparedProviderInputBytes(rootUnit.prepared)
      expect(bytes).toBeGreaterThan(4_096)
      expect(Buffer.byteLength(rootUnit.prepared.input.declaration.source, "utf8")).toBeLessThan(4_096)
      const budgetPath = join(root, "demo-budget.json")
      writeDemoBudget(budgetPath, {
        root,
        expiresAt: Date.now() + 60_000,
        sourceByteBudget: 4_096,
        providerCallBudget: 2
      })
      let providerCalls = 0
      const result = yield* evaluatePrepared(
        rootUnit.prepared,
        Effect.try(() => claimDemoBudget(budgetPath, root, bytes))
      ).pipe(
        Effect.provide(
          controlledDecisionModelLayer({
            answers: findingAnswers(),
            onRequest: Effect.sync(() => {
              providerCalls += 1
            })
          })
        )
      )
      expect(result.status).toBe("backend")
      expect(providerCalls).toBe(0)
      expect(readDemoBudgetUsage(budgetPath)).toEqual({ sourceBytes: 0, providerCalls: 0 })
    })
  )
  it.effect("runs one Add declaration from native adapter to attempted output", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(makeGitFixture)
      yield* Effect.promise(() => put(root, "type.ts", "// file context\ntype OrderCount = number\n"))
      let state: unknown
      const result = yield* enabledReview(root, addEvent(root), {
        answers: findingAnswers(),
        inspectRequest: (request) =>
          Effect.sync(() => {
            state = request.state
          })
      })
      expect(result.status).toBe("ready")
      if (result.status !== "ready") return
      expect(result.findings.length).toBeGreaterThan(0)
      expect(result.output).toMatchObject({ hookSpecificOutput: { hookEventName: "PostToolUse" } })
      expect(state).toMatchObject({
        artifact: { domain: "type.ts", kind: "type-alias", name: "OrderCount", source: "type OrderCount = number" },
        evidence: { rootId: "type.ts:type-alias:OrderCount", nodes: [], edges: [] },
        inputContract: { id: "direct-event/type-shape/v1", completeness: "complete" }
      })
    })
  )

  it.effect("requires controlled-writer authority and exact advicee association", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(makeGitFixture)
      yield* Effect.promise(() => put(root, "type.ts", "type OrderCount = number"))
      let calls = 0
      const model = {
        answers: findingAnswers(),
        onRequest: Effect.sync(() => {
          calls += 1
        })
      }
      const uncontrolled = yield* enabledReview(root, addEvent(root), model, (base) => ({
        ...base,
        controlledWriter: false
      }))
      const wrongAdvicee = yield* enabledReview(root, addEvent(root), model, (base) => ({
        ...base,
        advicee: advicee({ sessionId: "someone-else" })
      }))
      expect(uncontrolled.status).toBe("unattributed")
      expect(wrongAdvicee.status).toBe("unattributed")
      expect(calls).toBe(0)
    })
  )

  it.effect("keeps malformed and mixed native Add syntax out of capture and backend", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(makeGitFixture)
      yield* Effect.promise(() => put(root, "type.ts", "type OrderCount = number"))
      let reads = 0
      let calls = 0
      const commands = [
        "*** Begin Patch\n*** Add File: type.ts\ntype Raw = number\n*** End Patch",
        "*** Begin Patch\n*** Add File: type.ts\n+x\n*** Unknown Control\n*** End Patch",
        "*** Begin Patch\n*** Add File:\n+x\n*** End Patch"
      ]
      for (const command of commands) {
        const result = yield* enabledReview(
          root,
          addEvent(root, ["type.ts"], { tool_input: { command } }),
          {
            answers: findingAnswers(),
            onRequest: Effect.sync(() => {
              calls += 1
            })
          },
          (base) => ({
            ...base,
            captureHooks: {
              sourceRead: () => {
                reads += 1
              }
            }
          })
        )
        expect(result.status).toBe("unsupported")
      }
      expect(reads).toBe(0)
      expect(calls).toBe(0)
    })
  )

  it.effect("does zero source reads and backend calls for excluded paths", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(makeGitFixture)
      yield* Effect.promise(() => put(root, ".env.local", "type Secret = string"))
      let reads = 0
      let calls = 0
      const result = yield* enabledReview(
        root,
        addEvent(root, [".env.local"]),
        {
          answers: findingAnswers(),
          onRequest: Effect.sync(() => {
            calls += 1
          })
        },
        (base) => ({
          ...base,
          captureHooks: {
            sourceRead: () => {
              reads += 1
            }
          }
        })
      )
      expect(result.status).toBe("no-advice")
      expect(reads).toBe(0)
      expect(calls).toBe(0)
    })
  )

  it.effect("enforces every selection gate before source reads and backend work", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(makeGitFixture)
      yield* Effect.promise(() => put(root, ".gitignore", "ignored.ts\n"))
      yield* Effect.promise(() => put(root, "ignored.ts", "type OrderCount = number"))
      yield* Effect.promise(() => put(root, "real.ts", "type OrderCount = number"))
      yield* Effect.promise(() => symlink(join(root, "real.ts"), join(root, "link.ts")))
      yield* Effect.promise(() => put(root, "policy.ts", "type OrderCount = number"))
      let reads = 0
      let calls = 0
      const gated: ReadonlyArray<{
        readonly path: string
        readonly status: "no-advice" | "unsupported"
        readonly policy?: DirectReviewContext["policy"]
      }> = [
        { path: "ignored.ts", status: "no-advice" },
        { path: "link.ts", status: "unsupported" },
        { path: ".git/config", status: "unsupported" },
        { path: "policy.ts", status: "no-advice", policy: { includes: ["**/*"], excludes: ["policy.ts"] } }
      ]
      for (const gate of gated) {
        const result = yield* enabledReview(
          root,
          addEvent(root, [gate.path]),
          {
            answers: findingAnswers(),
            onRequest: Effect.sync(() => {
              calls += 1
            })
          },
          (base) => ({
            ...base,
            ...(gate.policy === undefined ? {} : { policy: gate.policy }),
            captureHooks: {
              sourceRead: () => {
                reads += 1
              }
            }
          })
        )
        expect(result.status).toBe(gate.status)
      }
      expect(reads).toBe(0)
      expect(calls).toBe(0)

      yield* Effect.promise(() => execFileAsync("git", ["-C", root, "add", "-f", "ignored.ts"]))
      const tracked = yield* enabledReview(
        root,
        addEvent(root, ["ignored.ts"]),
        {
          answers: findingAnswers(),
          onRequest: Effect.sync(() => {
            calls += 1
          })
        },
        (base) => ({
          ...base,
          captureHooks: {
            sourceRead: () => {
              reads += 1
            }
          }
        })
      )
      expect(tracked.status).toBe("ready")
      expect(reads).toBeGreaterThan(0)
      expect(calls).toBe(1)
    })
  )

  it.effect("keeps independent candidate outcomes when another path is unsupported", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(makeGitFixture)
      yield* Effect.promise(() => put(root, "good.ts", "type OrderCount = number"))
      yield* Effect.promise(() => put(root, "bad.ts", "interface A { missing: Missing }"))
      const result = yield* enabledReview(root, addEvent(root, ["bad.ts", "good.ts"]))
      expect(result.status).toBe("ready")
      if (result.status === "ready") {
        expect(new Set(result.findings.map(({ path }) => path))).toEqual(new Set(["good.ts"]))
      }
    })
  )

  it.effect("sends one request per Add unit with recursive supporting evidence", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(makeGitFixture)
      yield* Effect.promise(() =>
        put(root, "types.ts", "interface Account { owner: Owner }\ninterface Owner { name: string }")
      )
      const states: Array<unknown> = []
      let calls = 0
      const result = yield* enabledReview(root, addEvent(root, ["types.ts"]), {
        answers: findingAnswers(),
        onRequest: Effect.sync(() => {
          calls += 1
        }),
        inspectRequest: (request) =>
          Effect.sync(() => {
            states.push(request.state)
          })
      })
      expect(result.status).toBe("ready")
      expect(calls).toBe(2)
      expect(states).toHaveLength(2)
      if (result.status === "ready") {
        expect(result.output.hookSpecificOutput.additionalContext).toContain("types.ts :: Account")
        expect(result.output.hookSpecificOutput.additionalContext).toContain("types.ts :: Owner")
      }
      expect(states[0]).toMatchObject({
        artifact: { domain: "types.ts", source: "interface Account { owner: Owner }" },
        evidence: {
          rootId: "types.ts:interface:Account",
          nodes: [{ name: "Owner" }],
          edges: [{ kind: "expanded", symbol: "Owner" }]
        }
      })
    })
  )

  it.effect("selects only an Update root uniquely corroborated by a nonempty added line", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(makeGitFixture)
      yield* Effect.promise(() =>
        put(
          root,
          "types.ts",
          ["interface Account {", "  count: number", "}", "interface Sibling {", "  label: string", "}"].join("\n")
        )
      )
      let calls = 0
      const result = yield* enabledReview(root, updateEvent(root, "types.ts", ["  count: number"]), {
        answers: findingAnswers(),
        onRequest: Effect.sync(() => {
          calls += 1
        })
      })
      expect(result.status).toBe("ready")
      if (result.status === "ready") {
        expect(new Set(result.findings.map(({ declaration }) => declaration))).toEqual(new Set(["Account"]))
      }
      expect(calls).toBe(1)

      yield* Effect.promise(() =>
        put(
          root,
          "types.ts",
          ["interface Account {", "  value: string", "}", "interface Sibling {", "  value: string", "}"].join("\n")
        )
      )
      const ambiguous = yield* enabledReview(root, updateEvent(root, "types.ts", ["  value: string"]), {
        answers: findingAnswers(),
        onRequest: Effect.sync(() => {
          calls += 1
        })
      })
      expect(ambiguous.status).toBe("no-advice")
      expect(calls).toBe(1)
    })
  )

  it.effect("does not capture metadata-only, Delete, or move candidates even if paths exist", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(makeGitFixture)
      for (const path of ["types.ts", "deleted.ts", "old.ts", "new.ts"]) {
        yield* Effect.promise(() => put(root, path, "type OrderCount = number"))
      }
      const commands = [
        "*** Begin Patch\n*** Update File: types.ts\n@@\n*** End Patch",
        "*** Begin Patch\n*** Delete File: deleted.ts\n*** End Patch",
        "*** Begin Patch\n*** Update File: old.ts\n*** Move to: new.ts\n*** End Patch"
      ]
      let reads = 0
      let calls = 0
      for (const command of commands) {
        const result = yield* enabledReview(
          root,
          addEvent(root, ["types.ts"], { tool_input: { command } }),
          {
            answers: findingAnswers(),
            onRequest: Effect.sync(() => {
              calls += 1
            })
          },
          (base) => ({
            ...base,
            captureHooks: {
              sourceRead: () => {
                reads += 1
              }
            }
          })
        )
        expect(result.status).toBe("unsupported")
      }
      expect(reads).toBe(0)
      expect(calls).toBe(0)
    })
  )

  it.effect("keeps valid work in an incomplete mixed-file observation without a ChangeSet", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(makeGitFixture)
      yield* Effect.promise(() => put(root, "good.ts", "type OrderCount = number"))
      const native = addEvent(root, ["missing.ts", "good.ts"])
      const observation = yield* adaptCodexDirectEvent(native)
      expect(observation).toBeDefined()
      if (observation === undefined) return
      const prepared = yield* prepareObservation(observation, {
        controlledWriter: true,
        advicee: advicee(),
        settings,
        rules: configuredRules
      })
      expect(prepared.observation.status).toBe("incomplete")
      expect(prepared.outcomes.filter(({ status }) => status === "ready")).toHaveLength(1)
      if (prepared.observation.status === "incomplete") {
        expect(prepared.observation.units.map(({ root: unitRoot }) => unitRoot.artifact.name)).toEqual(["OrderCount"])
        expect("changeSet" in prepared.observation).toBe(false)
      }
    })
  )

  it.effect("keeps analyzer failures incomplete with their reasons and no ChangeSet", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(makeGitFixture)
      const cases = [
        ["interface Good { value: string }\ninterface Broken { missing: Missing }", "missing-evidence"],
        ["import type { Missing } from './missing'; interface Broken { value: Missing }", "missing-evidence"],
        ["type Broken = import('./missing').Value", "import"],
        ["export import Broken = Missing.Value", "import"],
        ["type Broken = typeof import('./missing')", "import"],
        ["interface Merged {}\ninterface Merged { value: string }", "declaration-merge"],
        ["const Shape = Schema.Struct({ value: Schema.String })", "no-declarations"],
        ["interface Broken {", "parse"],
        [
          [
            `interface Root { ${Array.from({ length: 17 }, (_, index) => `p${index}: T${index}`).join("; ")} }`,
            ...Array.from({ length: 17 }, (_, index) => `interface T${index} { value: string }`)
          ].join("\n"),
          "reference-limit"
        ]
      ] as const
      for (const [source, reason] of cases) {
        yield* Effect.promise(() => put(root, "types.ts", source))
        const observation = yield* adaptCodexDirectEvent(addEvent(root, ["types.ts"]))
        expect(observation).toBeDefined()
        if (observation === undefined) continue
        const prepared = yield* prepareObservation(observation, {
          controlledWriter: true,
          advicee: advicee(),
          settings,
          rules: configuredRules
        })
        expect(prepared.observation.status).toBe("incomplete")
        expect("changeSet" in prepared.observation).toBe(false)
        const observed = prepared.observation.outcomes.find((outcome) => outcome.status === "observed")
        if (observed === undefined) {
          expect(prepared.observation.outcomes).toContainEqual({
            status: "incomplete",
            path: "types.ts",
            diagnostic: { stage: "preparation", code: "preparation-analysis-unavailable", args: { reason } }
          })
        }
        if (observed?.status === "observed") {
          expect(observed.analysis.status).toBe("incomplete")
          if (observed.analysis.status === "incomplete") {
            expect(observed.analysis.failures.some((failure) => failure.reason === reason)).toBe(true)
          }
        }
        if (source.startsWith("interface Good") && prepared.observation.status === "incomplete") {
          expect(prepared.observation.units.map(({ root: unitRoot }) => unitRoot.artifact.name)).toEqual([
            "Good",
            "Broken"
          ])
          expect(
            prepared.outcomes.some(
              (outcome) => outcome.status === "ready" && outcome.prepared.input.declaration.name === "Broken"
            )
          ).toBe(false)
        }
      }
    })
  )

  it.effect("makes no backend request for embedded import evidence", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(makeGitFixture)
      let calls = 0
      for (const source of [
        "type Broken = import('./missing').Value",
        "export import Broken = Missing.Value",
        "type Broken = typeof import('./missing')",
        "interface Broken { value: import('./missing').Value }"
      ]) {
        yield* Effect.promise(() => put(root, "types.ts", source))
        const result = yield* enabledReview(root, addEvent(root, ["types.ts"]), {
          answers: findingAnswers(),
          onRequest: Effect.sync(() => {
            calls += 1
          })
        })
        expect(result.status).toBe("no-advice")
      }
      expect(calls).toBe(0)
    })
  )

  it.effect("rejects a structured in-root Git directory before source reads", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(makeGitFixture)
      yield* Effect.promise(async () => {
        await rename(join(root, ".git"), join(root, "git-admin"))
        await writeFile(join(root, ".git"), "gitdir: git-admin\n")
        await put(root, "git-admin/recreated.ts", "type SecretCount = number")
      })
      let reads = 0
      let calls = 0
      const result = yield* enabledReview(
        root,
        addEvent(root, ["git-admin/recreated.ts"]),
        {
          answers: findingAnswers(),
          onRequest: Effect.sync(() => {
            calls += 1
          })
        },
        (base) => ({
          ...base,
          captureHooks: {
            sourceRead: () => {
              reads += 1
            }
          }
        })
      )
      expect(result.status).toBe("unsupported")
      expect(reads).toBe(0)
      expect(calls).toBe(0)
    })
  )

  it.effect("treats an unsupported sibling as Update ambiguity before readiness filtering", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(makeGitFixture)
      yield* Effect.promise(() =>
        put(
          root,
          "types.ts",
          [
            "interface Account {",
            "  value: string",
            "}",
            "interface Broken {",
            "  value: string",
            "  missing: Missing",
            "}"
          ].join("\n")
        )
      )
      let calls = 0
      const result = yield* enabledReview(root, updateEvent(root, "types.ts", ["  value: string"]), {
        answers: findingAnswers(),
        onRequest: Effect.sync(() => {
          calls += 1
        })
      })
      expect(result.status).toBe("no-advice")
      expect(calls).toBe(0)
    })
  )

  it.effect("keeps the initially established Update subject despite later sibling ambiguity", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(makeGitFixture)
      const path = join(root, "types.ts")
      yield* Effect.promise(() =>
        put(
          root,
          "types.ts",
          [
            "interface Account {",
            "  value: string",
            "}",
            "interface Broken {",
            "  other: string",
            "  missing: Missing",
            "}"
          ].join("\n")
        )
      )
      let calls = 0
      const result = yield* enabledReview(
        root,
        updateEvent(root, "types.ts", ["  value: string"]),
        {
          answers: findingAnswers(),
          onRequest: Effect.sync(() => {
            calls += 1
          })
        },
        (base) => ({
          ...base,
          beforeHandoff: Effect.promise(() =>
            writeFile(
              path,
              [
                "interface Account {",
                "  value: string",
                "}",
                "interface Broken {",
                "  value: string",
                "  missing: Missing",
                "}"
              ].join("\n")
            )
          )
        })
      )
      expect(result.status).toBe("ready")
      if (result.status === "ready") {
        expect(new Set(result.findings.map(({ declaration }) => declaration))).toEqual(new Set(["Account"]))
      }
      expect(calls).toBe(1)
    })
  )

  it.effect("keeps current sibling advice when another evaluated identity changes", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(makeGitFixture)
      const path = join(root, "types.ts")
      yield* Effect.promise(() => put(root, "types.ts", "type ACount = number\ntype BCount = number"))
      let calls = 0
      const result = yield* enabledReview(
        root,
        addEvent(root, ["types.ts"]),
        {
          answers: findingAnswers(),
          onRequest: Effect.sync(() => {
            calls += 1
          })
        },
        (base) => ({
          ...base,
          beforeHandoff: Effect.promise(() => writeFile(path, "type ACount = number\ntype BCount = string"))
        })
      )
      expect(calls).toBe(2)
      expect(result.status).toBe("ready")
      if (result.status === "ready") {
        expect(new Set(result.findings.map(({ declaration }) => declaration))).toEqual(new Set(["ACount"]))
        expect(result.output.hookSpecificOutput.additionalContext).not.toContain("BCount")
      }
    })
  )

  it.effect("reviews an independent Add without reading either move path", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(makeGitFixture)
      yield* Effect.promise(() => put(root, "old.ts", "type Old = number"))
      yield* Effect.promise(() => put(root, "new.ts", "type New = number"))
      yield* Effect.promise(() => put(root, "good.ts", "type GoodCount = number"))
      const command = [
        "*** Begin Patch",
        "*** Update File: old.ts",
        "*** Move to: new.ts",
        "@@",
        "-type Old = string",
        "+type Old = number",
        "*** Add File: good.ts",
        "+type GoodCount = number",
        "*** End Patch"
      ].join("\n")
      const reads: Array<string> = []
      let calls = 0
      const result = yield* enabledReview(
        root,
        addEvent(root, ["ignored.ts"], { tool_input: { command } }),
        {
          answers: findingAnswers(),
          onRequest: Effect.sync(() => {
            calls += 1
          })
        },
        (base) => ({
          ...base,
          captureHooks: {
            sourceRead: (path) => {
              reads.push(path)
            }
          }
        })
      )
      expect(result.status).toBe("ready")
      expect(calls).toBe(1)
      expect(new Set(reads)).toEqual(new Set(["good.ts"]))
    })
  )

  it.effect("keeps unsupported analyzer input quiet with no backend call", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(makeGitFixture)
      yield* Effect.promise(() => put(root, "type.ts", "interface A { missing: Missing }"))
      let calls = 0
      const result = yield* enabledReview(root, addEvent(root), {
        answers: findingAnswers(),
        onRequest: Effect.sync(() => {
          calls += 1
        })
      })
      expect(result.status).toBe("no-advice")
      expect(calls).toBe(0)
    })
  )

  it.effect("does not opt schema-v1 rules into a different review input contract", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(makeGitFixture)
      yield* Effect.promise(() => put(root, "type.ts", "type OrderCount = number"))
      let calls = 0
      const result = yield* enabledReview(
        root,
        addEvent(root),
        {
          answers: findingAnswers(),
          onRequest: Effect.sync(() => {
            calls += 1
          })
        },
        (base) => ({ ...base, inputContract: "direct-event/function/v1" })
      )
      expect(result.status).toBe("no-advice")
      expect(calls).toBe(0)
    })
  )

  it.effect("preserves all standalone direct findings after canonical rule decisions", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(makeGitFixture)
      yield* Effect.promise(() => put(root, "type.ts", "type OrderCount = number"))
      const result = yield* enabledReview(root, addEvent(root), {
        answers: Object.fromEntries(
          configuredRules.map((rule) => [rule.id, { _tag: "Probability" as const, probability: 0.9 }])
        )
      })
      expect(result.status).toBe("ready")
      if (result.status === "ready") expect(result.findings).toHaveLength(configuredRules.length)
    })
  )

  it.effect("observes no-applicable-rule preparation without letting the observer change review behavior", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(makeGitFixture)
      yield* Effect.promise(() => put(root, "type.ts", "type OrderCount = number;\n"))
      const observation = yield* adaptCodexDirectEvent(addEvent(root))
      if (observation === undefined) throw new Error("missing observation")
      for (const throws of [false, true]) {
        const omissions: Array<unknown> = []
        const prepared = yield* prepareObservation(observation, {
          controlledWriter: true,
          advicee: observation.advicee,
          settings,
          rules: [],
          inputContract: TYPE_INPUT_CONTRACT,
          observePreparationOmission: (path, declaration, reason) => {
            omissions.push({ path, declaration, reason })
            if (throws) throw new Error("optional observer failure")
          }
        })
        expect(omissions).toEqual([{ path: "type.ts", declaration: "OrderCount", reason: "no-applicable-rule" }])
        expect(prepared.observation.status).toBe("complete")
        expect(prepared.outcomes).toEqual([])
      }
    })
  )

  it.effect("keeps file selection distinct from analyzer applicability", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(makeGitFixture)
      yield* Effect.promise(() => put(root, "README.md", "type OrderCount = number"))
      let calls = 0
      const reads: Array<string> = []
      const result = yield* enabledReview(
        root,
        addEvent(root, ["README.md"]),
        {
          answers: findingAnswers(),
          onRequest: Effect.sync(() => {
            calls += 1
          })
        },
        (base) => ({
          ...base,
          captureHooks: {
            sourceRead: (path) => {
              reads.push(path)
            }
          }
        })
      )
      expect(reads).toEqual(["README.md", "README.md"])
      expect(result.status).toBe("no-advice")
      expect(calls).toBe(0)
    })
  )

  it.effect("rejects qualified and value-query references without a backend call", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(makeGitFixture)
      let calls = 0
      for (const source of [
        "interface Root { child: NS.B }",
        "interface Root extends NS.B { count: number }",
        "type Root = typeof external",
        "interface Root { [external]: string }",
        "interface Root { [NS.key]: string }",
        "interface Root { value: T; fn: <T>() => T }"
      ]) {
        yield* Effect.promise(() => put(root, "type.ts", source))
        const result = yield* enabledReview(root, addEvent(root), {
          answers: findingAnswers(),
          onRequest: Effect.sync(() => {
            calls += 1
          })
        })
        expect(result.status).toBe("no-advice")
      }
      expect(calls).toBe(0)
    })
  )

  it.effect("rejects a remapped canonical root before source or backend use", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(makeGitFixture)
      yield* Effect.promise(() => put(root, "type.ts", "type OrderCount = number"))
      const observation = yield* adaptCodexDirectEvent(addEvent(root))
      expect(observation).toBeDefined()
      if (observation === undefined) return
      let reads = 0
      let calls = 0
      const result = yield* Effect.gen(function* () {
        return yield* reviewObservation(observation, {
          controlledWriter: true,
          advicee: observation.advicee,
          settings,
          rules: configuredRules,
          captureHooks: {
            sourceRead: () => {
              reads += 1
            }
          },
          beforePrepare: Effect.promise(async () => {
            const original = `${root}-original`
            await rename(root, original)
            await mkdir(root)
            await execFileAsync("git", ["init", "-q", root])
            await put(root, "type.ts", "type CrossRoot = string")
            await put(root, ".hapsland.jsonc", "{ invalid")
          })
        })
      }).pipe(
        Effect.provide(
          controlledDecisionModelLayer({
            answers: findingAnswers(),
            onRequest: Effect.sync(() => {
              calls += 1
            })
          })
        )
      )
      expect(result.status).toBe("no-advice")
      expect(reads).toBe(0)
      expect(calls).toBe(0)
    })
  )

  it.effect("rechecks physical root identity immediately before backend dispatch", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(makeGitFixture)
      yield* Effect.promise(() => put(root, "type.ts", "type OrderCount = number"))
      let reads = 0
      let calls = 0
      const result = yield* enabledReview(
        root,
        addEvent(root),
        {
          answers: findingAnswers(),
          onRequest: Effect.sync(() => {
            calls += 1
          })
        },
        (base) => ({
          ...base,
          captureHooks: {
            sourceRead: () => {
              reads += 1
            }
          },
          beforeDispatch: Effect.promise(async () => {
            const original = `${root}-before-dispatch`
            await rename(root, original)
            await mkdir(root)
            await execFileAsync("git", ["init", "-q", root])
            await put(root, "type.ts", "type CrossRoot = string")
          })
        })
      )
      expect(result).toEqual({ status: "unavailable", reason: "stale", output: undefined })
      expect(reads).toBe(2)
      expect(calls).toBe(0)
    })
  )

  it.effect("binds Git administration identity before the first source read", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(makeGitFixture)
      yield* Effect.promise(() => put(root, "type.ts", "type OrderCount = number"))
      const observation = yield* adaptCodexDirectEvent(addEvent(root))
      expect(observation).toBeDefined()
      if (observation === undefined) return
      let reads = 0
      let calls = 0
      const result = yield* Effect.gen(function* () {
        return yield* reviewObservation(observation, {
          controlledWriter: true,
          advicee: observation.advicee,
          settings,
          rules: configuredRules,
          captureHooks: {
            sourceRead: () => {
              reads += 1
            }
          },
          beforePrepare: Effect.promise(async () => {
            await rename(join(root, ".git"), join(root, ".git-original"))
            await execFileAsync("git", ["init", "-q", root])
          })
        })
      }).pipe(
        Effect.provide(
          controlledDecisionModelLayer({
            answers: findingAnswers(),
            onRequest: Effect.sync(() => {
              calls += 1
            })
          })
        )
      )
      expect(result.status).toBe("no-advice")
      expect(reads).toBe(0)
      expect(calls).toBe(0)
    })
  )

  it.effect("emits no empty advice after a successful clear", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(makeGitFixture)
      yield* Effect.promise(() => put(root, "type.ts", "type OrderCount = number"))
      const result = yield* enabledReview(root, addEvent(root), {})
      expect(result).toEqual({ status: "no-advice", output: undefined })
    })
  )

  it.effect("rejects missing/extra keys and non-finite/out-of-range probabilities", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(makeGitFixture)
      yield* Effect.promise(() => put(root, "type.ts", "type OrderCount = number"))
      const variants: ReadonlyArray<Readonly<Record<string, DecisionModel.ProviderAnswer>>> = [
        {},
        Object.fromEntries(configuredRules.map((rule) => [rule.id, { _tag: "Probability", probability: Number.NaN }])),
        Object.fromEntries(configuredRules.map((rule) => [rule.id, { _tag: "Probability", probability: 2 }]))
      ]
      for (const answers of variants) {
        const result = yield* enabledReview(root, addEvent(root), { answers })
        expect(result.status).toBe("unavailable")
      }
      const extra = yield* enabledReview(root, addEvent(root), {
        answers: findingAnswers(),
        extraDecisionKey: "unexpected"
      })
      expect(extra.status).toBe("unavailable")
    })
  )

  it.effect("uses a 15-second deadline and performs zero retries", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const root = yield* Effect.promise(makeGitFixture)
        yield* Effect.promise(() => put(root, "type.ts", "type OrderCount = number"))
        const called = yield* Deferred.make<void>()
        let calls = 0
        const program = enabledReview(root, addEvent(root), {
          answers: findingAnswers(),
          delayMs: DIRECT_EVENT_DEADLINE_MS + 1,
          onRequest: Effect.sync(() => {
            calls += 1
          }).pipe(Effect.andThen(Deferred.succeed(called, undefined)))
        })
        const fiber = yield* program.pipe(Effect.forkChild)
        yield* Deferred.await(called)
        yield* TestClock.adjust(`${DIRECT_EVENT_DEADLINE_MS - 1} millis`)
        expect(calls).toBe(1)
        yield* TestClock.adjust("1 millis")
        const result = yield* Fiber.join(fiber)
        expect(result).toEqual({ status: "unavailable", reason: "timeout", output: undefined })
        expect(calls).toBe(1)
      })
    )
  )

  it.effect("distinguishes canceled inspection requests from deadline expiry", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const root = yield* Effect.promise(makeGitFixture)
        yield* Effect.promise(() => put(root, "type.ts", "type OrderCount = number\n"))
        const observation = yield* adaptCodexDirectEvent(addEvent(root))
        expect(observation).toBeDefined()
        if (observation === undefined) return
        const prepared = yield* prepareObservation(observation, {
          controlledWriter: true,
          advicee: observation.advicee,
          settings,
          rules: configuredRules
        })
        const ready = prepared.outcomes.find((outcome) => outcome.status === "ready")
        expect(ready?.status).toBe("ready")
        if (ready?.status !== "ready") return
        for (const cancellation of ["interrupt", "deadline"] as const) {
          const entered = yield* Deferred.make<void>()
          const evidence: Array<EvaluationEvidence> = []
          const fiber = yield* evaluatePrepared(ready.prepared, Effect.void, (event) => evidence.push(event)).pipe(
            Effect.provide(
              controlledDecisionModelLayer({
                answers: findingAnswers(),
                delayMs: DIRECT_EVENT_DEADLINE_MS + 1,
                onRequest: Deferred.succeed(entered, undefined)
              })
            ),
            Effect.forkChild
          )
          yield* Deferred.await(entered)
          if (cancellation === "interrupt") yield* Fiber.interrupt(fiber)
          else {
            yield* TestClock.adjust(`${DIRECT_EVENT_DEADLINE_MS} millis`)
            expect(yield* Fiber.join(fiber)).toEqual({ status: "timeout" })
          }
          expect(evidence.filter((event) => event.kind !== "model-input")).toEqual([
            { kind: "evaluation-outcome", outcome: cancellation === "interrupt" ? "interrupted" : "timeout" }
          ])
        }
      })
    )
  )

  it.effect("does not retry a backend failure", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(makeGitFixture)
      yield* Effect.promise(() => put(root, "type.ts", "type OrderCount = number"))
      let calls = 0
      const result = yield* enabledReview(root, addEvent(root), {
        failure: "controlled failure",
        onRequest: Effect.sync(() => {
          calls += 1
        })
      })
      expect(result).toEqual({ status: "unavailable", reason: "backend", output: undefined })
      expect(calls).toBe(1)
    })
  )

  it.effect("allows unrelated file-context edits but suppresses relevant semantic changes", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(makeGitFixture)
      const path = join(root, "type.ts")
      yield* Effect.promise(() => put(root, "type.ts", "// old\ntype OrderCount = number\n"))
      const unrelated = yield* enabledReview(root, addEvent(root), undefined, (base) => ({
        ...base,
        beforeHandoff: Effect.promise(() => writeFile(path, "// new\ntype OrderCount = number\n"))
      }))
      expect(unrelated.status).toBe("ready")
      yield* Effect.promise(() => writeFile(path, "type OrderCount = number\n"))
      const sibling = yield* enabledReview(root, addEvent(root), undefined, (base) => ({
        ...base,
        beforeHandoff: Effect.promise(() =>
          writeFile(path, "type OrderCount = number\ninterface Unrelated { label: string }\n")
        )
      }))
      expect(sibling.status).toBe("ready")
      yield* Effect.promise(() => writeFile(path, "type OrderCount = number\n"))
      const relevant = yield* enabledReview(root, addEvent(root), undefined, (base) => ({
        ...base,
        beforeHandoff: Effect.promise(() => writeFile(path, "type OrderCount = string\n"))
      }))
      expect(relevant).toEqual({ status: "unavailable", reason: "stale", output: undefined })
    })
  )

  it.effect("suppresses handoff on deletion, analyzer loss, or rule identity change", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(makeGitFixture)
      const path = join(root, "type.ts")
      const scenarios: ReadonlyArray<() => Effect.Effect<void>> = [
        () => Effect.promise(() => rm(path)),
        () => Effect.promise(() => writeFile(path, "const unrelated = true")),
        () => Effect.promise(() => writeFile(path, "type OrderCount = number\ntype OrderCount = string"))
      ]
      for (const mutate of scenarios) {
        yield* Effect.promise(() => put(root, "type.ts", "type OrderCount = number"))
        const result = yield* enabledReview(root, addEvent(root), undefined, (base) => ({
          ...base,
          beforeHandoff: mutate()
        }))
        expect(result).toEqual({ status: "unavailable", reason: "stale", output: undefined })
      }
      yield* Effect.promise(() => put(root, "type.ts", "type OrderCount = number"))
      let rules = configuredRules
      const changedRules = yield* enabledReview(root, addEvent(root), undefined, (base) => ({
        ...base,
        rules: () => rules,
        beforeHandoff: Effect.sync(() => {
          rules = configuredRules.slice(0, -1)
        })
      }))
      expect(changedRules).toEqual({ status: "unavailable", reason: "stale", output: undefined })
      let excludes: ReadonlyArray<string> = []
      const changedSelection = yield* enabledReview(root, addEvent(root), undefined, (base) => ({
        ...base,
        policy: () => ({ includes: ["**/*"], excludes }),
        beforeHandoff: Effect.sync(() => {
          excludes = ["type.ts"]
        })
      }))
      expect(changedSelection).toEqual({ status: "unavailable", reason: "stale", output: undefined })

      const ruleMutations: ReadonlyArray<(rules: typeof configuredRules) => typeof configuredRules> = [
        (rulesValue) =>
          rulesValue.map((rule, index) =>
            index === 0
              ? {
                  ...rule,
                  decision: {
                    ...rule.decision,
                    criteria: { ...rule.decision.criteria, true: `${rule.decision.criteria.true} changed` }
                  }
                }
              : rule
          ),
        (rulesValue) =>
          rulesValue.map((rule, index) =>
            index === 0 ? { ...rule, threshold: rule.threshold === 0.8 ? 0.81 : 0.8 } : rule
          ),
        (rulesValue) =>
          rulesValue.map((rule, index) => (index === 0 ? { ...rule, message: `${rule.message} changed` } : rule))
      ]
      for (const mutateRules of ruleMutations) {
        yield* Effect.promise(() => put(root, "type.ts", "type OrderCount = number"))
        let mutableRules = configuredRules
        const result = yield* enabledReview(root, addEvent(root), undefined, (base) => ({
          ...base,
          rules: () => mutableRules,
          beforeHandoff: Effect.sync(() => {
            mutableRules = mutateRules(configuredRules)
          })
        }))
        expect(result).toEqual({ status: "unavailable", reason: "stale", output: undefined })
      }

      let contract: string = TYPE_INPUT_CONTRACT
      const changedContract = yield* enabledReview(root, addEvent(root), undefined, (base) => ({
        ...base,
        inputContract: () => contract,
        beforeHandoff: Effect.sync(() => {
          contract = "unsupported-input-contract"
        })
      }))
      expect(changedContract).toEqual({ status: "unavailable", reason: "stale", output: undefined })
    })
  )

  it.effect("revalidates delayed Add, Update, and multi-file work through deterministic backend gates", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const scenarios = [
          {
            name: "add",
            paths: ["type.ts"],
            source: "type OrderCount = number\n",
            event: (root: string) => addEvent(root),
            mutate: (root: string) => writeFile(join(root, "type.ts"), "type OrderCount = string\n")
          },
          {
            name: "update",
            paths: ["type.ts"],
            source: "interface Order { count: number }\n",
            event: (root: string) => updateEvent(root, "type.ts", ["interface Order { count: number }"]),
            mutate: (root: string) => writeFile(join(root, "type.ts"), "interface Order { count: string }\n")
          },
          {
            name: "multi-file",
            paths: ["a.ts", "b.ts"],
            source: "type OrderCount = number\n",
            event: (root: string) => addEvent(root, ["a.ts", "b.ts"]),
            mutate: (root: string) => writeFile(join(root, "a.ts"), "type OrderCount = string\n")
          }
        ] as const
        for (const scenario of scenarios) {
          const root = yield* Effect.promise(makeGitFixture)
          for (const path of scenario.paths) yield* Effect.promise(() => put(root, path, scenario.source))
          const entered = yield* Deferred.make<void>()
          const release = yield* Deferred.make<void>()
          const reviewing = yield* enabledReview(root, scenario.event(root), {
            answers: findingAnswers(),
            inspectRequest: () => Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release)))
          }).pipe(Effect.forkChild)
          yield* Deferred.await(entered)
          yield* Effect.promise(() => scenario.mutate(root))
          yield* Deferred.succeed(release, undefined)
          const result = yield* Fiber.join(reviewing)
          if (scenario.name === "multi-file") {
            expect(result.status).toBe("ready")
            if (result.status === "ready") {
              expect(new Set(result.findings.map(({ path }) => path))).toEqual(new Set(["b.ts"]))
            }
          } else {
            expect(result).toEqual({ status: "unavailable", reason: "stale", output: undefined })
          }
        }
      })
    )
  )

  it.effect("rejects late superseded and unknown evaluations at the currentness boundary", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(makeGitFixture)
      yield* Effect.promise(() => put(root, "type.ts", "type OrderCount = number\n"))
      const observation = yield* adaptCodexDirectEvent(addEvent(root))
      expect(observation).toBeDefined()
      if (observation === undefined) return
      const context: DirectReviewContext = {
        controlledWriter: true,
        advicee: observation.advicee,
        settings,
        rules: configuredRules
      }
      const result = yield* reviewObservation(observation, context)
      expect(result.status).toBe("ready")
      if (result.status !== "ready") return

      const superseded = yield* revalidateEvaluations(observation, result.evaluations, context, {
        isCurrentWork: () => Effect.succeed(false)
      })
      expect(superseded.status).toBe("stale")

      const [first] = result.evaluations
      expect(first).toBeDefined()
      if (first === undefined) return
      const unknown = yield* revalidateEvaluations(
        observation,
        [{ ...first, prepared: { ...first.prepared, identity: "unknown-semantic-identity" } }],
        context,
        currentResidentPublication
      )
      expect(unknown.status).toBe("unavailable")

      const uncertain = yield* revalidateEvaluations(
        observation,
        result.evaluations,
        { ...context, controlledWriter: false },
        currentResidentPublication
      )
      expect(uncertain.status).toBe("unattributed")

      const wrongRoot = yield* revalidateEvaluations(
        observation,
        result.evaluations.map((evaluation) => ({
          ...evaluation,
          prepared: { ...evaluation.prepared, root: `${root}-other` }
        })),
        context,
        currentResidentPublication
      )
      expect(wrongRoot.status).toBe("unattributed")

      yield* Effect.promise(() => rm(join(root, "type.ts")))
      const unavailable = yield* revalidateEvaluations(
        observation,
        result.evaluations,
        context,
        currentResidentPublication
      )
      expect(unavailable.status).toBe("unavailable")
    }).pipe(Effect.provide(controlledDecisionModelLayer({ answers: findingAnswers() })))
  )

  it.effect("never publishes a late completion superseded while its backend call is gated", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const root = yield* Effect.promise(makeGitFixture)
        yield* Effect.promise(() => put(root, "type.ts", "type OrderCount = number\n"))
        const observation = yield* adaptCodexDirectEvent(addEvent(root))
        expect(observation).toBeDefined()
        if (observation === undefined) return
        const context: DirectReviewContext = {
          controlledWriter: true,
          advicee: observation.advicee,
          settings,
          rules: configuredRules
        }
        const prepared = yield* prepareObservation(observation, context)
        const ready = prepared.outcomes.find((outcome) => outcome.status === "ready")
        expect(ready?.status).toBe("ready")
        if (ready?.status !== "ready") return
        const entered = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        let isLatest = true
        const evaluating = yield* evaluatePrepared(ready.prepared).pipe(
          Effect.provide(
            controlledDecisionModelLayer({
              answers: findingAnswers(),
              inspectRequest: () => Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release)))
            })
          ),
          Effect.forkChild
        )
        yield* Deferred.await(entered)
        isLatest = false
        yield* Deferred.succeed(release, undefined)
        const evaluation = yield* Fiber.join(evaluating)
        expect(evaluation.status).toBe("evaluated")
        if (evaluation.status !== "evaluated") return
        const revalidated = yield* revalidateEvaluations(
          observation,
          [{ prepared: ready.prepared, findings: evaluation.findings }],
          context,
          { isCurrentWork: () => Effect.sync(() => isLatest) }
        )
        expect(revalidated.status).toBe("stale")
      })
    )
  )

  it.effect("recaptures only paths and units retained for publication", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(makeGitFixture)
      yield* Effect.promise(() => put(root, "a.ts", "type ACount = number\n"))
      yield* Effect.promise(() => put(root, "b.ts", "type BCount = number\n"))
      const observation = yield* adaptCodexDirectEvent(addEvent(root, ["a.ts", "b.ts"]))
      expect(observation).toBeDefined()
      if (observation === undefined) return
      const context: DirectReviewContext = {
        controlledWriter: true,
        advicee: observation.advicee,
        settings,
        rules: configuredRules
      }
      const result = yield* reviewObservation(observation, context)
      expect(result.status).toBe("ready")
      if (result.status !== "ready") return
      const retained = result.evaluations.filter(({ prepared }) => prepared.input.path === "a.ts")
      const reads: Array<string> = []
      const revalidated = yield* revalidateEvaluations(
        observation,
        retained,
        {
          ...context,
          captureHooks: {
            sourceRead: (path) => {
              reads.push(path)
            }
          }
        },
        currentResidentPublication
      )
      expect(revalidated.status).toBe("current")
      expect(reads).toEqual(["a.ts", "a.ts"])

      const partiallySuperseded = yield* revalidateEvaluations(observation, result.evaluations, context, {
        isCurrentWork: (prepared) => Effect.succeed(prepared.input.path === "a.ts")
      })
      expect(partiallySuperseded.status).toBe("current")
      if (partiallySuperseded.status === "current") {
        expect(new Set(partiallySuperseded.findings.map(({ path }) => path))).toEqual(new Set(["a.ts"]))
      }
    }).pipe(Effect.provide(controlledDecisionModelLayer({ answers: findingAnswers() })))
  )

  it.effect("retires advice when recursive supporting evidence changes", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(makeGitFixture)
      const path = join(root, "types.ts")
      yield* Effect.promise(() =>
        put(root, "types.ts", ["interface Account { owner: Owner }", "interface Owner { name: string }"].join("\n"))
      )
      const result = yield* enabledReview(root, addEvent(root, ["types.ts"]), undefined, (base) => ({
        ...base,
        beforeHandoff: Effect.promise(() =>
          writeFile(path, ["interface Account { owner: Owner }", "interface Owner { name: number }"].join("\n"))
        )
      }))
      expect(result).toEqual({ status: "unavailable", reason: "stale", output: undefined })
    })
  )

  it.effect("states the handoff boundary truthfully: later edits cannot revoke returned output", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(makeGitFixture)
      yield* Effect.promise(() => put(root, "type.ts", "type OrderCount = number\n"))
      const result = yield* enabledReview(root, addEvent(root))
      expect(result.status).toBe("ready")
      if (result.status !== "ready") return
      const handedOff = result.output
      yield* Effect.promise(() => writeFile(join(root, "type.ts"), "type OrderCount = string\n"))
      // Revalidation is immediately before handoff. The host owns the tool loop
      // after this value is returned; the product makes no post-handoff claim.
      expect(handedOff.hookSpecificOutput.additionalContext).toContain("OrderCount")
    })
  )
})

describe("controlled host writer", () => {
  it("captures the exact synchronous Codex payload without claiming completion", () => {
    const bytes: Buffer[] = []

    const stream = new Writable({
      write: (chunk, _encoding, complete) => {
        bytes.push(Buffer.from(chunk))
        complete()
      }
    })
    const output = {
      hookSpecificOutput: { hookEventName: "PostToolUse" as const, additionalContext: "Inspect 日本語\r\n\tcases" }
    }
    const result = attemptCodexHostOutput(output, (encoded) => {
      stream.write(encoded)
    })
    stream.end()
    expect(result.status).toBe("attempted-unacknowledged")

    expect(bytes[0]?.toString("utf8")).toBe(JSON.stringify(output) + "\n")
  })
  it("records attempted-unacknowledged only after the write invocation", () => {
    const events: Array<string> = []
    const attempt = attemptCodexHostOutput(
      { hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: "advice" } },
      (encoded) => {
        events.push(encoded)
      }
    )
    expect(events).toHaveLength(1)
    expect(attempt.status).toBe("attempted-unacknowledged")
    expect(attempt.encodedBytes).toBe(Buffer.byteLength(events[0] ?? ""))
  })

  it("does not manufacture an attempt record when the writer throws", () => {
    expect(() =>
      attemptCodexHostOutput(
        { hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: "advice" } },
        () => {
          throw new Error("closed writer")
        }
      )
    ).toThrow("closed writer")
  })
})
