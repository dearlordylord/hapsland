import { ReviewControlError } from "@hapsland/resident-runtime/resident/review-controls"
import { runClient } from "@hapsland/build-tooling/test-support/client-runtime"
import { nativeDeferred as deferred } from "@hapsland/build-tooling/test-support/native-deferred"
import { reviewControlsLayer } from "@hapsland/build-tooling/test-support/review-controls"
import { describe, expect, it } from "vitest"
import * as Effect from "effect/Effect"
import { join } from "node:path"
import { readFileSync, writeFileSync } from "node:fs"
import { connect } from "node:net"
import { adaptClaudeDirectEvent } from "@hapsland/native-observation/direct-event/adapter"
import type { DirectObservation } from "@hapsland/native-observation/direct-event/observation"
import { makeReviewGitFixture as makeGitFixture, put } from "@hapsland/build-tooling/test-support/test-fixtures"
import { configuredRules } from "@hapsland/build-tooling/test-support/default-rules"
import { residentPaths } from "@hapsland/resident-transport/resident/paths"
import { acquireResidentFixture, type ResidentRuntime as ResidentServer } from "./runtime-fixture.ts"
import {
  admitAndCollectEffect as admitAndCollect,
  residentRequestEffect as residentRequest
} from "@hapsland/resident-transport/resident/client"
import { monotonicNow } from "@hapsland/resident-transport/resident/hook-clock"
import {
  encodeCurrentResidentRequest,
  type ResidentReviewExecutionContext,
  type ResidentRequest,
  type ResidentResponse
} from "@hapsland/resident-transport/resident/protocol"

const fixture = async () => {
  const root = await makeGitFixture()
  const userConfigPath = join(root, "user.jsonc")
  const feedback = (mode: string) =>
    writeFileSync(userConfigPath, JSON.stringify({ version: 1, claudeFeedbackMode: mode }))
  feedback("advisory")
  const observation = async (
    toolUseId = "first",
    sessionId = "session",
    subagentId: string | null = null,
    source?: string
  ): Promise<DirectObservation> => {
    const content = source ?? `type ${toolUseId}Count = number\n`
    const path = await put(root, `${toolUseId}.ts`, content)
    const { observation: value } = await Effect.runPromise(
      adaptClaudeDirectEvent({
        hook_event_name: "PostToolUse",
        tool_name: "Write",
        cwd: root,
        session_id: sessionId,
        tool_use_id: toolUseId,
        ...(subagentId === null ? {} : { agent_id: subagentId }),
        tool_input: { file_path: path, content },
        tool_response: { filePath: path, content, originalFile: null, userModified: false }
      })
    )
    if (value === undefined) throw new Error("expected observation")
    return value
  }
  const dispatch: ResidentReviewExecutionContext = {
    statePath: join(root, "consent"),
    userConfigPath,
    credential: null,
    controlled: {
      answers: Object.fromEntries(
        configuredRules.map((rule) => [
          rule.id,
          { _tag: "Probability", probability: rule.id === "bare_domain_value" ? 0.9 : 0 }
        ])
      )
    }
  }
  return { root, feedback, observation, dispatch }
}
const permit = async (
  server: ResidentServer,
  observation: DirectObservation,
  userConfigPath = join(observation.root, "user.jsonc"),
  startedAt = monotonicNow() - 1
) => {
  expect(
    (
      await Effect.runPromise(
        server.handle({
          requestRoute: "shared",
          operation: "register-edit",
          lifetime: server.lifetime,
          root: observation.root,
          advicee: observation.advicee,
          userConfigPath,
          hostTimeoutMs: 15_000,
          startedAt
        })
      )
    ).status
  ).toBe("advanced")
}
// Delivery fixtures establish review readiness before starting the response deadline.
// The fresh collector admission creates no review work and cannot replace the finding's source.
const collectorObservation = (observation: DirectObservation): DirectObservation => {
  // This synthetic no-work admission has no native edit payload of its own.
  const { nativeMetadata: _nativeMetadata, ...base } = observation
  return {
    ...base,
    advicee: { ...observation.advicee, toolUseId: `${observation.advicee.toolUseId}-collector` },
    candidates: [{ operation: "delete", path: "collector.ts", addedLines: [] }]
  }
}

const admitReady = async (
  server: ResidentServer,
  observation: DirectObservation,
  dispatch: ResidentReviewExecutionContext
) => {
  await permit(server, observation)
  expect((await Effect.runPromise(server.admit(observation, dispatch, true, true))).status).toBe("accepted")
  await Effect.runPromise(server.whenIdle())
}
const request = (
  server: ResidentServer,
  observation: DirectObservation,
  dispatch: ResidentReviewExecutionContext,
  waitMs = 1_200
): Extract<ResidentRequest, { operation: "admit-and-collect" }> => ({
  requestRoute: "edit",
  operation: "admit-and-collect",
  lifetime: server.lifetime,
  observation,
  controlledWriter: true,
  composed: true,
  dispatch,
  waitMs
})
const send = (
  server: ResidentServer,
  observation: DirectObservation,
  dispatch: ResidentReviewExecutionContext,
  waitMs = 1_200
) => runClient(residentRequest(server.paths, request(server, observation, dispatch, waitMs), 2_500))
const ordinary = (server: ResidentServer, observation: DirectObservation, dispatch: ResidentReviewExecutionContext) =>
  Effect.runPromise(
    server.handle({
      requestRoute: "shared",
      operation: "collect",
      lifetime: server.lifetime,
      root: observation.root,
      advicee: observation.advicee,
      dispatch,
      composed: true
    })
  )
