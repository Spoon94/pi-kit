import { appendEvidence } from "../board/evidence.js";
import type { BoardStore } from "../board/store.js";
import { chainTerminated, isReverifyBranch, terminalJob } from "../../shared/bg/chain.js";
import type { JobStore } from "../../shared/bg/store.js";

/** Step 1: chain-level finalize; authoritative in the sidecar, any session may do it, idempotent. */
function finalizeChainCore(rootId: string, jobs: JobStore, now: number, note: string, ok: boolean): boolean {
  if (!chainTerminated(jobs, rootId)) return false;
  const root = jobs.get(rootId);
  if (!root || root.finalized) return false;
  const terminal = terminalJob(jobs, rootId) ?? root;
  const reverified = ok && isReverifyBranch(terminal, jobs);
  const finalNote = reverified ? `reverified · ${note}` : note;
  jobs.put({
    ...root,
    finalized: true,
    finalResult: { ok, note: finalNote, trigger: root.kill?.requestedBy ?? "external", at: now, jobId: terminal.id, reverified },
  });
  return true;
}

export function finalizeChain(rootId: string, jobs: JobStore, now: number, note: string, ok: boolean): boolean {
  const changed = finalizeChainCore(rootId, jobs, now, note, ok);
  if (changed) jobs.save();
  return changed;
}

/** Step 2: only the owner session can write its own board (hard rule). */
function projectFinalCore(rootId: string, jobs: JobStore, boards: BoardStore, sessionId: string, now: number): boolean {
  const root = jobs.get(rootId);
  if (!root?.finalized || root.evidenceApplied || !root.finalResult) return false;
  if (root.sessionId !== sessionId) return false;
  const board = boards.get(sessionId);
  const idx = board.tasks.findIndex((t) => t.id === root.taskId);
  if (idx < 0) return false;
  const terminal = root.finalResult.jobId ? jobs.get(root.finalResult.jobId) ?? root : root;
  const task = { ...board.tasks[idx] };
  appendEvidence(task, {
    ok: root.finalResult.ok, kind: "job", origin: "async", chainFinal: true,
    trigger: root.finalResult.trigger, at: now, known: true,
    fp: terminal.fpVerdict, ref: rootId, note: root.finalResult.note,
    exitCode: terminal.exitCode, reverified: root.finalResult.reverified,
  });
  const tasks = [...board.tasks]; tasks[idx] = task;
  boards.commit(sessionId, { ...board, tasks });
  jobs.put({ ...root, evidenceApplied: true });
  return true;
}

export function projectFinal(rootId: string, jobs: JobStore, boards: BoardStore, sessionId: string, now: number): boolean {
  const changed = projectFinalCore(rootId, jobs, boards, sessionId, now);
  if (changed) jobs.save();
  return changed;
}

/**
 * Both steps without writing to disk: callers that already batch their own save (sweepRespawns must
 * keep one jobs.save() per tick, F123) use this to record the real auto-park reason on the chain.
 */
export function finalizeAndProjectCore(rootId: string, jobs: JobStore, boards: BoardStore, sessionId: string, now: number, note: string, ok: boolean) {
  const finalized = finalizeChainCore(rootId, jobs, now, note, ok);
  const projected = projectFinalCore(rootId, jobs, boards, sessionId, now);
  return { finalized, projected };
}

/** Do both steps in one tick: merge into a single save (P1). */
export function finalizeAndProject(rootId: string, jobs: JobStore, boards: BoardStore, sessionId: string, now: number, note: string, ok: boolean) {
  const { finalized, projected } = finalizeAndProjectCore(rootId, jobs, boards, sessionId, now, note, ok);
  if (finalized || projected) jobs.save();
  return { finalized, projected };
}