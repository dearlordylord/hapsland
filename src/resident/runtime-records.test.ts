import { reviewServiceIdentity } from "@hapsland/review-definition/review-providers/catalog"
import { describe, expect, it } from "@effect/vitest"
import { Cause, Effect } from "effect"
import {
  freezeInput,
  freezeRules,
  semanticIdentity,
  type PreparedReviewUnit
} from "@hapsland/review-definition/direct-event/model"
import { advicee } from "@hapsland/build-tooling/test-support/test-fixtures"
import { TYPE_INPUT_CONTRACT } from "@hapsland/review-definition/rules/targets"
import { makeResidentState, MAX_PARTITION_IDENTITIES } from "@hapsland/resident-runtime/resident/capacity"
import { MAX_REGISTRATION_REFUSALS } from "@hapsland/resident-runtime/resident/composed-delivery"
import { monotonicNow } from "@hapsland/resident-transport/resident/hook-clock"
import { EDIT_PERMIT_EXPIRY_MS } from "@hapsland/runtime-environment/runtime/hook-catalog"

it.effect("bounds connection leases and fences foreign and duplicate release", () =>
  Effect.gen(function* () {
    const owner = yield* makeResidentState(undefined, "same-lifetime")
    const foreign = yield* makeResidentState(undefined, "same-lifetime")
    const read = owner.runtime.snapshot()
    const initial = yield* read
    expect(initial.connections).toBe(0)
    const connection = (yield* owner.runtime.openConnection(1))!
    const other = (yield* foreign.runtime.openConnection(1))!
    expect(Object.isFrozen(connection)).toBe(true)
    expect(yield* owner.runtime.openConnection(1)).toBeUndefined()
    expect(yield* owner.runtime.releaseConnection(other)).toBe(false)
    expect((yield* read).connections).toBe(1)
    expect(initial.connections).toBe(0)
    expect(yield* owner.runtime.releaseConnection(connection)).toBe(true)
    expect(yield* owner.runtime.releaseConnection(connection)).toBe(false)
    expect((yield* read).connections).toBe(0)
    expect((yield* foreign.runtime.snapshot()).connections).toBe(1)
  })
)

it.effect("publishes canonical cleanup and retirement together", () =>
  Effect.gen(function* () {
    const owner = yield* makeResidentState()
    const outcome = yield* owner.runtime.cleanup(() => 10)
    expect(outcome).toBe("cleaned")
    expect((yield* owner.runtime.snapshot()).lifecycle).toBe("retiring")
    expect((yield* owner.canonicalProjection()).dispatch.closed).toBe(true)
    expect(yield* owner.runtime.scheduleRetirement()).toBe(true)
    expect(yield* owner.runtime.scheduleRetirement()).toBe(false)
    expect(yield* owner.runtime.cleanup(() => 10)).toBe("busy")
  })
)

it.effect("busy ownership does not retire the runtime or release reservations", () =>
  Effect.gen(function* () {
    const owner = yield* makeResidentState()
    const reservation = (yield* owner.reserve("fixture", 10, "preparation"))!
    const before = yield* owner.canonicalProjection()
    const outcome = yield* owner.runtime.cleanup(() => 10)
    expect(outcome).toBe("busy")
    expect(yield* owner.canonicalProjection()).toEqual(before)
    expect((yield* owner.runtime.snapshot()).lifecycle).toBe("active")
    expect((yield* owner.snapshot()).bytes).toBe(10)
    expect(yield* owner.runtime.scheduleRetirement()).toBe(false)
    expect(yield* owner.release(reservation)).toBe(true)
    expect(yield* owner.runtime.cleanup(() => 10)).toBe("cleaned")
  })
)

it.effect("keeps connection ownership and immutable statistics through physical cleanup", () =>
  Effect.gen(function* () {
    const owner = yield* makeResidentState()
    const connection = (yield* owner.runtime.openConnection(2))!
    const snapshot = yield* owner.runtime.snapshot()
    expect(Object.isFrozen(snapshot)).toBe(true)
    const reservation = (yield* owner.reserve("fixture", 20, "preparation"))!
    yield* owner.runtime.observePreparedReviewUnits(3)
    yield* owner.runtime.rejectCapacity()
    expect(yield* owner.runtime.nextAuthoritySequence()).toBe(1)
    expect(yield* owner.runtime.nextAuthoritySequence()).toBe(2)
    expect(snapshot.peakLedgerBytes).toBe(0)
    yield* owner.release(reservation)
    yield* owner.runtime.close()
    yield* owner.clear()
    expect(yield* owner.runtime.snapshot()).toMatchObject({
      lifecycle: "closed",
      connections: 1,
      rejectedCapacity: 1,
      peakLedgerBytes: 20,
      maxMaterializedPreparedReviewUnits: 3
    })
    expect(yield* owner.runtime.releaseConnection(connection)).toBe(true)
    expect((yield* owner.runtime.snapshot()).connections).toBe(0)
  })
)

