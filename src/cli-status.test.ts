import { bunExecutable } from "@hapsland/runtime-environment/runtime/bun-runtime"
import { DEFAULT_CHILD_TIMEOUT_MS } from "../scripts/test-harness/policy.mjs"
import { spawnSync } from "../scripts/test-harness/process.mjs"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, it } from "vitest"
import { makeGitFixture } from "@hapsland/build-tooling/test-support/test-fixtures"
import { recordActivity } from "@hapsland/activity-observation/activity/status"
import type { EditPolicyRefusalReason } from "@hapsland/native-observation/direct-event/observation"

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})
const status = (root: string, format?: "human", environment: NodeJS.ProcessEnv = {}) =>
  spawnSync(bunExecutable(), ["packages/cli-entry/src/cli.ts", "--status"], {
    cwd: process.cwd(),
    encoding: "utf8",
    timeout: DEFAULT_CHILD_TIMEOUT_MS,
    env: {
      ...process.env,
      TYPESAFE_API_KEY: "synthetic-status-marker",
      REVIEW_RESIDENT_DIR: join(root, "runtime"),
      REVIEW_ACTIVITY_PATH: join(root, "activity"),
      REVIEW_CREDENTIAL_HELPER: join(root, "missing-helper"),
      ...environment
    },
    input: JSON.stringify({
      version: 1,
      operation: "status",
      cwd: root,
      sessionId: "status-session",
      ...(format === undefined ? {} : { format })
    })
  })

it("reads the session receipt when repository configuration is malformed", async () => {
  const root = await makeGitFixture()
  roots.push(root)
  writeFileSync(join(root, ".hapsland.jsonc"), "{malformed")
  const result = status(root)
  expect(result.status, result.stderr).toBe(0)
  expect(JSON.parse(result.stdout)).toMatchObject({
    sessionId: "status-session",
    activitySource: "resident-v1",
    readiness: { status: "not-ready", configuration: "invalid", fileSelection: "unavailable" },
    activity: { kind: "no-observation" }
  })
  expect(result.stdout).not.toContain("synthetic-status-marker")
})

it("names each configured rule file it cannot read and how to restore it", async () => {
  const root = await makeGitFixture()
  const home = mkdtempSync(join(tmpdir(), "status-home-"))
  roots.push(root, home)
  const defaults = join(home, ".config", "hapsland", "rules", "defaults")
  mkdirSync(defaults, { recursive: true })
  const missing = join(defaults, "split_correlations.json")
  const unreadable = join(defaults, "absence_confusion.json")
  mkdirSync(unreadable)
  const configuration = join(home, ".config", "hapsland", "config.jsonc")
  writeFileSync(configuration, JSON.stringify({ version: 1, rules: [missing, unreadable] }))
  const environment = { HOME: home, XDG_CONFIG_HOME: undefined, REVIEW_USER_CONFIG_PATH: undefined }
  const json = status(root, undefined, environment)
  expect(json.status, json.stderr).toBe(0)
  expect(JSON.parse(json.stdout).readiness).toMatchObject({
    status: "not-ready",
    configuration: "invalid",
    unreadableRules: [
      { path: missing, problem: "missing", source: configuration, field: "rules[0]" },
      { path: unreadable, problem: "unreadable", source: configuration, field: "rules[1]" }
    ]
  })
  const human = status(root, "human", environment)
  expect(human.status, human.stderr).toBe(0)
  const lines = human.stdout.split("\n")
  for (const [path, problem] of [
    [missing, "missing"],
    [unreadable, "unreadable"]
  ] as const)
    expect(lines.find((line) => line.includes(path))).toMatch(new RegExp(`rule file ${problem}: .*restore`))
})

it("reports empty file selection independently of credential presence", async () => {
  const root = await makeGitFixture()
  roots.push(root)
  writeFileSync(join(root, ".hapsland.jsonc"), JSON.stringify({ version: 1, includes: [] }))
  const result = status(root)
  expect(result.status, result.stderr).toBe(0)
  expect(JSON.parse(result.stdout).readiness).toMatchObject({
    status: "not-ready",
    configuration: "ready",
    fileSelection: "none",
    credentials: { present: true }
  })
})

