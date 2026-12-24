import { standaloneHookBinding, bindingDigest, sameStandaloneImplementation } from "./hook-binding.ts"
import { commandHookEvents, commandHookGroup } from "@hapsland/runtime-environment/runtime/hook-catalog"
import {
  packageCommand,
  commandEntrypoint,
  commandTokens,
  commandFromEntrypoint,
  versionProbeArguments,
  observedRuntimeVersion,
  expectedRuntimeVersion
} from "@hapsland/runtime-environment/runtime/package-runtime"
import { isClaudeAgentRuntimeVersion } from "@hapsland/native-observation/direct-event/observation"
import { Config, Effect, Option, Schema } from "effect"
import { execFileClosedStdin } from "@hapsland/runtime-environment/process/closed-stdin"
import { createHash } from "node:crypto"
import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { atomicInstallationFile } from "./atomic-installation-file.ts"
import {
  ClaudeOwnedRecord as OwnedRecord,
  ClaudeOwnedIdentity,
  type ClaudePendingTransition,
  claudeTransitionHash,
  claudeOwnedHooks,
  claudeUnownedSettings,
  claudeMcpProjection,
  assertClaudeTransitionSlot,
  CLAUDE_OWNED_EVENTS
} from "./claude-installation-transition.ts"

import { withInstallationLock } from "./installation-lock.ts"
import { IntegrationSelection, resolveIntegrationSelection } from "./integration-selection.ts"
import { diagnoseClaudeHookScope } from "./claude-hook-scope.ts"
import {
  assertClaudeSkillDirectories,
  planClaudeMcp,
  selectedClaudeMcpAssets,
  type ClaudeMcpOwnership
} from "./claude-mcp.ts"
import {
  canonicalJson as canonical,
  outdatedHookEvents,
  reconcileOwnedEvent,
  removeMarkedHandlers,
  retainedHookSubset
} from "./hook-reconciliation.ts"

export class ClaudeInstallationError extends Schema.TaggedError<ClaudeInstallationError>()("ClaudeInstallationError", {
  reason: Schema.NonEmptyString
}) {
  override get message() {
    return this.reason
  }
}

const MARKER = "--review-tool-owned=claude-v1"
const COMPOSED_MARKER = "--review-tool-composed-owned=claude-v1"
const TESTED_VERSION = "2.1.218"
const OWNERSHIP_VERSION = 1
type JsonObject = Record<string, unknown>

export interface ClaudeInstallationRequest {
  readonly claudeHome?: string
  readonly claudeExecutable?: string
  readonly proposalDigest?: string
  readonly reinstall?: boolean
  readonly integrations?: IntegrationSelection
}

export interface ClaudeDoctorRequest extends ClaudeInstallationRequest {
  readonly cwd: string
  /** Replaces the platform managed-settings directory. */
  readonly managedSettingsDirectory?: string
}

