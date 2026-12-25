import {
  claudeHooksIdentifySubagents,
  isCodexAgentRuntimeVersion,
  isClaudeAgentRuntimeVersion,
  type DirectAdvicee
} from "@hapsland/native-observation/direct-event/observation"
import { canonicalValue } from "@hapsland/review-definition/direct-event/model"
import { type ResidentReviewExecutionContext } from "@hapsland/resident-transport/resident/protocol"

/** Identifies the recipient across runtime, version, session and child agent; excludes the working root. */
export const adviceeScopeKey = (advicee: DirectAdvicee) =>
  canonicalValue({
    agentRuntime: advicee.agentRuntime,
    agentRuntimeVersion: advicee.agentRuntimeVersion,
    sessionId: advicee.sessionId,
    subagentId: advicee.subagentId
  })

/** Identifies one recipient and working root, so equal paths in different roots stay separate. */
export const sourceScopeKey = (root: string, advicee: DirectAdvicee) =>
  canonicalValue({ root, recipient: adviceeScopeKey(advicee) })

/**
 * Whether the agent runtime has run every edit tool this advicee started, with its synchronous
 * post-edit hook, before it invokes the advicee's finish or interrupt hook. Claude Code runs Stop
 * and SubagentStop only after the agent's tool calls finish, and fires no Stop when the user
 * denies a permission prompt; from 2.1.335 it fires Interrupt once an interrupt has ended the main
 * turn and its tool calls. A pending permit at either point belongs to an abandoned edit. A
 * main-thread partition is the main agent alone only when subagent hooks carry `agent_id`.
 * Codex and Pi do not establish this ordering, so their finish gate keeps waiting on permits.
 */
export const settlesEditsBeforeFinish = (advicee: DirectAdvicee): boolean =>
  advicee.agentRuntime === "claude-code" &&
  (advicee.subagentId !== null || claudeHooksIdentifySubagents(advicee.agentRuntimeVersion))

export const editPermitIdentity = (root: string, advicee: DirectAdvicee) =>
  canonicalValue({ root, tool: advicee.toolUseId })

export const dispatchForSourceRoot = (
  dispatch: ResidentReviewExecutionContext,
  root: string
): ResidentReviewExecutionContext | undefined => {
  const { sourceContexts, ...shared } = dispatch
  if (sourceContexts === undefined) return shared
  const source = sourceContexts.find((context) => context.root === root)
  return source === undefined
    ? undefined
    : { ...shared, credential: source.credential, sessionAnalytics: source.sessionAnalytics }
}

const exactAgentRuntimeVersions = { pi: "1.0.0", opencode: "1.14.44" } as const

const supportedAdviceeVersion = (advicee: DirectAdvicee): boolean =>
  advicee.agentRuntime === "codex-cli"
    ? isCodexAgentRuntimeVersion(advicee.agentRuntimeVersion)
    : advicee.agentRuntime === "claude-code"
      ? isClaudeAgentRuntimeVersion(advicee.agentRuntimeVersion)
      : advicee.agentRuntimeVersion === exactAgentRuntimeVersions[advicee.agentRuntime]

export const addressableAdvicee = (advicee: DirectAdvicee): boolean =>
  supportedAdviceeVersion(advicee) &&
  advicee.sessionId.length > 0 &&
  advicee.toolUseId.length > 0 &&
  (advicee.agentRuntime !== "codex-cli" || advicee.turnId.length > 0)
