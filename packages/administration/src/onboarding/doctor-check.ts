export type DoctorCheckStatus = "ready" | "missing" | "conflict" | "unsupported" | "unknown"
export type DoctorCheck = {
  readonly stage: string
  readonly status: DoctorCheckStatus
  readonly observed: unknown
  readonly action?: string
}

const hookHostNames = { claude: "Claude Code", codex: "Codex" } as const
export const hookDefinitionsCheck = (host: keyof typeof hookHostNames, outdated: readonly string[]): DoctorCheck =>
  outdated.length === 0
    ? { stage: "hook-definitions", status: "ready", observed: "installed hooks match this package" }
    : {
        stage: "hook-definitions",
        status: "missing",
        observed: `installed ${outdated.join(", ")} hooks predate this package`,
        action: `run hapsland update ${host}, then restart ${hookHostNames[host]}`
      }
