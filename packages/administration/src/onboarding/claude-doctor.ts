import { Effect } from "effect"
import { diagnoseClaudeHookScope } from "./claude-hook-scope.ts"
import { observeClaudeInstallation, type ClaudeInstallationRequest } from "./claude-installation.ts"
import { hookDefinitionsCheck, type DoctorCheck } from "./doctor-check.ts"

export interface ClaudeDoctorRequest extends ClaudeInstallationRequest {
  readonly cwd: string
  readonly ruleFileChecks?: ReadonlyArray<DoctorCheck>
  readonly managedSettingsDirectory?: string
}

export const diagnoseClaudeIntegration = Effect.fn("ClaudeDoctor.diagnose")(function* (request: ClaudeDoctorRequest) {
  const { userSettings, ownedMarkers, compatibility, inspection } = yield* observeClaudeInstallation(request)
  const hookScope =
    "integrations" in inspection && !inspection.integrations.hooks
      ? []
      : [
          yield* diagnoseClaudeHookScope({
            cwd: request.cwd,
            userSettings,
            ownedMarkers,
            managedSettingsDirectory: request.managedSettingsDirectory
          })
        ]
  const checks = [
    { stage: "host", status: compatibility.host.supported ? "ready" : "unsupported", observed: compatibility.host },
    {
      stage: "runtime",
      status: compatibility.runtime.observed === compatibility.runtime.required ? "ready" : "unsupported",
      observed: compatibility.runtime
    },
    {
      stage: "configuration-ownership",
      status: inspection.status === "conflict" ? "conflict" : inspection.installed ? "ready" : "missing",
      observed: inspection
    },
    ...hookScope,
    ...("outdatedHooks" in inspection && inspection.outdatedHooks !== undefined
      ? [hookDefinitionsCheck("claude", inspection.outdatedHooks)]
      : []),
    {
      stage: "native-trust",
      status: "unknown",
      observed: "Claude Code workspace trust and hook approval are host-owned"
    },
    ...(request.ruleFileChecks ?? []),
    { stage: "file-selection", status: "unknown", observed: "inspect effective file settings" }
  ]
  return {
    version: 1 as const,
    operation: "doctor" as const,
    status: checks.some(
      (check) => check.status === "conflict" || check.status === "unsupported" || check.status === "missing"
    )
      ? ("not-ready" as const)
      : ("unknown" as const),
    offline: true as const,
    readOnly: true as const,
    providerCalls: 0 as const,
    checks
  }
})
