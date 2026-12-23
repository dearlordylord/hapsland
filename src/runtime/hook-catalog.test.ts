import { expect, it } from "vitest"
import {
  commandHooks,
  commandHookGroup,
  piHookCommand,
  piHooks
} from "@hapsland/runtime-environment/runtime/hook-catalog"
import { createPiExtension } from "@hapsland/pi-extension/pi/extension"

it("generates installed command groups with ownership, bounded async delivery and no Codex prompt", () => {
  const options = {
    command: "hapsland",
    editMarker: "owned-edit",
    composedMarker: "owned-composed",
    controlledReviewer: true,
    versionFlag: "--codex-version=0.160.0"
  }
  const post = commandHookGroup("codex", "PostToolUse", options)
  expect(post.hooks).toEqual([
    {
      type: "command",
      command:
        "hapsland --codex-hook --controlled-reviewer --controlled-writer --composed-edit-hook owned-edit --codex-version=0.160.0",
      timeout: 10
    },
    {
      type: "command",
      command:
        "hapsland --composed-background-hook --composed-host=codex-cli --controlled-reviewer owned-composed --codex-version=0.160.0",
      timeout: 25,
      async: true
    }
  ])
  expect(() => commandHookGroup("codex", "UserPromptSubmit", options)).toThrow("No installed codex hook")
  expect(commandHookGroup("claude", "UserPromptSubmit", options).hooks[0]?.command).toContain("--composed-prompt-hook")
  expect(commandHookGroup("codex", "PreToolUse", options).hooks[0]?.command).toMatch(/^exec /)
})

it("tells every pre-edit hook the host timeout it is installed with", () => {
  const options = { command: "hapsland", editMarker: "owned-edit", composedMarker: "owned-composed" }
  for (const runtime of ["claude", "codex"] as const) {
    const [hook] = commandHookGroup(runtime, "PreToolUse", options).hooks
    expect(hook?.timeout).toBe(15)
    expect(hook?.command).toContain("--pre-edit-host-timeout-ms=15000")
  }
  expect(commandHookGroup("claude", "PostToolUse", options).hooks[0]?.command).not.toContain("pre-edit-host-timeout")
  expect(piHookCommand.flags).toContain(`--pre-edit-host-timeout-ms=${piHookCommand.timeoutMs}`)
})

it("Pi registers every catalog callback once", () => {
  const registered: string[] = []
  createPiExtension()({
    on: (event) => {
      registered.push(event)
    }
  })
  expect(registered.sort()).toEqual(
    Object.values(piHooks)
      .map((hook) => hook.event)
      .sort()
  )
  expect(new Set(registered).size).toBe(registered.length)
  expect(Object.values(commandHooks.codex).some((hook) => String(hook.event) === "UserPromptSubmit")).toBe(false)
})
