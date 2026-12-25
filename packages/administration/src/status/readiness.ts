import * as Effect from "effect/Effect"
import { selectFile } from "@hapsland/runtime-inputs/configuration/decision"
import { loadConfiguration } from "@hapsland/runtime-inputs/configuration/load"
import { unreadableRuleFiles, type UnreadableRuleFile } from "@hapsland/review-definition/rules/loader"
import { type ReviewSettings } from "@hapsland/review-definition/runtime/review-config"

export const fileSelectionReadiness = (settings: ReviewSettings) => {
  const includesEmpty = settings.configuration.policy.includes.length === 0
  const userExcludeAll = settings.configuration.policy.excludes.some(
    (entry) => entry.origin.layer === "user" && entry.value === "**/*"
  )
  const excludeAll = settings.configuration.policy.excludes.some((entry) => entry.value === "**/*")
  const selected = selectFile({ protected: false, excluded: excludeAll, includesEmpty, included: true }) === "selected"
  return {
    selected,
    observed: includesEmpty
      ? "effective include list selects no files"
      : userExcludeAll
        ? "user file settings exclude all files"
        : excludeAll
          ? "effective file settings exclude all files"
          : "effective file settings loaded"
  }
}

export const unreadableConfiguredRules = Effect.fn("Readiness.unreadableConfiguredRules")(function* (
  root: string,
  userConfigPath: string | undefined
) {
  const capture = yield* loadConfiguration(root, userConfigPath === undefined ? {} : { userConfigPath }).pipe(
    Effect.result
  )
  return capture._tag === "Success" ? yield* unreadableRuleFiles(capture.success.policy.layers) : []
})

export const unreadableRuleLine = (rule: UnreadableRuleFile): string =>
  `rule file ${rule.problem}: ${rule.path} (${rule.field} in ${rule.source})`

export const UNREADABLE_RULE_ACTION =
  "restore each rule file, or remove its entry from rules in the configuration that names it"
