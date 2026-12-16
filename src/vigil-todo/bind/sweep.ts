import type { BoardStore } from "../board/store.js";
import { applyCleanup, markPurged, planCleanup, retentionCandidates } from "../board/cleanup.js";
import { snapshotJobFacts } from "../../shared/bg/facts.js";
import type { Job } from "../../shared/bg/types.js";
import type { SpawnRequest } from "../../shared/bg/spawn.js";
import type { JobStore } from "../../shared/bg/store.js";
import type { VigilConfig } from "../lib/config.js";
import { finalizeAndProjectCore, projectFinal } from "./finalize.js";
import { killTaskActiveChains } from "./chains.js";

export interface SweepDeps {
  boards: BoardStore; jobs: JobStore; cfg: VigilConfig; now: number; sessionId: string;
  respawn(req: SpawnRequest): { ok: boolean };
  notify(note: string): void;
  isIdle(): boolean;
  /** Cancels a chain (by root id or member id) with by:"self"; required so no auto-park leaks a sibling chain. */
  kill(idOrRoot: string, by: "self" | "external"): void;
  /** Sync callback after this function modifies the board; the caller persists the snapshot (A1). */
  boardChanged?: () => void;
}

export function sweepRespawns(d: SweepDeps): number {
  if (d.boards.get(d.sessionId).counters.halted) return 0;      // R20: no respawn after halt
  const all = d.jobs.all();
  // Idle fast path: without retryAt, pendingReverify, or a reverify job there is no work to do.
  let work = false;
  for (const j of all) {
    if (j.retryAt != null || j.pendingReverify === true || j.staleReverifyOf != null) { work = true; break; }
  }
  if (!work) return 0;
  let n = 0;
  let dirty = false;
  // Whether a reverify job exists is independent of any single job: build the set in one scan, avoiding a full scan per job (P3 hot spot)
  const reverifyRoots = new Set<string>();
  for (const j of all) if (j.staleReverifyOf != null) reverifyRoots.add(j.rootId);
  for (const job of all) {
    const root = d.jobs.get(job.rootId);
    if (job.purged || root?.purged) continue;                 // R19: purged chains are not respawned
    const dueBackoff = job.retryAt != null && job.retryAt <= d.now;
    const hasReverifyJob = reverifyRoots.has(job.rootId);
    const dueReverify = root?.pendingReverify === true && !root.finalized && job.id === root.id && !hasReverifyJob;
    if (root?.pendingReverify === true && hasReverifyJob && !root.finalized && job.id === root.id) {
      d.jobs.put({ ...root, pendingReverify: false });    // reverify job already exists ⇒ mark its mission done
      dirty = true;
    }
    if (!dueBackoff && !dueReverify) continue;
    // Reverify resume inherits the chain's max attempt: later retries only add up to 1+retries,
    // so total jobs never exceed 1+retries+staleReverify (chain bound proof in chain.ts).
    const lastAttempt = dueReverify
      ? d.jobs.all().filter((j) => j.rootId === job.rootId).reduce((m, j) => Math.max(m, j.attempt), job.attempt)
      : job.attempt;
    const task = job.taskId === undefined ? undefined : d.boards.get(d.sessionId).tasks.find((t) => t.id === job.taskId);
    // A recovered pendingReverify was only ever set when reverify was authorized (autofill decided it
    // then), so the recovery uses task.verify ?? job.command; `reverify: false` clears the flag instead.
    const reverifyCmd = task?.verify?.command ?? job.command;
    if (dueReverify && job.reverify === false) {
      const cur = d.jobs.get(job.id)!;
      d.jobs.put({ ...cur, pendingReverify: false });
      dirty = true;
      continue;
    }
    const policy = {
      maxRetries: job.maxRetries, reverify: job.reverify, nonRetryableExitCodes: job.nonRetryableExitCodes,
    };
    const req: SpawnRequest = dueReverify
      ? { command: reverifyCmd!, cwd: job.cwd, taskId: job.taskId, sessionId: job.sessionId,
          rootId: job.rootId, retryOf: job.id, attempt: lastAttempt, staleReverifyOf: job.id,
          label: job.label.startsWith("reverify ") ? job.label : `reverify ${job.label}`, ...policy }
      : { command: job.command, cwd: job.cwd, taskId: job.taskId, sessionId: job.sessionId,
          rootId: job.rootId, retryOf: job.id, attempt: job.attempt + 1, label: job.label, ...policy };
    const r = d.respawn(req);
    if (r.ok) {
      const cur = d.jobs.get(job.id)!;
      const next = { ...cur };
      delete next.retryAt;
      if (dueReverify) next.pendingReverify = false;
      d.jobs.put(next);
      dirty = true;
      n++;
    } else if (dueBackoff) {      // spawn_error: no retry, clear backoff, park the bound task (F32)
      const cur = d.jobs.get(job.id)!;
      const next = { ...cur };
      delete next.retryAt;
      d.jobs.put(next);
      dirty = true;
      if (job.sessionId === d.sessionId) autoPark(d, job.taskId, "spawn failed", job.rootId);
    } else if (dueReverify) {
      const cur = d.jobs.get(job.id)!;
      d.jobs.put({ ...cur, pendingReverify: false });     // quota exhausted/no slot ⇒ leave nothing pending
      dirty = true;
      if (job.sessionId === d.sessionId) autoPark(d, job.taskId, "no free slot for reverify", job.rootId);
    }
  }
  if (dirty) d.jobs.save();
  return n;
}

