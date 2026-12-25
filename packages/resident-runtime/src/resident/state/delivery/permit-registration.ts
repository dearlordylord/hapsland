import { PRE_EDIT_HOST_MARGIN_MS } from "@hapsland/resident-transport/resident/hook-clock"
import type { CapacityLedger } from "../capacity/operations.ts"
import type { EditRegistrationRefusal, RegistrationAttempt } from "@hapsland/canonical-policy/canonical/adapter"
import { Nat } from "@hapsland/canonical-policy/canonical/boundary-schema"
import * as Schema from "effect/Schema"
import {
  type DeliveryDraft,
  type EditDecision,
  type EditRegistrationRequest,
  type PermitTransition,
  type RootCheck
} from "./model.ts"
import { EDIT_PERMIT_EXPIRY_MS } from "@hapsland/runtime-environment/runtime/hook-catalog"
import { type DeliveryPorts } from "./ports.ts"

const representable = Schema.is(Nat)
type RegistrationOutcome = Extract<
  PermitTransition["outputs"][number],
  { readonly kind: "permitIssued" | "permitReused" | "editRegistrationRefused" }
>
type MeasuredRegistration = Extract<EditRegistrationRequest, { readonly status: "measured" }>

export const deliveryPermitRegistration = (
  state: DeliveryDraft,
  canonicalOwner: Pick<
    CapacityLedger,
    "transition" | "partitionId" | "discardUnusedPartition" | "minimumFreshStart" | "knownPartitionId"
  >,
  {
    advance,
    bendTime,
    bendUpperTime,
    releaseCompletedPermit,
    expirePermits,
    repeatPending,
    reportCompleted,
    forgetEditRefusal,
    toolId
  }: Pick<
    DeliveryPorts,
    | "advance"
    | "bendTime"
    | "bendUpperTime"
    | "releaseCompletedPermit"
    | "expirePermits"
    | "repeatPending"
    | "reportCompleted"
    | "forgetEditRefusal"
    | "toolId"
  >
) => {
  function ensureFromHostTurn(partition: string, marker: string, now: number): boolean {
    return advance(partition, marker, now)
  }

  function mappedPartition(partition: string): number | undefined {
    try {
      return canonicalOwner.partitionId(partition)
    } catch (error) {
      if (error instanceof RangeError) return undefined
      throw error
    }
  }

  // Bend receives upper start/lower now for ordering, and lower start/upper now for its deadline.
  function registrationAttempt(partition: string, request: MeasuredRegistration): RegistrationAttempt {
    const { startedAt, hostTimeoutMs, now, limits } = request
    const id = mappedPartition(partition)
    if (id === undefined) return { status: "check-failed", check: "advicee-unmappable" }
    const started = bendTime(startedAt)
    const deadline = bendTime(startedAt + EDIT_PERMIT_EXPIRY_MS)
    const startedUpper = bendUpperTime(startedAt)
    const nowUpper = bendUpperTime(now)
    const nowLower = bendTime(now)
    if (![started, deadline, startedUpper, nowUpper, nowLower].every(representable))
      return { status: "check-failed", check: "clock-unrepresentable" }
    return {
      status: "admissible",
      partition: id,
      lifetime: 1,
      started,
      deadline,
      now: nowUpper,
      minimumStarted: canonicalOwner.minimumFreshStart(),
      facts: {
        clockValid: startedAt > 0,
        hostTimeout: bendTime(hostTimeoutMs),
        hostMargin: bendTime(PRE_EDIT_HOST_MARGIN_MS),
        startedUpper,
        nowLower,
        adviceePermitLimit: limits.perAdvicee,
        residentPermitLimit: limits.resident
      }
    }
  }

  function registerInBend(tool: number, attempt: RegistrationAttempt): RegistrationOutcome {
    const result = canonicalOwner.transition({ kind: "registerEdit", tool, attempt })
    const [outcome, ...rest] = result.outputs
    if (
      result.rejection !== undefined ||
      rest.length > 0 ||
      (outcome?.kind !== "permitIssued" &&
        outcome?.kind !== "permitReused" &&
        outcome?.kind !== "editRegistrationRefused")
    )
      throw new Error("invalid Bend edit registration")
    return outcome
  }

  function admit(partition: string, tool: number, request: MeasuredRegistration): RegistrationOutcome {
    // A partition first mapped for this attempt is discarded again unless Bend issues a permit.
    const known = canonicalOwner.knownPartitionId(partition)
    const outcome = registerInBend(tool, registrationAttempt(partition, request))
    if (known === undefined && outcome.kind !== "permitIssued") canonicalOwner.discardUnusedPartition(partition)
    return outcome
  }

  function registerEdit(partition: string, eventId: string, request: EditRegistrationRequest): EditDecision {
    const key = `${partition}\0${eventId}`
    if (request.status === "measured") expirePermits(request.now)
    const tool = toolId(key)
    const outcome = request.status === "measured" ? admit(partition, tool, request) : registerInBend(tool, request)
    switch (outcome.kind) {
      case "permitIssued":
        if (request.status !== "measured") throw new Error("invalid Bend edit registration")
        state.permits.set(key, {
          ...(request.settings === undefined ? {} : { settings: request.settings }),
          partition,
          admissionRoundId: outcome.round,
          expiresAt: request.startedAt + EDIT_PERMIT_EXPIRY_MS,
          token: outcome.token,
          tool,
          quietMs: request.quietMs,
          logged: false
        })
        return { accepted: true }
      case "permitReused":
        if (!state.permits.has(key)) throw new Error("native delivery handles differ from canonical state")
        repeatPending(key)
        return { accepted: true }
      case "editRegistrationRefused":
        if (outcome.cause.kind === "already-completed") reportCompleted(key, outcome.cause)
        return { accepted: false, cause: outcome.cause }
    }
  }

  function retireEdit(partition: string, eventId: string): void {
    const key = `${partition}\0${eventId}`
    const permit = state.permits.get(key)
    if (permit !== undefined) releaseCompletedPermit(partition, key, permit)
    else forgetEditRefusal(key)
  }

  function retireEditForRoot(partition: string, eventId: string, check: RootCheck): EditRegistrationRefusal {
    retireEdit(partition, eventId)
    const result = canonicalOwner.transition({ kind: "classifyRefusal", check })
    const classified = result.outputs[0]
    if (result.rejection !== undefined || classified?.kind !== "refusalClassified")
      throw new Error("invalid Bend refusal classification")
    return classified.reason
  }

  return { ensureFromHostTurn, registerEdit, retireEdit, retireEditForRoot }
}