const object = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value)
const digest = (value: string) => createHash("sha256").update(value).digest("hex")
const encode = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`
const error = (cause: unknown) => (cause instanceof Error ? cause.message : "installation failed")

const paths = (home: string, customProfile = true) => ({
  settings: join(home, "settings.json"),
  binding: join(home, ".hapsland", "claude-hook-launcher.sh"),
  ownership: join(home, ".hapsland", "claude-installation-v1.json"),
  lock: join(home, ".hapsland", "claude-installation.lock"),
  mcp: customProfile ? join(home, ".claude.json") : join(homedir(), ".claude.json"),
  skill: join(home, "skills", "hapsland-rule-authoring", "SKILL.md")
})

const file = (path: string): string | undefined => {
  try {
    const stat = lstatSync(path)
    if (!stat.isFile()) throw new Error(`configuration is not a regular file: ${path}`)
    return readFileSync(path, "utf8")
  } catch (cause) {
    if (object(cause) && cause.code === "ENOENT") return undefined
    throw cause
  }
}

const parseObject = (content: string | undefined, label: string): JsonObject => {
  if (content === undefined) return {}
  try {
    const value: unknown = JSON.parse(content)
    if (object(value)) return value
  } catch {
    /* reported below */
  }
  throw new Error(`${label} must contain a JSON object`)
}

const readRecord = (path: string): OwnedRecord | undefined => {
  const content = file(path)
  if (content === undefined) return undefined
  const value = Option.getOrThrowWith(
    Schema.decodeUnknownOption(OwnedRecord, { onExcessProperty: "error" })(
      parseObject(content, "Claude ownership record")
    ),
    () => new Error("Claude ownership record has an unsupported shape")
  )
  if (
    value.version !== OWNERSHIP_VERSION ||
    value.adapter !== "claude" ||
    (value.integrations === undefined
      ? value.hookDigest === undefined || value.command === undefined
      : value.integrations.hooks && (value.hookDigest === undefined || value.command === undefined))
  ) {
    throw new Error("Claude ownership record has an unsupported shape")
  }
  return value
}

const countMarker = (value: unknown): number =>
  typeof value === "string"
    ? value.includes(MARKER)
      ? 1
      : 0
    : Array.isArray(value)
      ? value.reduce<number>((sum, item) => sum + countMarker(item), 0)
      : object(value)
        ? Object.values(value).reduce<number>((sum, item) => sum + countMarker(item), 0)
        : 0

const groups = (settings: JsonObject): ReadonlyArray<unknown> => {
  if (settings.hooks === undefined) return []
  if (!object(settings.hooks)) throw new Error("Claude settings hooks must be an object")
  const post = settings.hooks.PostToolUse
  if (post === undefined) return []
  if (!Array.isArray(post)) throw new Error("Claude settings PostToolUse must be an array")
  return post
}

const owned = (settings: JsonObject): { index: number; group: unknown } | undefined => {
  if (countMarker(settings) > 1) throw new Error("duplicate owned Claude hook markers require reconciliation")
  const foundGroups = groups(settings)
    .map((group, index) => ({ group, index }))
    .filter(({ group }) => countMarker(group) === 1 || JSON.stringify(group).includes(COMPOSED_MARKER))
  if (foundGroups.length > 1) throw new Error("duplicate owned Claude PostToolUse groups require reconciliation")
  const found = foundGroups[0]
  if (countMarker(settings) === 1 && found === undefined) throw new Error("owned Claude marker is outside PostToolUse")
  return found
}

const withGroups = (settings: JsonObject, next: ReadonlyArray<unknown>): JsonObject => {
  const hooks = { ...(settings.hooks as JsonObject | undefined) }
  if (next.length === 0) delete hooks.PostToolUse
  else hooks.PostToolUse = next
  const result = { ...settings }
  if (Object.keys(hooks).length === 0) delete result.hooks
  else result.hooks = hooks
  return result
}

type ComposedEvent = Exclude<(typeof CLAUDE_OWNED_EVENTS)[number], "PostToolUse">
const withComposedGroup = (
  settings: JsonObject,
  event: ComposedEvent,
  next: unknown | undefined,
  expectedDigest: string | undefined,
  restoreMissing = false,
  expectedGroup?: unknown
): JsonObject =>
  reconcileOwnedEvent(settings, event, next, {
    marker: COMPOSED_MARKER,
    fingerprint: (group) => digest(canonical(group)),
    expectedFingerprint: expectedDigest,
    expectedGroup,
    restoreMissing,
    label: "Claude"
  })

const host = (observed: string) => {
  const version = /^(\d+\.\d+\.\d+)(?: \(Claude Code\))?$/.exec(observed)?.[1] ?? "unavailable"
  return {
    supported: isClaudeAgentRuntimeVersion(version),
    observed,
    version,
    tested: version === TESTED_VERSION,
    testedVersions: [TESTED_VERSION],
    required: "Claude Code with a stable semantic version"
  }
}

const inputs = (
  request: ClaudeInstallationRequest,
  configured: { runtime: string; entrypoint: string },
  observed: string,
  runtimeObserved: string,
  configuredHome: string | undefined
) => {
  const selectedHome = request.claudeHome ?? configuredHome
  const home = resolve(selectedHome ?? join(homedir(), ".claude"))
  const runtime = resolve(configured.runtime)
  let entrypoint = resolve(configured.entrypoint)
  try {
    entrypoint = realpathSync(entrypoint)
  } catch {
    /* readiness reports missing path */
  }
  const binding = standaloneHookBinding(runtime, entrypoint, home, "claude")
  const options = {
    command: binding?.command ?? commandTokens(runtime, entrypoint).map(quote).join(" "),
    editMarker: MARKER,
    composedMarker: COMPOSED_MARKER,
    versionFlag: `--claude-version=${host(observed).version}`
  }
  const group = commandHookGroup("claude", "PostToolUse", options)
  const command = group.hooks[0]!.command
  const stopGroup = commandHookGroup("claude", "Stop", options)
  const subagentStopGroup = commandHookGroup("claude", "SubagentStop", options)
  const preGroup = commandHookGroup("claude", "PreToolUse", options)
  const promptGroup = commandHookGroup("claude", "UserPromptSubmit", options)
  const interruptGroup = commandHookEvents("claude", host(observed).version).includes("Interrupt")
    ? commandHookGroup("claude", "Interrupt", options)
    : undefined
  return {
    home,
    runtime,
    entrypoint,
    binding,
    command,
    hookCommand: options.command,
    group,
    preGroup,
    stopGroup,
    subagentStopGroup,
    promptGroup,
    interruptGroup,
    paths: paths(home, selectedHome !== undefined),
    host: host(observed),
    runtimeObserved
  }
}

const resolveInputs = Effect.fn("ClaudeInstallation.inputs")(
  function* (request: ClaudeInstallationRequest) {
    const configuredHome =
      request.claudeHome === undefined
        ? Option.getOrUndefined(yield* Config.option(Config.NonEmptyString("CLAUDE_CONFIG_DIR")))
        : undefined
    const runtime = yield* Config.NonEmptyString("REVIEW_INSTALL_RUNTIME").pipe(
      Config.withDefault(packageCommand("hook").executable)
    )
    const entrypoint = yield* Config.NonEmptyString("REVIEW_INSTALL_ENTRYPOINT").pipe(
      Config.withDefault(commandEntrypoint(packageCommand("hook")))
    )
    const hostRun = yield* execFileClosedStdin(request.claudeExecutable ?? "claude", ["--version"], {
      env: process.env,
      timeout: 2_000,
      maxBuffer: 1_048_576
    })
    const runtimeRun = yield* execFileClosedStdin(resolve(runtime), versionProbeArguments(runtime, entrypoint), {
      env: process.env,
      timeout: 2_000,
      maxBuffer: 1_048_576
    })
    return yield* Effect.try({
      try: () =>
        inputs(
          request,
          { runtime, entrypoint },
          hostRun.succeeded ? hostRun.stdout.trim() : "unavailable",
          runtimeRun.succeeded ? observedRuntimeVersion(runtimeRun.stdout) : "unavailable",
          configuredHome
        ),
      catch: () => new ClaudeInstallationError({ reason: "installation inputs unavailable" })
    })
  },
  Effect.mapError(() => new ClaudeInstallationError({ reason: "Claude installation configuration is invalid" }))
)

const ready = (input: ReturnType<typeof inputs>) => {
  const version = input.runtimeObserved
  let entrypointReady = false
  try {
    entrypointReady = statSync(input.entrypoint).isFile()
  } catch {
    /* reported as unavailable */
  }
  return {
    supported: input.host.supported && version === expectedRuntimeVersion(input.entrypoint) && entrypointReady,
    host: input.host,
    runtime: { observed: version, required: expectedRuntimeVersion(input.entrypoint) },
    entrypoint: { path: input.entrypoint, ready: entrypointReady }
  }
}

type Kind = "install" | "update" | "uninstall"
type ClaudeInputs = ReturnType<typeof inputs>
type OwnedHookGroup = NonNullable<ReturnType<typeof owned>>
const readPlanRecord = (request: ClaudeInstallationRequest, input: ClaudeInputs): OwnedRecord | undefined => {
  let record: OwnedRecord | undefined
  try {
    record = readRecord(input.paths.ownership)
  } catch (cause) {
    if (!request.reinstall) throw cause
    const content = file(input.paths.ownership)
    let damaged: unknown
    try {
      damaged = JSON.parse(content ?? "{}")
    } catch {
      if (content?.includes('"pending"')) throw cause
    }
    if (object(damaged) && Object.hasOwn(damaged, "pending")) throw cause
  }
  if (record !== undefined && record.home !== input.home)
    throw new Error("Claude ownership record belongs to another home")
  return record
}
const assertNoComposedRecord = (settings: JsonObject): void => {
  for (const event of CLAUDE_OWNED_EVENTS)
    if (event !== "PostToolUse") withComposedGroup(settings, event, undefined, undefined)
}
const currentHookMatches = (record: OwnedRecord, current: OwnedHookGroup): boolean =>
  digest(canonical(current.group)) === record.hookDigest ||
  retainedHookSubset(current.group, record.hookGroups?.PostToolUse)
const assertOwnedHook = (record: OwnedRecord | undefined, current: OwnedHookGroup | undefined): void => {
  if (current !== undefined && record === undefined) throw new Error("owned Claude hook has no ownership record")
  if (record !== undefined && current !== undefined && !currentHookMatches(record, current))
    throw new Error("owned Claude hook is missing or locally modified")
}
const assertInstallableRecord = (kind: Kind, record: OwnedRecord | undefined): void => {
  if (kind === "install" && record !== undefined) throw new Error("Claude integration already installed; use update")
}
const assertUpdatableRecord = (
  kind: Kind,
  request: ClaudeInstallationRequest,
  previous: OwnedRecord | undefined
): void => {
  if (kind === "update" && previous === undefined && !request.reinstall)
    throw new Error("Claude integration is not installed")
}
const assertPlanKind = (
  kind: Kind,
  request: ClaudeInstallationRequest,
  record: OwnedRecord | undefined,
  previous: OwnedRecord | undefined
): void => {
  assertInstallableRecord(kind, record)
  assertUpdatableRecord(kind, request, previous)
}
const plannedPostToolGroups = (
  kind: Kind,
  settings: JsonObject,
  input: ClaudeInputs,
  current: OwnedHookGroup | undefined
): unknown[] => {
  const next = [...groups(settings)]
  if (kind === "uninstall") {
    if (current !== undefined) next.splice(current.index, 1)
  } else if (current === undefined) next.push(input.group)
  else next[current.index] = input.group
  return next
}
const nextComposedGroup = (kind: Kind, group: unknown): unknown | undefined =>
  kind === "uninstall" ? undefined : group
const composedPlanEvents = (kind: Kind, input: ClaudeInputs, record: OwnedRecord | undefined) => {
  const composed: Partial<NonNullable<OwnedRecord["composed"]>> = record?.composed ?? {}
  const expected: Record<string, unknown> = record?.hookGroups ?? {}
  return [
    {
      event: "PreToolUse" as const,
      next: nextComposedGroup(kind, input.preGroup),
      fingerprint: composed.preToolUseDigest,
      expected: expected.PreToolUse
    },
    {
      event: "Stop" as const,
      next: nextComposedGroup(kind, input.stopGroup),
      fingerprint: composed.stopDigest,
      expected: expected.Stop
    },
    {
      event: "SubagentStop" as const,
      next: nextComposedGroup(kind, input.subagentStopGroup),
      fingerprint: composed.subagentStopDigest,
      expected: expected.SubagentStop
    },
    {
      event: "UserPromptSubmit" as const,
      next: nextComposedGroup(kind, input.promptGroup),
      fingerprint: composed.promptDigest,
      expected: expected.UserPromptSubmit
    },
    {
      event: "Interrupt" as const,
      next: nextComposedGroup(kind, input.interruptGroup),
      fingerprint: composed.interruptDigest,
      expected: expected.Interrupt
    }
  ]
}
const plannedSettings = (
  kind: Kind,
  settings: JsonObject,
  postGroups: readonly unknown[],
  input: ClaudeInputs,
  record: OwnedRecord | undefined
): JsonObject => {
  if (kind === "uninstall" && record === undefined) return settings
  let next = withGroups(settings, postGroups)
  for (const event of composedPlanEvents(kind, input, record))
    next = withComposedGroup(next, event.event, event.next, event.fingerprint, true, event.expected)
  return next
}
const installationOwnedRecord = (
  input: ClaudeInputs,
  integrations: IntegrationSelection,
  mcp: ClaudeMcpOwnership | undefined
): OwnedRecord => ({
  version: OWNERSHIP_VERSION,
  adapter: "claude",
  home: input.home,
  integrations,
  ...(mcp === undefined ? {} : { mcp }),
  ...(integrations.hooks
    ? {
        hookDigest: digest(canonical(input.group)),
        command: input.command,
        ...(input.binding === undefined
          ? {}
          : {
              bindingDigest: input.binding.fingerprint,
              implementation: commandFromEntrypoint(input.runtime, input.entrypoint)
            }),
        hookGroups: {
          PostToolUse: input.group,
          PreToolUse: input.preGroup,
          Stop: input.stopGroup,
          SubagentStop: input.subagentStopGroup,
          UserPromptSubmit: input.promptGroup,
          ...(input.interruptGroup === undefined ? {} : { Interrupt: input.interruptGroup })
        },
        composed: {
          preToolUseDigest: digest(canonical(input.preGroup)),
          stopDigest: digest(canonical(input.stopGroup)),
          promptDigest: digest(canonical(input.promptGroup)),
          subagentStopDigest: digest(canonical(input.subagentStopGroup)),
          ...(input.interruptGroup === undefined ? {} : { interruptDigest: digest(canonical(input.interruptGroup)) })
        }
      }
    : {})
})
const missingContentDigest = (content: string | undefined): string => digest(content ?? "<missing>")
const plannedSettingsContent = (
  kind: Kind,
  record: OwnedRecord | undefined,
  before: string | undefined,
  next: JsonObject
): string | undefined =>
  (kind === "uninstall" && record === undefined) ||
  (before !== undefined && canonical(parseObject(before, "Claude settings.json")) === canonical(next))
    ? before
    : encode(next)
const assertOwnedBinding = (
  before: string | undefined,
  request: ClaudeInstallationRequest,
  record: OwnedRecord | undefined
): void => {
  if (
    before !== undefined &&
    !request.reinstall &&
    (record?.bindingDigest === undefined || bindingDigest(before) !== record.bindingDigest)
  )
    throw new Error("Claude hook launcher was locally modified or is not owned")
}
const equivalentUpdate = (
  kind: Kind,
  record: OwnedRecord | undefined,
  beforeBinding: string | undefined,
  input: ClaudeInputs,
  beforeSettings: string | undefined,
  afterSettings: string | undefined
): boolean =>
  kind === "update" &&
  record?.implementation !== undefined &&
  record.bindingDigest !== undefined &&
  beforeBinding !== undefined &&
  sameStandaloneImplementation(record.implementation, commandFromEntrypoint(input.runtime, input.entrypoint)) &&
  beforeSettings === afterSettings
const plannedBindingContent = (
  kind: Kind,
  record: OwnedRecord | undefined,
  equivalent: boolean,
  input: ClaudeInputs,
  before: string | undefined
): string | undefined => {
  if (kind === "uninstall") return record?.bindingDigest === undefined ? before : undefined
  return equivalent ? before : (input.binding?.content ?? before)
}
const planBase = (kind: Kind, request: ClaudeInstallationRequest, input: ReturnType<typeof inputs>) => {
  const beforeRecord = file(input.paths.ownership)
  const previousRecord = readPlanRecord(request, input)
  const integrations = Schema.decodeUnknownSync(IntegrationSelection)(
    resolveIntegrationSelection(request.integrations, previousRecord?.integrations)
  )
  const managesHooks = integrations.hooks || previousRecord?.hookDigest !== undefined
  const beforeSettings = managesHooks ? file(input.paths.settings) : undefined
  const beforeBinding = managesHooks ? file(input.paths.binding) : undefined
  const originalSettings = parseObject(beforeSettings, "Claude settings.json")
  const settings = request.reinstall
    ? removeMarkedHandlers(originalSettings, [MARKER, COMPOSED_MARKER])
    : originalSettings
  const record = request.reinstall ? undefined : previousRecord
  const hookRecord = record?.hookDigest === undefined ? undefined : record
  const current = owned(settings)
  if (hookRecord === undefined) assertNoComposedRecord(settings)
  assertOwnedHook(hookRecord, current)
  assertPlanKind(kind, request, record, previousRecord)
  const hookKind = kind === "uninstall" || !integrations.hooks ? "uninstall" : kind
  const nextGroups = plannedPostToolGroups(hookKind, settings, input, current)
  const nextSettings = plannedSettings(hookKind, settings, nextGroups, input, hookRecord)
  const afterSettings = plannedSettingsContent(hookKind, hookRecord, beforeSettings, nextSettings)
  if (managesHooks) assertOwnedBinding(beforeBinding, request, previousRecord)
  const equivalent = equivalentUpdate(hookKind, previousRecord, beforeBinding, input, beforeSettings, afterSettings)
  const afterBinding = plannedBindingContent(hookKind, previousRecord, equivalent, input, beforeBinding)
  const managesMcp = integrations.mcp || previousRecord?.mcp !== undefined
  if (managesMcp) assertClaudeSkillDirectories(input.home, input.paths.skill)
  const beforeMcp = managesMcp ? file(input.paths.mcp) : undefined
  const beforeSkill = managesMcp ? file(input.paths.skill) : undefined
  const mcp = managesMcp
    ? planClaudeMcp({
        enabled: kind !== "uninstall" && integrations.mcp,
        configuration: input.paths.mcp,
        beforeConfiguration: beforeMcp,
        beforeSkill,
        owned: previousRecord?.mcp,
        target: input
      })
    : { afterConfiguration: beforeMcp, afterSkill: beforeSkill, ownership: undefined, entry: undefined }
  const proposedRecord =
    kind === "uninstall"
      ? undefined
      : encode(
          equivalent && previousRecord !== undefined
            ? { ...previousRecord, integrations, mcp: mcp.ownership }
            : installationOwnedRecord(input, integrations, mcp.ownership)
        )
  const afterRecord =
    previousRecord !== undefined &&
    beforeRecord !== undefined &&
    proposedRecord !== undefined &&
    canonical(JSON.parse(beforeRecord)) === canonical(JSON.parse(proposedRecord))
      ? beforeRecord
      : proposedRecord
  const proposalDigest = digest(
    canonical({
      version: 1,
      adapter: "claude",
      operation: kind,
      home: input.home,
      beforeSettings: missingContentDigest(beforeSettings),
      beforeRecord: missingContentDigest(beforeRecord),
      beforeBinding: missingContentDigest(beforeBinding),
      afterBinding: missingContentDigest(afterBinding),
      afterSettings: missingContentDigest(afterSettings),
      afterRecord: missingContentDigest(afterRecord),
      mcpConfiguration: input.paths.mcp,
      beforeMcp: missingContentDigest(beforeMcp),
      afterMcp: missingContentDigest(mcp.afterConfiguration),
      beforeSkill: missingContentDigest(beforeSkill),
      afterSkill: missingContentDigest(mcp.afterSkill)
    })
  )
  return {
    transition: undefined,
    reinstall: request.reinstall === true,
    beforeIdentity: previousRecord ?? null,
    input,
    beforeSettings,
    beforeRecord,
    beforeBinding,
    afterBinding,
    afterSettings,
    afterRecord,
    integrations,
    managesHooks,
    managesMcp,
    beforeMcp,
    beforeSkill,
    afterMcp: mcp.afterConfiguration,
    afterSkill: mcp.afterSkill,
    mcpEntry: mcp.entry,
    proposalDigest,
    noChange:
      beforeSettings === afterSettings &&
      beforeRecord === afterRecord &&
      beforeBinding === afterBinding &&
      beforeMcp === mcp.afterConfiguration &&
      beforeSkill === mcp.afterSkill
  }
}

const selectedTarget = (input: ClaudeInputs, mcp: boolean) => {
  const assets = mcp ? selectedClaudeMcpAssets(input) : undefined
  const bytesHash = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex")
  return {
    runtime: input.runtime,
    entrypoint: input.entrypoint,
    assetIdentity: digest(
      canonical({
        runtime: bytesHash(input.runtime),
        entrypoint: bytesHash(input.entrypoint),
        cli: assets === undefined ? undefined : bytesHash(assets.cli),
        skill: assets?.skill,
        entry: assets?.entry
      })
    )
  }
}
const identityFromContent = (content: string | undefined): ClaudeOwnedIdentity | null =>
  content === undefined
    ? null
    : Schema.decodeUnknownSync(ClaudeOwnedIdentity, { onExcessProperty: "error" })(JSON.parse(content))
const transitionSurrounding = (settings: string | undefined, mcp: string | undefined) => ({
  settings: claudeTransitionHash(claudeUnownedSettings(parseObject(settings, "Claude settings"))),
  mcp: claudeTransitionHash(claudeMcpProjection(parseObject(mcp, "Claude MCP")).unowned)
})
const createTransition = (
  kind: Kind,
  next: Omit<ReturnType<typeof planBase>, "transition">
): ClaudePendingTransition => ({
  reinstall: next.reinstall,
  operation: kind,
  approvedProposalDigest: next.proposalDigest,
  home: next.input.home,
  target: kind === "uninstall" ? null : selectedTarget(next.input, next.integrations.mcp),
  before: next.beforeIdentity,
  after: identityFromContent(next.afterRecord),
  slots: {
    binding: { before: claudeTransitionHash(next.beforeBinding), after: claudeTransitionHash(next.afterBinding) },
    skill: { before: claudeTransitionHash(next.beforeSkill), after: claudeTransitionHash(next.afterSkill) },
    mcpEntry: {
      before: claudeTransitionHash(claudeMcpProjection(parseObject(next.beforeMcp, "Claude MCP")).entry),
      after: claudeTransitionHash(claudeMcpProjection(parseObject(next.afterMcp, "Claude MCP")).entry)
    },
    hooks: Object.fromEntries(
      (next.managesHooks ? CLAUDE_OWNED_EVENTS : []).map((event) => [
        event,
        {
          before: claudeTransitionHash(claudeOwnedHooks(parseObject(next.beforeSettings, "Claude settings"), event)),
          after: claudeTransitionHash(claudeOwnedHooks(parseObject(next.afterSettings, "Claude settings"), event))
        }
      ])
    )
  },
  surrounding: transitionSurrounding(next.beforeSettings, next.beforeMcp)
})
const contentWithProjection = (before: string | undefined, value: JsonObject): string | undefined =>
  canonical(parseObject(before, "Claude configuration")) === canonical(value) ? before : encode(value)
const planRecovery = (
  kind: Kind,
  request: ClaudeInstallationRequest,
  input: ClaudeInputs,
  pending: ClaudePendingTransition
) => {
  if (pending.home !== input.home || pending.operation !== kind)
    throw new Error("Pending Claude transition belongs to another profile or operation")
  if ((kind === "uninstall") !== (pending.after === null) || (pending.before === null && pending.after === null))
    throw new Error("Pending Claude transition has inconsistent identities")
  for (const identity of [pending.before, pending.after]) {
    if (
      identity !== null &&
      (identity.home !== input.home || (identity.mcp !== undefined && identity.mcp.configuration !== input.paths.mcp))
    )
      throw new Error("Pending Claude ownership belongs to another profile")
  }
  const integrations = pending.after?.integrations ?? pending.before?.integrations ?? { hooks: true, mcp: false }
  if (request.integrations !== undefined && canonical(request.integrations) !== canonical(integrations))
    throw new Error("Pending Claude integration selection changed")
  if (kind !== "uninstall" && canonical(pending.target) !== canonical(selectedTarget(input, integrations.mcp)))
    throw new Error("Pending Claude selected package assets changed")
  if (kind === "uninstall" && pending.target !== null) throw new Error("Pending Claude uninstall has an invalid target")
  const managesHooks = pending.before?.hookDigest !== undefined || pending.after?.hookDigest !== undefined
  const managesMcp = pending.before?.mcp !== undefined || pending.after?.mcp !== undefined
  if (managesMcp) assertClaudeSkillDirectories(input.home, input.paths.skill)
  const beforeRecord = file(input.paths.ownership)
  const beforeSettings = managesHooks ? file(input.paths.settings) : undefined
  const beforeBinding = managesHooks ? file(input.paths.binding) : undefined
  const beforeMcp = managesMcp ? file(input.paths.mcp) : undefined
  const beforeSkill = managesMcp ? file(input.paths.skill) : undefined
  const settings = parseObject(beforeSettings, "Claude settings")
  const mcp = claudeMcpProjection(parseObject(beforeMcp, "Claude MCP"))
  assertClaudeTransitionSlot("binding", beforeBinding, pending.slots.binding)
  assertClaudeTransitionSlot("skill", beforeSkill, pending.slots.skill)
  assertClaudeTransitionSlot("MCP entry", mcp.entry, pending.slots.mcpEntry)
  if (
    canonical(Object.keys(pending.slots.hooks).sort()) !==
    canonical(managesHooks ? [...CLAUDE_OWNED_EVENTS].sort() : [])
  )
    throw new Error("Pending Claude hook slots are incomplete")
  for (const event of CLAUDE_OWNED_EVENTS) {
    const slot = pending.slots.hooks[event]
    if (slot !== undefined) assertClaudeTransitionSlot(event, claudeOwnedHooks(settings, event), slot)
  }
  const assets = pending.after?.mcp === undefined ? undefined : selectedClaudeMcpAssets(input)
  const fresh =
    pending.after === null
      ? undefined
      : installationOwnedRecord(
          input,
          integrations,
          assets === undefined
            ? undefined
            : { configuration: input.paths.mcp, entry: assets.entry, skillDigest: digest(assets.skill) }
        )
  const retainedHooks =
    pending.slots.binding.before === pending.slots.binding.after &&
    Object.values(pending.slots.hooks).every((slot) => slot.before === slot.after)
  if (fresh !== undefined && pending.after !== null) {
    const expected =
      retainedHooks && pending.before !== null ? { ...pending.before, integrations, mcp: fresh.mcp } : fresh
    if (canonical(identityFromContent(encode(expected))) !== canonical(pending.after))
      throw new Error("Pending Claude desired identity does not match the selected package")
  }
  const afterBinding = !managesHooks
    ? undefined
    : pending.after?.bindingDigest === undefined
      ? undefined
      : retainedHooks
        ? beforeBinding
        : input.binding?.content
  const afterSkill = assets?.skill
  const afterMcpValue = { ...mcp.unowned }
  if (pending.after?.mcp !== undefined)
    afterMcpValue.mcpServers = {
      ...(object(afterMcpValue.mcpServers) ? afterMcpValue.mcpServers : {}),
      hapsland: pending.after.mcp.entry
    }
  const afterMcp = managesMcp ? contentWithProjection(beforeMcp, afterMcpValue) : undefined
  let nextSettings = pending.reinstall ? claudeUnownedSettings(settings) : settings
  for (const event of CLAUDE_OWNED_EVENTS) {
    const slot = pending.slots.hooks[event]
    if (
      slot === undefined ||
      (!pending.reinstall && claudeTransitionHash(claudeOwnedHooks(settings, event)) === slot.after)
    )
      continue
    const group = pending.after?.hookGroups?.[event]
    if (event === "PostToolUse") {
      const current = owned(nextSettings)
      const next = [...groups(nextSettings)]
      if (current === undefined) {
        if (group !== undefined) next.push(group)
      } else if (group === undefined) next.splice(current.index, 1)
      else next[current.index] = group
      nextSettings = withGroups(nextSettings, next)
    } else {
      const current = claudeOwnedHooks(nextSettings, event)[0]
      nextSettings = withComposedGroup(
        nextSettings,
        event,
        group,
        current === undefined ? undefined : digest(canonical(current)),
        true,
        current
      )
    }
  }
  const afterSettings = managesHooks ? contentWithProjection(beforeSettings, nextSettings) : undefined
  const desiredSlots = {
    binding: afterBinding,
    skill: afterSkill,
    mcpEntry: claudeMcpProjection(parseObject(afterMcp, "Claude MCP")).entry
  }
  for (const name of ["binding", "skill", "mcpEntry"] as const)
    if (claudeTransitionHash(desiredSlots[name]) !== pending.slots[name].after)
      throw new Error(`Pending Claude desired ${name} does not match selected assets`)
  for (const event of CLAUDE_OWNED_EVENTS)
    if (
      pending.slots.hooks[event] !== undefined &&
      claudeTransitionHash(claudeOwnedHooks(nextSettings, event)) !== pending.slots.hooks[event]?.after
    )
      throw new Error("Pending Claude desired hooks do not match selected assets")
  const surrounding = transitionSurrounding(beforeSettings, beforeMcp)
  const proposalDigest =
    canonical(surrounding) === canonical(pending.surrounding)
      ? pending.approvedProposalDigest
      : digest(canonical({ pending, surrounding }))
  return {
    input,
    beforeSettings,
    beforeRecord,
    beforeBinding,
    afterBinding,
    afterSettings,
    afterRecord: pending.after === null ? undefined : encode(pending.after),
    integrations,
    managesHooks,
    managesMcp,
    beforeMcp,
    beforeSkill,
    afterMcp,
    afterSkill,
    mcpEntry: pending.after?.mcp?.entry,
    proposalDigest,
    noChange: false,
    beforeIdentity: pending.before,
    reinstall: pending.reinstall,
    transition: { ...pending, approvedProposalDigest: proposalDigest, surrounding }
  }
}
const plan = (kind: Kind, request: ClaudeInstallationRequest, input: ClaudeInputs) => {
  const pending = readPlanRecord(request, input)?.pending
  return pending === undefined ? planBase(kind, request, input) : planRecovery(kind, request, input, pending)
}

const resultError = (operation: string, cause: unknown, home?: string) => ({
  version: 1 as const,
  operation,
  status: "conflict" as const,
  home,
  error: { message: error(cause) }
})

const previewOperations = { install: "install-preview", update: "update-preview", uninstall: "uninstall" } as const
const proposalFileChange = (
  before: string | undefined,
  after: string | undefined,
  path: string,
  description: string
) => (before === after ? [] : [{ path, description }])
const previewHookGroups = (kind: Kind, next: ReturnType<typeof plan>, input: ClaudeInputs): Record<string, unknown> => {
  if (kind !== "uninstall")
    return next.integrations.hooks
      ? (installationOwnedRecord(input, next.integrations, undefined).hookGroups ?? {})
      : {}
  if (next.beforeRecord === undefined) return {}
  return readRecord(input.paths.ownership)?.hookGroups ?? {}
}
const requiresSupportedHost = (kind: Kind, supported: boolean): boolean => kind !== "uninstall" && !supported
const preview = (kind: Kind, request: ClaudeInstallationRequest, input: ReturnType<typeof inputs>) => {
  const operation = previewOperations[kind]
  try {
    const compatibility = ready(input)
    if (requiresSupportedHost(kind, compatibility.supported))
      return {
        version: 1 as const,
        operation,
        status: "unsupported" as const,
        host: { adapter: "claude", home: input.home, compatibility }
      }
    const next = plan(kind, request, input)
    return {
      version: 1 as const,
      operation,
      status: "preview" as const,
      host: { adapter: "claude", home: input.home, compatibility },
      integrations: next.integrations,
      proposal: {
        digest: next.proposalDigest,
        changes: [
          ...proposalFileChange(
            next.beforeSettings,
            next.afterSettings,
            input.paths.settings,
            "owned PostToolUse, PreToolUse, Stop, SubagentStop, UserPromptSubmit and, from Claude Code 2.1.335, Interrupt hooks"
          ),
          ...proposalFileChange(next.beforeRecord, next.afterRecord, input.paths.ownership, "Claude ownership record"),
          ...proposalFileChange(
            next.beforeBinding,
            next.afterBinding,
            input.paths.binding,
            "scoped hook implementation"
          ),
          ...proposalFileChange(next.beforeMcp, next.afterMcp, input.paths.mcp, "owned Hapsland stdio MCP entry"),
          ...proposalFileChange(next.beforeSkill, next.afterSkill, input.paths.skill, "canonical rule-authoring skill")
        ],
        ownedChanges: {
          hooks: { file: input.paths.settings, groups: previewHookGroups(kind, next, input) },
          mcp: { file: input.paths.mcp, entry: next.mcpEntry },
          skill: { file: input.paths.skill },
          ownershipRecord: input.paths.ownership
        }
      },
      installed: next.noChange && kind !== "uninstall",
      alreadyCurrent: next.noChange,
      trust: {
        status: next.beforeSettings === next.afterSettings ? "unchanged" : "native-confirmation-required",
        guidance:
          "Claude Code owns workspace trust and hook approval; open the repository normally and review native prompts."
      },
      reconnect: {
        required: next.beforeMcp !== next.afterMcp || next.beforeSkill !== next.afterSkill,
        guidance:
          "Restart Claude Code after profile registration or skill changes; reconnect a running MCP server through /mcp. Print mode needs a new run."
      },
      pending: ["apply this proposal digest", "review effective file settings and credential access"]
    }
  } catch (cause) {
    return resultError(operation, cause, request.claudeHome)
  }
}

const assertClaudeFiles = (
  first: string,
  firstExpected: string | undefined,
  second: string,
  secondExpected: string | undefined,
  message: string
): void => {
  if (file(first) !== firstExpected || file(second) !== secondExpected) throw new Error(message)
}
const commitClaudePlan = (input: ClaudeInputs, next: ReturnType<typeof plan>, kind: Kind): void => {
  // Publish pending custody before assets; publish stable ownership only after all assets match.
  if (file(input.paths.ownership) !== next.beforeRecord) throw new Error("Claude ownership changed since preview")
  if (next.managesHooks) {
    assertClaudeFiles(
      input.paths.settings,
      next.beforeSettings,
      input.paths.binding,
      next.beforeBinding,
      "Claude hook configuration changed during apply; obtain a fresh preview"
    )
  }
  if (next.managesMcp) {
    assertClaudeFiles(
      input.paths.mcp,
      next.beforeMcp,
      input.paths.skill,
      next.beforeSkill,
      "Claude MCP configuration or skill changed during apply; obtain a fresh preview"
    )
  }
  const pending = next.transition ?? createTransition(kind, next)
  const identity = pending.before ?? pending.after
  if (identity === null) throw new Error("Claude transition has no owned identity")
  const pendingRecord = encode({ ...identity, pending })
  atomicInstallationFile(input.paths.ownership, pendingRecord)
  if (next.managesHooks)
    assertClaudeFiles(
      input.paths.settings,
      next.beforeSettings,
      input.paths.ownership,
      pendingRecord,
      "Claude configuration changed during apply; current settings were preserved"
    )
  const writeExpected = (path: string, before: string | undefined, after: string | undefined) => {
    if (before === after) return
    if (file(path) !== before || file(input.paths.ownership) !== pendingRecord)
      throw new Error("Claude configuration changed during transition; obtain a fresh recovery preview")
    atomicInstallationFile(path, after)
  }
  writeExpected(input.paths.binding, next.beforeBinding, next.afterBinding)
  writeExpected(input.paths.skill, next.beforeSkill, next.afterSkill)
  writeExpected(input.paths.mcp, next.beforeMcp, next.afterMcp)
  writeExpected(input.paths.settings, next.beforeSettings, next.afterSettings)
  if (next.managesHooks)
    assertClaudeFiles(
      input.paths.settings,
      next.afterSettings,
      input.paths.binding,
      next.afterBinding,
      "Claude hook assets changed during transition"
    )
  if (next.managesMcp)
    assertClaudeFiles(
      input.paths.mcp,
      next.afterMcp,
      input.paths.skill,
      next.afterSkill,
      "Claude MCP assets changed during transition"
    )
  if (file(input.paths.ownership) !== pendingRecord)
    throw new Error("Claude pending ownership changed during transition")
  atomicInstallationFile(input.paths.ownership, next.afterRecord)
}
const nonemptyInstallationError = (cause: Error): string =>
  cause.message.length > 0 ? cause.message : "installation failed"
const installationFailureReason = (cause: unknown): string =>
  cause instanceof Error ? nonemptyInstallationError(cause) : "installation failed"
const apply = Effect.fn("ClaudeInstallation.apply")(function* (kind: Kind, request: ClaudeInstallationRequest) {
  const operation = kind
  try {
    const input = yield* resolveInputs(request)
    if (kind !== "uninstall" && !ready(input).supported)
      return { version: 1 as const, operation, status: "unsupported" as const, host: input.host }
    return yield* withInstallationLock(
      input.paths.lock,
      Effect.try({
        try: () => {
          const next = plan(kind, request, input)
          if (request.proposalDigest === undefined) return preview(kind, request, input)
          if (request.proposalDigest !== next.proposalDigest)
            return {
              version: 1 as const,
              operation,
              status: "proposal-mismatch" as const,
              error: { message: "Claude settings changed since preview; obtain a new proposal" }
            }
          if (next.noChange) return { version: 1 as const, operation, status: "already-current" as const }
          commitClaudePlan(input, next, kind)
          return {
            version: 1 as const,
            operation,
            status: "complete" as const,
            trust: {
              status: next.beforeSettings === next.afterSettings ? "unchanged" : "native-confirmation-required"
            },
            integrations: next.integrations,
            restart: {
              required:
                next.beforeSettings !== next.afterSettings ||
                next.beforeMcp !== next.afterMcp ||
                next.beforeSkill !== next.afterSkill
            },
            reconnect: { required: next.beforeMcp !== next.afterMcp || next.beforeSkill !== next.afterSkill }
          }
        },
        catch: (cause) => new ClaudeInstallationError({ reason: installationFailureReason(cause) })
      })
    ).pipe(Effect.catch((error) => Effect.succeed(resultError(operation, error, request.claudeHome))))
  } catch (cause) {
    return resultError(operation, cause, request.claudeHome)
  }
})

export const previewClaudeInstallation = Effect.fn("ClaudeInstallation.preview")(function* (
  request: ClaudeInstallationRequest
) {
  return preview("install", request, yield* resolveInputs(request))
})
export const installClaudeIntegration = Effect.fn("ClaudeInstallation.install")((request: ClaudeInstallationRequest) =>
  apply("install", request)
)
export const previewClaudeUpdate = Effect.fn("ClaudeInstallation.previewUpdate")(function* (
  request: ClaudeInstallationRequest
) {
  return preview("update", request, yield* resolveInputs(request))
})
export const updateClaudeIntegration = Effect.fn("ClaudeInstallation.update")((request: ClaudeInstallationRequest) =>
  apply("update", request)
)
/** Setup resumes the recorded operation; presence alone does not establish a completed installation. */
export const claudeSetupOperation = Effect.fn("ClaudeInstallation.setupOperation")(function* (
  request: ClaudeInstallationRequest
) {
  const input = yield* resolveInputs(request)
  return yield* Effect.try(() => {
    const record = readRecord(input.paths.ownership)
    if (record?.pending?.operation === "install") return "install" as const
    const settings = file(input.paths.settings) ?? ""
    return record !== undefined || settings.includes(MARKER) || settings.includes(COMPOSED_MARKER)
      ? ("update" as const)
      : ("install" as const)
  }).pipe(Effect.catch(() => Effect.succeed("update" as const)))
})
export const uninstallClaudeIntegration = Effect.fn("ClaudeInstallation.uninstall")(function* (
  request: ClaudeInstallationRequest
) {
  if (request.proposalDigest !== undefined) return yield* apply("uninstall", request)
  return preview("uninstall", request, yield* resolveInputs(request))
})

/** Include damaged owned state so an update reports it instead of silently skipping the client. */
export const hasClaudeRegistration = (request: ClaudeInstallationRequest): boolean => {
  const selectedHome = request.claudeHome ?? process.env.CLAUDE_CONFIG_DIR
  const selected = paths(resolve(selectedHome ?? join(homedir(), ".claude")), selectedHome !== undefined)
  if (file(selected.ownership) !== undefined) return true
  const settings = file(selected.settings) ?? ""
  return settings.includes(MARKER) || settings.includes(COMPOSED_MARKER)
}

const assertInspectionOwnership = (
  record: OwnedRecord | undefined,
  current: OwnedHookGroup | undefined,
  input: ClaudeInputs
): OwnedHookGroup => {
  if (record === undefined || current === undefined) throw new Error("owned Claude hook and ownership record disagree")
  if (record.home !== input.home || digest(canonical(current.group)) !== record.hookDigest)
    throw new Error("owned Claude hook and ownership record disagree")
  return current
}
const inspectComposedOwnership = (settings: JsonObject, record: OwnedRecord | undefined): void => {
  if (record?.composed === undefined) return
  withComposedGroup(settings, "PreToolUse", undefined, record.composed.preToolUseDigest)
  withComposedGroup(settings, "Stop", undefined, record.composed.stopDigest)
  withComposedGroup(settings, "SubagentStop", undefined, record.composed.subagentStopDigest)
  withComposedGroup(settings, "UserPromptSubmit", undefined, record.composed.promptDigest)
  withComposedGroup(settings, "Interrupt", undefined, record.composed.interruptDigest)
}
const outdatedClaudeHooks = (settings: JsonObject, input: ClaudeInputs, current: OwnedHookGroup): string[] => {
  const installedVersion = /--claude-version=([^\s'"\\]+)/.exec(JSON.stringify(current.group))?.[1]
  const options = {
    command: input.hookCommand,
    editMarker: MARKER,
    composedMarker: COMPOSED_MARKER,
    ...(installedVersion === undefined ? {} : { versionFlag: `--claude-version=${installedVersion}` })
  }
  const runningVersion = input.host.version === "unavailable" ? installedVersion : input.host.version
  const catalog = Object.fromEntries(
    commandHookEvents("claude", runningVersion ?? "unavailable").map((event) => [
      event,
      commandHookGroup("claude", event, options)
    ])
  )
  return outdatedHookEvents(settings, catalog, [MARKER, COMPOSED_MARKER])
}
const inspect = (request: ClaudeInstallationRequest, input: ReturnType<typeof inputs>) => {
  try {
    const record = readRecord(input.paths.ownership)
    const integrations = resolveIntegrationSelection(undefined, record?.integrations)
    const settings = integrations.hooks ? parseObject(file(input.paths.settings), "Claude settings.json") : {}
    const current = owned(settings)
    if (record === undefined) assertNoComposedRecord(settings)
    if (record === undefined && current === undefined)
      return { version: 1 as const, operation: "inspect-installation", status: "ready" as const, installed: false }
    let outdatedHooks: string[] | undefined
    if (integrations.hooks) {
      const installed = assertInspectionOwnership(record, current, input)
      inspectComposedOwnership(settings, record)
      outdatedHooks = outdatedClaudeHooks(settings, input, installed)
    }
    if (integrations.mcp) {
      assertClaudeSkillDirectories(input.home, input.paths.skill)
      const beforeConfiguration = file(input.paths.mcp)
      const beforeSkill = file(input.paths.skill)
      if (record?.mcp === undefined || beforeConfiguration === undefined || beforeSkill === undefined)
        throw new Error("owned Claude MCP entry or skill is missing")
      const mcp = planClaudeMcp({
        enabled: true,
        configuration: input.paths.mcp,
        beforeConfiguration,
        beforeSkill,
        owned: record.mcp,
        target: input
      })
      if (!mcp.installed) throw new Error("owned Claude MCP entry or skill is missing")
    }
    return {
      version: 1 as const,
      operation: "inspect-installation",
      status: "ready" as const,
      installed: true,
      integrations,
      ...(outdatedHooks === undefined ? {} : { outdatedHooks })
    }
  } catch (cause) {
    return resultError("inspect-installation", cause, request.claudeHome)
  }
}

export const inspectClaudeInstallation = Effect.fn("ClaudeInstallation.inspect")(function* (
  request: ClaudeInstallationRequest
) {
  return inspect(request, yield* resolveInputs(request))
})

const hookDefinitionsCheck = (outdated: readonly string[]) =>
  outdated.length === 0
    ? { stage: "hook-definitions", status: "ready", observed: "installed hooks match this package" }
    : {
        stage: "hook-definitions",
        status: "missing",
        observed: `installed ${outdated.join(", ")} hooks predate this package`,
        action: "run hapsland update claude, then restart Claude Code"
      }
export const diagnoseClaudeIntegration = Effect.fn("ClaudeInstallation.diagnose")(function* (
  request: ClaudeDoctorRequest
) {
  const input = yield* resolveInputs(request)
  const compatibility = ready(input)
  const inspection = inspect(request, input)
  const hookScope =
    "integrations" in inspection && !inspection.integrations.hooks
      ? []
      : [
          yield* diagnoseClaudeHookScope({
            cwd: request.cwd,
            userSettings: input.paths.settings,
            ownedMarkers: [MARKER, COMPOSED_MARKER],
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
      ? [hookDefinitionsCheck(inspection.outdatedHooks)]
      : []),
    {
      stage: "native-trust",
      status: "unknown",
      observed: "Claude Code workspace trust and hook approval are host-owned"
    },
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