const text = (response: ResidentResponse) =>
  response.status === "advice"
    ? "reason" in response.output
      ? response.output.reason
      : response.output.hookSpecificOutput.additionalContext
    : ""

// All synchronous responses here cross the actual socket and final handoff barrier.
describe("registry-free Claude edit response", () => {
  it.each(["advisory", "block-current-findings"])("returns current %s feedback through one RPC", async (mode) => {
    const data = await fixture()
    data.feedback(mode)
    const observation = await data.observation()
    const server = await acquireResidentFixture(residentPaths(join(data.root, "runtime")))
    await Effect.runPromise(server.listen())
    try {
      await admitReady(server, observation, data.dispatch)
      expect(Effect.runSync(server.stats()).pendingFindingBatches).toBe(1)
      const collector = collectorObservation(observation)
      await permit(server, collector)
      const outcome = await runClient(admitAndCollect(collector, data.dispatch, monotonicNow() + 2_500, server.paths))
      expect(outcome.status).toBe("advice")
      if (outcome.status !== "advice") throw new Error("missing advice")
      expect(outcome.advice.output).toHaveProperty(mode === "advisory" ? "hookSpecificOutput" : "decision")
      expect(outcome).not.toHaveProperty("ticket")
      const wire = JSON.stringify(outcome.advice.output)
      expect(Buffer.byteLength(wire + "\n")).toBeLessThanOrEqual(10_240)
      expect(wire).toContain("firstCount")
      expect(Effect.runSync(server.accountingMetrics())).not.toHaveProperty("tickets")
    } finally {
      await Effect.runPromise(server.close)
    }
  })

  it.each(["clear", "no-work", "failure"])("returns quietly after %s without an aggregate outcome", async (kind) => {
    const data = await fixture()
    const observation = await data.observation(
      "first",
      "session",
      null,
      kind === "no-work" ? "const firstCount = 1\n" : undefined
    )
    const dispatch = {
      ...data.dispatch,
      controlled:
        kind === "failure"
          ? { failure: "controlled failure" }
          : {
              answers: Object.fromEntries(
                configuredRules.map((rule) => [rule.id, { _tag: "Probability", probability: 0 }])
              )
            }
    }
    const server = await acquireResidentFixture(residentPaths(join(data.root, "runtime")))
    await Effect.runPromise(server.listen())
    try {
      await admitReady(server, observation, dispatch)
      const collector = collectorObservation(observation)
      await permit(server, collector)
      expect(await send(server, collector, dispatch)).toEqual({ requestRoute: "edit", status: "empty" })
      await Effect.runPromise(server.whenIdle())
      expect(Effect.runSync(server.stats()).pendingFindingBatches).toBe(0)
    } finally {
      await Effect.runPromise(server.close)
    }
  })

  it("B's response includes A's still-current advice and keeps one exclusive delivery lease", async () => {
    const data = await fixture()
    const first = await data.observation()
    const second = collectorObservation(await data.observation("second"))
    const server = await acquireResidentFixture(residentPaths(join(data.root, "runtime")))
    await Effect.runPromise(server.listen())
    try {
      await permit(server, first)
      expect(
        (
          await Effect.runPromise(
            server.handle({
              requestRoute: "shared",
              operation: "admit",
              lifetime: server.lifetime,
              observation: first,
              controlledWriter: true,
              composed: true,
              dispatch: data.dispatch
            })
          )
        ).status
      ).toBe("accepted")
      await Effect.runPromise(server.whenIdle())
      expect(Effect.runSync(server.stats()).pendingFindingBatches).toBe(1)
      await permit(server, second)
      expect(Effect.runSync(server.stats()).pendingFindingBatches).toBe(1)
      const response = await send(server, second, data.dispatch)
      expect(response.status).toBe("advice")
      expect(text(response)).toContain("firstCount")
      expect(Effect.runSync(server.pendingAdviceMetadata()).find((item) => item.path === "first.ts")?.delivery).toBe(
        "leased-unacknowledged"
      )
      if (response.status !== "advice") throw new Error("missing advice")
      expect((await Effect.runPromise(server.beginComposedSubmission(response.token, "edit"))).status).toBe(
        "submitting"
      )
      expect((await Effect.runPromise(server.acknowledge(response.token))).status).toBe("acknowledged")
      expect((await Effect.runPromise(server.finalize(response.token))).status).toBe("finalized")
      expect((await Effect.runPromise(server.finalize(response.token))).status).toBe("empty")
      await Effect.runPromise(server.whenIdle())
      const later = await ordinary(server, second, data.dispatch)
      expect(text(later)).not.toContain("firstCount")
    } finally {
      await Effect.runPromise(server.close)
    }
  })

  it.each([
    { later: "no review work", reviewRunning: false, expected: { status: "empty", second: false } },
    { later: "a review still running", reviewRunning: true, expected: { status: "advice", second: true } }
  ])(
    "a later edit response with $later records a submitted finding's suppression once",
    async ({ reviewRunning, expected }) => {
      const data = await fixture()
      const configurationPath = join(data.root, ".hapsland.jsonc")
      writeFileSync(
        configurationPath,
        JSON.stringify({ ...JSON.parse(readFileSync(configurationPath, "utf8")), sessionInspection: true })
      )
      const entered = deferred()
      const release = deferred()
      const barrierRecorded = deferred()
      let holdEvaluation = false
      let suppressions = 0
      const server = await acquireResidentFixture(residentPaths(join(data.root, "runtime")), undefined, {
        reviewControls: reviewControlsLayer({
          beforeEvaluate: Effect.fn("NativeFixture.beforeEvaluate")(function* () {
            if (!holdEvaluation) return
            yield* entered.complete(undefined)
            yield* release.wait
          })
        }),
        inspectionPersistence: {
          write: (record) =>
            Effect.sync(() => {
              if (record.fact.kind === "finding-fate" && record.fact.reason === "collection-suppression") suppressions++
              if (record.fact.kind === "edit-received" && record.fact.candidates[0]?.path === "barrier.ts")
                barrierRecorded.resolve()
            })
        }
      })
      await Effect.runPromise(server.listen())
      try {
        const first = await data.observation()
        await admitReady(server, first, data.dispatch)
        const delivery = collectorObservation(first)
        await permit(server, delivery)
        const delivered = await send(server, delivery, data.dispatch)
        if (delivered.status !== "advice") throw new Error("missing first advice")
        expect((await Effect.runPromise(server.beginComposedSubmission(delivered.token, "edit"))).status).toBe(
          "submitting"
        )
        expect((await Effect.runPromise(server.acknowledge(delivered.token))).status).toBe("acknowledged")
        expect((await Effect.runPromise(server.finalize(delivered.token))).status).toBe("finalized")
        await Effect.runPromise(server.whenIdle())
        expect(suppressions).toBe(0)

        holdEvaluation = reviewRunning
        const second = await data.observation("second")
        const edit = reviewRunning ? second : collectorObservation(second)
        await permit(server, edit)
        const response = send(server, edit, data.dispatch, 2_000)
        if (reviewRunning) {
          await entered.promise
          await new Promise((resolve) => setTimeout(resolve, 300))
          release.resolve()
        }
        const collected = await response

        holdEvaluation = false
        await admitReady(server, await data.observation("barrier"), quietDispatch(data.dispatch))
        await barrierRecorded.promise
        expect({
          status: collected.status,
          first: text(collected).includes("firstCount"),
          second: text(collected).includes("secondCount"),
          suppressions
        }).toEqual({ ...expected, first: false, suppressions: 1 })
      } finally {
        release.resolve()
        await Effect.runPromise(server.close)
      }
    }
  )

  it.each(["session", "child"])("never collects another %s's advice", async (scope) => {
    const data = await fixture()
    const first = await data.observation()
    const other = data
    const second = await other.observation(
      "second",
      scope === "session" ? "other-session" : "session",
      scope === "child" ? "child" : null
    )
    const server = await acquireResidentFixture(residentPaths(join(data.root, "runtime")))
    await Effect.runPromise(server.listen())
    try {
      await permit(server, first)
      expect((await Effect.runPromise(server.admit(first, data.dispatch, true, true))).status).toBe("accepted")
      await Effect.runPromise(server.whenIdle())
      expect(Effect.runSync(server.pendingAdviceMetadata())).toHaveLength(1)
      await admitReady(server, second, other.dispatch)
      const collector = collectorObservation(second)
      await permit(server, collector)
      const response = await send(server, collector, other.dispatch)
      expect(text(response)).toContain("secondCount")
      expect(text(response)).not.toContain("firstCount")
      await Effect.runPromise(server.whenIdle())
      expect((await ordinary(server, first, data.dispatch)).status).toBe("advice")
    } finally {
      await Effect.runPromise(server.close)
    }
  })

  it("skips another root's edit without synchronous advice or blocking and preserves pending advice", async () => {
    const data = await fixture()
    const other = await fixture()
    data.feedback("block-current-findings")
    other.feedback("block-current-findings")
    const first = await data.observation()
    const second = await other.observation("second")
    const server = await acquireResidentFixture(residentPaths(join(data.root, "runtime")))
    await Effect.runPromise(server.listen())
    try {
      await admitReady(server, first, data.dispatch)
      expect(
        await Effect.runPromise(
          server.handle({
            requestRoute: "shared",
            operation: "register-edit",
            lifetime: server.lifetime,
            root: second.root,
            advicee: second.advicee,
            userConfigPath: join(other.root, "user.jsonc"),
            hostTimeoutMs: 15_000,
            startedAt: monotonicNow()
          })
        )
      ).toEqual({ status: "skipped-other-root" })
      expect(await send(server, second, other.dispatch)).toEqual({ requestRoute: "edit", status: "skipped-other-root" })
      expect(Effect.runSync(server.pendingAdviceMetadata())).toMatchObject([
        { path: "first.ts", delivery: "available" }
      ])
      const pending = await ordinary(server, first, data.dispatch)
      expect(pending.status).toBe("advice")
      expect(text(pending)).toContain("firstCount")
    } finally {
      await Effect.runPromise(server.close)
    }
  })

  it("concurrent response attempts freeze opt-in independently and compete for a common lease", async () => {
    const data = await fixture()
    const first = await data.observation()
    const second = await data.observation("second")
    const entered = deferred()
    const release = deferred()
    let evaluated = false
    const server = await acquireResidentFixture(residentPaths(join(data.root, "runtime")), undefined, {
      reviewControls: reviewControlsLayer({
        beforeEvaluate: Effect.fn("NativeFixture.beforeEvaluate")(function* () {
          if (!evaluated) {
            evaluated = true
            yield* entered.complete(undefined)
          }
          yield* release.wait
        })
      })
    })
    await Effect.runPromise(server.listen())
    try {
      await permit(server, first)
      const a = send(server, first, data.dispatch)
      await entered.promise
      const blockingUser = join(data.root, "blocking-user.jsonc")
      writeFileSync(blockingUser, JSON.stringify({ version: 1, claudeFeedbackMode: "block-current-findings" }))
      await permit(server, second, blockingUser)
      const b = send(server, second, { ...data.dispatch, userConfigPath: blockingUser })
      release.resolve()
      const responses = await Promise.all([a, b])
      if (responses[0]?.status === "advice") expect(responses[0].output).toHaveProperty("hookSpecificOutput")
      if (responses[1]?.status === "advice") {
        if (text(responses[1]).includes("second.ts")) expect(responses[1].output).toHaveProperty("decision", "block")
        else expect(responses[1].output).toHaveProperty("hookSpecificOutput")
      }
      // A bounded edit wait can finish before both evaluations; work that
      // misses that response must remain available through the common lease.
      await Effect.runPromise(server.whenIdle())
      const remaining = await ordinary(server, second, data.dispatch)
      if (remaining.status === "advice") {
        // Shared collection has no frozen edit-response authority.
        expect(remaining.output).toHaveProperty("hookSpecificOutput")
      }
      expect(
        [...responses, remaining]
          .filter((response) => response.status === "advice")
          .reduce((n, response) => n + (response.status === "advice" ? response.findingCount : 0), 0)
      ).toBe(2)
    } finally {
      release.resolve()
      await Effect.runPromise(server.close)
    }
  })

  it.each(["opt-in", "revoke", "project-narrowing", "source", "rotate", "suspend", "expiry", "round-closed"])(
    "keeps edit settings while rechecking %s at final handoff",
    async (change) => {
      const data = await fixture()
      const observation = await data.observation()
      if (change === "revoke" || change === "project-narrowing") data.feedback("block-current-findings")
      const statePath = join(data.root, "credential-state.json")
      writeFileSync(statePath, JSON.stringify({ version: 1, generation: 1, savedUseSuspended: false }))
      const dispatch: ResidentReviewExecutionContext =
        change === "rotate" || change === "suspend"
          ? {
              ...data.dispatch,
              credential: {
                name: "TYPESAFE_API_KEY",
                environmentValue: "synthetic-test-value",

                generation: 1,
                statePath
              },
              controlled: { ...data.dispatch.controlled, requireCredential: true }
            }
          : data.dispatch
      let enabled = false
      let now = 1_000
      const server = await acquireResidentFixture(residentPaths(join(data.root, "runtime")), () => now, {
        reviewControls: reviewControlsLayer({
          beforeResponseHandoff: Effect.fn("NativeFixture.beforeResponseHandoff")(function* () {
            if (!enabled) return
            if (change === "opt-in") data.feedback("block-current-findings")
            if (change === "revoke") data.feedback("advisory")
            if (change === "project-narrowing")
              writeFileSync(
                join(data.root, ".hapsland.jsonc"),
                JSON.stringify({ version: 1, claudeFeedbackMode: "advisory" })
              )
            if (change === "source") writeFileSync(join(data.root, "first.ts"), "type firstCount = string\n")
            if (change === "rotate" || change === "suspend")
              writeFileSync(
                statePath,
                JSON.stringify({
                  version: 1,
                  generation: change === "rotate" ? 2 : 1,
                  savedUseSuspended: change === "suspend"
                })
              )
            if (change === "expiry") now += 600_000
            if (change === "round-closed") {
              yield* server
                .handle({
                  requestRoute: "shared",
                  operation: "begin-stop",
                  lifetime: server.lifetime,
                  root: data.root,
                  advicee: observation.advicee,
                  token: "close"
                })
                .pipe(Effect.mapError(() => new ReviewControlError({ phase: "beforeResponseHandoff" })))
              yield* server
                .handle({
                  requestRoute: "shared",
                  operation: "finish-stop",
                  lifetime: server.lifetime,
                  root: data.root,
                  advicee: observation.advicee,
                  token: "close",
                  close: true
                })
                .pipe(Effect.mapError(() => new ReviewControlError({ phase: "beforeResponseHandoff" })))
            }
          })
        })
      })
      await Effect.runPromise(server.listen())
      try {
        await admitReady(server, observation, dispatch)
        expect(Effect.runSync(server.stats()).pendingFindingBatches).toBe(1)
        const collector = collectorObservation(observation)
        await permit(server, collector)
        enabled = true
        const response = await send(server, collector, dispatch)
        if (change === "opt-in" || change === "revoke" || change === "project-narrowing") {
          expect(response.status).toBe("advice")
          if (response.status === "advice") {
            if (change === "opt-in") expect(response.output).toHaveProperty("hookSpecificOutput")
            else expect(response.output).toHaveProperty("decision", "block")
          }
        } else {
          expect(response.status).not.toBe("advice")
          if (change === "rotate" || change === "suspend")
            expect(response).toMatchObject({ status: "unavailable", reason: "credential" })
          if (change === "expiry") expect(response).toMatchObject({ status: "unavailable", reason: "expired" })
          if (change === "round-closed") expect(response).toMatchObject({ status: "unavailable", reason: "lost" })
        }
      } finally {
        await Effect.runPromise(server.close)
      }
    }
  )

  it("checks B's collector credentials even when selected advice belongs to still-authorized A", async () => {
    const data = await fixture()
    const first = await data.observation()
    const second = collectorObservation(await data.observation("second"))
    const credential = (name: string): ResidentReviewExecutionContext => {
      const statePath = join(data.root, `${name}-credentials.json`)
      writeFileSync(statePath, JSON.stringify({ version: 1, generation: 1, savedUseSuspended: false }))
      return {
        ...data.dispatch,
        credential: {
          name: "TYPESAFE_API_KEY",
          environmentValue: "synthetic-test-value",

          generation: 1,
          statePath
        },
        controlled: { ...data.dispatch.controlled, requireCredential: true }
      }
    }
    const a = credential("a")
    const b = credential("b")
    let gated = false
    const server = await acquireResidentFixture(residentPaths(join(data.root, "runtime")), undefined, {
      reviewControls: reviewControlsLayer({
        beforeResponseHandoff: Effect.fn("NativeFixture.beforeResponseHandoff")(function* () {
          if (gated && b.credential !== null)
            writeFileSync(
              b.credential.statePath,
              JSON.stringify({ version: 1, generation: 2, savedUseSuspended: false })
            )
        })
      })
    })
    await Effect.runPromise(server.listen())
    try {
      await permit(server, first)
      expect((await Effect.runPromise(server.admit(first, a, true, true))).status).toBe("accepted")
      await Effect.runPromise(server.whenIdle())
      await permit(server, second)
      gated = true
      expect(await send(server, second, b)).toMatchObject({ status: "unavailable", reason: "credential" })
      expect(Effect.runSync(server.pendingAdviceMetadata()).find((item) => item.path === "first.ts")?.delivery).toBe(
        "available"
      )
      expect(
        a.credential === null ? undefined : JSON.parse(readFileSync(a.credential.statePath, "utf8")).generation
      ).toBe(1)
    } finally {
      await Effect.runPromise(server.close)
    }
  })

  it("a request timeout leaves resident work running for later collection", async () => {
    const data = await fixture()
    const observation = await data.observation()
    const entered = deferred()
    const release = deferred()
    const server = await acquireResidentFixture(residentPaths(join(data.root, "runtime")), undefined, {
      reviewControls: reviewControlsLayer({
        beforeEvaluate: Effect.fn("NativeFixture.beforeEvaluate")(function* () {
          yield* entered.complete(undefined)
          yield* release.wait
        })
      })
    })
    await Effect.runPromise(server.listen())
    try {
      await permit(server, observation)
      const response = send(server, observation, data.dispatch, 20)
      await entered.promise
      expect(await response).toMatchObject({ status: "pending" })
      expect(Effect.runSync(server.stats()).running).toBeGreaterThan(0)
      release.resolve()
      await Effect.runPromise(server.whenIdle())
      expect((await ordinary(server, observation, data.dispatch)).status).toBe("advice")
    } finally {
      release.resolve()
      await Effect.runPromise(server.close)
    }
  })

  it("disconnect while review is running leaves that review resident-owned", async () => {
    const data = await fixture()
    const observation = await data.observation()
    const entered = deferred()
    const release = deferred()
    const server = await acquireResidentFixture(residentPaths(join(data.root, "runtime")), undefined, {
      reviewControls: reviewControlsLayer({
        beforeEvaluate: Effect.fn("NativeFixture.beforeEvaluate")(function* () {
          yield* entered.complete(undefined)
          yield* release.wait
        })
      })
    })
    await Effect.runPromise(server.listen())
    try {
      await permit(server, observation)
      const socket = connect(server.paths.socket)
      socket.on("error", () => undefined)
      socket.once("connect", () =>
        socket.write(encodeCurrentResidentRequest(request(server, observation, data.dispatch)) + "\n")
      )
      await entered.promise
      const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()))
      socket.destroy()
      await closed
      await runClient(residentRequest(server.paths, { requestRoute: "shared", operation: "hello" }))
      expect(Effect.runSync(server.stats()).running).toBeGreaterThan(0)
      release.resolve()
      await Effect.runPromise(server.whenIdle())
      expect((await ordinary(server, observation, data.dispatch)).status).toBe("advice")
    } finally {
      release.resolve()
      await Effect.runPromise(server.close)
    }
  })

  it("disconnect during revalidation releases the provisional lease without cancelling review", async () => {
    const data = await fixture()
    const first = await data.observation()
    const second = await data.observation("second")
    const entered = deferred()
    const release = deferred()
    let pause = true
    const server = await acquireResidentFixture(residentPaths(join(data.root, "runtime")), undefined, {
      reviewControls: reviewControlsLayer({
        beforeSelection: Effect.fn("NativeFixture.beforeSelection")(function* () {
          if (pause) {
            yield* entered.complete(undefined)
            yield* release.wait
          }
        })
      })
    })
    await Effect.runPromise(server.listen())
    try {
      await permit(server, first)
      const socket = connect(server.paths.socket)
      socket.on("error", () => undefined)
      socket.once("connect", () =>
        socket.write(encodeCurrentResidentRequest(request(server, first, data.dispatch)) + "\n")
      )
      await entered.promise
      const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()))
      socket.destroy()
      await closed
      pause = false
      release.resolve()
      await Effect.runPromise(server.whenIdle())
      await permit(server, second)
      const response = await send(server, second, data.dispatch)
      expect(response.status).toBe("advice")
      expect(text(response)).toContain("firstCount")
    } finally {
      release.resolve()
      await Effect.runPromise(server.close)
    }
  })

  it("disconnect at final handoff releases a selected lease for another collector", async () => {
    const data = await fixture()
    const observation = await data.observation()
    const entered = deferred()
    const release = deferred()
    let gated = false
    const server = await acquireResidentFixture(residentPaths(join(data.root, "runtime")), undefined, {
      reviewControls: reviewControlsLayer({
        beforeResponseHandoff: Effect.fn("NativeFixture.beforeResponseHandoff")(function* () {
          if (gated) {
            yield* entered.complete(undefined)
            yield* release.wait
          }
        })
      })
    })
    await Effect.runPromise(server.listen())
    try {
      await permit(server, observation)
      gated = true
      const socket = connect(server.paths.socket)
      socket.on("error", () => undefined)
      socket.once("connect", () =>
        socket.write(encodeCurrentResidentRequest(request(server, observation, data.dispatch)) + "\n")
      )
      await entered.promise
      expect(Effect.runSync(server.pendingAdviceMetadata())[0]?.delivery).toBe("leased-unacknowledged")
      const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()))
      socket.destroy()
      await closed
      // A subsequent socket response also fences processing of the close event.
      gated = false
      await runClient(residentRequest(server.paths, { requestRoute: "shared", operation: "hello" }))
      expect(Effect.runSync(server.pendingAdviceMetadata())[0]?.delivery).toBe("available")
      expect((await ordinary(server, observation, data.dispatch)).status).toBe("advice")
    } finally {
      release.resolve()
      await Effect.runPromise(server.close)
    }
  })

  it("a replacement resident cannot continue a previous response attempt", async () => {
    const data = await fixture()
    const observation = await data.observation()
    const paths = residentPaths(join(data.root, "runtime"))
    const previous = await acquireResidentFixture(paths)
    await Effect.runPromise(previous.listen())
    const oldRequest = request(previous, observation, data.dispatch)
    await Effect.runPromise(previous.close)
    const replacement = await acquireResidentFixture(paths)
    await Effect.runPromise(replacement.listen())
    try {
      expect(await runClient(residentRequest(paths, oldRequest))).toMatchObject({
        status: "unavailable",
        reason: "lost"
      })
      expect(Effect.runSync(replacement.stats()).queued).toBe(0)
      expect(Effect.runSync(replacement.stats()).running).toBe(0)
    } finally {
      await Effect.runPromise(replacement.close)
    }
  })

  it("settled quiet RPCs retain no authority that prevents lifetime cleanup", async () => {
    const data = await fixture()
    const observation = await data.observation()
    const server = await acquireResidentFixture(residentPaths(join(data.root, "runtime")))
    await Effect.runPromise(server.listen())
    const dispatch = {
      ...data.dispatch,
      controlled: {
        answers: Object.fromEntries(configuredRules.map((rule) => [rule.id, { _tag: "Probability", probability: 0 }]))
      }
    }
    try {
      await admitReady(server, observation, dispatch)
      const collector = collectorObservation(observation)
      await permit(server, collector)
      expect(await send(server, collector, dispatch)).toMatchObject({ status: "empty" })
      await Effect.runPromise(server.whenIdle())
      await Effect.runPromise(
        server.handle({
          requestRoute: "shared",
          operation: "begin-stop",
          lifetime: server.lifetime,
          root: data.root,
          advicee: observation.advicee,
          token: "settled"
        })
      )
      await Effect.runPromise(
        server.handle({
          requestRoute: "shared",
          operation: "finish-stop",
          lifetime: server.lifetime,
          root: data.root,
          advicee: observation.advicee,
          token: "settled",
          close: true
        })
      )
      expect(Effect.runSync(server.cleanup())).toBe("cleaned")
      expect(Effect.runSync(server.stats())).toMatchObject({
        retainedBytes: 0,
        currentWork: 0,
        pendingEvaluations: 0,
        pendingAdvice: 0
      })
    } finally {
      await Effect.runPromise(server.close)
    }
  })

  it("binds admission to the native tool permit and original resident lifetime", async () => {
    const data = await fixture()
    const observation = await data.observation("first", "session", null, "const firstCount = 1\n")
    const server = await acquireResidentFixture(residentPaths(join(data.root, "runtime")))
    await Effect.runPromise(server.listen())
    try {
      await permit(server, observation)
      if (observation.advicee.agentRuntime !== "claude-code") throw new Error("expected Claude observation")
      const { nativeMetadata: _nativeMetadata, ...synthetic } = observation
      for (const mismatched of [
        { ...synthetic, advicee: { ...observation.advicee, toolUseId: "wrong" } },
        { ...synthetic, advicee: { ...observation.advicee, sessionId: "wrong" } },
        { ...synthetic, advicee: { ...observation.advicee, subagentId: "wrong" } },
        { ...synthetic, root: join(data.root, "other-root") }
      ])
        expect((await send(server, mismatched, data.dispatch)).status).toBe("rejected-stale")
      expect(
        await runClient(
          residentRequest(server.paths, {
            ...request(server, observation, data.dispatch),
            lifetime: "previous-lifetime"
          })
        )
      ).toMatchObject({ status: "unavailable", reason: "lost" })
      expect(Effect.runSync(server.stats()).running).toBe(0)
      expect((await send(server, observation, data.dispatch)).status).toBe("empty")
      expect((await send(server, observation, data.dispatch)).status).toBe("rejected-stale")
      expect(readFileSync(join(data.root, "first.ts"), "utf8")).toContain("firstCount")
    } finally {
      await Effect.runPromise(server.close)
    }
  })
})