/**
 * Combined first pass: purge roots whose task no longer exists (tree rollback, clear, or no taskId),
 * and collect catch-up candidates from the same snapshot. Purged orphans remain visible to doctor
 * (`orphanJobs`) and can be reclaimed with bg_kill.
 */
function reapAndScan(d: SweepDeps, all: readonly Job[]): string[] {
  const board = d.boards.get(d.sessionId);
  const taskIds = new Set(board.tasks.map((t) => t.id));
  const halted = board.counters.halted;
  const candidates: string[] = [];
  let dirty = false;
  let chains: Map<string, Job[]> | undefined;
  for (const root of all) {
    if (root.id !== root.rootId) continue;                       // roots only
    if (root.sessionId !== d.sessionId || root.purged) continue;
    if (root.taskId === undefined || !taskIds.has(root.taskId)) {
      if (!chains) {
        chains = new Map<string, Job[]>();
        for (const j of all) {
          const list = chains.get(j.rootId);
          if (list) list.push(j); else chains.set(j.rootId, [j]);
        }
      }
      for (const j of chains.get(root.id)!) {
        if (j.purged && j.retryAt == null && j.pendingReverify == null) continue;
        const next = { ...j, purged: true };
        delete next.retryAt;
        delete next.pendingReverify;
        d.jobs.put(next);
        dirty = true;
      }
      continue;
    }
    if (halted) continue;                                        // R20: no catch-up after halt
    if (root.finalResult?.trigger === "self") continue;          // R6-5: do not wake self
    if (!root.finalized) continue;
    if (!root.evidenceApplied) { candidates.push(root.id); continue; }
    if (root.notifyState === "acked") continue;
    if (root.notifyState === "pending") { candidates.push(root.id); continue; }
    const sentAt = root.notifySentAt;
    const overdue = sentAt == null || sentAt <= 0 || d.now - sentAt > d.cfg.notifyRetryMs;
    if (overdue && d.isIdle()) candidates.push(root.id);
  }
  if (dirty) d.jobs.save();
  return candidates;
}

