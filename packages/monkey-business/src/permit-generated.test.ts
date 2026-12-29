import { expect, it } from "vitest"
import { createRun, restoreReplay } from "./index.ts"
import { permitScenarioCases } from "./permit-scenarios.fixture.ts"

const config = (outcome: "success" | "failure" | "duplicate" | "absent", durationMs = 5) => ({
  inputs: [{ at: 1, kind: "edit" as const, bytes: 10, unitBytes: [5], outcome: "clear" as const }],
  editPermitLimits: { perAdvicee: 32, resident: 4096 },
  permitProfile: { outcome, durationMs, lifetimeMs: 10 },
  retention: 1000
})
it.each(["success", "failure", "duplicate", "absent"] as const)(
  "generates %s POST after captured PRE through the public engine",
  (outcome) => {
    const run = createRun(config(outcome))
    run.advance({ untilTime: 30, maxEvents: 100 })
    expect(
      run.observations.filter((frame) => frame.outputs.some((command) => command.kind === "permitIssued"))
    ).toHaveLength(1)
    expect(
      run.observations.filter((frame) => frame.outputs.some((command) => command.kind === "permitConsumed"))
    ).toHaveLength(outcome === "success" || outcome === "duplicate" ? 1 : 0)
    expect(
      run.observations.filter((frame) => frame.outputs.some((command) => command.kind === "reviewServiceRequestIssued"))
    ).toHaveLength(outcome === "success" || outcome === "duplicate" ? 1 : 0)
    expect(run.projection.admissions.flatMap((admission) => admission.permits)).toEqual([])
    expect(run.observations.filter((frame) => frame.rejection)).toHaveLength(outcome === "duplicate" ? 1 : 0)
    expect(run.projection.global).toEqual({ items: 0, bytes: 0 })
    expect(run.projection.dispatch.running).toEqual([])
    expect(run.projection.dispatch.reviewServiceRequests).toEqual([])
    expect(run.exportReplay().config).toMatchObject({
      editPermitLimits: { perAdvicee: 32, resident: 4096 },
      permitProfile: config(outcome).permitProfile
    })
    expect(restoreReplay(run.exportReplay()).observe()).toEqual(run.observe())
  }
)
it.each([9, 10, 11])("keeps inclusive POST deadline and refuses delayed POST at duration %i", (duration) => {
  const run = createRun(config("success", duration))
  run.advance({ untilTime: 30, maxEvents: 100 })
  expect(
    run.observations.filter((frame) => frame.outputs.some((command) => command.kind === "permitConsumed"))
  ).toHaveLength(duration <= 10 ? 1 : 0)
  expect(run.projection.admissions.flatMap((admission) => admission.permits)).toEqual([])
  if (duration > 10) {
    expect(run.projection.rounds).toEqual([])
    expect(run.observations.filter((frame) => frame.event.kind === "consumePermit")).toHaveLength(1)
    expect(run.observations.find((frame) => frame.event.kind === "consumePermit")?.rejection).toBeDefined()
  }
  expect(restoreReplay(run.exportReplay()).observations).toEqual(run.observations)
})
it("retains explicit dashboard demo limits in replay", () => {
  const settings = { ...config("absent"), editPermitLimits: { perAdvicee: 16, resident: 64 } }
  const run = createRun(settings)
  run.advance({ maxEvents: 100 })
  expect(run.capacityMetadata.permits).toMatchObject({ adviceeLimit: 16, residentLimit: 64 })
  expect(run.exportReplay().config).toMatchObject({ editPermitLimits: { perAdvicee: 16, resident: 64 } })
  expect(restoreReplay(run.exportReplay()).capacityMetadata).toEqual(run.capacityMetadata)
})

it.each(permitScenarioCases)("bounded campaign observes $outcome POST at $durationMs ms", (scenario) => {
  const run = createRun(config(scenario.outcome, scenario.durationMs))
  run.advance({ untilTime: 40, maxEvents: 100 })
  expect(
    run.observations.filter((frame) => frame.outputs.some((command) => command.kind === "permitConsumed"))
  ).toHaveLength(scenario.consumed)
  expect(run.observations.filter((frame) => frame.rejection)).toHaveLength(scenario.rejectedPosts)
  expect(run.projection.admissions.flatMap((admission) => admission.permits)).toEqual([])
  expect(run.projection.global).toEqual({ items: 0, bytes: 0 })
  expect(run.projection.dispatch.reviewServiceRequests).toEqual([])
  expect(restoreReplay(run.exportReplay()).observe()).toEqual(run.observe())
})

it("replays late registration and host retirement facts through the native resident", () => {
  const run = createRun({ inputs: [], retention: 1000 })
  const registration = (tool: number, started: number, now: number) => ({
    kind: "registerEdit" as const,
    tool,
    attempt: {
      status: "admissible" as const,
      partition: 1,
      lifetime: 1,
      started,
      deadline: started + 600_000,
      now,
      minimumStarted: 0,
      facts: {
        clockValid: true,
        hostTimeout: 15_000,
        hostMargin: 3_000,
        startedUpper: started,
        nowLower: now,
        adviceePermitLimit: 32,
        residentPermitLimit: 4096
      }
    }
  })
  run.schedule({ kind: "canonical", at: 1, event: registration(101, 1, 1) })
  run.schedule({
    kind: "canonical",
    at: 2,
    event: { kind: "retireFinishPermits", partition: 1, lifetime: 1, editsSettled: false }
  })
  run.schedule({ kind: "canonical", at: 3, event: registration(102, 3, 3) })
  run.schedule({
    kind: "canonical",
    at: 4,
    event: { kind: "retireFinishPermits", partition: 1, lifetime: 1, editsSettled: true, startedBefore: 2 }
  })
  run.schedule({
    kind: "canonical",
    at: 5,
    event: { kind: "retireFinishPermits", partition: 1, lifetime: 1, editsSettled: true }
  })
  run.schedule({ kind: "canonical", at: 12_010, event: registration(103, 10, 12_010) })
  run.advance({ untilTime: 12_011, maxEvents: 100 })
  const outputs = run.observations.flatMap((frame) => frame.outputs)
  expect(outputs.filter((output) => output.kind === "permitIssued")).toHaveLength(2)
  expect(outputs.some((output) => output.kind === "permitKept")).toBe(true)
  expect(outputs.filter((output) => output.kind === "permitsRetired")).toMatchObject([{ tokens: [1] }, { tokens: [2] }])
  expect(run.projection.editRefusals).toContainEqual({ tool: 103, reason: "permit-late" })
  expect(restoreReplay(run.exportReplay()).observe()).toEqual(run.observe())
})
