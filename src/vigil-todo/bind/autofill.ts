import { appendEvidence, completionGate, recordFailure } from "../board/evidence.js";
import type { BoardStore } from "../board/store.js";
import type { Evidence, Task } from "../board/types.js";
import { canRetry, canReverify, retryDelayMs } from "../../shared/bg/chain.js";
import { jobFactsOf } from "../../shared/bg/facts.js";
import type { SpawnRequest } from "../../shared/bg/spawn.js";
import type { JobStore } from "../../shared/bg/store.js";
import type { VigilConfig } from "../lib/config.js";
import { classifyOverlap, verdictAt } from "../lib/fingerprint.js";
import { sanitizeTerminalText } from "../lib/sanitize.js";
import { finalizeAndProjectCore } from "./finalize.js";
import { tailLines } from "../lib/tail.js";
import { activeTaskRoots, killTaskActiveChains } from "./chains.js";

export interface AutofillDeps {
  boards: BoardStore; jobs: JobStore; cfg: VigilConfig; now: number; sessionId: string;
  respawn(req: SpawnRequest): { ok: boolean; error?: string };
  notify(note: string): void;
  /** Cancels a chain (by root id or member id) with by:"self"; required so no auto-park leaks a sibling chain. */
  kill(idOrRoot: string, by: "self" | "external"): void;
}
export type AutofillAction = "completed" | "parked" | "retry" | "reverify" | "recorded";

/** One "reverify " prefix at most, however many times a chain is re-verified. */
const reverifyLabel = (label: string): string => (label.startsWith("reverify ") ? label : `reverify ${label}`);

