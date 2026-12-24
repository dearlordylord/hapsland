import {
  EDIT_POLICY_REFUSAL_REASONS,
  type EditPolicyRefusalReason
} from "@hapsland/native-observation/direct-event/observation"
import { PRE_EDIT_HOST_MARGIN_MS } from "@hapsland/resident-transport/resident/hook-clock"
import { EDIT_PERMIT_EXPIRY_MS } from "@hapsland/runtime-environment/runtime/hook-catalog"

export const preEditRefusalReadiness = {
  "permit-missing": {
    degraded: true,
    guidance:
      "no pre-edit (PreToolUse) registration arrived; if `hapsland doctor` reports outdated hook definitions, " +
      "run `hapsland update` and restart the agent; otherwise the pre-edit hook could not reach the resident " +
      "before its answer deadline or could not resolve the edit's repository root, or the resident restarted " +
      "between the two hooks"
  },
  "permit-late": {
    degraded: true,
    guidance:
      "the pre-edit hook reached the resident after its window " +
      `(the host timeout less ${PRE_EDIT_HOST_MARGIN_MS / 1000} s) because the host was slow; check machine load`
  },
  "permit-expired": {
    degraded: true,
    guidance:
      `the edit finished more than ${EDIT_PERMIT_EXPIRY_MS / 60_000} minutes after its pre-edit hook started, ` +
      "usually because a permission prompt was left open"
  },
  "permit-rejected": {
    degraded: true,
    guidance:
      "the resident refused the pre-edit registration: a pending-registration limit (`editPermitLimits`) was full, " +
      "the hook started before the agent's last round closed or before the resident discarded its idle state, " +
      "the clock reading was invalid, the tool call repeated a recent one, the configuration was invalid, " +
      "or Git did not answer in time when the resident checked the repository root"
  },
  "root-changed": { degraded: false },
  "resident-unavailable": { degraded: false },
  "resident-unreachable": { degraded: false },
  "resident-replaced": { degraded: false }
} as const satisfies Record<EditPolicyRefusalReason, { degraded: true; guidance: string } | { degraded: false }>

type PreEditReadinessRefusal = {
  [Reason in EditPolicyRefusalReason]: (typeof preEditRefusalReadiness)[Reason]["degraded"] extends true
    ? Reason
    : never
}[EditPolicyRefusalReason]

export const PRE_EDIT_READINESS_REFUSALS: ReadonlyArray<PreEditReadinessRefusal> = EDIT_POLICY_REFUSAL_REASONS.filter(
  (reason): reason is PreEditReadinessRefusal => preEditRefusalReadiness[reason].degraded
)
