import * as Effect from "effect/Effect"
import { captureStable, type CaptureHooks } from "./capture.ts"
import type { NativeEditMetadata, DirectAdvicee, EditPolicyRead } from "./observation.ts"
import { resolvedDirectFilePolicy, type DirectFilePolicy } from "./selection.ts"
import { loadConfiguration } from "@hapsland/runtime-inputs/configuration/load"

export type DirectCaptureOptions = {
  readonly observeNative?: (metadata: NativeEditMetadata) => void

  readonly userConfigPath?: string
  readonly captureHooks?: CaptureHooks
  /** The policy the pre-edit hook registered; without it the current configuration decides. */
  readonly capturePolicy?: (
    root: string,
    advicee: DirectAdvicee,
    path: string
  ) => Effect.Effect<EditPolicyRead<DirectFilePolicy>>
}

/** Resolve edit-owned policy before either native adapter reads source. */
export const captureEditPolicy = Effect.fn("DirectEvent.captureEditPolicy")(function* (
  options: DirectCaptureOptions,
  root: string,
  advicee: DirectAdvicee,
  path: string
) {
  if (options.capturePolicy !== undefined) return yield* options.capturePolicy(root, advicee, path)
  const configuration = yield* loadConfiguration(
    root,
    options.userConfigPath === undefined ? {} : { userConfigPath: options.userConfigPath }
  )
  return { status: "policy", policy: resolvedDirectFilePolicy(configuration.policy) } as const
})

export const captureNativeTarget = Effect.fn("DirectEvent.captureNativeTarget")(function* (
  metadata: NativeEditMetadata,
  relativePath: string,
  absolutePath: string,
  options: DirectCaptureOptions
) {
  const captured = yield* captureStable(
    metadata.root,
    { relativePath, absolutePath },
    options.captureHooks,
    metadata.rootIdentity
  )
  if (captured.status === "unavailable") {
    options.observeNative?.({ ...metadata, diagnostic: captured.diagnostic })
    return undefined
  }
  return captured.capture
})