/** Root-granularity scan set (spec §5.3). */
export function catchUpScan(d: SweepDeps): string[] {
  if (d.boards.get(d.sessionId).counters.halted) return [];      // R20: no catch-up delivery after halt
  const board = d.boards.get(d.sessionId);
  const taskIds = new Set(board.tasks.map((t) => t.id));
  const out: string[] = [];
  for (const root of d.jobs.all()) {
    if (root.id !== root.rootId) continue;                 // roots only
    if (root.sessionId !== d.sessionId) continue;
    if (root.purged) continue;                             // R19: purged chains are not delivered again
    if (root.taskId === undefined || !taskIds.has(root.taskId)) continue;   // dangling task: never deliverable
    if (root.finalResult?.trigger === "self") continue;    // R6-5: do not wake self for chains self parked/killed
    if (!root.finalized) continue;
    if (!root.evidenceApplied) { out.push(root.id); continue; }
    if (root.notifyState === "acked") continue;
    if (root.notifyState === "pending") { out.push(root.id); continue; }
    const sentAt = root.notifySentAt;
    const overdue = sentAt == null || sentAt <= 0 || d.now - sentAt > d.cfg.notifyRetryMs;
    if (overdue && d.isIdle()) out.push(root.id);
  }
  return out;
}

export function sweepAll(d: SweepDeps) {
  let boardDirty = false;
  const dd: SweepDeps = { ...d, boardChanged: () => { boardDirty = true; } };
  const candidates = reapAndScan(dd, dd.jobs.all());  let mutated = false;
  for (const id of candidates) {
    if (projectFinal(id, dd.jobs, dd.boards, dd.sessionId, dd.now)) { boardDirty = true; mutated = true; }
  }
  const respawned = sweepRespawns(dd);
  // An auto-park inside sweepRespawns respawns nothing but does finalize a chain: catch up on it.
  if (respawned > 0 || boardDirty) mutated = true;
  const retained = applyRetention(dd);
  if (retained > 0) mutated = true;
  const catchUp = mutated ? catchUpScan(dd) : candidates;
  return { respawned, catchUp, retained, boardDirty };
}

/** Terminal path with no job record: park the bound task directly after failure. */
function parkTask(d: SweepDeps, taskId: number | undefined, reason: string, excludeRootId?: string): boolean {
  if (taskId === undefined) return false;
  const board = d.boards.get(d.sessionId);
  const idx = board.tasks.findIndex((t) => t.id === taskId);
  if (idx < 0) return false;
  const task = board.tasks[idx];
  if (task.status !== "in_progress") return false;               // already parked/pending: no second transition
  const tasks = [...board.tasks];
  tasks[idx] = {
    ...task, status: "parked", statusSince: d.now,
    park: { reason, at: d.now, from: "in_progress" },
  };
  d.boards.commit(d.sessionId, { ...board, tasks });
  d.boardChanged?.();
  killTaskActiveChains(taskId, d.jobs, d.kill, excludeRootId);   // no orphan sibling chain survives an auto-park
  return true;
}

/**
 * Sweep-driven auto-park: commit, record the real reason on the chain (the terminal job may have exited
 * 0, e.g. a reverify slot failure, so finalizeTerminated alone would report it as success), then tell
 * the TUI user once. The board transition is the dedupe: a repeated tick sees status "parked".
 */
function autoPark(d: SweepDeps, taskId: number | undefined, reason: string, excludeRootId?: string): void {
  if (!parkTask(d, taskId, reason, excludeRootId)) return;
  finalizeAndProjectCore(excludeRootId ?? "", d.jobs, d.boards, d.sessionId, d.now, reason, false);
  d.notify(`vigil-todo: auto-parked #${taskId} (${reason}) → /todos`);
}

/** When taskRetentionMs > 0, clear completed/deleted via the same path as manual settled (§16.7.5). */
export function applyRetention(d: SweepDeps): number {
  if (!d.cfg.taskRetentionMs || d.cfg.taskRetentionMs <= 0) return 0;
  const board = d.boards.get(d.sessionId);
  if (board.counters.halted) return 0;
  const candidates = retentionCandidates(board, d.cfg.taskRetentionMs, d.now);
  if (!candidates.length) return 0;
  const candSet = new Set(candidates);
  const facts = snapshotJobFacts(d.jobs);
  const subset = { ...board, tasks: board.tasks.filter((t) => candSet.has(t.id)) };
  const plan = planCleanup(subset, "settled", undefined, facts);
  if (!plan.remove.length) return 0;
  markPurged(d.jobs, plan.remove, board.tasks);
  d.boards.commit(d.sessionId, applyCleanup(board, plan, d.now));
  d.boardChanged?.();
  return plan.remove.length;
}
