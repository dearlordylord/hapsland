import { randomUUID } from "node:crypto"
import { lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { ACTIVITY_RETENTION_MS, activityLifetimeKey } from "./storage.ts"

export const LIFETIME_END_CAUSES = ["idle-retirement", "replaced", "stopped"] as const
export type LifetimeEndCause = (typeof LIFETIME_END_CAUSES)[number]

const LIFETIME_END_VERSION = 1
const MAX_LIFETIME_END_RECORDS = 512
const MAX_LIFETIME_END_STORES = 16
const lifetimeEndDirectory = (statePath: string) => join(statePath, "lifetimes")
const lifetimeEndPath = (statePath: string, lifetime: string) =>
  join(lifetimeEndDirectory(statePath), `${activityLifetimeKey(lifetime)}.json`)

const pruneLifetimeEnds = (directory: string, now: number): void => {
  const records = readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
    .map((entry) => ({ path: join(directory, entry.name), at: lstatSync(join(directory, entry.name)).mtimeMs }))
    .sort((left, right) => right.at - left.at || left.path.localeCompare(right.path))
  for (const [position, { path, at }] of records.entries())
    if (position >= MAX_LIFETIME_END_RECORDS || now - at >= ACTIVITY_RETENTION_MS) rmSync(path, { force: true })
}

const writeLifetimeEnd = (statePath: string, lifetime: string, cause: LifetimeEndCause): void => {
  try {
    const directory = lifetimeEndDirectory(statePath)
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    const target = lifetimeEndPath(statePath, lifetime)
    const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`
    try {
      writeFileSync(temporary, `${JSON.stringify({ version: LIFETIME_END_VERSION, lifetime, cause })}\n`, {
        encoding: "utf8",
        mode: 0o600,
        flag: "wx"
      })
      renameSync(temporary, target)
    } finally {
      rmSync(temporary, { force: true })
    }
    pruneLifetimeEnds(directory, Date.now())
  } catch {
    /* Advisory accounting must not fail resident disposal. */
  }
}

/** The recorded end of a resident lifetime, or undefined when it ended without its disposer or the record aged out. */
export const readLifetimeEnd = (statePath: string, lifetime: string): LifetimeEndCause | undefined => {
  try {
    const value: unknown = JSON.parse(readFileSync(lifetimeEndPath(statePath, lifetime), "utf8"))
    if (typeof value !== "object" || value === null) return undefined
    if (Reflect.get(value, "version") !== LIFETIME_END_VERSION || Reflect.get(value, "lifetime") !== lifetime)
      return undefined
    return LIFETIME_END_CAUSES.find((cause) => cause === Reflect.get(value, "cause"))
  } catch {
    return undefined
  }
}

/** Collects the activity stores a lifetime wrote events to, and records in each how the lifetime ended. */
export type LifetimeEndRecorder = {
  readonly track: (statePath: string | undefined) => void
  readonly record: (cause: LifetimeEndCause) => void
}
export const makeLifetimeEndRecorder = (lifetime: string): LifetimeEndRecorder => {
  const stores = new Set<string>()
  return {
    track: (statePath) => {
      if (statePath !== undefined && stores.size < MAX_LIFETIME_END_STORES) stores.add(statePath)
    },
    record: (cause) => {
      for (const statePath of stores) writeLifetimeEnd(statePath, lifetime, cause)
    }
  }
}
