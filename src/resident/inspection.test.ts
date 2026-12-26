import { configuredRules, connectDefaultRuleFixture } from "@hapsland/build-tooling/test-support/default-rules"
import { residentRequestEffect } from "@hapsland/resident-transport/resident/client"
import { reviewControlsLayer } from "@hapsland/build-tooling/test-support/review-controls"
import { Effect } from "effect"
import { describe, expect, it, vi } from "vitest"
import { join } from "node:path"
import { writeFile } from "node:fs/promises"
import { acquireResidentFixture } from "./runtime-fixture.ts"
import { PENDING_ADVICE_EXPIRY_MS } from "@hapsland/resident-runtime/resident/collection"
import { residentPaths } from "@hapsland/resident-transport/resident/paths"
import { adaptClaudeDirectEvent, adaptCodexDirectEvent } from "@hapsland/native-observation/direct-event/adapter"
import { addEvent, makeGitFixture, put, advicee } from "@hapsland/build-tooling/test-support/test-fixtures"
import { makeInspectionStorage } from "@hapsland/inspection-records/inspection/storage"
import * as inspectionStorage from "@hapsland/inspection-records/inspection/storage"
import { nativeDeferred } from "@hapsland/build-tooling/test-support/native-deferred"
import { GRAPH_LIMIT_CEILINGS } from "@hapsland/canonical-policy/canonical/graph-limits"
import type { ResidentReviewExecutionContext } from "@hapsland/resident-transport/resident/protocol"
import type { InspectionRecord } from "@hapsland/inspection-records/inspection/contract"
import { readActivity } from "@hapsland/activity-observation/activity/status"

