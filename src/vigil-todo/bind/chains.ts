import type { JobStore } from "../../shared/bg/store.js";

/**
 * Root ids of chains on this task that are still active (running, waiting for a retry, or awaiting
 * a reverify), ignoring purged chains. `excludeRootId` keeps the chain that triggered the park out
 * of the kill list: stamping kill("self") on it would suppress its failure wake (R6-5).
 */
export function activeTaskRoots(taskId: number, jobs: JobStore, excludeRootId?: string): string[] {
  const roots = new Set<string>();
  for (const j of jobs.all()) {
    if (j.taskId !== taskId || j.purged) continue;
    if (excludeRootId !== undefined && j.rootId === excludeRootId) continue;
    if (j.status === "running" || j.retryAt != null || j.pendingReverify === true) roots.add(j.rootId);
  }
  return [...roots];
}

/** Kill every active sibling chain of a task that is being parked; returns the killed roots. */
export function killTaskActiveChains(
  taskId: number | undefined, jobs: JobStore,
  kill: (idOrRoot: string, by: "self" | "external") => void,
  excludeRootId?: string,
): string[] {
  if (taskId === undefined) return [];
  const roots = activeTaskRoots(taskId, jobs, excludeRootId);
  for (const root of roots) kill(root, "self");
  return roots;
}
