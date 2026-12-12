import type { RelayConfig } from "./config.js";

export interface BashInput {
  command?: unknown;
  timeout?: unknown;
  [key: string]: unknown;
}

export type BashExecPlan =
  | { mode: "native" }
  | { mode: "takeover"; hardTimeoutSeconds?: number };

/**
 * Route a bash call. The model's `timeout` is a hard deadline again, not a backgrounding hint:
 * - disabled, nested, or an explicit short timeout -> pi's native bash (own timeout applies);
 * - otherwise -> run it and take the live process over once it passes `thresholdSeconds`.
 */
export function decideBashExecution(
  input: { timeout?: unknown; isNested?: boolean },
  cfg: RelayConfig,
): BashExecPlan {
  if (!cfg.enabled || input.isNested) return { mode: "native" };
  const raw = input.timeout;
  const timeout = typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? raw : undefined;
  if (timeout !== undefined && timeout <= cfg.thresholdSeconds) return { mode: "native" };
  return { mode: "takeover", hardTimeoutSeconds: timeout };
}

/** Text handed back to the model when the live process was moved to the background. */
export function backgroundNotice(input: {
  jobId: string; pid: number; command: string; logPath: string;
  elapsedSeconds: number; timeoutSeconds?: number;
}): string {
  const deadline = input.timeoutSeconds !== undefined
    ? ` Hard deadline: ${input.timeoutSeconds}s (it is killed then if it has not finished).`
    : "";
  return `relay-bg: this bash call was still running after ${input.elapsedSeconds}s, so it was moved to the background as job ${input.jobId} (pid ${input.pid}).${deadline}\n`
    + `Command: ${input.command}\n`
    + `Log: ${input.logPath}\n`
    + `Do not re-run it. Use bg_list to inspect; completion will wake you with the log tail.`;
}