it("renders readiness and the session receipt in human format without exposing the credential", async () => {
  const root = await makeGitFixture()
  roots.push(root)
  const result = status(root, "human")
  expect(result.status, result.stderr).toBe(0)
  expect(result.stdout).toContain(
    "readiness: ready (configuration=ready, files=configured, credentials=present, pre-edit-hook=unverified)"
  )
  expect(result.stdout).toContain("status-session")
  expect(result.stdout).not.toContain("synthetic-status-marker")
})

const recordEdit = (root: string, toolUseId: string, editPolicyRefusal?: EditPolicyRefusalReason) =>
  recordActivity({
    statePath: join(root, "activity"),
    root,
    advicee: {
      agentRuntime: "claude-code",
      agentRuntimeVersion: "2.1.218",
      sessionId: "status-session",
      turnId: null,
      toolUseId,
      subagentId: null
    },
    lifetime: "resident",
    stage: editPolicyRefusal === undefined ? "clear" : "incomplete",
    ...(editPolicyRefusal === undefined ? {} : { editPolicyRefusal })
  })

it("is not ready when edits arrived whose pre-edit registration failed", async () => {
  const root = await makeGitFixture()
  roots.push(root)
  recordEdit(root, "reviewed")
  recordEdit(root, "late-a", "permit-late")
  recordEdit(root, "late-b", "permit-late")
  const json = status(root)
  expect(json.status, json.stderr).toBe(0)
  expect(JSON.parse(json.stdout)).toMatchObject({
    readiness: {
      status: "not-ready",
      configuration: "ready",
      fileSelection: "configured",
      preEditHook: { status: "degraded", refusals: [{ reason: "permit-late", events: 2 }] }
    },
    activity: { editPolicyRefusals: { "permit-late": 2 } }
  })
  const human = status(root, "human")
  expect(human.stdout).toContain("readiness: not-ready (")
  expect(human.stdout).toContain(
    "pre-edit hook: 2 edits not reviewed (permit-late): the pre-edit hook reached the resident after its window " +
      "(the host timeout less 3 s) because the host was slow; check machine load"
  )
})

it.each([
  [
    "permit-missing",
    "no pre-edit (PreToolUse) registration arrived; if `hapsland doctor` reports outdated hook definitions, " +
      "run `hapsland update` and restart the agent; otherwise the pre-edit hook could not reach the resident " +
      "before its answer deadline or could not resolve the edit's repository root, or the resident restarted " +
      "between the two hooks"
  ],
  [
    "permit-expired",
    "the edit finished more than 10 minutes after its pre-edit hook started, usually because a permission prompt " +
      "was left open"
  ],
  [
    "permit-rejected",
    "the resident refused the pre-edit registration: a pending-registration limit (`editPermitLimits`) was full, " +
      "the hook started before the agent's last round closed or before the resident discarded its idle state, " +
      "the clock reading was invalid, the tool call repeated a recent one, the configuration was invalid, " +
      "or Git did not answer in time when the resident checked the repository root"
  ]
] as const)("names the real causes of a %s refusal", async (reason, guidance) => {
  const root = await makeGitFixture()
  roots.push(root)
  recordEdit(root, "refused", reason)
  const human = status(root, "human")
  expect(human.status, human.stderr).toBe(0)
  expect(human.stdout).toContain(`pre-edit hook: 1 edit not reviewed (${reason}): ${guidance}\n`)
})

it.each(["root-changed", "resident-unavailable", "resident-unreachable", "resident-replaced"] as const)(
  "stays ready when an observed edit was refused with %s",
  async (reason) => {
    const root = await makeGitFixture()
    roots.push(root)
    recordEdit(root, "reviewed")
    recordEdit(root, "refused", reason)
    expect(JSON.parse(status(root).stdout).readiness).toMatchObject({
      status: "ready",
      preEditHook: { status: "observed" }
    })
  }
)
