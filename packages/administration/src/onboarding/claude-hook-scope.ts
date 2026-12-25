import { execFileClosedStdin } from "@hapsland/runtime-environment/process/closed-stdin"
import { Effect } from "effect"
import { readdirSync, readFileSync, realpathSync } from "node:fs"
import { homedir, platform } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import type { DoctorCheck } from "./doctor-check.ts"
import { markedHookGroups, object } from "./hook-reconciliation.ts"

type Scope = "managed" | "local" | "project" | "user"
type Settings = { readonly scope: Scope; readonly path: string; readonly value: Readonly<Record<string, unknown>> }
type Finding = { readonly path: string; readonly reason: string; readonly action: string }

export interface HookScopeInput {
  readonly cwd: string
  readonly userSettings: string
  readonly ownedMarkers: ReadonlyArray<string>
  readonly managedSettingsDirectory?: string | undefined
}

const systemManagedDirectory = () =>
  platform() === "darwin"
    ? "/Library/Application Support/ClaudeCode"
    : platform() === "win32"
      ? "C:\\Program Files\\ClaudeCode"
      : "/etc/claude-code"

const missing = (cause: unknown) => (cause as NodeJS.ErrnoException).code === "ENOENT"

const readSettings = (scope: Scope, path: string): Settings | "absent" | "unreadable" => {
  try {
    const value: unknown = JSON.parse(readFileSync(path, "utf8"))
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? { scope, path, value: value as Record<string, unknown> }
      : "unreadable"
  } catch (cause) {
    return missing(cause) ? "absent" : "unreadable"
  }
}

/** Claude Code applies managed-settings.json first, then drop-ins in name order. */
const managedPaths = (directory: string): { readonly paths: string[]; readonly unreadable: string[] } => {
  const base = join(directory, "managed-settings.json")
  const dropIns = join(directory, "managed-settings.d")
  try {
    const names = readdirSync(dropIns)
      .filter((name) => name.endsWith(".json") && !name.startsWith("."))
      .sort()
    return { paths: [base, ...names.map((name) => join(dropIns, name))], unreadable: [] }
  } catch (cause) {
    return { paths: [base], unreadable: missing(cause) ? [] : [dropIns] }
  }
}

const canonicalPath = (path: string): string => {
  try {
    return realpathSync(path)
  } catch {
    return resolve(path)
  }
}

/** Claude Code keeps local settings at the main checkout root, also for linked worktrees. */
const mainCheckoutRoot = Effect.fn("ClaudeHookScope.mainCheckoutRoot")(function* (cwd: string) {
  const result = yield* execFileClosedStdin(
    "git",
    ["-C", cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"],
    { env: process.env, timeout: 2_000, maxBuffer: 1_048_576 }
  )
  const common = result.stdout.trim()
  if (!result.succeeded || basename(common) !== ".git") return undefined
  const root = dirname(common)
  return canonicalPath(root) === canonicalPath(homedir()) ? undefined : root
})

/** Highest precedence first, matching Claude Code's settings precedence. */
const settingsCandidates = (input: HookScopeInput, root: string | undefined, managed: ReadonlyArray<string>) => {
  const user = canonicalPath(input.userSettings)
  const workspace = [
    ...[...(root === undefined ? [] : [root]), input.cwd].map(
      (directory) => ["local", join(directory, ".claude", "settings.local.json")] as const
    ),
    ["project", join(input.cwd, ".claude", "settings.json")] as const
  ].filter(([, path]) => canonicalPath(path) !== user)
  const candidates = [
    ...[...managed].reverse().map((path) => ["managed", path] as const),
    ...workspace,
    ["user", input.userSettings] as const
  ]
  return [...new Map(candidates.map(([scope, path]) => [canonicalPath(path), [scope, path] as const])).values()]
}

const effective = (settings: ReadonlyArray<Settings>, key: string): Settings | undefined => {
  const source = settings.find(({ value }) => typeof value[key] === "boolean")
  return source?.value[key] === true ? source : undefined
}

const findings = (settings: ReadonlyArray<Settings>, ownedMarkers: ReadonlyArray<string>): Finding[] => {
  const disabled = effective(settings, "disableAllHooks")
  const managedOnly = effective(
    settings.filter(({ scope }) => scope === "managed"),
    "allowManagedHooksOnly"
  )
  const duplicates = settings.filter(
    ({ scope, value }) =>
      (scope === "project" || scope === "local") &&
      object(value.hooks) &&
      Object.keys(value.hooks).some((event) => markedHookGroups(value, event, ownedMarkers).length > 0)
  )
  return [
    ...(disabled === undefined
      ? []
      : [
          {
            path: disabled.path,
            reason: "disableAllHooks is true",
            action: `remove disableAllHooks from ${disabled.path}`
          }
        ]),
    ...(managedOnly === undefined
      ? []
      : [
          {
            path: managedOnly.path,
            reason: "allowManagedHooksOnly is true, which blocks user-profile hooks",
            action: "ask the administrator who manages Claude Code settings"
          }
        ]),
    ...duplicates.map(({ path }) => ({
      path,
      reason: "hooks holds a Hapsland-owned hook outside the user profile",
      action: `remove the Hapsland hook entries from hooks in ${path}`
    }))
  ]
}

const listed = (paths: ReadonlyArray<string>) => (paths.length === 0 ? "none" : paths.join(", "))

/** Reads settings files only. It cannot establish that Claude Code runs the hooks. */
export const diagnoseClaudeHookScope = Effect.fn("ClaudeHookScope.diagnose")(function* (input: HookScopeInput) {
  const managed = managedPaths(input.managedSettingsDirectory ?? systemManagedDirectory())
  const root = yield* mainCheckoutRoot(input.cwd)
  const settings: Settings[] = []
  const unreadable = [...managed.unreadable]
  for (const [scope, path] of settingsCandidates(input, root, managed.paths)) {
    const read = readSettings(scope, path)
    if (read === "unreadable") unreadable.push(path)
    else if (read !== "absent") settings.push(read)
  }
  const found = findings(settings, input.ownedMarkers)
  if (found.length > 0)
    return {
      stage: "hook-scope",
      status: "conflict",
      observed: found.map(({ path, reason }) => `${path}: ${reason}`).join("; "),
      action: found.map(({ action }) => action).join("; ")
    } satisfies DoctorCheck
  return {
    stage: "hook-scope",
    status: "unknown",
    observed: `no blocking setting found in settings files read: ${listed(settings.map(({ path }) => path))}; could not read: ${listed(unreadable)}; plugin, command-line --settings, server-managed and MDM settings are host-owned and not read`,
    action: "run hapsland status after an edit for runtime pre-edit evidence"
  } satisfies DoctorCheck
})
