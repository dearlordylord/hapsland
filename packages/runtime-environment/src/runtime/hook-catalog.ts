/**
 * Installed hook definitions. Installers, extensions and README generation consume this catalog;
 * the resident derives its edit-collect and background-waiter bounds from its timeouts.
 */
export type CommandHookEvent = "PreToolUse" | "PostToolUse" | "Stop" | "SubagentStop" | "UserPromptSubmit" | "Interrupt"
type CommandHookDefinition = {
  readonly event: CommandHookEvent
  readonly flags: readonly string[]
  readonly ownership: "edit" | "composed"
  readonly timeout: number
  readonly matcher?: string
  readonly async?: true
  readonly exec?: true
  /** The first host version that runs the event. An older host skips it and warns at every launch. */
  readonly sinceHostVersion?: string
  readonly purpose: string
}
const PRE_EDIT_HOOK_TIMEOUT_SECONDS = 15
const hostTimeoutFlag = (timeoutMs: number) => `--host-timeout-ms=${timeoutMs}`
export const hostVersionFlag = (runtime: keyof typeof commandHooks, version: string) =>
  `--${runtime}-version=${version}`
export const installedHostVersion = (runtime: keyof typeof commandHooks, group: unknown): string | undefined =>
  new RegExp(`--${runtime}-version=([^\\s'"\\\\]+)`).exec(JSON.stringify(group))?.[1]
const codexMatcher = "^(apply_patch|Edit|Write|Bash)$"
const claudeMatcher = "Edit|Write"
export const commandHooks = {
  codex: {
    beforeEdit: {
      event: "PreToolUse",
      flags: ["--composed-before-edit-hook", "--composed-host=codex-cli"],
      ownership: "composed",
      timeout: PRE_EDIT_HOOK_TIMEOUT_SECONDS,
      matcher: codexMatcher,
      exec: true,
      purpose: "Register an edit attempt before the tool runs"
    },
    afterEdit: {
      event: "PostToolUse",
      flags: ["--codex-hook", "--controlled-writer", "--composed-edit-hook"],
      ownership: "edit",
      timeout: 10,
      matcher: codexMatcher,
      purpose: "Report the edit and collect ready advice"
    },
    background: {
      event: "PostToolUse",
      flags: ["--composed-background-hook", "--composed-host=codex-cli"],
      ownership: "composed",
      timeout: 25,
      matcher: codexMatcher,
      async: true,
      purpose: "Deliver advice that finishes after the edit response"
    },
    stop: {
      event: "Stop",
      flags: ["--composed-stop-hook", "--composed-host=codex-cli"],
      ownership: "composed",
      timeout: 5,
      purpose: "Collect admitted review results before the agent finishes"
    },
    subagentStop: {
      event: "SubagentStop",
      flags: ["--composed-stop-hook", "--composed-host=codex-cli"],
      ownership: "composed",
      timeout: 5,
      purpose: "Collect admitted review results before a subagent finishes"
    }
  },
  claude: {
    beforeEdit: {
      event: "PreToolUse",
      flags: ["--composed-before-edit-hook", "--composed-host=claude-code"],
      ownership: "composed",
      timeout: PRE_EDIT_HOOK_TIMEOUT_SECONDS,
      matcher: claudeMatcher,
      exec: true,
      purpose: "Register an edit attempt before the tool runs"
    },
    afterEdit: {
      event: "PostToolUse",
      flags: ["--claude-hook", "--controlled-writer", "--composed-edit-hook"],
      ownership: "edit",
      timeout: 5,
      matcher: claudeMatcher,
      purpose: "Report the edit and collect ready advice"
    },
    stop: {
      event: "Stop",
      flags: ["--composed-stop-hook", "--composed-host=claude-code"],
      ownership: "composed",
      timeout: 5,
      purpose: "Collect admitted review results before the agent finishes"
    },
    subagentStop: {
      event: "SubagentStop",
      flags: ["--composed-stop-hook", "--composed-host=claude-code"],
      ownership: "composed",
      timeout: 5,
      purpose: "Collect admitted review results before a subagent finishes"
    },
    prompt: {
      event: "UserPromptSubmit",
      flags: ["--composed-prompt-hook", "--composed-host=claude-code"],
      ownership: "composed",
      timeout: 4,
      purpose: "Notify Hapsland of the user prompt; does not open a review round"
    },
    interrupt: {
      event: "Interrupt",
      flags: ["--composed-interrupt-hook", "--composed-host=claude-code"],
      ownership: "composed",
      timeout: 5,
      sinceHostVersion: "2.1.335",
      purpose: "Retire edit attempts that an interrupted turn abandoned"
    }
  }
} as const satisfies Record<string, Record<string, CommandHookDefinition>>

export const commandHookTimeoutMs = (definition: Pick<CommandHookDefinition, "timeout">): number =>
  definition.timeout * 1_000

