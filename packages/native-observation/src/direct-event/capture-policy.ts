import * as Effect from "effect/Effect"
import { captureStable, type CaptureHooks, type StableCapture } from "./capture.ts"
import type {
  NativeBoundaryDiagnostic,
  NativeEditMetadata,
  DirectAdvicee,
  DirectObservation,
  EditPolicyRead
} from "./observation.ts"
import { resolvedDirectFilePolicy, type EditFilePolicy } from "./selection.ts"
import { loadConfiguration } from "@hapsland/runtime-inputs/configuration/load"

export type DirectCaptureOptions<Policy extends EditFilePolicy = EditFilePolicy> = {
  readonly userConfigPath?: string
  readonly captureHooks?: CaptureHooks
  /** The policy the pre-edit hook registered; without it the current configuration decides. */
  readonly capturePolicy?: (root: string, advicee: DirectAdvicee, path: string) => Effect.Effect<EditPolicyRead<Policy>>
}

export type DirectCapture<Policy> = {
  /** Present only when the edit was selected, captured and attributed. */
  readonly observation: DirectObservation | undefined
  readonly metadata: NativeEditMetadata | undefined
  readonly policy: Policy | undefined
}

export const unobserved = { observation: undefined, metadata: undefined, policy: undefined } as const

/** Resolve edit-owned policy before either native adapter reads source. */
export const captureEditPolicy = Effect.fn("DirectEvent.captureEditPolicy")(function* <Policy extends EditFilePolicy>(
  options: DirectCaptureOptions<Policy>,
  root: string,
  advicee: DirectAdvicee,
  path: string
) {
  if (options.capturePolicy !== undefined) {
    const read = yield* options.capturePolicy(root, advicee, path)
    return { read, policy: read.status === "policy" ? read.policy : undefined }
  }
  const configuration = yield* loadConfiguration(
    root,
    options.userConfigPath === undefined ? {} : { userConfigPath: options.userConfigPath }
  )
  const read: EditPolicyRead<EditFilePolicy> = {
    status: "policy",
    policy: { filePolicy: resolvedDirectFilePolicy(configuration.policy) }
  }
  return { read, policy: undefined }
})

/** Read a selected target once and attribute it; a stop at either step keeps its diagnostic in the metadata. */
export const captureNativeTarget = Effect.fn("DirectEvent.captureNativeTarget")(function* (
  metadata: NativeEditMetadata,
  target: { readonly relativePath: string; readonly absolutePath: string },
  captureHooks: CaptureHooks | undefined,
  attribute: (source: StableCapture) => DirectObservation | undefined
) {
  const unattributed = (diagnostic: NativeBoundaryDiagnostic) => ({
    observation: undefined,
    metadata: { ...metadata, diagnostic }
  })
  const captured = yield* captureStable(metadata.root, target, captureHooks, metadata.rootIdentity)
  if (captured.status === "unavailable") return unattributed(captured.diagnostic)
  const observation = attribute(captured.capture)
  if (observation === undefined)
    return unattributed({ stage: "observation", code: "attribution-unavailable", args: {} })
  return { observation, metadata }
})