const quietDispatch = (dispatch: ResidentReviewExecutionContext): ResidentReviewExecutionContext => ({
  ...dispatch,
  controlled: {
    answers: Object.fromEntries(configuredRules.map((rule) => [rule.id, { _tag: "Probability", probability: 0 }]))
  }
})
const withVersion = (observation: DirectObservation, agentRuntimeVersion: string): DirectObservation =>
  observation.advicee.agentRuntime === "claude-code"
    ? { ...observation, advicee: { ...observation.advicee, agentRuntimeVersion } }
    : observation

const postEditWorkState = (
  server: ResidentServer,
  observation: DirectObservation,
  dispatch: ResidentReviewExecutionContext
) =>
  Effect.runPromise(
    server.handle({
      requestRoute: "shared",
      operation: "collect",
      lifetime: server.lifetime,
      root: observation.root,
      advicee: observation.advicee,
      dispatch,
      composed: true,
      reportWorkState: true
    })
  )

describe("abandoned pre-edit permits at Claude Stop", () => {
  const stopBoundary = (
    server: ResidentServer,
    observation: DirectObservation,
    operation: "begin-stop" | "finish-stop",
    token: string
  ) =>
    Effect.runPromise(
      server.handle({
        requestRoute: "shared",
        operation,
        lifetime: server.lifetime,
        root: observation.root,
        advicee: observation.advicee,
        token,
        ...(operation === "finish-stop" ? { close: true } : {})
      })
    )
  const finishPoll = (
    server: ResidentServer,
    observation: DirectObservation,
    dispatch: ResidentReviewExecutionContext,
    token: string
  ) =>
    Effect.runPromise(
      server.handle({
        requestRoute: "shared",
        operation: "collect",
        lifetime: server.lifetime,
        root: observation.root,
        advicee: observation.advicee,
        dispatch,
        mode: "turn-end",
        composed: true,
        finish: { token, deadlineReached: false }
      })
    )
  it.each([
    ["finishes without waiting on", "2.1.218", "empty"],
    ["keeps waiting on", "2.1.68", "pending"]
  ] as const)("main-thread Stop %s a denied edit's permit (Claude %s)", async (_, version, status) => {
    const data = await fixture()
    const dispatch = quietDispatch(data.dispatch)
    const edited = withVersion(await data.observation("edited"), version)
    const denied = withVersion(await data.observation("denied"), version)
    const server = await acquireResidentFixture(residentPaths(join(data.root, "runtime")))
    try {
      await admitReady(server, edited, dispatch)
      await permit(server, denied)
      expect((await stopBoundary(server, edited, "begin-stop", "stop")).status).toBe("advanced")
      expect((await finishPoll(server, edited, dispatch, "stop")).status).toBe(status)
    } finally {
      await Effect.runPromise(server.close)
    }
  })

  it.each([
    ["retires", "2.1.218", "empty"],
    ["keeps", "2.1.68", "pending"]
  ] as const)("a main-thread Stop answered busy %s a denied edit's permit (Claude %s)", async (_, version, status) => {
    const data = await fixture()
    const dispatch = quietDispatch(data.dispatch)
    const denied = withVersion(await data.observation("denied"), version)
    const later = withVersion(await data.observation("later"), version)
    const server = await acquireResidentFixture(residentPaths(join(data.root, "runtime")))
    try {
      await permit(server, denied)
      expect((await stopBoundary(server, denied, "begin-stop", "stop")).status).toBe("busy")
      await admitReady(server, later, dispatch)
      expect((await postEditWorkState(server, later, dispatch)).status).toBe(status)
    } finally {
      await Effect.runPromise(server.close)
    }
  })

  it("main-thread Stop keeps a subagent's permit for its edit still in flight", async () => {
    const data = await fixture()
    const dispatch = quietDispatch(data.dispatch)
    const edited = await data.observation("edited")
    const denied = await data.observation("denied")
    const child = await data.observation("child-edit", "session", "child")
    const server = await acquireResidentFixture(residentPaths(join(data.root, "runtime")))
    try {
      await admitReady(server, edited, dispatch)
      await permit(server, denied)
      await permit(server, child)
      expect((await stopBoundary(server, edited, "begin-stop", "stop")).status).toBe("advanced")
      expect((await finishPoll(server, edited, dispatch, "stop")).status).toBe("empty")
      await stopBoundary(server, edited, "finish-stop", "stop")
      expect((await Effect.runPromise(server.admit(child, dispatch, true, true))).status).toBe("accepted")
    } finally {
      await Effect.runPromise(server.close)
    }
  })
})