/** The shortest host timeout of any installed command hook. */
export const shortestCommandHookTimeoutMs = Math.min(
  ...Object.values(commandHooks).flatMap((hooks) => Object.values(hooks).map(commandHookTimeoutMs))
)

/** Whether a `major.minor.patch` host version is `minimum` or later; any other version is not. */
export const hostVersionAtLeast = (hostVersion: string, minimum: string): boolean => {
  if (!/^\d+\.\d+\.\d+$/.test(hostVersion)) return false
  const host = hostVersion.split(".").map(Number)
  for (const [index, part] of minimum.split(".").map(Number).entries())
    if (host[index] !== part) return (host[index] ?? 0) > part
  return true
}

const runsSince = (hostVersion: string, since: string | undefined): boolean =>
  since === undefined || hostVersionAtLeast(hostVersion, since)

/** The events a host at `hostVersion` runs, so an installation registers no hook its host cannot run. */
export const commandHookEvents = (runtime: keyof typeof commandHooks, hostVersion: string): CommandHookEvent[] => {
  const definitions: readonly CommandHookDefinition[] = Object.values(commandHooks[runtime])
  return [
    ...new Set(
      definitions
        .filter((definition) => runsSince(hostVersion, definition.sinceHostVersion))
        .map((definition) => definition.event)
    )
  ]
}

const PI_HOOK_TIMEOUT_MS = 7_000
export const piHookCommand = {
  flags: ["--pi-hook", hostTimeoutFlag(PI_HOOK_TIMEOUT_MS)],
  timeoutMs: PI_HOOK_TIMEOUT_MS
} as const
export const piHooks = {
  agentStart: { event: "agent_start", purpose: "Remember the agent identity for cleanup", callsResident: false },
  toolCall: { event: "tool_call", tool: "edit", purpose: "Register an edit attempt", callsResident: true },
  toolResult: {
    event: "tool_result",
    tool: "edit",
    purpose: "Report the edit and offer ready advice in the tool result",
    callsResident: true
  },
  beforeSettle: {
    event: "agent_before_settle",
    purpose: "Offer review advice before the agent settles",
    callsResident: true
  },
  beforeSwitch: {
    event: "session_before_switch",
    purpose: "Retire edit attempts and close owned partitions",
    callsResident: true
  },
  shutdown: {
    event: "session_shutdown",
    purpose: "Retire edit attempts and close owned partitions",
    callsResident: true
  },
  settled: { event: "agent_settled", purpose: "Close the originating agent partition", callsResident: true }
} as const

export function commandHookFlags(
  definition: CommandHookDefinition,
  { controlledReviewer }: { readonly controlledReviewer?: boolean | undefined } = {}
): string[] {
  const flags = [...definition.flags]
  if (controlledReviewer) flags.splice(definition.ownership === "edit" ? 1 : flags.length, 0, "--controlled-reviewer")
  flags.push(hostTimeoutFlag(commandHookTimeoutMs(definition)))
  return flags
}

export function commandHookGroup(
  runtime: keyof typeof commandHooks,
  event: CommandHookEvent,
  options: {
    readonly command: string
    readonly editMarker: string
    readonly composedMarker: string
    readonly versionFlag?: string
    readonly controlledReviewer?: boolean
  }
) {
  const definitions: readonly CommandHookDefinition[] = Object.values(commandHooks[runtime])
  const selected = definitions.filter((definition) => definition.event === event)
  if (selected.length === 0) throw new Error(`No installed ${runtime} hook for ${event}`)
  const matcher = selected[0]?.matcher
  return {
    ...(matcher === undefined ? {} : { matcher }),
    hooks: selected.map((definition) => {
      const flags = commandHookFlags(definition, options)
      flags.push(definition.ownership === "edit" ? options.editMarker : options.composedMarker)
      if (options.versionFlag) flags.push(options.versionFlag)
      return {
        type: "command",
        command: `${definition.exec ? "exec " : ""}${options.command} ${flags.join(" ")}`,
        timeout: definition.timeout,
        ...(definition.async ? { async: true } : {})
      }
    })
  }
}

type Definition<R extends keyof typeof commandHooks> = R extends keyof typeof commandHooks
  ? (typeof commandHooks)[R][keyof (typeof commandHooks)[R]]
  : never
type GatedEvent<R extends keyof typeof commandHooks> = Extract<Definition<R>, { sinceHostVersion: string }>["event"]
type HookGroup = ReturnType<typeof commandHookGroup>
export type CommandHookGroups<R extends keyof typeof commandHooks> = Record<
  Exclude<Definition<R>["event"], GatedEvent<R>>,
  HookGroup
> &
  Partial<Record<GatedEvent<R>, HookGroup>>

export const commandHookGroups = <R extends keyof typeof commandHooks>(
  runtime: R,
  hostVersion: string,
  options: Parameters<typeof commandHookGroup>[2]
): CommandHookGroups<R> =>
  Object.fromEntries(
    commandHookEvents(runtime, hostVersion).map((event) => [event, commandHookGroup(runtime, event, options)])
  ) as CommandHookGroups<R>