it.effect("two connected clients keep cleanup busy until one physically closes", () =>
  Effect.gen(function* () {
    const owner = yield* makeResidentState()
    const first = (yield* owner.runtime.openConnection(2))!
    yield* owner.runtime.openConnection(2)
    expect(yield* owner.runtime.cleanup(() => 10)).toBe("busy")
    yield* owner.runtime.releaseConnection(first)
    expect(yield* owner.runtime.cleanup(() => 10)).toBe("cleaned")
  })
)

it.effect("records transient reservation peaks without a server sampling checkpoint", () =>
  Effect.gen(function* () {
    const owner = yield* makeResidentState()
    const capture = (yield* owner.reserve("capture", 128, "preparation"))!
    expect((yield* owner.runtime.snapshot()).peakLedgerBytes).toBe(128)
    expect(yield* owner.resize(capture, 5)).toEqual({ status: "resized" })
    const concurrent = (yield* owner.reserve("other", 200, "preparation"))!
    expect((yield* owner.runtime.snapshot()).peakLedgerBytes).toBe(205)
    yield* owner.release(capture)
    yield* owner.release(concurrent)
    expect((yield* owner.snapshot()).bytes).toBe(0)
    expect(yield* owner.reserve("other", 1_000_000_000, "preparation")).toBeUndefined()
    expect(yield* owner.resize(concurrent, 1_000)).not.toEqual({ status: "resized" })
    yield* owner.clear()
    expect((yield* owner.runtime.snapshot()).peakLedgerBytes).toBe(205)
  })
)

const cacheFixture = Effect.gen(function* () {
  const owner = yield* makeResidentState()
  const declaration = {
    id: "count.ts::Count",
    kind: "type-alias" as const,
    name: "Count",
    source: "type Count = number",
    sourceHash: "source"
  }
  const input = freezeInput({
    reviewServiceIdentity: reviewServiceIdentity({ provider: "jev" }),
    contract: TYPE_INPUT_CONTRACT,
    completeness: "complete",
    path: "count.ts",
    declaration,
    unit: { root: { artifact: declaration, references: [] } },
    rules: freezeRules([]),
    interpretation: "probability-strictly-greater-than-threshold"
  })
  const prepared: PreparedReviewUnit = {
    root: "/fixture",
    advicee: advicee(),
    input,
    identity: semanticIdentity(input)
  }
  const reuse = owner.reuse(() => 10)
  const key = reuse.key("agent", prepared)
  const evaluation = { prepared, findings: [] }
  expect(yield* reuse.put("agent", key, evaluation)).toBe(true)
  return { owner, reuse, key, evaluation }
})

it.effect("retires the cached payload and its reservation with canonical cleanup", () =>
  Effect.gen(function* () {
    const { owner, reuse, key } = yield* cacheFixture
    expect((yield* owner.snapshot()).bytes).toBe(10)
    expect(yield* owner.runtime.cleanup(() => 10)).toBe("cleaned")
    expect(yield* reuse.get(key)).toBeUndefined()
    expect(yield* reuse.snapshot()).toEqual({ entries: 0, bytes: 0, pending: 0 })
    expect((yield* owner.snapshot()).bytes).toBe(0)
    expect((yield* owner.canonicalProjection()).dispatch.closed).toBe(true)
    expect((yield* owner.runtime.snapshot()).lifecycle).toBe("retiring")
  })
)

it.effect("refuses retirement when canonical cache ownership disagrees with the native payload", () =>
  Effect.gen(function* () {
    const { owner, reuse, key, evaluation } = yield* cacheFixture
    // Fault injection: remove only the canonical cache record. The native payload
    // and reservation still belong to this resident and must not be released.
    yield* owner.transition({ kind: "cacheClear" })
    const before = yield* owner.canonicalProjection()
    const capacity = yield* owner.snapshot()
    const outcome = yield* Effect.exit(owner.runtime.cleanup(() => 10))
    expect(outcome._tag).toBe("Failure")
    if (outcome._tag === "Failure") expect(Cause.pretty(outcome.cause)).toContain("native evaluation handles")
    expect(yield* owner.canonicalProjection()).toEqual(before)
    expect(yield* owner.snapshot()).toEqual(capacity)
    expect((yield* reuse.cached(key))?.evaluation).toBe(evaluation)
    expect((yield* owner.runtime.snapshot()).lifecycle).toBe("active")
  })
)

describe("pre-edit permits and idle cleanup", () => {
  const HOST_TIMEOUT_MS = 15_000
  it.effect("keeps an unexpired permit through an idle cleanup check", () =>
    Effect.gen(function* () {
      const owner = yield* makeResidentState()
      const delivery = owner.delivery()
      expect(yield* delivery.registerEditDecision("agent", "edit", 100, HOST_TIMEOUT_MS, 110)).toEqual({
        accepted: true
      })
      yield* delivery.expirePermits(100 + 31_000)
      expect(yield* owner.runtime.cleanup(() => 10)).toBe("busy")
      expect((yield* owner.runtime.snapshot()).lifecycle).toBe("active")
      expect(yield* delivery.admitEdit("agent", "edit", 100 + 31_000, true)).toBeDefined()
    })
  )

  it.effect("sweeps an expired permit so cleanup retires the lifetime", () =>
    Effect.gen(function* () {
      const owner = yield* makeResidentState()
      const delivery = owner.delivery()
      yield* delivery.registerEditDecision("agent", "edit", 100, HOST_TIMEOUT_MS, 110)
      yield* delivery.expirePermits(100 + EDIT_PERMIT_EXPIRY_MS - 1)
      expect(yield* owner.runtime.cleanup(() => 10)).toBe("busy")
      yield* delivery.expirePermits(100 + EDIT_PERMIT_EXPIRY_MS)
      expect(yield* owner.runtime.cleanup(() => 10)).toBe("cleaned")
      expect(yield* delivery.editRegistrationRefusal("agent", "edit")).toBe("permit-expired")
    })
  )
})

