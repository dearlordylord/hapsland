import { mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { spawn } from "node:child_process"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import type { DirectAdvicee } from "@hapsland/native-observation/direct-event/observation"
import {
  readActivity,
  formatActivityHuman,
  recordActivity,
  recordSyntaxSkips,
  recordRoundClosure,
  recordExpiryBeforeDelivery,
  type ActivityStage
} from "@hapsland/activity-observation/activity/status"
import { makeLifetimeEndRecorder } from "@hapsland/activity-observation/activity/lifetime-end"
import { ACTIVITY_RETENTION_MS } from "@hapsland/activity-observation/activity/storage"

const roots: Array<string> = []
const makeRoot = () => {
  const root = mkdtempSync(join(tmpdir(), "resident-activity-"))
  roots.push(root)
  return root
}
const advicee = (sessionId: string, toolUseId: string, subagentId: string | null = null): DirectAdvicee => ({
  agentRuntime: "codex-cli",
  agentRuntimeVersion: "0.155.1",
  sessionId,
  turnId: `turn-${toolUseId}`,
  toolUseId,
  subagentId
})

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe("resident activity status", () => {
  it("distinguishes every production stage, submission, and absent model-reaction evidence", () => {
    const statePath = makeRoot()
    const root = "/synthetic/repository"
    const lifetime = "resident-a"
    const stages: ReadonlyArray<ActivityStage> = [
      "skipped",
      "pending",
      "clear",
      "findings",
      "unavailable",
      "incomplete"
    ]
    for (const [index, stage] of stages.entries()) {
      recordActivity({
        statePath,
        root,
        advicee: advicee("session", `event-${stage}`, index === 0 ? "child-a" : null),
        lifetime,
        stage,
        findings: stage === "findings" ? 2 : 0,
        now: 100 + index
      })
    }
    const submitted = advicee("session", "event-submitted")
    recordActivity({ statePath, root, advicee: submitted, lifetime, stage: "findings", findings: 1, now: 200 })
    recordActivity({
      statePath,
      root,
      advicee: submitted,
      lifetime,
      stage: "submitted",
      submittedFindings: 1,
      now: 201
    })

    const status = readActivity({ statePath, root, sessionId: "session", resident: { available: true, lifetime } })
    expect(status).toMatchObject({
      kind: "incomplete",
      observed: true,
      source: "resident-v1",
      findings: 3,
      counts: {
        skipped: 1,
        pending: 1,
        clear: 1,
        findings: 2,
        submitted: 1,
        unavailable: 1,
        incomplete: 1,
        "restarted/lost": 0
      },
      modelReaction: { status: "unavailable", reason: "host-model-reaction-not-instrumented" },
      submission: { status: "submitted", findings: 1 }
    })
    expect(status.children).toHaveLength(2)
    expect(status.children.map((child) => child.identity).sort()).toEqual(["child", "root"])
  })

  it("reports pending work as restarted/lost when its resident lifetime disappears or changes", () => {
    const statePath = makeRoot()
    const root = "/synthetic/repository"
    recordActivity({
      statePath,
      root,
      advicee: advicee("restart-session", "event"),
      lifetime: "resident-before-restart",
      stage: "pending"
    })
    expect(
      readActivity({
        statePath,
        root,
        sessionId: "restart-session",
        resident: { available: true, lifetime: "resident-before-restart" }
      }).kind
    ).toBe("pending")
    expect(
      readActivity({
        statePath,
        root,
        sessionId: "restart-session",
        resident: { available: true, lifetime: "resident-after-restart" }
      }).kind
    ).toBe("restarted/lost")
    expect(readActivity({ statePath, root, sessionId: "restart-session", resident: { available: false } }).kind).toBe(
      "restarted/lost"
    )
  })

  it("names how the lifetime of each restarted/lost event ended", () => {
    const statePath = makeRoot()
    const root = "/synthetic/repository"
    for (const [toolUseId, lifetime] of [
      ["replaced-a", "replaced-lifetime"],
      ["replaced-b", "replaced-lifetime"],
      ["killed", "killed-lifetime"]
    ] as const)
      recordActivity({ statePath, root, advicee: advicee("ending-session", toolUseId), lifetime, stage: "pending" })
    const replaced = makeLifetimeEndRecorder("replaced-lifetime")
    replaced.track(statePath)
    replaced.record("replaced")
    const options = { statePath, root, sessionId: "ending-session" }
    const lost = readActivity({ ...options, resident: { available: true, lifetime: "next-lifetime" } })
    expect(lost).toMatchObject({
      kind: "restarted/lost",
      counts: { "restarted/lost": 3 },
      lostByLifetimeEnd: { replaced: 2, unrecorded: 1 }
    })
    expect(formatActivityHuman("ending-session", lost)).toContain(
      "restarted/lost by lifetime end: replaced=2, unrecorded=1\n"
    )
    const current = readActivity({ ...options, resident: { available: true, lifetime: "killed-lifetime" } })
    expect(current.lostByLifetimeEnd).toMatchObject({ replaced: 2, unrecorded: 0 })
    expect(current.counts.pending).toBe(1)
  })

  it("forgets lifetime ends older than the activity retention", () => {
    const statePath = makeRoot()
    const root = "/synthetic/repository"
    recordActivity({ statePath, root, advicee: advicee("aged-session", "event"), lifetime: "aged", stage: "pending" })
    const aged = makeLifetimeEndRecorder("aged")
    aged.track(statePath)
    aged.record("stopped")
    const [record] = readdirSync(join(statePath, "lifetimes"))
    const old = (Date.now() - ACTIVITY_RETENTION_MS) / 1000
    utimesSync(join(statePath, "lifetimes", record!), old, old)
    const later = makeLifetimeEndRecorder("later")
    later.track(statePath)
    later.record("stopped")
    const options = { statePath, root, sessionId: "aged-session", resident: { available: false } }
    expect(readActivity(options).lostByLifetimeEnd).toMatchObject({ stopped: 0, unrecorded: 1 })
  })

  it("keeps submission separate from pending work and sums unique unit findings", () => {
    const statePath = makeRoot()
    const root = "/synthetic/repository"
    const event = advicee("multi-session", "event")
    recordActivity({
      statePath,
      root,
      advicee: event,
      lifetime: "resident",
      stage: "pending",
      expectedUnitIdentities: ["unit-a", "unit-b"]
    })
    recordActivity({
      statePath,
      root,
      advicee: event,
      lifetime: "resident",
      stage: "findings",
      findings: 2,
      unitIdentity: "unit-a"
    })
    recordActivity({ statePath, root, advicee: event, lifetime: "resident", stage: "submitted", submittedFindings: 4 })
    expect(
      readActivity({ statePath, root, sessionId: "multi-session", resident: { available: true, lifetime: "resident" } })
    ).toMatchObject({ kind: "pending", submission: { status: "submitted", findings: 4 } })

    // A retry for the same semantic unit is idempotent; the second unit adds.
    recordActivity({
      statePath,
      root,
      advicee: event,
      lifetime: "resident",
      stage: "findings",
      findings: 2,
      unitIdentity: "unit-a"
    })
    recordActivity({
      statePath,
      root,
      advicee: event,
      lifetime: "resident",
      stage: "findings",
      findings: 3,
      unitIdentity: "unit-b"
    })
    expect(
      readActivity({ statePath, root, sessionId: "multi-session", resident: { available: true, lifetime: "resident" } })
    ).toMatchObject({ kind: "submitted", findings: 5, submission: { findings: 4 } })
  })

  it("retains concurrent markers from separate hook processes without lost updates", async () => {
    const statePath = makeRoot()
    const root = "/synthetic/repository"
    const event = advicee("concurrent-session", "event")
    const units = Array.from({ length: 12 }, (_, index) => `unit-${index}`)
    recordActivity({
      statePath,
      root,
      advicee: event,
      lifetime: "resident",
      stage: "pending",
      expectedUnitIdentities: units
    })
    const modulePath = resolve("packages/activity-observation/src/activity/status.ts")
    await Promise.all(
      units.map(
        (unitIdentity) =>
          new Promise<void>((resolveChild, rejectChild) => {
            const child = spawn(
              process.execPath,
              [
                "--input-type=module",
                "-e",
                `
        import { recordActivity } from ${JSON.stringify(modulePath)};
        recordActivity(JSON.parse(process.env.ACTIVITY_INPUT));
      `
              ],
              {
                cwd: process.cwd(),
                env: {
                  ...process.env,
                  ACTIVITY_INPUT: JSON.stringify({
                    statePath,
                    root,
                    advicee: event,
                    lifetime: "resident",
                    stage: "findings",
                    findings: 1,
                    unitIdentity
                  })
                },
                stdio: "ignore"
              }
            )
            child.once("error", rejectChild)
            child.once("close", (code) =>
              code === 0 ? resolveChild() : rejectChild(new Error(`marker child exited ${code}`))
            )
          })
      )
    )
    expect(
      readActivity({
        statePath,
        root,
        sessionId: "concurrent-session",
        resident: { available: true, lifetime: "resident" }
      })
    ).toMatchObject({ kind: "findings", findings: units.length })
  })
})

it("reports malformed persisted marker fields without presenting healthy activity", () => {
  const statePath = makeRoot()
  const root = "/synthetic/repository"
  recordActivity({ statePath, root, advicee: advicee("malformed", "event"), lifetime: "resident", stage: "clear" })
  const directory = join(statePath, readdirSync(statePath)[0]!)
  const file = join(directory, readdirSync(directory)[0]!)
  const marker = JSON.parse(readFileSync(file, "utf8"))
  const patches = [
    { version: 2 },
    { sessionKey: "bad" },
    { childKey: "bad" },
    { repositoryKey: "bad" },
    { eventKey: "bad" },
    { lifetime: "" },
    { lifetime: "x".repeat(513) },
    { observedAt: -1 },
    { observedAt: 0.5 },
    { observedAt: 2 ** 53 },
    { findings: -1 },
    { findings: 65_537 },
    { kind: "unknown" },
    { stage: "unknown" },
    { unitKey: "bad" },
    { expectedUnitKeys: "bad" },
    { expectedUnitKeys: ["bad"] },
    { expectedUnitKeys: Array(65).fill("a".repeat(64)) },
    { editPolicyRefusal: "host-was-slow" }
  ]
  for (const invalid of [null, [], ...patches.map((patch) => ({ ...marker, ...patch }))]) {
    writeFileSync(file, JSON.stringify(invalid))
    expect(
      readActivity({ statePath, root, sessionId: "malformed", resident: { available: true, lifetime: "resident" } })
    ).toMatchObject({ kind: "no-observation", observed: false, limitation: "activity-state-unreadable", findings: 0 })
  }
})

it("reports malformed round closure accounting and preserves its valid bounded summary", () => {
  const statePath = makeRoot()
  const root = "/synthetic/repository"
  const discarded = { queued: 1, running: 2, pendingAdvice: 3, submitted: 0, uncertain: 0, editPermits: 1 }
  recordRoundClosure({
    statePath,
    root,
    advicee: advicee("closed", "event"),
    lifetime: "resident",
    roundIdentity: "round",
    reason: "deadline",
    reservedContinuations: 4,
    discarded
  })
  const options = { statePath, root, sessionId: "closed", resident: { available: false } }
  expect(readActivity(options)).toMatchObject({
    roundClosures: [{ reason: "deadline", reservedContinuations: 4, discarded }]
  })
  const directory = join(statePath, readdirSync(statePath)[0]!)
  const file = join(directory, readdirSync(directory)[0]!)
  const marker = JSON.parse(readFileSync(file, "utf8"))
  for (const patch of [
    { roundKey: "bad" },
    { reason: "unknown" },
    { reservedContinuations: undefined },
    { reservedContinuations: "4" },
    { reservedContinuations: -1 },
    { reservedContinuations: 0.5 },
    { reservedContinuations: 5 },
    { discarded: null },
    { discarded: { ...discarded, queued: -1 } },
    { discarded: { ...discarded, editPermits: undefined } }
  ]) {
    writeFileSync(file, JSON.stringify({ ...marker, ...patch }))
    const status = readActivity(options)
    expect(status).toMatchObject({ observed: false, limitation: "activity-state-unreadable" })
    expect(status.roundClosures).toBeUndefined()
  }
  writeFileSync(file, JSON.stringify(marker))
  expect(readActivity(options).roundClosures).toEqual([
    { roundKey: marker.roundKey, reason: "deadline", reservedContinuations: 4, discarded }
  ])
})

it("retains quiescent round cleanup with no continuation reservations or discarded work", () => {
  const statePath = makeRoot()
  const root = "/synthetic/repository"
  const discarded = { queued: 0, running: 0, pendingAdvice: 0, submitted: 0, uncertain: 0, editPermits: 0 }
  recordRoundClosure({
    statePath,
    root,
    advicee: advicee("quiescent", "event"),
    lifetime: "retired-resident",
    roundIdentity: "quiet-round",
    reason: "quiescent",
    reservedContinuations: 0,
    discarded
  })
  const status = readActivity({ statePath, root, sessionId: "quiescent", resident: { available: false } })
  expect(status.roundClosures).toEqual([
    { roundKey: expect.stringMatching(/^[a-f0-9]{64}$/), reason: "quiescent", reservedContinuations: 0, discarded }
  ])
  expect(status.limitation).toBeUndefined()
  expect(status.submission).toEqual({ status: "none", findings: 0 })
})

it("distinguishes an absent session, a missing session ID and an unreadable session directory", () => {
  const statePath = makeRoot()
  const root = "/synthetic/repository"
  const options = { statePath, root, sessionId: "session", resident: { available: false } }
  expect(readActivity({ ...options, sessionId: "" })).toMatchObject({ limitation: "session-id-required" })
  expect(readActivity(options)).not.toHaveProperty("limitation")
  recordActivity({ statePath, root, advicee: advicee("session", "event"), lifetime: "resident", stage: "clear" })
  const sessionPath = join(statePath, readdirSync(statePath)[0]!)
  rmSync(sessionPath, { recursive: true })
  writeFileSync(sessionPath, "not a directory")
  expect(readActivity(options)).toMatchObject({ kind: "no-observation", limitation: "activity-state-unreadable" })
})

it("persists a source-free marker with bounded hashed unit identities", () => {
  const statePath = makeRoot()
  const root = "/secret/repository/path"
  const event = advicee("raw-session-secret", "raw-tool-secret", "raw-child-secret")
  recordActivity({
    statePath,
    root,
    advicee: event,
    lifetime: "resident",
    stage: "pending",
    expectedUnitIdentities: Array.from({ length: 70 }, (_, index) => `raw-unit-${index}`)
  })
  const directory = join(statePath, readdirSync(statePath)[0]!)
  const content = readFileSync(join(directory, readdirSync(directory)[0]!), "utf8")
  const marker = JSON.parse(content)
  expect(marker.expectedUnitKeys).toHaveLength(64)
  for (const forbidden of [
    root,
    event.sessionId,
    event.toolUseId,
    event.subagentId!,
    "raw-unit-",
    "source",
    "credential",
    "advice",
    "probability"
  ]) {
    expect(content).not.toContain(forbidden)
  }
  expect(
    readActivity({ statePath, root, sessionId: event.sessionId, resident: { available: true, lifetime: "resident" } })
  ).toMatchObject({ kind: "pending", findings: 0 })
})

it("formats submissions, round closures and missing instrumentation without claiming model reaction", () => {
  const statePath = makeRoot()
  const root = "/synthetic/repository"
  const event = advicee("formatted-session", "event")
  recordActivity({ statePath, root, advicee: event, lifetime: "resident", stage: "submitted", submittedFindings: 4 })
  recordRoundClosure({
    statePath,
    root,
    advicee: event,
    lifetime: "resident",
    roundIdentity: "round",
    reason: "deadline",
    reservedContinuations: 2,
    discarded: { queued: 1, running: 0, pendingAdvice: 2, submitted: 0, uncertain: 0, editPermits: 1 }
  })
  const options = { statePath, root, sessionId: event.sessionId, resident: { available: true, lifetime: "resident" } }
  const output = formatActivityHuman(event.sessionId, readActivity(options))
  expect(output).toContain("activity: submitted\n")
  expect(output).toContain("events: submitted=1\n")
  expect(output).toContain("submission: submitted (findings=4)\n")
  expect(output).toContain("round closed: deadline; continuations=2; discarded queued=1")
  expect(output).toContain("model-reaction: unavailable")
  const missing = formatActivityHuman("", readActivity({ ...options, sessionId: "" }))
  expect(missing).toContain("activity: no-observation\n")
  expect(missing).toContain("events: none\n")
  expect(missing).toContain("limitation: session-id-required\n")
})

it("counts findings that expired before delivery once per unit without adding events", () => {
  const statePath = makeRoot()
  const root = "/synthetic/repository"
  const event = advicee("expiry-session", "event")
  recordActivity({ statePath, root, advicee: event, lifetime: "resident", stage: "findings", findings: 3 })
  for (const [unitIdentity, findings] of [
    ["unit-a", 2],
    ["unit-a", 2],
    ["unit-b", 1]
  ] as const)
    recordExpiryBeforeDelivery({ statePath, root, advicee: event, lifetime: "resident", unitIdentity, findings })
  recordExpiryBeforeDelivery({
    statePath,
    root,
    advicee: event,
    lifetime: "resident",
    unitIdentity: "unit-c",
    findings: 0
  })
  const options = { statePath, root, sessionId: event.sessionId, resident: { available: true, lifetime: "resident" } }
  const activity = readActivity(options)
  expect(activity).toMatchObject({ kind: "findings", findings: 3, expiredBeforeDelivery: { findings: 3 } })
  expect(activity.counts.findings).toBe(1)
  expect(activity.children).toEqual([expect.objectContaining({ events: 1 })])
  expect(formatActivityHuman(event.sessionId, activity)).toContain("expired-before-delivery: findings=3\n")
  const quiet = advicee("quiet-session", "event")
  recordActivity({ statePath, root, advicee: quiet, lifetime: "resident", stage: "clear" })
  expect(formatActivityHuman(quiet.sessionId, readActivity({ ...options, sessionId: quiet.sessionId }))).not.toContain(
    "expired-before-delivery"
  )
})

it("counts each incomplete event once under every preparation reason that ended it", () => {
  const statePath = makeRoot()
  const root = "/synthetic/repository"
  const options = { statePath, root, lifetime: "resident", stage: "incomplete" as const }
  recordActivity({
    ...options,
    advicee: advicee("omissions", "type-edit"),
    incompleteReasons: ["import", "outside-declaration", "outside-declaration"],
    now: 1
  })
  recordActivity({
    ...options,
    advicee: advicee("omissions", "large-function"),
    incompleteReasons: ["reference-limit"],
    now: 2
  })
  recordActivity({
    ...options,
    advicee: advicee("omissions", "test-call"),
    incompleteReasons: ["outside-declaration"],
    now: 3
  })
  recordActivity({ ...options, advicee: advicee("omissions", "discarded"), now: 4 })
  recordActivity({ ...options, advicee: advicee("omissions", "reviewed"), stage: "clear", now: 5 })
  const status = readActivity({
    statePath,
    root,
    sessionId: "omissions",
    resident: { available: true, lifetime: "resident" }
  })
  expect(status.counts.incomplete).toBe(4)
  expect(status.incompleteReasons).toEqual({ import: 1, "outside-declaration": 2, "reference-limit": 1 })
  expect(formatActivityHuman("omissions", status)).toContain(
    "incomplete: import=1, outside-declaration=2, reference-limit=1\n"
  )
})

it("counts each event without a pre-edit policy once by its latest reason", () => {
  const statePath = makeRoot()
  const root = "/synthetic/repository"
  const options = { statePath, root, lifetime: "resident", stage: "incomplete" as const }
  recordActivity({ ...options, advicee: advicee("refusals", "late-a"), editPolicyRefusal: "permit-late", now: 1 })
  recordActivity({ ...options, advicee: advicee("refusals", "late-b"), editPolicyRefusal: "permit-late", now: 2 })
  recordActivity({ ...options, advicee: advicee("refusals", "retried"), editPolicyRefusal: "permit-missing", now: 3 })
  recordActivity({
    ...options,
    advicee: advicee("refusals", "retried"),
    editPolicyRefusal: "resident-unreachable",
    now: 4
  })
  recordActivity({ ...options, advicee: advicee("refusals", "reviewed"), stage: "clear", now: 5 })
  const status = readActivity({
    statePath,
    root,
    sessionId: "refusals",
    resident: { available: true, lifetime: "resident" }
  })
  expect(status.editPolicyRefusals).toEqual({ "permit-late": 2, "resident-unreachable": 1 })
  expect(formatActivityHuman("refusals", status)).toContain(
    "edit-policy-unavailable: permit-late=2, resident-unreachable=1\n"
  )
  expect(
    readActivity({ statePath, root, sessionId: "absent", resident: { available: true, lifetime: "resident" } })
      .editPolicyRefusals
  ).toEqual({})
})

it("counts one tool use recorded under two roots once in each root and twice session-wide", () => {
  const statePath = makeRoot()
  const root = "/synthetic/repository"
  const worktree = "/synthetic/repository-worktree"
  const event = advicee("two-roots", "event")
  for (const touched of [root, worktree])
    recordActivity({ statePath, root: touched, advicee: event, lifetime: "resident", stage: "findings", findings: 1 })
  const status = readActivity({
    statePath,
    root,
    worktrees: [worktree],
    sessionId: "two-roots",
    resident: { available: true, lifetime: "resident" }
  })
  expect(status).toMatchObject({ kind: "findings", findings: 2, counts: { findings: 2 } })
  expect(status.children).toEqual([expect.objectContaining({ identity: "root", events: 2 })])
  expect(status.roots).toEqual([
    expect.objectContaining({ identity: "cwd", path: root, kind: "findings", findings: 1 }),
    expect.objectContaining({ identity: "worktree", path: worktree, kind: "findings", findings: 1 })
  ])
  expect(status.roots.map((entry) => entry.counts.findings)).toEqual([1, 1])
})

it("counts unlisted syntax error shapes without changing the review stage", () => {
  const statePath = makeRoot()
  const root = "/synthetic/repository"
  const identity = advicee("syntax-session", "edit")
  recordActivity({ statePath, root, advicee: identity, lifetime: "resident", stage: "clear" })
  const diagnostic = {
    path: "example.ts",
    line: 2,
    column: 3,
    scope: "declaration" as const,
    shape: ["new_unlisted_node", "ERROR"]
  }
  for (let attempt = 0; attempt < 2; attempt++)
    recordSyntaxSkips({
      statePath,
      root,
      advicee: identity,
      lifetime: "resident",
      path: "example.ts",
      diagnostics: [diagnostic, diagnostic]
    })
  recordSyntaxSkips({
    statePath,
    root,
    advicee: identity,
    lifetime: "resident",
    path: "another-candidate.ts",
    diagnostics: [diagnostic]
  })
  const status = readActivity({
    statePath,
    root,
    sessionId: "syntax-session",
    resident: { available: true, lifetime: "resident" }
  })
  expect(status.kind).toBe("clear")
  expect(status.counts.clear).toBe(1)
  expect(status.syntaxSkips).toEqual({
    errors: 1,
    fileErrors: 0,
    declarationErrors: 1,
    byShape: { "new_unlisted_node > ERROR": 1 }
  })
  expect(formatActivityHuman("syntax-session", status)).toContain("syntax-skip errors: 1 (file=0, declaration=1)")
  expect(formatActivityHuman("syntax-session", status)).toContain("new_unlisted_node > ERROR=1")
})

it("retains every completed review unit when syntax records share a multi-file edit", () => {
  const statePath = makeRoot()
  const root = "/synthetic/repository"
  const identity = advicee("multi-file-syntax", "edit")
  const units = Array.from({ length: 40 }, (_, index) => `unit-${index}`)
  recordActivity({
    statePath,
    root,
    advicee: identity,
    lifetime: "resident",
    stage: "pending",
    expectedUnitIdentities: units
  })
  for (const [index, unitIdentity] of units.entries()) {
    const path = `candidate-${index}.ts`
    recordSyntaxSkips({
      statePath,
      root,
      advicee: identity,
      lifetime: "resident",
      path,
      diagnostics: [{ path, line: 1, column: 1, scope: "declaration", shape: ["new_unlisted_node", "ERROR"] }]
    })
    recordActivity({ statePath, root, advicee: identity, lifetime: "resident", stage: "clear", unitIdentity })
  }
  const status = readActivity({
    statePath,
    root,
    sessionId: "multi-file-syntax",
    resident: { available: true, lifetime: "resident" }
  })
  expect(status.kind).toBe("clear")
  expect(status.counts.clear).toBe(1)
  expect(status.counts.pending).toBe(0)
  expect(status.syntaxSkips?.errors).toBe(40)
})
