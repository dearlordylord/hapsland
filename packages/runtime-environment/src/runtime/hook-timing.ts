/** Upper bound on a declared host hook timeout; Claude's documented default is 600 s. */
export const MAX_HOST_TIMEOUT_MS = 600_000

/**
 * A host's timer can start before the hook process start that the hook measures. Bend admits a
 * pre-edit registration only until the host timeout less this margin, so a permit is issued while
 * the host still waits even when its timer leads by up to the margin.
 */
export const HOST_TIMEOUT_MARGIN_MS = 3_000

export const hookAnswerBudgetMs = (hostTimeoutMs: number): number =>
  Math.max(0, hostTimeoutMs - HOST_TIMEOUT_MARGIN_MS / 2)

/**
 * The hook stops waiting half the margin before the host timeout: after Bend's window has closed,
 * so a registration already sent gets its decision, and before a host whose timer leads by less
 * than half the margin gives up.
 */
export const hookAnswerDeadline = (startedAt: number, hostTimeoutMs: number): number =>
  startedAt + hookAnswerBudgetMs(hostTimeoutMs)

/** A hook whose answer write stalls exits halfway between its answer deadline and the host timeout. */
export const hookExitDeadline = (startedAt: number, hostTimeoutMs: number): number =>
  startedAt + Math.max(0, hostTimeoutMs - HOST_TIMEOUT_MARGIN_MS / 4)

/**
 * How long a pre-edit permit waits for its edit. It spans the host's permission prompt, so an edit
 * the user approves minutes later is still reviewed; a 30 s lifetime lost those reviews. The cost
 * falls on edits that never run: until expiry an abandoned permit counts against the permit
 * limits, makes its advicee's finish wait its full budget, and keeps an idle resident running.
 * Claude retires such permits at Interrupt and Stop; Codex and Pi have no such signal (#306).
 */
export const EDIT_PERMIT_EXPIRY_MS = 600_000
