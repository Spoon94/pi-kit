// Shared background-execution types (no board dependency).
export type FpVerdict = "fresh" | "stale" | "unknown";

export interface JobFacts {
  hasRunning(taskId: number): boolean;
  hasBackoff(taskId: number): boolean;
  startedAt(ref: string): number | undefined;
  exists(jobId: string): boolean;
}

export type Owner = "vigil-todo" | "relay-bg";

export type JobStatus = "running" | "completed" | "failed" | "killed";

export interface Job {
  id: string; label: string; command: string; logPath: string; cwd: string;
  pid: number; status: JobStatus;
  exitCode: number | null; signal?: string | null; exitCodeKnown: boolean;
  startedAt: number; endedAt: number | null; startStamp?: string;
  fpStart?: string; fpEnd?: string; fpVerdict: FpVerdict;
  interferers: string[];
  staleReverifyOf?: string;
  taskId?: number; sessionId?: string;
  /** Which extension spawned the job; exits are dispatched only to that owner. */
  owner?: Owner;
  /** Per-chain policy snapshot (set at spawn; inherited by retries and reverify jobs). */
  maxRetries?: number;
  reverify?: boolean;
  nonRetryableExitCodes?: number[];
  rootId: string; retryOf?: string; attempt: number;
  retryAt?: number;
  finalized?: boolean;
  finalResult?: { ok: boolean; note: string; trigger: "self" | "external"; at: number; jobId?: string; reverified?: boolean };
  pendingReverify?: boolean;
  purged?: boolean;
  kill?: { requestedBy: "self" | "external"; at: number };
  evidenceApplied: boolean;
  notifyState: "pending" | "sent" | "acked";
  notifySentAt?: number; wakeId?: string;
}
