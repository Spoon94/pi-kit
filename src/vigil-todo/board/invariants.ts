import type { JobFacts } from "../../shared/bg/types.js";
import type { BoardState, Status, Task } from "./types.js";
export type { JobFacts };

export const TRANSITIONS: Record<Status, ReadonlySet<Status>> = {
  pending: new Set<Status>(["in_progress", "parked", "completed", "deleted"]),
  in_progress: new Set<Status>(["completed", "parked", "pending", "deleted"]),
  parked: new Set<Status>(["in_progress", "pending", "completed", "deleted"]),
  completed: new Set<Status>(["deleted"]),
  deleted: new Set<Status>(),
};

export function isTransitionValid(from: Status, to: Status): boolean {
  return from === to || TRANSITIONS[from].has(to);
}

export interface RuleContext { wipLimit: number; facts: JobFacts; now: number }
export interface UpdateParams {
  id: number; status?: Status; reason?: string;
}

const settled = (s: Status) => s === "completed" || s === "deleted";

/** Structural rules; evidence rules live in evidence.ts. Returns an error message or undefined. */
export function checkStructure(state: BoardState, task: Task, p: UpdateParams, ctx: RuleContext): string | undefined {
  if (p.status !== undefined && !isTransitionValid(task.status, p.status)) {
    return `illegal transition ${task.status} → ${p.status}`;
  }

  // R14 yield precondition: cannot free a WIP slot while a job is running
  const yielding = task.status === "in_progress" && p.status === "pending";
  if (yielding && (ctx.facts.hasRunning(task.id) || ctx.facts.hasBackoff(task.id))) {
    return `#${task.id} has a running job; cannot yield → bg_kill({job_id:"…"}) or wait for it to finish`;
  }

  // R1 WIP
  if (p.status === "in_progress" && task.status !== "in_progress") {
    const active = state.tasks.filter((x) => x.status === "in_progress");
    if (active.length >= ctx.wipLimit) {
      return `WIP full (${active.length}/${ctx.wipLimit}): ${active.map((x) => `#${x.id}`).join(" ")}`
        + ` → todo({action:"update", id:${active[0].id}, status:"parked", reason:"…"})`;
    }
  }

  if (p.status === "deleted") {
    const blocked = checkDeletable(task, ctx.facts);
    if (blocked) return blocked;
  }

  // R4 dependencies (R21 cycle detection in reducer/graph.ts: merge proposed edges, then DFS; back-edge rejects)
  if (p.status === "in_progress" || p.status === "completed") {
    for (const dep of task.blockedBy ?? []) {
      const d = state.tasks.find((x) => x.id === dep);
      if (!d) return `#${task.id} blocked by #${dep} (missing) → todo({action:"update", id:${task.id}, removeBlockedBy:[${dep}]})`;
      if (!settled(d.status)) {
        return `#${task.id} is blocked by #${d.id} (${d.status}) → todo({action:"update", id:${task.id}, removeBlockedBy:[${d.id}]})`;
      }
    }
  }
  return undefined;
}

/** Single deletion guard shared by action:"delete" and update(status:"deleted"). */
export function checkDeletable(task: Task, facts: JobFacts): string | undefined {
  if (facts.hasRunning(task.id) || facts.hasBackoff(task.id)) {
    return `#${task.id} has active (running/backoff) jobs → bg_kill({job_id:"…"}) or `
      + `todo({action:"update", id:${task.id}, status:"parked", reason:"…"}) first, then delete (or /vt clear settled)`;
  }
  return undefined;
}

export interface CreateItem {
  subject: string; description?: string; activeForm?: string;
  blockedBy?: number[]; owner?: string; metadata?: Record<string, unknown>;
  verify?: { kind: "command"; command: string };
}
export interface MutationParams {
  action: "create" | "update" | "list" | "get" | "delete" | "clear" | "verify";
  id?: number; subject?: string; description?: string; activeForm?: string; owner?: string;
  status?: Status; reason?: string; accept?: "stale";
  blockedBy?: number[]; addBlockedBy?: number[]; removeBlockedBy?: number[];
  metadata?: Record<string, unknown>; tasks?: CreateItem[]; includeDeleted?: boolean;
  verify?: { kind: "command"; command: string };
  scope?: "completed" | "deleted" | "settled" | "all"; force?: boolean; ids?: number[];
  [k: string]: unknown;
}
export const READONLY_FIELDS = [
  "jobs", "evidence", "lastFailure", "inProgressSince", "statusSince", "verifyChanged",
  "halted", "haltedAt",
] as const;
