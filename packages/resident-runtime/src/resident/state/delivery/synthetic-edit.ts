import type { CapacityLedger } from "../capacity/operations.ts"
import { DEFAULT_VIRTUAL_ROUND_QUIET_MS } from "@hapsland/runtime-inputs/configuration/types"
import { type DeliveryDraft, type VirtualRoundSettings, type EditPermitLimits, type PermitCommand } from "./model.ts"
import { EDIT_PERMIT_EXPIRY_MS } from "@hapsland/runtime-environment/runtime/hook-catalog"
import { type DeliveryPorts } from "./ports.ts"

// Raw Bend ticks, not milliseconds: a synthetic edit starts, registers and is admitted in one tick.
const SAME_TICK_PRE_EDIT_WINDOW = { hostTimeout: 1, hostMargin: 0 } as const

export const deliverySyntheticEdit = (
  state: DeliveryDraft,
  canonicalOwner: Pick<
    CapacityLedger,
    | "canonicalProjection"
    | "knownPartitionId"
    | "transition"
    | "minimumFreshStart"
    | "consumeEditPermit"
    | "partitionId"
  >,
  {
    releaseCompletedPermit,
    finishPermit,
    bendTime,
    checkCompleted,
    startRound,
    readAdmissionRoundId,
    isActive,
    dropTool,
    toolId
  }: Pick<
    DeliveryPorts,
    | "releaseCompletedPermit"
    | "finishPermit"
    | "bendTime"
    | "checkCompleted"
    | "startRound"
    | "readAdmissionRoundId"
    | "isActive"
    | "dropTool"
    | "toolId"
  >
) => {
  function closedKnownRound(partition: string, known: number): boolean {
    return canonicalOwner
      .canonicalProjection()
      .admissions.some((item) => item.partition === known && item.round > 0 && !item.active)
  }

  function internalEditEligible(partition: string, key: string, previous: VirtualRoundSettings | undefined): boolean {
    // Only deterministic fixtures and the non-installed API may start a first round.
    if (previous !== undefined && !isActive(partition)) return false
    const known = canonicalOwner.knownPartitionId(partition)
    if (previous === undefined && known !== undefined && closedKnownRound(partition, known)) return false
    return !state.permits.has(key)
  }

  function issueSyntheticPermit(
    partitionId: number,
    key: string,
    tool: number,
    syntheticNow: number,
    limits: EditPermitLimits
  ): PermitCommand | undefined {
    const issued = canonicalOwner.transition({
      kind: "issuePermit",
      partition: partitionId,
      lifetime: 1,
      tool,
      started: syntheticNow,
      deadline: syntheticNow + bendTime(EDIT_PERMIT_EXPIRY_MS),
      now: syntheticNow,
      minimumStarted: canonicalOwner.minimumFreshStart(),
      facts: {
        clockValid: true,
        ...SAME_TICK_PRE_EDIT_WINDOW,
        startedUpper: syntheticNow,
        nowLower: syntheticNow,
        adviceePermitLimit: limits.perAdvicee,
        residentPermitLimit: limits.resident
      }
    })
    const permit = issued.outputs[0]
    if (permit?.kind === "permitIssued") return permit
    dropTool(key)
    return undefined
  }

  function consumeSyntheticPermit(
    partition: string,
    partitionId: number,
    key: string,
    permit: PermitCommand,
    tool: number,
    syntheticNow: number
  ): number | undefined {
    const consumed = canonicalOwner.consumeEditPermit(partition, {
      kind: "consumePermit",
      partition: partitionId,
      lifetime: 1,
      token: permit.token,
      tool,
      now: syntheticNow
    })
    const command = consumed.outputs[0]
    if (command?.kind === "permitConsumed") return command.round
    releaseCompletedPermit(partition, key, permit)
    return undefined
  }

  function commitSyntheticRound(
    partition: string,
    key: string,
    previous: VirtualRoundSettings | undefined,
    round: number
  ): number | undefined {
    if (previous === undefined) startRound(partition, DEFAULT_VIRTUAL_ROUND_QUIET_MS)
    if (round !== readAdmissionRoundId(partition)) {
      finishPermit(key, "consumed")
      return undefined
    }
    finishPermit(key, "consumed")
    return readAdmissionRoundId(partition)
  }

  function admitInternalEdit(
    partition: string,
    key: string,
    now: number,
    previous: VirtualRoundSettings | undefined,
    limits: EditPermitLimits
  ): number | undefined {
    if (!internalEditEligible(partition, key, previous)) return undefined
    const partitionId = canonicalOwner.partitionId(partition)
    if (checkCompleted(key)) return undefined
    const tool = toolId(key)
    const syntheticNow = bendTime(Math.max(1, now))
    const permit = issueSyntheticPermit(partitionId, key, tool, syntheticNow, limits)
    if (permit === undefined) return undefined
    const round = consumeSyntheticPermit(partition, partitionId, key, permit, tool, syntheticNow)
    return round === undefined ? undefined : commitSyntheticRound(partition, key, previous, round)
  }
  return { admitInternalEdit }
}