export function autofillJob(jobId: string, d: AutofillDeps): { action: AutofillAction; reason?: string } {
  const job = d.jobs.get(jobId);
  if (!job) return { action: "recorded" };
  const board = d.boards.get(d.sessionId);
  const idx = board.tasks.findIndex((t) => t.id === job.taskId);
  const task: Task | undefined = idx >= 0 ? { ...board.tasks[idx] } : undefined;

  // Not owner / no bound task: record on the job side only, never touch board (hard rule)
  if (!task || job.sessionId !== d.sessionId) return { action: "recorded" };

  // F31: repeated callbacks for the same job write only one evidence entry
  if ((task.evidence ?? []).some((e) => e.kind === "job" && e.origin === "async" && e.ref === job.id)) {
    return { action: "recorded" };
  }

  const fp = verdictAt(job, d.jobs);
  const cls = classifyOverlap(job, d.jobs);
  d.jobs.put({ ...job, fpVerdict: fp, interferers: cls.interferers });

  const ok = job.exitCodeKnown && job.exitCode === 0 && job.status === "completed";
  const tailLine = ok || !d.jobs.isSafeLogPath(job.logPath)
    ? undefined
    : sanitizeTerminalText(tailLines(job.logPath, 1, d.cfg.maxTailBytes)[0] ?? "") || undefined;
  const ev: Evidence = {
    ok, kind: "job", origin: "async", chainFinal: false, at: d.now,
    exitCode: job.exitCode, known: job.exitCodeKnown, fp, ref: job.id,
    note: tailLine,
  };

  const humanFirst = task.status !== "in_progress";
  const commit = (mut: (t: Task) => void, action: AutofillAction, reason?: string) => {
    const next = { ...task };
    appendEvidence(next, ev);
    mut(next);
    const tasks = [...board.tasks]; tasks[idx] = next;
    d.boards.commit(d.sessionId, { ...board, tasks });
    return { action, reason };
  };
  const park = (next: Task, reason: string) => {
    next.status = "parked"; next.statusSince = d.now;
    next.park = { reason, at: d.now, from: task.status };
  };
  // Every auto-park commits first, then kills the task's other active chains (never job.rootId:
  // a self-kill would set trigger:"self" and swallow this failure's wake, R6-5).
  const parkAndKillSiblings = (reason: string, finalize = false) => {
    const res = commit((t) => park(t, reason), "parked", reason);
    killTaskActiveChains(task.id, d.jobs, d.kill, job.rootId);
    if (finalize) {
      // A finalizing auto-park ends the chain's reverify mission: leaving pendingReverify set would
      // make chainTerminated() false, so the failure reason would be dropped and the chain would
      // later finalize as ✓ exit 0 "completed" instead of failing with the real reason.
      const root = d.jobs.get(job.rootId);
      if (root?.pendingReverify) d.jobs.put({ ...root, pendingReverify: false });
      finalizeAndProjectCore(job.rootId, d.jobs, d.boards, d.sessionId, d.now, reason, false);
    }
    notifyAutoPark(reason);
    return res;
  };
  // One-time TUI toast per real auto-park transition: skipped under halt and for self-initiated kills
  // (the user already asked for that), and never repeated because the board now says "parked".
  const notifyAutoPark = (reason: string): void => {
    if (d.boards.get(d.sessionId).counters.halted) return;
    if (job.status === "killed" && job.kill?.requestedBy === "self") return;
    d.notify(`vigil-todo: auto-parked #${task.id} (${reason}) → /todos`);
  };

  // Human first: if the task is no longer in_progress at autofill ⇒ record evidence only, never change status/retry/park
  if (humanFirst) return commit(() => {}, "recorded");

  // Per-job policy (set at spawn and inherited by retries/reverify jobs), else the global defaults.
  const maxRetries = job.maxRetries ?? d.cfg.retries;
  const terminalCodes = job.nonRetryableExitCodes ?? d.cfg.nonRetryableExitCodes;

  if (job.status === "failed" && job.exitCodeKnown && job.exitCode !== 0) {
    recordFailure(task, { exitCode: job.exitCode, ref: job.id, at: d.now, note: ev.note });
    const terminal = job.exitCode !== null && terminalCodes.includes(job.exitCode);
    if (!terminal && canRetry(job, d.jobs, maxRetries)) {
      const delay = retryDelayMs(job.attempt, d.cfg.retryDelaysMs);
      d.jobs.put({ ...d.jobs.get(job.id)!, retryAt: d.now + delay });
      return commit(() => {}, "retry");
    }
    const reason = terminal
      ? `failed with terminal exit ${job.exitCode}${ev.note ? ` · ${ev.note}` : ""}`
      : `failed after ${job.attempt} attempts${ev.note ? ` · ${ev.note}` : ""}`;
    return parkAndKillSiblings(reason);
  }

  if (job.status === "killed" || !job.exitCodeKnown) {
    // A self-requested kill (bg_kill) while a sibling chain still runs is chain cancellation, not a
    // task failure: keep the task in_progress and leave the sibling alone. External kills and
    // unknown exits still park (an unexpected disappearance must not be masked).
    if (job.status === "killed" && job.kill?.requestedBy === "self"
      && activeTaskRoots(task.id, d.jobs, job.rootId).length > 0) {
      return commit(() => {}, "recorded");
    }
    const reason = job.status === "killed" ? "killed" : "exit code unknown; reverify required";
    return parkAndKillSiblings(reason);
  }

  // ok === true
  if (fp === "stale") {
    // Safe by default (§32): only a configured verify command is re-run. The job's own command is
    // re-run only when the caller declared it idempotent with reverify:true, and reverify:false
    // suppresses even task.verify.
    const verifyCmd = task.verify?.command;
    const command = job.reverify === true ? (verifyCmd ?? job.command) : verifyCmd;
    if (job.reverify === false || command === undefined) return commit(() => {}, "recorded");
    if (canReverify(job, d.jobs, d.cfg.staleReverify, maxRetries)) {
      const r = d.respawn({
        command, cwd: job.cwd, taskId: job.taskId, sessionId: job.sessionId,
        rootId: job.rootId, retryOf: job.id, attempt: job.attempt, staleReverifyOf: job.id,
        label: reverifyLabel(job.label),
        maxRetries: job.maxRetries, reverify: job.reverify, nonRetryableExitCodes: job.nonRetryableExitCodes,
      });
      if (r.ok) {
        const root = d.jobs.get(job.rootId);
        if (root) d.jobs.put({ ...root, pendingReverify: true });
        return commit(() => {}, "reverify");
      }
      // A reverify failure is a failed chain result even when the subprocess exited 0: record the
      // real reason on the chain so the wake says ✗ + why instead of ✓ exit 0 "completed".
      return parkAndKillSiblings("no free slot for reverify", true);
    }
    return parkAndKillSiblings("workspace kept changing; evidence unverified", true);
  }

  if (task.verifyChanged) return commit(() => {}, "recorded");
  const withEv: Task = { ...task };
  appendEvidence(withEv, ev);
  if (completionGate(withEv, jobFactsOf(d.jobs))) return commit(() => {}, "recorded");
  return commit((t) => { t.status = "completed"; t.statusSince = d.now; }, "completed");
}
