import { commandHooks, commandHookFlags } from "@hapsland/runtime-environment/runtime/hook-catalog"

const harnessOnlyHookFlags = {
  codex: { prompt: ["--composed-prompt-hook", "--composed-host=codex-cli", "--host-timeout-ms=4000"] },
  claude: { background: ["--composed-background-hook", "--composed-host=claude-code", "--host-timeout-ms=25000"] }
}

export const harnessHookFlags = (runtime, { preEditTimeoutSeconds } = {}) => {
  const { beforeEdit, afterEdit, stop, background, prompt } = commandHooks[runtime]
  return {
    "before-edit": commandHookFlags({ ...beforeEdit, timeout: preEditTimeoutSeconds ?? beforeEdit.timeout }),
    edit: commandHookFlags(afterEdit),
    stop: commandHookFlags(stop),
    background: background ? commandHookFlags(background) : harnessOnlyHookFlags[runtime].background,
    prompt: prompt ? commandHookFlags(prompt) : harnessOnlyHookFlags[runtime].prompt
  }
}
