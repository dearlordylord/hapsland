import { expect, it } from "vitest"
import { hookFlags, isHookInvocation } from "@hapsland/runtime-environment/runtime/hook-invocation"

const expectedFlags = [
  "--codex-hook",
  "--claude-hook",
  "--pi-hook",
  "--opencode-hook",
  "--composed-edit-hook",
  "--composed-before-edit-hook",
  "--composed-background-hook",
  "--composed-stop-hook",
  "--composed-prompt-hook",
  "--composed-interrupt-hook"
]

it("classifies every supported hook transport consistently including equals arguments", () => {
  expect(hookFlags).toEqual(expectedFlags)
  for (const flag of expectedFlags) {
    expect(isHookInvocation(["--json", flag])).toBe(true)
    expect(isHookInvocation([`${flag}=true`])).toBe(true)
  }
})

it.each(
  [[], ["setup", "pi"], ["--doctor"], ["runtime"], ["--pi-hook-extra"], ["prefix--claude-hook"]].map((args) => ({
    args
  }))
)("allows non-hook invocation $args", ({ args }) => {
  expect(isHookInvocation(args)).toBe(false)
})