// Claude Code 2.1.335 and later fire Interrupt, and no Stop, when the user denies an edit or
// presses Esc at its permission prompt. The hook input names the session but no tool call.
describe("abandoned pre-edit permits at a Claude Code interrupt", () => {
  const claude = async (observation: Promise<DirectObservation>) => withVersion(await observation, "2.1.357")
  const interrupt = (server: ResidentServer, interrupted: DirectObservation, startedAt = monotonicNow()) =>
    Effect.runPromise(
      server.handle({
        requestRoute: "shared",
        operation: "retire-finish-permits",
        lifetime: server.lifetime,
        root: interrupted.root,
        advicee: { ...interrupted.advicee, toolUseId: "delivery-opportunity" },
        startedAt
      })
    )

  it.each([
    ["waits on", false, "pending"],
    ["no longer waits on", true, "empty"]
  ] as const)("a later edit %s a denied edit's permit (interrupted: %s)", async (_, interrupted, status) => {
    const data = await fixture()
    const dispatch = quietDispatch(data.dispatch)
    const denied = await claude(data.observation("denied"))
    const later = await claude(data.observation("later"))
    const server = await acquireResidentFixture(residentPaths(join(data.root, "runtime")))
    try {
      await permit(server, denied)
      if (interrupted) expect((await interrupt(server, denied)).status).toBe("advanced")
      await admitReady(server, later, dispatch)
      expect((await postEditWorkState(server, later, dispatch)).status).toBe(status)
    } finally {
      await Effect.runPromise(server.close)
    }
  })

  // On a loaded machine the next turn's pre-edit hook can register while the interrupt hook
  // is still resolving its root, so the interrupt reaches the resident after that registration.
  it("a late interrupt retires the interrupted turn's permit and keeps the next turn's", async () => {
    const data = await fixture()
    const dispatch = quietDispatch(data.dispatch)
    const denied = await claude(data.observation("denied"))
    const next = await claude(data.observation("next"))
    const server = await acquireResidentFixture(residentPaths(join(data.root, "runtime")))
    try {
      const interruptStartedAt = monotonicNow() - 10
      await permit(server, denied, undefined, interruptStartedAt - 10)
      await permit(server, next, undefined, interruptStartedAt + 5)
      expect((await interrupt(server, denied, interruptStartedAt)).status).toBe("advanced")
      expect((await Effect.runPromise(server.admit(next, dispatch, true, true))).status).toBe("accepted")
      await Effect.runPromise(server.whenIdle())
      expect((await postEditWorkState(server, next, dispatch)).status).toBe("empty")
    } finally {
      await Effect.runPromise(server.close)
    }
  })

  it("an interrupt keeps a subagent's permit for its edit still in flight", async () => {
    const data = await fixture()
    const dispatch = quietDispatch(data.dispatch)
    const denied = await claude(data.observation("denied"))
    const child = await claude(data.observation("child-edit", "session", "child"))
    const server = await acquireResidentFixture(residentPaths(join(data.root, "runtime")))
    try {
      await permit(server, denied)
      await permit(server, child)
      expect((await interrupt(server, denied)).status).toBe("advanced")
      expect((await Effect.runPromise(server.admit(child, dispatch, true, true))).status).toBe("accepted")
    } finally {
      await Effect.runPromise(server.close)
    }
  })
})
