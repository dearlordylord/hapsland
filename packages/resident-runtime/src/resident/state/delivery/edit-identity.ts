import { type RepeatEditDiagnostic, type DeliveryDraft, type CompletedEditReport, editDigest } from "./model.ts"
import type { CapacityLedger } from "../capacity/operations.ts"
import type { CompletedEditReason } from "@hapsland/canonical-policy/canonical/adapter"

export const deliveryEditIdentity = (
  state: DeliveryDraft,
  canonicalOwner: Pick<CapacityLedger, "transition">,
  reportRepeat: (diagnostic: RepeatEditDiagnostic) => void
) => {
  function repeatPending(key: string): void {
    const identityDigest = editDigest(key)
    const pending = state.permits.get(key)
    if (pending === undefined || pending.logged) return
    try {
      reportRepeat({ kind: "repeat-edit-id", phase: "pending", identityDigest })
    } catch {
      // Diagnostics cannot decide whether an edit is admitted.
    }
    pending.logged = true
  }

  function reportCompleted(key: string, seen: CompletedEditReport): void {
    if (!seen.report) return
    try {
      reportRepeat({
        kind: "repeat-edit-id",
        phase: "completed",
        identityDigest: editDigest(key),
        completedReason: seen.reason
      })
    } catch {
      // Diagnostics cannot decide whether an edit is admitted.
    }
  }

  function checkCompleted(key: string): boolean {
    const tool = knownToolId(key)
    if (tool === undefined) return false
    const result = canonicalOwner.transition({ kind: "checkCompletedEdit", tool })
    const command = result.outputs[0]
    if (result.rejection !== undefined || command === undefined) throw new Error("invalid Bend completed edit check")
    if (command.kind === "completedEditAbsent") return false
    if (command.kind !== "completedEditSeen") throw new Error("invalid Bend completed edit check")
    reportCompleted(key, command)
    return true
  }

  function finishPermit(key: string, reason: CompletedEditReason): void {
    state.permits.delete(key)
    const tool = knownToolId(key)
    if (tool === undefined) throw new Error("missing completed edit identity")
    const result = canonicalOwner.transition({ kind: "rememberCompletedEdit", tool, reason })
    if (result.rejection !== undefined || result.outputs[0]?.kind !== "completedEditRemembered")
      throw new Error("invalid Bend completed edit record")
  }

  function forgetEditRefusal(key: string): void {
    const tool = knownToolId(key)
    if (tool === undefined) return
    if (canonicalOwner.transition({ kind: "forgetEditRefusal", tool }).rejection !== undefined)
      throw new Error("invalid Bend edit refusal release")
  }

  function knownToolId(key: string): number | undefined {
    return state.toolIds.get(editDigest(key))
  }

  function toolId(key: string): number {
    const digest = editDigest(key)
    let id = state.toolIds.get(digest)
    if (id === undefined) {
      id = state.nextToolId++
      state.toolIds.set(digest, id)
      state.toolKeys.set(id, digest)
    }
    return id
  }
  return { repeatPending, reportCompleted, checkCompleted, finishPermit, forgetEditRefusal, toolId }
}