describe("edit registration refusals", () => {
  const HOST_TIMEOUT_MS = 15_000
  it.effect("names late, expired and other refusals and clears them on consumption or retirement", () =>
    Effect.gen(function* () {
      const owner = yield* makeResidentState()
      const delivery = owner.delivery()
      yield* delivery.registerEditDecision("agent", "late", 100, HOST_TIMEOUT_MS, 100 + 12_000)
      expect(yield* delivery.editRegistrationRefusal("agent", "late")).toBe("permit-late")
      yield* delivery.retireEdit("agent", "late")
      expect(yield* delivery.editRegistrationRefusal("agent", "late")).toBeUndefined()

      const limits = { perAdvicee: 1, resident: 4096 }
      yield* delivery.registerEditDecision("agent", "first", 200, HOST_TIMEOUT_MS, 210, limits)
      expect((yield* delivery.registerEditDecision("agent", "full", 220, HOST_TIMEOUT_MS, 230, limits)).accepted).toBe(
        false
      )
      expect(yield* delivery.editRegistrationRefusal("agent", "full")).toBe("permit-rejected")
      yield* delivery.rejectEditRegistration("agent", "unreadable", "permit-rejected")
      expect(yield* delivery.editRegistrationRefusal("agent", "unreadable")).toBe("permit-rejected")

      yield* delivery.expirePermits(200 + EDIT_PERMIT_EXPIRY_MS)
      expect(yield* delivery.editRegistrationRefusal("agent", "first")).toBe("permit-expired")
      yield* delivery.rejectEditRegistration("agent", "fresh", "permit-rejected")
      yield* delivery.registerEditDecision(
        "agent",
        "fresh",
        300 + EDIT_PERMIT_EXPIRY_MS,
        HOST_TIMEOUT_MS,
        301 + EDIT_PERMIT_EXPIRY_MS
      )
      expect(yield* delivery.editRegistrationRefusal("agent", "fresh")).toBeUndefined()
      yield* delivery.rejectEditRegistration("agent", "fresh", "permit-rejected")
      expect(yield* delivery.admitEdit("agent", "fresh", 302 + EDIT_PERMIT_EXPIRY_MS, true)).toBeDefined()
      expect(yield* delivery.editRegistrationRefusal("agent", "fresh")).toBeUndefined()
    })
  )

  it.effect("refuses an edit whose hook started before the agent's round closed without calling it late", () =>
    Effect.gen(function* () {
      const delivery = (yield* makeResidentState()).delivery()
      yield* delivery.admitEdit("agent", "reviewed", 0)
      expect(yield* delivery.beginStop("agent", "stop")).toBe(true)
      expect(yield* delivery.finishStop("agent", "stop", true, 100)).toBe(1)
      expect((yield* delivery.registerEditDecision("agent", "during-stop", 99, HOST_TIMEOUT_MS, 110)).accepted).toBe(
        false
      )
      expect(yield* delivery.editRegistrationRefusal("agent", "during-stop")).toBe("permit-rejected")
    })
  )

  it.effect("refuses an edit whose hook started before idle agent state was discarded without calling it late", () =>
    Effect.gen(function* () {
      const owner = yield* makeResidentState()
      const startedAt = monotonicNow()
      for (let index = 0; index <= MAX_PARTITION_IDENTITIES; index++) yield* owner.partitionId(`idle-${index}`)
      const delivery = owner.delivery()
      const agent = `idle-${MAX_PARTITION_IDENTITIES}`
      expect(
        (yield* delivery.registerEditDecision(agent, "edit", startedAt, HOST_TIMEOUT_MS, startedAt + 10)).accepted
      ).toBe(false)
      expect(yield* delivery.editRegistrationRefusal(agent, "edit")).toBe("permit-rejected")
    })
  )

  it.effect("retains only the most recent refusals", () =>
    Effect.gen(function* () {
      const delivery = (yield* makeResidentState()).delivery()
      for (let index = 0; index <= MAX_REGISTRATION_REFUSALS; index++)
        yield* delivery.rejectEditRegistration("agent", `edit-${index}`, "permit-rejected")
      expect(yield* delivery.editRegistrationRefusal("agent", "edit-0")).toBeUndefined()
      expect(yield* delivery.editRegistrationRefusal("agent", "edit-1")).toBe("permit-rejected")
      expect(yield* delivery.editRegistrationRefusal("agent", `edit-${MAX_REGISTRATION_REFUSALS}`)).toBe(
        "permit-rejected"
      )
    })
  )
})
