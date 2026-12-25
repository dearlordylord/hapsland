import * as Effect from "effect/Effect"
import { type InstallationOperation, installationReinstall, installationDigest } from "./request.ts"
import { doctorRuleFileChecks } from "./diagnostics.ts"

const claudeInstallationRequest = (operation: Extract<InstallationOperation, { host: "claude" }>) => {
  return {
    ...installationReinstall(operation),
    ...(operation.integrations === undefined ? {} : { integrations: operation.integrations }),
    ...(operation.claudeHome === undefined ? {} : { claudeHome: operation.claudeHome }),
    ...(!("claudeExecutable" in operation) || operation.claudeExecutable === undefined
      ? {}
      : { claudeExecutable: operation.claudeExecutable }),
    ...installationDigest(operation)
  }
}

export const dispatchClaudeInstallation = Effect.fn("Cli.dispatchClaudeInstallation")(function* (
  operation: Extract<InstallationOperation, { host: "claude" }>,
  userConfigPath: string | undefined
) {
  if (operation.operation === "doctor") {
    const { diagnoseClaudeIntegration } = yield* Effect.promise(() => import("../claude-doctor.ts"))
    return yield* diagnoseClaudeIntegration({
      ...claudeInstallationRequest(operation),
      cwd: operation.cwd,
      ruleFileChecks: yield* doctorRuleFileChecks(operation.cwd, userConfigPath)
    })
  }
  const {
    previewClaudeInstallation,
    installClaudeIntegration,
    previewClaudeUpdate,
    updateClaudeIntegration,
    uninstallClaudeIntegration
  } = yield* Effect.promise(() => import("../claude-installation.ts"))
  const claudeInstallationHandlers = {
    "install-preview": previewClaudeInstallation,
    install: installClaudeIntegration,
    "update-preview": previewClaudeUpdate,
    update: updateClaudeIntegration,
    uninstall: uninstallClaudeIntegration
  }

  return yield* claudeInstallationHandlers[operation.operation](claudeInstallationRequest(operation))
})
