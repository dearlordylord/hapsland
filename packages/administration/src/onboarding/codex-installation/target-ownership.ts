import { OWNERSHIP_VERSION } from "./ownership.ts"
import type { buildInputs } from "./runtime-inputs.ts"
import { type OwnershipRecord } from "./ownership.ts"
import { expectedRuntimeVersion, commandFromEntrypoint } from "@hapsland/runtime-environment/runtime/package-runtime"
import { OWNED_MARKER, hookFingerprint } from "./hook-identity.ts"
import { codexHookGroups } from "./hooks.ts"
import { HOOKS_FEATURE_FINGERPRINT } from "./hooks-feature.ts"

export const makeOwnershipRecord = (
  inputs: ReturnType<typeof buildInputs>,
  fingerprint: string,
  featureOwned: boolean
): OwnershipRecord => {
  const groups = codexHookGroups(inputs)
  return {
    version: OWNERSHIP_VERSION,
    adapter: "codex",
    codexHome: inputs.home,
    runtimeVersion: expectedRuntimeVersion(inputs.entrypoint),
    packageVersion: inputs.packageVersion,
    residentProtocol: inputs.residentProtocol,
    ...commandFromEntrypoint(inputs.executable, inputs.entrypoint),
    marker: OWNED_MARKER,
    hookFingerprint: fingerprint,
    hookGroups: groups,
    composedFingerprints: {
      preToolUse: hookFingerprint(groups.PreToolUse),
      stop: hookFingerprint(groups.Stop),
      subagentStop: hookFingerprint(groups.SubagentStop)
    },
    owned: [
      ...(inputs.binding === undefined
        ? []
        : [{ file: inputs.binding.path, kind: "hook" as const, fingerprint: inputs.binding.fingerprint }]),
      ...(featureOwned
        ? [{ file: inputs.paths.config, kind: "feature" as const, fingerprint: HOOKS_FEATURE_FINGERPRINT }]
        : []),
      { file: inputs.paths.hooks, kind: "hook", fingerprint }
    ]
  }
}
