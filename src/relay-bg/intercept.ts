import type { RelayConfig } from "./config.js";

export interface BashInput {
  command?: unknown;
  timeout?: unknown;
  [key: string]: unknown;
}

export type BashDecision =
  | { action: "pass"; injectTimeout?: number }
  | { action: "background"; timeoutSeconds: number };

/**
 * Decide what to do with a bash call. Only the timeout field is inspected:
 * - missing/unknown -> inject the default timeout and let pi run it normally;
 * - above the threshold -> hand the command to the shared background layer;
 * - otherwise -> leave the call untouched.
 */
export function decideBashCall(input: BashInput, cfg: RelayConfig): BashDecision {
  if (!cfg.enabled) return { action: "pass" };
  const raw = input.timeout;
  const timeout = typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? raw : undefined;
  if (timeout === undefined) return { action: "pass", injectTimeout: cfg.defaultTimeoutSeconds };
  if (timeout > cfg.thresholdSeconds) return { action: "background", timeoutSeconds: timeout };
  return { action: "pass" };
}

/** Reason handed back to the model when the call was moved to the background. */
export function backgroundReason(input: {
  jobId: string; command: string; logPath: string; timeoutSeconds: number;
}): string {
  return `relay-bg: this bash call (timeout ${input.timeoutSeconds}s) was moved to the background as job ${input.jobId}.\n`
    + `Command: ${input.command}\n`
    + `Log: ${input.logPath}\n`
    + `Do not re-run it. Use bg_list to inspect; the completion will wake you with the log tail.`;
}
