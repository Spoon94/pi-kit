import type { JobFacts } from "./types.js";
import type { JobStore } from "./store.js";

/** Backoff/retry: a scheduled retry or a reverify that has not settled yet. */
export const isJobBackoff = (j: { retryAt?: number | null; pendingReverify?: boolean; finalized?: boolean; purged?: boolean }): boolean =>
  j.retryAt != null || (j.pendingReverify === true && !j.finalized && !j.purged);

/** O(J) snapshot shared by batch cleanup paths (one pass instead of one scan per task). */
export function snapshotJobFacts(jobs: JobStore): JobFacts {
  const running = new Set<number>();
  const backoff = new Set<number>();
  const started = new Map<string, number>();
  const exists = new Set<string>();
  for (const j of jobs.all()) {
    exists.add(j.id);
    started.set(j.id, j.startedAt);
    if (j.taskId === undefined) continue;
    if (j.status === "running") running.add(j.taskId);
    if (isJobBackoff(j)) backoff.add(j.taskId);
  }
  return {
    hasRunning: (taskId) => running.has(taskId),
    hasBackoff: (taskId) => backoff.has(taskId),
    startedAt: (ref) => started.get(ref),
    exists: (id) => exists.has(id),
  };
}

/** Sole JobFacts implementation: board sees job facts only through this interface. */
export const jobFactsOf = (jobs: JobStore): JobFacts => ({
  hasRunning: (taskId) => jobs.all().some((j) => j.taskId === taskId && j.status === "running"),
  hasBackoff: (taskId) => jobs.all().some((j) => j.taskId === taskId && isJobBackoff(j)),
  startedAt: (ref) => jobs.get(ref)?.startedAt,
  exists: (id) => jobs.get(id) !== undefined,
});
