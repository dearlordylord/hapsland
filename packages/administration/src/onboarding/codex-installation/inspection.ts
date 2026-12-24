import { inspectMcp } from "./mcp.ts"
import { resolveIntegrationSelection } from "../integration-selection.ts"
import { type InstallationRequest, RESULT_VERSION } from "./request.ts"
import { pathsFor } from "./paths.ts"
import { resolve, join } from "node:path"
import { homedir } from "node:os"
import { snapshot } from "./file-snapshots.ts"
import { OWNED_MARKER, COMPOSED_MARKER, hookFingerprint } from "./hook-identity.ts"
import { type JsonObject, isObject, parseJsonObject } from "./configuration-values.ts"
import { type OwnershipRecord, readOwnership } from "./ownership.ts"
import type { buildInputs } from "./runtime-inputs.ts"
import { resolveInputs, probeRuntime, compatibility } from "./runtime-inputs.ts"
import { validateToml } from "./hooks-feature.ts"
import { currentCatalogGroups, markerCount, postToolUseGroups, isOwnedPostGroup, withComposedGroups } from "./hooks.ts"
import { outdatedHookEvents } from "../hook-reconciliation.ts"
import { Effect } from "effect"
import { readJournal } from "./journal.ts"
import { validateJournalScope } from "./recovery/scope.ts"
import { commandEntrypoint, expectedRuntimeVersion } from "@hapsland/runtime-environment/runtime/package-runtime"
import { conflictResult } from "./results.ts"

/** Read-only ownership/configuration inspection independent of host compatibility. */
/** Discover owned registration state without requiring this package or host version to be current. */
export const hasCodexRegistration = (request: InstallationRequest): boolean => {
  const paths = pathsFor(resolve(request.codexHome ?? process.env.CODEX_HOME ?? join(homedir(), ".codex")))
  if (snapshot(paths.ownership).exists || snapshot(paths.journal).exists) return true
  const hooks = snapshot(paths.hooks).content
  return hooks.includes(OWNED_MARKER) || hooks.includes(COMPOSED_MARKER)
}

const requireEnabledHooksFeature = (config: JsonObject) => {
  if (!isObject(config.features) || config.features.hooks !== true)
    throw new Error("Codex hooks feature is missing or disabled")
}

/** Compare with what an update installs, keeping the installed Codex version so host upgrades do not count. */
const outdatedCodexHooks = (hooks: JsonObject, group: unknown, inputs: ReturnType<typeof buildInputs>): string[] =>
  outdatedHookEvents(
    hooks,
    currentCatalogGroups(
      inputs.executable,
      inputs.entrypoint,
      group,
      inputs.controlledReviewer,
      inputs.binding?.command
    ),
    [OWNED_MARKER, COMPOSED_MARKER]
  )

const validateInspectedOwnership = (
  ownership: OwnershipRecord,
  inputs: ReturnType<typeof buildInputs>
): string[] | undefined => {
  if (ownership.codexHome !== inputs.home) throw new Error("ownership record targets another Codex home")
  if (ownership.mcp !== undefined) inspectMcp(inputs, ownership)
  if (!resolveIntegrationSelection(undefined, ownership.integrations).hooks) return undefined
  const config = validateToml(snapshot(inputs.paths.config))
  requireEnabledHooksFeature(config)
  const hooks = parseJsonObject(snapshot(inputs.paths.hooks))
  if (markerCount(hooks) !== 1 || postToolUseGroups(hooks).filter(isOwnedPostGroup).length !== 1)
    throw new Error("owned Codex hook is missing or duplicated")
  const group = postToolUseGroups(hooks).find(isOwnedPostGroup)
  if (hookFingerprint(group) !== ownership.hookFingerprint) {
    throw new Error("owned Codex hook was locally modified")
  }
  if (ownership.composedFingerprints !== undefined) {
    withComposedGroups(hooks, undefined, ownership.composedFingerprints)
  }
  return outdatedCodexHooks(hooks, group, inputs)
}

export const inspectCodexInstallation = Effect.fn("CodexInstallation.inspect")(function* (
  request: InstallationRequest
) {
  const inputs = yield* resolveInputs(request)
  try {
    const pendingJournal = readJournal(inputs.paths.journal)
    if (pendingJournal !== undefined) {
      validateJournalScope(pendingJournal, inputs)
      return {
        version: RESULT_VERSION,
        operation: "inspect-installation",
        status: "partial",
        installed: false,
        hooksReady: false,
        host: { adapter: "codex", home: inputs.home },
        recovery: {
          operation: pendingJournal.operation,
          proposalDigest: pendingJournal.proposalDigest,
          completedFiles: pendingJournal.completed.length,
          totalFiles: pendingJournal.mutations.length
        }
      }
    }
    const ownership = readOwnership(inputs.paths.ownership)
    const integrations =
      ownership === undefined ? undefined : resolveIntegrationSelection(undefined, ownership.integrations)
    let installed = false
    let outdatedHooks: string[] | undefined
    if (ownership !== undefined) {
      outdatedHooks = validateInspectedOwnership(ownership, inputs)
      const pinnedInputs = { ...inputs }
      pinnedInputs.executable = ownership.executable
      pinnedInputs.entrypoint = commandEntrypoint(ownership)
      pinnedInputs.runtimeProbe = yield* probeRuntime(ownership.executable)
      installed =
        compatibility(pinnedInputs).supported &&
        ownership.runtimeVersion === expectedRuntimeVersion(pinnedInputs.entrypoint)
    }
    return {
      version: RESULT_VERSION,
      operation: "inspect-installation",
      status: installed ? "installed" : "missing",
      installed,
      hooksReady: installed && integrations?.hooks === true,
      ...(integrations === undefined ? {} : { integrations }),
      ...(outdatedHooks === undefined ? {} : { outdatedHooks }),
      host: { adapter: "codex", home: inputs.home }
    }
  } catch (cause) {
    return conflictResult(
      "inspect-installation",
      cause instanceof Error ? cause.message : "installation inspection failed",
      inputs.home
    )
  }
})
