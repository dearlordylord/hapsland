import type { CaptureDiagnostic } from "./capture.ts"
import type { PathEligibilityReason } from "./selection.ts"
import type { VerifiedPatchHunk } from "./edit-attribution.ts"

import { hostVersionAtLeast } from "@hapsland/runtime-environment/runtime/hook-catalog"
import type { CodexAgentRuntimeVersion } from "./codex-version.ts"
export { isCodexAgentRuntimeVersion, type CodexAgentRuntimeVersion } from "./codex-version.ts"

export type ClaudeAgentRuntimeVersion = string
export const isClaudeAgentRuntimeVersion = (value: unknown): value is ClaudeAgentRuntimeVersion =>
  typeof value === "string" && /^\d+\.\d+\.\d+$/.test(value)

/** Claude Code 2.1.69 added `agent_id` to the tool hooks that fire inside a subagent. */
export const claudeHooksIdentifySubagents = (version: ClaudeAgentRuntimeVersion): boolean =>
  hostVersionAtLeast(version, "2.1.69")

/** Identifies the advice recipient and correlates the originating tool call and runtime turn. */
export type DirectAdvicee =
  | {
      readonly agentRuntime: "codex-cli"
      readonly agentRuntimeVersion: CodexAgentRuntimeVersion
      readonly sessionId: string
      readonly turnId: string
      readonly toolUseId: string
      readonly subagentId: string | null
    }
  | {
      readonly agentRuntime: "claude-code"
      readonly agentRuntimeVersion: ClaudeAgentRuntimeVersion
      readonly sessionId: string
      /** Claude PostToolUse does not provide a turn identifier. */
      readonly turnId: null
      readonly toolUseId: string
      /** Preserve a supplied subagent identity; main-thread hooks may omit it. */
      readonly subagentId: string | null
    }
  | {
      readonly agentRuntime: "pi"
      readonly agentRuntimeVersion: "1.0.0"
      readonly sessionId: string
      readonly turnId: null
      readonly toolUseId: string
      readonly subagentId: null
    }
  | {
      readonly agentRuntime: "opencode"
      readonly agentRuntimeVersion: "1.14.44"
      readonly sessionId: string
      readonly turnId: null
      readonly toolUseId: string
      readonly subagentId: null
    }

export type AddCandidate = {
  readonly operation: "add"
  readonly path: string
  /** Native patch additions, without the patch marker. */
  readonly addedLines?: ReadonlyArray<string>
}

export type DirectCandidate =
  | AddCandidate
  | { readonly operation: "update"; readonly path: string; readonly addedLines: ReadonlyArray<string> }
  | {
      readonly operation: "delete" | "move"
      readonly path: string
      readonly addedLines: readonly []
      readonly moveTo?: string
    }

export type PhysicalRootIdentity = {
  readonly rootDevice: string
  readonly rootInode: string
  readonly gitDirectory: string
  readonly gitDevice: string
  readonly gitInode: string
}

export type DirectObservation = {
  readonly root: string
  /** Source-free initial native outcomes carried to recording on admission. */
  readonly nativeMetadata?: ReadonlyArray<NativeEditMetadata>
  /** Physical working-tree and Git-administration identity captured at adaptation. */
  readonly rootIdentity: PhysicalRootIdentity
  readonly advicee: DirectAdvicee
  readonly candidates: ReadonlyArray<DirectCandidate>
  /** Root discoveries in native candidate order; null denotes an unsafe or unavailable target. */
  readonly candidateRoots?: ReadonlyArray<{ readonly root: string; readonly rootIdentity: PhysicalRootIdentity } | null>
  /** Bounded Codex patch retained only to verify Update coordinates after capture. */
  readonly nativePatchCommand?: string
  /** Claude's exact pre/post image establishes these ranges for one captured snapshot. */
  readonly verifiedPostEditHunks?: {
    readonly path: string
    readonly contentHash: string
    readonly hunks: ReadonlyArray<VerifiedPatchHunk>
  }
}

export const RESIDENT_EDIT_POLICY_REFUSAL_REASONS = [
  "permit-missing",
  "permit-late",
  "permit-expired",
  "permit-rejected",
  "root-changed"
] as const
export type ResidentEditPolicyRefusalReason = (typeof RESIDENT_EDIT_POLICY_REFUSAL_REASONS)[number]
export const EDIT_POLICY_REFUSAL_REASONS = [
  ...RESIDENT_EDIT_POLICY_REFUSAL_REASONS,
  "resident-unavailable",
  "resident-unreachable",
  "resident-replaced"
] as const
export type EditPolicyRefusalReason = (typeof EDIT_POLICY_REFUSAL_REASONS)[number]
export type EditPolicyRead<Policy> =
  | { readonly status: "policy"; readonly policy: Policy }
  | { readonly status: "skipped-other-root" }
  | { readonly status: "refused"; readonly reason: EditPolicyRefusalReason }

/** Native diagnostic facts do not depend on inspection storage or presentation. */
export type NativeSelection =
  | { readonly status: "selected" | "not-evaluated" }
  | {
      readonly status: "excluded"
      readonly diagnostic:
        | {
            readonly stage: "selection"
            readonly code: "file-extension"
            readonly args: { readonly extension: string }
          }
        | {
            readonly stage: "selection"
            readonly code:
              | Exclude<PathEligibilityReason, "file-extension" | "path-observation-unavailable">
              | "unsupported-operation"
            readonly args: {}
          }
    }
  | {
      readonly status: "unavailable"
      readonly diagnostic:
        | { readonly stage: "selection"; readonly code: "path-observation-unavailable"; readonly args: {} }
        | {
            readonly stage: "selection"
            readonly code: "edit-policy-unavailable"
            readonly args: { readonly reason: EditPolicyRefusalReason }
          }
    }
export type NativeCandidateMetadata = {
  readonly position: number
  readonly operation: DirectCandidate["operation"]
  readonly path: string
  readonly moveTo?: string
  readonly selection: NativeSelection
}
export type NativeBoundaryDiagnostic =
  | CaptureDiagnostic
  | { readonly stage: "observation"; readonly code: "attribution-unavailable"; readonly args: {} }
  | { readonly stage: "admission"; readonly code: "dispatch-unavailable"; readonly args: {} }
export type NativeEditMetadata = {
  readonly root: string
  readonly rootIdentity: PhysicalRootIdentity
  readonly advicee: DirectAdvicee
  readonly candidates: ReadonlyArray<NativeCandidateMetadata>
  readonly admission?: "skipped-other-root"
  readonly diagnostic?: NativeBoundaryDiagnostic
}
