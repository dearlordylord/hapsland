import type { OutputProfile } from "./controls.ts"

// Uncertain output schedules no payload retirement, so the delivered finding
// stays retained (packages/monkey-business-bend/README.md, NativeRun retirement).
export const adviceRetainingOutput: OutputProfile = { outcome: "uncertain", delayMs: 0, leaseMs: 30000 }