describe("resident inspection capture", () => {
  it("records parser-derived root and supporting skips through resident preparation while reviewing sound functions", async () => {
    const root = await makeGitFixture()
    await put(
      root,
      "gap.ts",
      'import { helper } from "./support"\ntype Broken = { value: @@private_source_marker };\nexport function sound() { return helper() }\n'
    )
    await put(
      root,
      "support.ts",
      "type Hidden = { value: @@private_source_marker };\nexport function helper() { return 1 }\n"
    )
    await writeFile(
      join(root, ".hapsland.jsonc"),
      JSON.stringify({ version: 1, rules: connectDefaultRuleFixture(root) })
    )
    const reviewed = new Set<string>()
    const server = await acquireResidentFixture(residentPaths(join(root, "runtime")), undefined, {
      reviewControls: reviewControlsLayer({
        beforeEvaluate: (prepared) =>
          Effect.sync(() => {
            reviewed.add(prepared.input.declaration.name)
          })
      })
    })
    const observation = await Effect.runPromise(adaptCodexDirectEvent(addEvent(root, ["gap.ts"])))
    if (observation === undefined) throw new Error("missing edit observation")
    const activityPath = join(root, "activity")
    const response = await Effect.runPromise(
      server.admit(observation, {
        statePath: join(root, "consent"),
        activityPath,
        userConfigPath: join(root, "absent-user"),
        credential: null,
        controlled: {
          answers: Object.fromEntries(configuredRules.map((rule) => [rule.id, { _tag: "Probability", probability: 0 }]))
        }
      })
    )
    expect(response.status).toBe("accepted")
    await Effect.runPromise(server.whenIdle())
    expect(reviewed.has("sound")).toBe(true)
    const activity = readActivity({
      statePath: activityPath,
      root,
      sessionId: observation.advicee.sessionId,
      resident: { available: true, lifetime: server.lifetime }
    })
    expect(activity.syntaxSkips?.errors).toBeGreaterThan(0)
    expect(activity.syntaxSkips?.declarationErrors).toBe(activity.syntaxSkips?.errors)
    expect(Object.keys(activity.syntaxSkips?.byShape ?? {}).some((shape) => shape.includes("ERROR"))).toBe(true)
    expect(JSON.stringify(activity.syntaxSkips)).not.toContain("private_source_marker")
  })

  it("records Bend parse refusal without a memory rejection or provider request", async () => {
    const root = await makeGitFixture()
    await put(root, "model.bend", "type Broken is Data ???\n")
    await writeFile(
      join(root, ".hapsland.jsonc"),
      JSON.stringify({ version: 1, rules: connectDefaultRuleFixture(root), sessionInspection: true })
    )
    const stored = nativeDeferred<void>()
    const records: InspectionRecord[] = []
    const server = await acquireResidentFixture(residentPaths(join(root, "runtime")), undefined, {
      inspectionPersistence: {
        write: (record) =>
          Effect.sync(() => {
            records.push(record)
            if (record.fact.kind === "diagnostic") stored.resolve()
          })
      }
    })
    const observation = await Effect.runPromise(adaptCodexDirectEvent(addEvent(root, ["model.bend"])))
    if (observation === undefined) throw new Error("missing edit observation")
    const response = await Effect.runPromise(
      server.admit(observation, {
        statePath: join(root, "consent"),
        userConfigPath: join(root, "absent-user"),
        credential: null,
        controlled: { answers: {} }
      })
    )
    expect(response.status).toBe("accepted")
    await Effect.runPromise(server.whenIdle())
    await stored.promise
    expect(records.filter((record) => record.fact.kind === "diagnostic").map((record) => record.fact)).toEqual([
      {
        kind: "diagnostic",
        path: "model.bend",
        candidatePosition: 0,
        diagnostic: { stage: "preparation", code: "preparation-analysis-unavailable", args: { reason: "parse" } }
      }
    ])
    expect(Effect.runSync(server.stats()).rejectedCapacity).toBe(0)
    expect(records.filter((record) => record.fact.kind === "transport-invoked")).toHaveLength(0)
    expect(records.filter((record) => record.fact.kind === "model-input")).toHaveLength(0)
  })

  it("reuses the production journal writer across edits instead of rereading every payload", async () => {
    const root = await makeGitFixture()
    await put(root, "first.ts", "type FirstCount = number;\n")
    await put(root, "second.ts", "type SecondCount = number;\n")
    await writeFile(
      join(root, ".hapsland.jsonc"),
      JSON.stringify({ version: 1, rules: connectDefaultRuleFixture(root), sessionInspection: true })
    )
    const original = inspectionStorage.makeInspectionStorage
    const finished = nativeDeferred<void>()
    let payloadReads = 0,
      outcomes = 0
    const factory = vi.spyOn(inspectionStorage, "makeInspectionStorage").mockImplementation((_directory, limits) => {
      const store = original(join(root, "inspection"), limits, {
        payloadRead: () => {
          payloadReads += 1
        }
      })
      const write: typeof store.write = (record, encoded, publication) =>
        store.write(record, encoded, publication).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              if (record.fact.kind === "evaluation-outcome" && ++outcomes === 2) finished.resolve()
            })
          )
        )
      return { ...store, write }
    })
    let server: Awaited<ReturnType<typeof acquireResidentFixture>> | undefined
    try {
      server = await acquireResidentFixture(residentPaths(join(root, "runtime")))
      const dispatch: ResidentReviewExecutionContext = {
        statePath: join(root, "consent"),
        userConfigPath: join(root, "absent-user"),
        credential: null,
        controlled: {
          answers: Object.fromEntries(configuredRules.map((rule) => [rule.id, { _tag: "Probability", probability: 0 }]))
        }
      }
      for (const path of ["first.ts", "second.ts"]) {
        const observation = await Effect.runPromise(
          adaptCodexDirectEvent(addEvent(root, [path], { tool_use_id: path }))
        )
        if (!observation) throw new Error("missing edit observation")
        expect((await Effect.runPromise(server.admit(observation, dispatch, true))).status).toBe("accepted")
        await Effect.runPromise(server.whenIdle())
      }
      await finished.promise
      expect(factory).toHaveBeenCalledTimes(1)
      expect(payloadReads).toBe(0)
    } finally {
      if (server) await Effect.runPromise(server.close)
      factory.mockRestore()
    }
  })

  it("captures the surviving resident message before any hook runs", async () => {
    const root = await makeGitFixture()
    await put(root, "first.ts", "type FirstCount = number;\n")
    await put(root, "second.ts", "type SecondCount = number;\n")
    await writeFile(
      join(root, ".hapsland.jsonc"),
      JSON.stringify({ version: 1, rules: connectDefaultRuleFixture(root), sessionInspection: true })
    )
    const written = nativeDeferred<void>()
    const store = makeInspectionStorage(join(root, "inspection"), { retentionMs: 86400000, storageBytes: 1048576 })
    let armed = false
    const server = await acquireResidentFixture(residentPaths(join(root, "runtime")), undefined, {
      reviewControls: reviewControlsLayer({
        beforeResponseHandoff: Effect.fn("InspectionFixture.pruneSource")(() =>
          armed
            ? Effect.promise(() => put(root, "first.ts", "type FirstCount = string;\n")).pipe(Effect.asVoid)
            : Effect.void
        )
      }),
      inspectionPersistence: {
        write: (record, encoded, publication) =>
          store.write(record, encoded, publication).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                if (record.fact.kind === "agent-message") written.resolve()
              })
            )
          )
      }
    })
    const observation = await Effect.runPromise(adaptCodexDirectEvent(addEvent(root, ["first.ts", "second.ts"])))
    if (!observation) throw new Error("missing observation")
    const dispatch: ResidentReviewExecutionContext = {
      statePath: join(root, "consent"),
      userConfigPath: join(root, "absent-user"),
      credential: null,
      controlled: {
        answers: Object.fromEntries(
          configuredRules.map((rule, index) => [rule.id, { _tag: "Probability", probability: index === 0 ? 0.9 : 0 }])
        )
      }
    }
    expect((await Effect.runPromise(server.admit(observation, dispatch, true))).status).toBe("accepted")
    await Effect.runPromise(server.whenIdle())
    await Effect.runPromise(server.listen())
    armed = true
    const response = await Effect.runPromise(
      residentRequestEffect(server.paths, {
        requestRoute: "shared",
        operation: "collect",
        lifetime: server.lifetime,
        root,
        advicee: observation.advicee,
        dispatch,
        composed: true
      })
    )
    expect(response.status).toBe("advice")
    if (response.status !== "advice") throw new Error("missing final response")
    expect(response.findingCount).toBe(1)
    await written.promise
    // Read after the final report write settles, before teardown can enqueue retirement facts.
    const { records: snapshot } = await Effect.runPromise(store.snapshot())
    const evidence = snapshot.find((record) => record.fact.kind === "agent-message")?.fact
    if (evidence?.kind !== "agent-message") throw new Error("missing writer evidence")
    expect(evidence.findingIds).toHaveLength(1)
    expect(evidence.evaluations).toHaveLength(1)
    expect(evidence.message).toEqual({
      status: "available",
      text:
        "hookSpecificOutput" in response.output
          ? response.output.hookSpecificOutput.additionalContext
          : response.output.reason
    })
    expect(evidence.recipient).toEqual({ turnId: observation.advicee.turnId, toolUseId: observation.advicee.toolUseId })
    expect(snapshot.filter((record) => record.fact.kind === "agent-message")).toHaveLength(1)
    const surviving = snapshot.find(
      (record) => record.fact.kind === "unit-prepared" && record.fact.path === "second.ts"
    )
    expect(evidence.evaluations[0]?.evaluationId).toBe(surviving?.correlation.evaluationId)
  })
  it.each([false, true])(
    "distinguishes current findings from finalized retirement or suppression (composed: %s)",
    async (composed) => {
      const root = await makeGitFixture()
      await put(root, "type.ts", "type OrderCount = number;\n")
      await writeFile(
        join(root, ".hapsland.jsonc"),
        JSON.stringify({ version: 1, rules: connectDefaultRuleFixture(root), sessionInspection: true })
      )
      const retained = nativeDeferred<void>()
      const current = nativeDeferred<void>()
      let suppressionStored = false
      let finalizationStored = false
      const store = makeInspectionStorage(join(root, "inspection"), { retentionMs: 86400000, storageBytes: 1048576 })
      const server = await acquireResidentFixture(residentPaths(join(root, "runtime")), undefined, {
        inspectionPersistence: {
          write: (record, encoded, publication) =>
            store.write(record, encoded, publication).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  if (record.fact.kind !== "finding-fate") return
                  if (record.fact.fate === "retained") retained.resolve()
                  if (record.fact.fate === "current") current.resolve()
                  if (record.fact.fate === "suppressed") suppressionStored = true
                  if (record.fact.reason === "delivery-finalized") finalizationStored = true
                })
              )
            )
        }
      })
      const observation = await Effect.runPromise(adaptCodexDirectEvent(addEvent(root)))
      if (!observation) throw new Error("missing observation")
      const dispatch: ResidentReviewExecutionContext = {
        statePath: join(root, "consent"),
        userConfigPath: join(root, "absent-user"),
        credential: null,
        controlled: {
          answers: Object.fromEntries(
            configuredRules.map((rule, index) => [rule.id, { _tag: "Probability", probability: index === 0 ? 0.9 : 0 }])
          )
        }
      }
      expect((await Effect.runPromise(server.admit(observation, dispatch, composed))).status).toBe("accepted")
      await Effect.runPromise(server.whenIdle())
      await retained.promise
      const collect = () =>
        !composed
          ? Effect.runPromise(server.collect(root, observation.advicee, dispatch))
          : Effect.runPromise(
              server.handle({
                requestRoute: "shared",
                operation: "collect",
                lifetime: server.lifetime,
                root,
                advicee: observation.advicee,
                dispatch,
                mode: "ordinary",
                composed: true
              })
            )
      const first = await collect()
      expect(first.status).toBe("advice")
      if (first.status !== "advice") throw new Error("missing advice")
      await current.promise
      expect(suppressionStored).toBe(false)
      if (composed)
        expect((await Effect.runPromise(server.beginComposedSubmission(first.token, "background"))).status).toBe(
          "submitting"
        )
      expect((await Effect.runPromise(server.acknowledge(first.token))).status).toBe("acknowledged")
      expect((await Effect.runPromise(server.finalize(first.token))).status).toBe("finalized")
      expect((await collect()).status).toBe("empty")
      await expect.poll(() => (composed ? suppressionStored : finalizationStored), { timeout: 3000 }).toBe(true)
      const { records } = await Effect.runPromise(store.snapshot())
      const fate = records.find(
        (record) => record.fact.kind === "finding-fate" && record.fact.fate === (composed ? "suppressed" : "discarded")
      )
      expect(fate?.fact).toMatchObject({
        fate: composed ? "suppressed" : "discarded",
        reason: composed ? "collection-suppression" : "delivery-finalized"
      })
      expect(records.some((record) => record.fact.kind === "finding-fate" && record.fact.fate === "stale")).toBe(false)
      expect(records.filter((record) => record.fact.kind === "model-input")).toHaveLength(1)
    }
  )

  it("records actual advice expiry without claiming source repair or submission", async () => {
    const root = await makeGitFixture()
    await put(root, "type.ts", "type OrderCount = number;\n")
    await writeFile(
      join(root, ".hapsland.jsonc"),
      JSON.stringify({ version: 1, rules: connectDefaultRuleFixture(root), sessionInspection: true })
    )
    let clock = 1000
    const retained = nativeDeferred<void>()
    const expired = nativeDeferred<void>()
    const store = makeInspectionStorage(join(root, "inspection"), { retentionMs: 86400000, storageBytes: 1048576 })
    const server = await acquireResidentFixture(residentPaths(join(root, "runtime")), () => clock, {
      inspectionPersistence: {
        write: (record, encoded, publication) =>
          store.write(record, encoded, publication).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                if (record.fact.kind === "finding-fate" && record.fact.fate === "retained") retained.resolve()
                if (record.fact.kind === "finding-fate" && record.fact.fate === "expired") expired.resolve()
              })
            )
          )
      }
    })
    const activityPath = join(root, "activity")
    const dispatch: ResidentReviewExecutionContext = {
      statePath: join(root, "consent"),
      activityPath,
      userConfigPath: join(root, "absent-user"),
      credential: null,
      controlled: {
        answers: Object.fromEntries(configuredRules.map((rule) => [rule.id, { _tag: "Probability", probability: 0.9 }]))
      }
    }
    const observation = await Effect.runPromise(adaptCodexDirectEvent(addEvent(root)))
    if (!observation) throw new Error("missing observation")
    expect((await Effect.runPromise(server.admit(observation, dispatch))).status).toBe("accepted")
    await Effect.runPromise(server.whenIdle())
    await retained.promise
    clock += PENDING_ADVICE_EXPIRY_MS
    expect((await Effect.runPromise(server.collect(root, advicee(), dispatch))).status).toBe("empty")
    await expired.promise
    const { records } = await Effect.runPromise(store.snapshot())
    const fates = records.filter((record) => record.fact.kind === "finding-fate")
    expect(fates.map((record) => record.fact)).toMatchObject([
      { fate: "retained", reason: "pending-advice" },
      { fate: "expired", reason: "retention-expired" }
    ])
    expect(fates[0]?.correlation.evaluationId).toBe(fates[1]?.correlation.evaluationId)
    expect(records.filter((record) => record.fact.kind === "agent-message")).toHaveLength(0)
    expect(records.filter((record) => record.fact.kind === "model-input")).toHaveLength(1)
    const expiredFate = fates[1]?.fact
    if (expiredFate?.kind !== "finding-fate" || expiredFate.payload.status !== "available")
      throw new Error("missing expired finding ids")
    expect(
      readActivity({
        statePath: activityPath,
        root,
        sessionId: observation.advicee.sessionId,
        resident: { available: true, lifetime: server.lifetime }
      })
    ).toMatchObject({ expiredBeforeDelivery: { findings: expiredFate.payload.findingIds.length } })
  })

  it("ends a handed-off finding's retention as delivered rather than expired", async () => {
    const root = await makeGitFixture()
    await put(root, "type.ts", "type OrderCount = number;\n")
    await writeFile(
      join(root, ".hapsland.jsonc"),
      JSON.stringify({ version: 1, rules: connectDefaultRuleFixture(root), sessionInspection: true })
    )
    let clock = 1000
    const retained = nativeDeferred<void>()
    const ended = nativeDeferred<void>()
    const store = makeInspectionStorage(join(root, "inspection"), { retentionMs: 86400000, storageBytes: 1048576 })
    const server = await acquireResidentFixture(residentPaths(join(root, "runtime")), () => clock, {
      inspectionPersistence: {
        write: (record, encoded, publication) =>
          store.write(record, encoded, publication).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                if (record.fact.kind !== "finding-fate") return
                if (record.fact.fate === "retained") retained.resolve()
                if (record.fact.fate === "expired" || record.fact.fate === "discarded") ended.resolve()
              })
            )
          )
      }
    })
    const activityPath = join(root, "activity")
    const dispatch: ResidentReviewExecutionContext = {
      statePath: join(root, "consent"),
      activityPath,
      userConfigPath: join(root, "absent-user"),
      credential: null,
      controlled: {
        answers: Object.fromEntries(
          configuredRules.map((rule, index) => [rule.id, { _tag: "Probability", probability: index === 0 ? 0.9 : 0 }])
        )
      }
    }
    const observation = await Effect.runPromise(adaptCodexDirectEvent(addEvent(root)))
    if (!observation) throw new Error("missing observation")
    expect((await Effect.runPromise(server.admit(observation, dispatch, true))).status).toBe("accepted")
    await Effect.runPromise(server.whenIdle())
    await retained.promise
    const collect = () =>
      Effect.runPromise(
        server.handle({
          requestRoute: "shared",
          operation: "collect",
          lifetime: server.lifetime,
          root,
          advicee: observation.advicee,
          dispatch,
          mode: "ordinary",
          composed: true
        })
      )
    const delivered = await collect()
    if (delivered.status !== "advice") throw new Error("missing advice")
    expect((await Effect.runPromise(server.beginComposedSubmission(delivered.token, "edit"))).status).toBe("submitting")
    expect((await Effect.runPromise(server.acknowledge(delivered.token))).status).toBe("acknowledged")
    expect((await Effect.runPromise(server.finalize(delivered.token))).status).toBe("finalized")
    clock += PENDING_ADVICE_EXPIRY_MS
    expect((await collect()).status).toBe("empty")
    await ended.promise
    const { records } = await Effect.runPromise(store.snapshot())
    const fates = records.flatMap((record) =>
      record.fact.kind === "finding-fate" && record.fact.fate !== "suppressed" ? [record.fact] : []
    )
    expect(fates).toMatchObject([
      { fate: "retained", reason: "pending-advice" },
      { fate: "current", reason: "revalidated-current" },
      { fate: "discarded", reason: "delivery-finalized" }
    ])
    expect(records.filter((record) => record.fact.kind === "agent-message")).toHaveLength(1)
    expect(
      readActivity({
        statePath: activityPath,
        root,
        sessionId: observation.advicee.sessionId,
        resident: { available: true, lifetime: server.lifetime }
      })
    ).toMatchObject({ expiredBeforeDelivery: { findings: 0 } })
  })

  it("continues the clear type review while recording incomplete and inapplicable paths", async () => {
    const root = await makeGitFixture()
    await put(root, "good.ts", "type GoodCount = number\n")
    await put(root, "bad.ts", 'import { Amount } from "./support";\ntype BadCount = Amount;\n')
    await put(root, "support.ts", "export type Amount = number;\n")
    await writeFile(
      join(root, ".hapsland.jsonc"),
      JSON.stringify({ version: 1, rules: connectDefaultRuleFixture(root), sessionInspection: true })
    )
    const stored = nativeDeferred<void>()
    const seen = new Set<string>()
    const store = makeInspectionStorage(join(root, "inspection"), { retentionMs: 86400000, storageBytes: 1048576 })
    const server = await acquireResidentFixture(residentPaths(join(root, "runtime")), undefined, {
      inspectionPersistence: {
        write: (record, encoded, publication) =>
          store.write(record, encoded, publication).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                if (record.fact.kind === "evaluation-outcome" || record.fact.kind === "preparation-skipped")
                  seen.add(record.fact.kind)
                if (seen.size === 2) stored.resolve()
              })
            )
          )
      }
    })
    const observation = await Effect.runPromise(adaptCodexDirectEvent(addEvent(root, ["good.ts", "bad.ts"])))
    if (!observation) throw new Error("missing observation")
    expect(
      (
        await Effect.runPromise(
          server.admit(observation, {
            statePath: join(root, "consent"),
            userConfigPath: join(root, "absent-user"),
            credential: null,
            controlled: {
              answers: Object.fromEntries(
                configuredRules.map((rule) => [rule.id, { _tag: "Probability", probability: 0 }])
              )
            }
          })
        )
      ).status
    ).toBe("accepted")
    await Effect.runPromise(server.whenIdle())
    await stored.promise
    const { records } = await Effect.runPromise(store.snapshot())
    const routes = records.flatMap(({ fact }) =>
      fact.kind === "evaluation-route" ? [{ route: fact.route, path: fact.path, declaration: fact.declaration }] : []
    )
    expect(routes).toEqual([{ route: "fresh", path: "good.ts", declaration: "GoodCount" }])
    expect(records.filter((record) => record.fact.kind === "preparation-skipped").map((record) => record.fact)).toEqual(
      [{ kind: "preparation-skipped", path: "bad.ts" }]
    )
    const omissions = records
      .filter((record) => record.fact.kind === "preparation-omission")
      .map((record) => record.fact)
    expect(omissions).toEqual([
      { kind: "preparation-omission", path: "good.ts", reason: "no-supported-function-root" },
      { kind: "preparation-omission", path: "bad.ts", declaration: "BadCount", reason: "no-applicable-rule" }
    ])
    expect(records.filter((record) => record.fact.kind === "model-input")).toHaveLength(1)
    expect(records.filter((record) => record.fact.kind === "evaluation-outcome").map((record) => record.fact)).toEqual([
      { kind: "evaluation-outcome", outcome: "clear" }
    ])
  })

  it("keeps a capture refusal linked to its original candidate without a model request", async () => {
    const root = await makeGitFixture()
    await put(root, "excluded.js", "const count = 1;\n")
    await put(root, "selected.ts", "type Count = number;\n")
    await writeFile(
      join(root, ".hapsland.jsonc"),
      JSON.stringify({ version: 1, rules: connectDefaultRuleFixture(root), sessionInspection: true })
    )
    const stored = nativeDeferred<void>()
    const records: InspectionRecord[] = []
    const diagnostic = { stage: "capture", code: "capture-unavailable", args: { reason: "missing" } } as const
    const server = await acquireResidentFixture(residentPaths(join(root, "runtime")), undefined, {
      captureSource: () => Effect.succeed({ status: "unavailable" as const, diagnostic }),
      inspectionPersistence: {
        write: (record) =>
          Effect.sync(() => {
            records.push(record)
            if (record.fact.kind === "diagnostic") stored.resolve()
          })
      }
    })
    const observation = await Effect.runPromise(adaptCodexDirectEvent(addEvent(root, ["excluded.js", "selected.ts"])))
    if (!observation) throw new Error("missing observation")
    expect(
      (
        await Effect.runPromise(
          server.admit(observation, {
            statePath: join(root, "consent"),
            userConfigPath: join(root, "absent-user"),
            credential: null,
            controlled: { answers: {} }
          })
        )
      ).status
    ).toBe("accepted")
    await Effect.runPromise(server.whenIdle())
    await stored.promise
    const receipt = records.find((record) => record.fact.kind === "edit-received")!
    expect(receipt.fact).toMatchObject({
      candidates: [
        { path: "excluded.js", position: 0, selection: { status: "not-evaluated" } },
        { path: "selected.ts", position: 1, selection: { status: "not-evaluated" } }
      ]
    })
    const refusals = records.filter((record) => record.fact.kind === "diagnostic")
    expect(refusals.map((record) => record.fact)).toEqual([
      { kind: "diagnostic", path: "selected.ts", candidatePosition: 1, diagnostic }
    ])
    expect(refusals[0]!.correlation.receiptId).toBe(receipt.correlation.receiptId)
    expect(records.filter((record) => record.fact.kind === "transport-invoked")).toHaveLength(0)
    expect(records.filter((record) => record.fact.kind === "model-input")).toHaveLength(0)
    expect(records.filter((record) => record.fact.kind === "evaluation-outcome")).toHaveLength(0)
  })

  it("ends an edit whose preparation panics as unavailable, not as work a later lifetime lost", async () => {
    const root = await makeGitFixture()
    await put(root, "type.ts", "type OrderCount = number;\n")
    await writeFile(
      join(root, ".hapsland.jsonc"),
      JSON.stringify({ version: 1, rules: connectDefaultRuleFixture(root), sessionInspection: true })
    )
    const diagnosed = nativeDeferred<void>()
    const records: InspectionRecord[] = []
    const server = await acquireResidentFixture(residentPaths(join(root, "runtime")), undefined, {
      captureSource: () => Effect.die(new Error("synthetic preparation defect")),
      inspectionPersistence: {
        write: (record) =>
          Effect.sync(() => {
            records.push(record)
            if (record.fact.kind === "diagnostic") diagnosed.resolve()
          })
      }
    })
    const activityPath = join(root, "activity")
    const observation = await Effect.runPromise(adaptCodexDirectEvent(addEvent(root)))
    if (!observation) throw new Error("missing observation")
    const dispatch: ResidentReviewExecutionContext = {
      statePath: join(root, "consent"),
      activityPath,
      userConfigPath: join(root, "absent-user"),
      credential: null,
      controlled: { answers: {} }
    }
    expect((await Effect.runPromise(server.admit(observation, dispatch))).status).toBe("accepted")
    await Effect.runPromise(server.whenIdle())
    await diagnosed.promise
    expect(records.flatMap((record) => (record.fact.kind === "diagnostic" ? [record.fact.diagnostic] : []))).toEqual([
      {
        stage: "preparation",
        code: "panic",
        args: { boundary: "review-preparation", step: "DirectEvent.captureCandidateRoot" }
      }
    ])
    const read = (lifetime: string) =>
      readActivity({
        statePath: activityPath,
        root,
        sessionId: observation.advicee.sessionId,
        resident: { available: true, lifetime }
      })
    expect(read(server.lifetime)).toMatchObject({ kind: "unavailable", counts: { pending: 0, unavailable: 1 } })
    expect(read("next-lifetime").counts).toMatchObject({ "restarted/lost": 0, unavailable: 1 })
  })

  it("names the preparation step that panicked", async () => {
    const root = await makeGitFixture()
    await put(root, "selected.ts", "type Count = number;\n")
    await writeFile(
      join(root, ".hapsland.jsonc"),
      JSON.stringify({ version: 1, rules: connectDefaultRuleFixture(root), sessionInspection: true })
    )
    const stored = nativeDeferred<void>()
    const records: InspectionRecord[] = []
    const server = await acquireResidentFixture(residentPaths(join(root, "runtime")), undefined, {
      captureSource: () => Effect.die(new TypeError("capture defect")),
      inspectionPersistence: {
        write: (record) =>
          Effect.sync(() => {
            records.push(record)
            if (record.fact.kind === "diagnostic") stored.resolve()
          })
      }
    })
    const observation = await Effect.runPromise(adaptCodexDirectEvent(addEvent(root, ["selected.ts"])))
    if (!observation) throw new Error("missing observation")
    await Effect.runPromise(
      server.admit(observation, {
        statePath: join(root, "consent"),
        userConfigPath: join(root, "absent-user"),
        credential: null,
        controlled: { answers: {} }
      })
    )
    await Effect.runPromise(server.whenIdle())
    await stored.promise
    expect(records.filter((record) => record.fact.kind === "diagnostic").map((record) => record.fact)).toEqual([
      {
        kind: "diagnostic",
        path: "selected.ts",
        candidatePosition: 0,
        diagnostic: {
          stage: "preparation",
          code: "panic",
          args: { boundary: "review-preparation", step: "DirectEvent.captureCandidateRoot" }
        }
      }
    ])
  })

  it("ends a Claude Code new file whose first supporting type is deeper than the graph allows in named omissions", async () => {
    const root = await makeGitFixture()
    const levels = Array.from({ length: GRAPH_LIMIT_CEILINGS.depth }, (_, index) => `Level${index}`)
    await put(
      root,
      "deep.ts",
      [
        `export interface Deep { next: ${levels[0]} }`,
        ...levels.map((name, index) => `interface ${name} { next: ${levels[index + 1] ?? "string"} }`)
      ].join("\n")
    )
    await put(root, "next.ts", "export interface Next { value: string }\n")
    await writeFile(
      join(root, ".hapsland.jsonc"),
      JSON.stringify({ version: 1, rules: connectDefaultRuleFixture(root), sessionInspection: true })
    )
    const content =
      'import type { Deep } from "./deep"\nimport type { Next } from "./next"\nexport interface Pair { deep: Deep; next: Next }\n'
    const path = await put(root, "pair.test.ts", content)
    const settled = nativeDeferred<void>()
    const records: InspectionRecord[] = []
    const server = await acquireResidentFixture(residentPaths(join(root, "runtime")), undefined, {
      inspectionPersistence: {
        write: (record) =>
          Effect.sync(() => {
            records.push(record)
            if (record.fact.kind === "preparation-skipped" || record.fact.kind === "diagnostic") settled.resolve()
          })
      }
    })
    const observation = await Effect.runPromise(
      adaptClaudeDirectEvent({
        hook_event_name: "PostToolUse",
        cwd: root,
        session_id: "session",
        tool_use_id: "tool-use",
        tool_name: "Write",
        tool_input: { file_path: path, content },
        tool_response: { filePath: path, content, originalFile: null, userModified: false }
      }).pipe(Effect.map((capture) => capture.observation))
    )
    if (observation === undefined) throw new Error("missing observation")
    expect(observation.candidates).toMatchObject([{ operation: "add", path: "pair.test.ts" }])
    const response = await Effect.runPromise(
      server.admit(observation, {
        statePath: join(root, "consent"),
        userConfigPath: join(root, "absent-user"),
        credential: null,
        controlled: { answers: {} }
      })
    )
    expect(response.status).toBe("accepted")
    await settled.promise
    expect(records.filter((record) => record.fact.kind === "diagnostic").map((record) => record.fact)).toEqual([])
    await vi.waitFor(
      () =>
        expect(
          records.flatMap(({ fact }) =>
            fact.kind === "preparation-omission" && fact.declaration === "Pair" ? [fact.reason] : []
          )
        ).toEqual(["no-applicable-rule", "missing-evidence"]),
      { timeout: 10_000 }
    )
  })

  it("links a cached clear review to its captured original without inventing a second request", async () => {
    const root = await makeGitFixture()
    await put(root, "type.ts", "type OrderCount = number\n")
    await writeFile(
      join(root, ".hapsland.jsonc"),
      JSON.stringify({ version: 1, rules: connectDefaultRuleFixture(root), sessionInspection: true })
    )
    const persisted = nativeDeferred<void>()
    const store = makeInspectionStorage(join(root, "inspection"), { retentionMs: 86400000, storageBytes: 1048576 })
    const server = await acquireResidentFixture(residentPaths(join(root, "runtime")), undefined, {
      inspectionPersistence: {
        write: (record, encoded, publication) =>
          store.write(record, encoded, publication).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                if (record.fact.kind === "evaluation-route" && record.fact.route === "cached") persisted.resolve()
              })
            )
          )
      }
    })
    const dispatch: ResidentReviewExecutionContext = {
      statePath: join(root, "consent"),
      userConfigPath: join(root, "absent-user.jsonc"),
      credential: null,
      controlled: {
        answers: Object.fromEntries(configuredRules.map((rule) => [rule.id, { _tag: "Probability", probability: 0 }]))
      }
    }
    for (const tool_use_id of ["first", "repeat"]) {
      const observation = await Effect.runPromise(adaptCodexDirectEvent(addEvent(root, ["type.ts"], { tool_use_id })))
      if (!observation) throw new Error("missing observation")
      expect((await Effect.runPromise(server.admit(observation, dispatch))).status).toBe("accepted")
      await Effect.runPromise(server.whenIdle())
    }
    await persisted.promise
    const { records } = await Effect.runPromise(store.snapshot())
    const routes = records.filter((record) => record.fact.kind === "evaluation-route")
    expect(routes.map((record) => (record.fact.kind === "evaluation-route" ? record.fact.route : null))).toEqual([
      "fresh",
      "cached"
    ])
    expect(routes[0]?.correlation.receiptId).not.toBe(routes[1]?.correlation.receiptId)
    expect(routes[0]?.correlation.evaluationId).toBe(routes[1]?.correlation.evaluationId)
    expect(routes[1]?.fact).toMatchObject({
      original: { status: "linked", evaluationId: routes[0]?.correlation.evaluationId }
    })
    const invoked = records.filter((record) => record.fact.kind === "model-input")
    expect(invoked).toHaveLength(1)
    expect(invoked[0]?.correlation.evaluationId).toBe(routes[0]?.correlation.evaluationId)
    expect(records.filter((record) => record.fact.kind === "evaluation-outcome").map((record) => record.fact)).toEqual([
      { kind: "evaluation-outcome", outcome: "clear" }
    ])
  })

  it("captures valid obsolete-lifetime ingress and its refusal without admitting review work", async () => {
    const root = await makeGitFixture()
    await put(root, "type.ts", "type OrderCount = number\n")
    await writeFile(
      join(root, ".hapsland.jsonc"),
      JSON.stringify({ version: 1, rules: connectDefaultRuleFixture(root), sessionInspection: true })
    )
    const stored = nativeDeferred<void>()
    const history = makeInspectionStorage(join(root, "inspection"), { retentionMs: 86400000, storageBytes: 1048576 })
    const server = await acquireResidentFixture(residentPaths(join(root, "runtime")), undefined, {
      inspectionPersistence: {
        write: (record, encoded, publication) =>
          history.write(record, encoded, publication).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                if (record.fact.kind === "edit-admission") stored.resolve()
              })
            )
          )
      }
    })
    const observation = await Effect.runPromise(adaptCodexDirectEvent(addEvent(root)))
    if (!observation) throw new Error("missing observation")
    const response = await Effect.runPromise(
      server.handle({
        requestRoute: "shared",
        operation: "admit",
        lifetime: "prior-lifetime",
        observation,
        controlledWriter: true,
        composed: true,
        dispatch: {
          statePath: join(root, "consent"),
          userConfigPath: join(root, "absent-user"),
          credential: null,
          controlled: { answers: {} }
        }
      })
    )
    expect(response.status).toBe("obsolete-lifetime")
    await stored.promise
    const { records } = await Effect.runPromise(history.snapshot())
    expect(records.map((record) => record.fact)).toEqual([
      { kind: "recording-state", state: "enabled" },
      { kind: "source-registration" },
      {
        kind: "edit-received",
        candidates: [
          { position: 0, selection: { status: "not-evaluated" as const }, operation: "add", path: "type.ts" }
        ]
      },
      { kind: "edit-admission", outcome: "obsolete-lifetime" }
    ])
    expect(await Effect.runPromise(server.stats())).toMatchObject({ pendingAdvice: 0 })
  })
  it("settles real resident review work while optional filesystem publication is stalled", async () => {
    const root = await makeGitFixture()
    await put(root, "type.ts", "type OrderCount = number\n")
    await writeFile(
      join(root, ".hapsland.jsonc"),
      JSON.stringify({ version: 1, rules: connectDefaultRuleFixture(root), sessionInspection: true })
    )
    const entered = nativeDeferred<void>()
    const release = nativeDeferred<void>()
    const settled = nativeDeferred<void>()
    const store = makeInspectionStorage(
      join(root, "inspection"),
      { retentionMs: 86400000, storageBytes: 1048576 },
      {
        beforePublication: async () => {
          entered.resolve()
          await release.promise
        },
        settled: () => settled.resolve()
      }
    )
    const server = await acquireResidentFixture(residentPaths(join(root, "runtime")), undefined, {
      inspectionPersistence: store
    })
    const observation = await Effect.runPromise(adaptCodexDirectEvent(addEvent(root)))
    if (!observation) throw new Error("missing observation")
    const dispatch: ResidentReviewExecutionContext = {
      statePath: join(root, "consent"),
      userConfigPath: join(root, "absent-user.jsonc"),
      credential: null,
      controlled: { answers: {} }
    }
    expect((await Effect.runPromise(server.admit(observation, dispatch))).status).toBe("accepted")
    await entered.promise
    await Effect.runPromise(server.whenIdle())
    expect((await Effect.runPromise(server.pendingAdviceMetadata())).length).toBe(0)
    await Effect.runPromise(server.close)
    release.resolve()
    await settled.promise
    expect((await Effect.runPromise(store.snapshot())).records).toEqual([])
  })
  it("records actual admitted edit metadata without patch source or credentials and refreshes opt-out", async () => {
    const root = await makeGitFixture()
    await put(root, "type.ts", "type OrderCount = number\n")
    const config = join(root, ".hapsland.jsonc")
    await writeFile(
      config,
      JSON.stringify({ version: 1, rules: connectDefaultRuleFixture(root), sessionInspection: true })
    )
    const stored = nativeDeferred<void>()
    const prepared = nativeDeferred<void>()
    const evaluated = nativeDeferred<void>()
    const retired = nativeDeferred<void>()
    const store = makeInspectionStorage(join(root, "inspection"), { retentionMs: 86400000, storageBytes: 1048576 })
    const readOnce = () => Effect.runPromise(store.snapshot())
    const readHistory = async () => {
      let saved: Awaited<ReturnType<typeof readOnce>> | undefined
      // Review completion does not drain the independent journal writer. Retry
      // only this fixture's read; persistence and every fact assertion stay real.
      await expect
        .poll(
          async () => {
            saved = await readOnce().catch(() => undefined)
            return saved !== undefined
          },
          { timeout: 2000 }
        )
        .toBe(true)
      if (saved === undefined) throw new Error("inspection journal never became readable")
      return saved
    }
    const server = await acquireResidentFixture(residentPaths(join(root, "runtime")), undefined, {
      inspectionPersistence: {
        write: (record, encoded, publication) =>
          store.write(record, encoded, publication).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                if (record.fact.kind === "edit-admission") stored.resolve()
                if (record.fact.kind === "unit-prepared") prepared.resolve()
                if (record.fact.kind === "finding-fate" && record.fact.fate === "retained") evaluated.resolve()
                if (
                  record.fact.kind === "finding-fate" &&
                  record.fact.fate === "discarded" &&
                  record.fact.reason === "publication-retired"
                )
                  retired.resolve()
              })
            )
          )
      }
    })
    const observation = await Effect.runPromise(adaptCodexDirectEvent(addEvent(root)))
    if (!observation) throw new Error("missing observation")
    const dispatch: ResidentReviewExecutionContext = {
      statePath: join(root, "consent"),
      userConfigPath: join(root, "absent-user.jsonc"),
      credential: null,
      controlled: {
        answers: Object.fromEntries(configuredRules.map((rule) => [rule.id, { _tag: "Probability", probability: 0.9 }]))
      }
    }
    expect((await Effect.runPromise(server.admit(observation, dispatch))).status).toBe("accepted")
    await stored.promise
    await prepared.promise
    await evaluated.promise
    await Effect.runPromise(server.whenIdle())
    const { records } = await readHistory()
    expect(
      records
        .filter((record) => ["recording-state", "edit-received", "edit-admission"].includes(record.fact.kind))
        .map((record) => record.fact.kind)
    ).toEqual(["recording-state", "edit-received", "edit-admission"])
    const received = records.find((record) => record.fact.kind === "edit-received")!
    expect(received.source.lifetime).toBe(server.lifetime)
    expect(received.scope.runtime).toBe("codex-cli")
    expect(received.fact).toEqual({
      kind: "edit-received",
      candidates: [{ position: 0, selection: { status: "not-evaluated" as const }, operation: "add", path: "type.ts" }]
    })
    expect(JSON.stringify(received)).not.toContain("OrderCount")
    expect(records.find((record) => record.fact.kind === "edit-admission")?.correlation).toEqual(received.correlation)
    await Effect.runPromise(server.whenIdle())
    const { records: preparedRecords } = await readHistory()
    const unit = preparedRecords.find((record) => record.fact.kind === "unit-prepared")
    expect(unit?.correlation.receiptId).toBe(received.correlation.receiptId)
    expect(unit?.correlation.unitId).toMatch(/^[a-f0-9]{64}$/)
    expect(unit?.fact).toMatchObject({ kind: "unit-prepared", declaration: "OrderCount", path: "type.ts" })
    const modelInput = preparedRecords.find((record) => record.fact.kind === "model-input")?.fact
    expect(modelInput?.kind).toBe("model-input")
    if (modelInput?.kind !== "model-input" || modelInput.payload.status !== "available")
      throw new Error("missing model input")
    expect(modelInput.payload.byteLength).toBe(Buffer.byteLength(modelInput.payload.encoded))
    expect(modelInput.payload.encoded).toContain("type OrderCount")
    expect(preparedRecords.find((record) => record.fact.kind === "validated-answers")?.fact).toMatchObject({
      kind: "validated-answers",
      answers: configuredRules.map((rule) => ({ ruleId: rule.id, probability: 0.9 }))
    })
    expect(preparedRecords.find((record) => record.fact.kind === "evaluation-outcome")?.fact).toEqual({
      kind: "evaluation-outcome",
      outcome: "findings"
    })
    const retained = preparedRecords.find((record) => record.fact.kind === "finding-fate")
    expect(retained?.fact).toMatchObject({
      fate: "retained",
      reason: "pending-advice",
      payload: { status: "available" }
    })
    await put(root, "type.ts", "type OrderCount = string;\n")
    await Effect.runPromise(server.collect(root, advicee(), dispatch))
    await retired.promise
    expect(await Effect.runPromise(server.pendingAdviceMetadata())).toHaveLength(0)
    const { records: retiredRecords } = await readHistory()
    const retirement = retiredRecords.find(
      (record) => record.fact.kind === "finding-fate" && record.fact.fate === "discarded"
    )
    expect(retirement?.fact).toMatchObject({ fate: "discarded", reason: "publication-retired" })
    if (retirement?.fact.kind !== "finding-fate" || retained?.fact.kind !== "finding-fate")
      throw new Error("missing fate evidence")
    expect(retirement.fact.adviceId).toBe(retained.fact.adviceId)
    expect(retirement.fact.payload).toEqual(retained.fact.payload)
    expect(retirement.correlation.evaluationId).toBe(retained.correlation.evaluationId)
    expect(retiredRecords.filter((record) => record.fact.kind === "model-input")).toHaveLength(1)
    await writeFile(
      config,
      JSON.stringify({ version: 1, rules: connectDefaultRuleFixture(root), sessionInspection: false })
    )
    await Effect.runPromise(server.admit(observation, dispatch))
    await Effect.runPromise(server.whenIdle())
    await Effect.runPromise(server.close)
    const { records: history } = await readHistory()
    expect(history.filter((record) => record.fact.kind === "edit-received")).toHaveLength(1)
  })
})
