import { bendJavaScriptRuntime } from "../../../packages/bend-javascript-abi/bend-js-runtime.mjs"
import { execFileSync } from "node:child_process"
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

// Generated bindings depend on this compiler's JavaScript ABI.
const bendVersion = JSON.parse(readFileSync(resolve(import.meta.dirname, "../package.json"), "utf8")).hapsland.toolchain
  .bend.version
const bendCompilerVersion = `bend ${bendVersion}`
const compilerVersion = execFileSync("bend", ["version"], { encoding: "utf8", timeout: 5_000 }).trim()
if (compilerVersion !== bendCompilerVersion) {
  throw new Error(`Bend artifact generation requires exact Bend ${bendVersion}; observed ${compilerVersion}`)
}

const root = resolve(import.meta.dirname, "..")
const temporary = mkdtempSync(join(tmpdir(), "hapsland-lifecycle-bend-"))
try {
  const compiled = join(temporary, "lifecycle.mjs")
  execFileSync("bend", [join(root, "LifecycleRuntime.bend"), "-o", compiled], {
    stdio: "pipe",
    timeout: 120_000,
    env: { ...process.env, BEND_NO_TELEMETRY: "1" }
  })
  let source = bendJavaScriptRuntime(readFileSync(compiled, "utf8"), join(root, "LifecycleRuntime.bend")).source
  if (!source.includes("function $Lifecycle_apply(") || !source.includes("function $Lifecycle_initial(")) {
    throw new Error("Bend lifecycle JavaScript layout changed; inspect generated runtime")
  }
  source += `
const MAX_NAT = (1n << 48n) - 1n;
const nat = (value) => {
  const integer = typeof value === "number"
    ? Number.isSafeInteger(value) ? BigInt(value) : null
    : typeof value === "bigint" ? value : null;
  if (integer === null || integer < 0n || integer > MAX_NAT) {
    throw new TypeError("expected Bend Nat within the immediate range");
  }
  return Number(integer);
};
const normalize = (value) => {
  if (typeof value === "number" || typeof value === "bigint") return nat(value);
  if (Array.isArray(value)) return value.map(normalize);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, normalize(item)]));
  }
  return value;
};
export const bendLifecycleInitial = (partition, lifetime) =>
  run_loop($Lifecycle_initial(nat(partition), nat(lifetime)));
const shortTag = (value) => value.split(".").at(-1);
const publicCommand = (value) => {
  if (typeof value === "number") return BigInt(value);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) =>
      [key, key === "$" ? shortTag(item) : publicCommand(item)]));
  }
  return value;
};
const resultForCaller = (value) => ({ ...value, $: shortTag(value.$),
  ...(value.command === undefined ? {} : { command: publicCommand(value.command) }) });
const lifecycleEvent = (event) => normalize({ ...event, $: "Lifecycle." + event.$,
  ...(event.outcome === undefined ? {} : { outcome: { ...event.outcome, $: "Work." + event.outcome.$ } }) });
export const bendLifecycleApply = (state, partition, lifetime, round, event) =>
  resultForCaller(run_loop($Lifecycle_apply(state, nat(partition), nat(lifetime), nat(round), lifecycleEvent(event))));
`
  const output = join(root, "lifecycle.generated.js")
  if (!process.argv.includes("--check")) writeFileSync(output, source)
  else if (readFileSync(output, "utf8") !== source) {
    throw new Error("Stale lifecycle bindings; run node packages/agent-flow-bend/scripts/build-lifecycle.mjs")
  }
} finally {
  rmSync(temporary, { recursive: true, force: true })
}
