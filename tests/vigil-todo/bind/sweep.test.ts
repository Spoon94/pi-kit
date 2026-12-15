import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { catchUpScan, sweepAll, sweepRespawns, type SweepDeps } from "../../../src/vigil-todo/bind/sweep.js";
import { createBoardStore } from "../../../src/vigil-todo/board/store.js";
import { emptyBoard } from "../../../src/vigil-todo/board/types.js";
import { createJobStore } from "../../../src/shared/bg/store.js";
import type { Job } from "../../../src/shared/bg/types.js";
import { DEFAULTS } from "../../../src/vigil-todo/lib/config.js";
import { buildJobRecord } from "../../../src/shared/bg/spawn.js";
import { autofillJob } from "../../../src/vigil-todo/bind/autofill.js";
import { needsTimer } from "../../../src/vigil-todo/wake/deliver.js";
import { composeWake } from "../../../src/vigil-todo/wake/compose.js";

let d: SweepDeps;
let boards: ReturnType<typeof createBoardStore>;
let jobs: ReturnType<typeof createJobStore>;
const j = (id: string, o: Partial<Job> = {}): Job => ({
  id, label: id, command: "true", logPath: `/tmp/${id}.log`, cwd: "/tmp", pid: 1,
  status: "failed", exitCode: 1, exitCodeKnown: true, startedAt: 1, endedAt: 2,
  fpVerdict: "fresh", interferers: [], rootId: id, attempt: 1,
  taskId: 1, sessionId: "S", evidenceApplied: false, notifyState: "pending", ...o,
});

beforeEach(() => {
  boards = createBoardStore(); jobs = createJobStore(mkdtempSync(join(tmpdir(), "{{SECRET_1u96oh3p}}")));
  const b = emptyBoard();
  b.tasks = [{ id: 1, subject: "a", status: "in_progress", inProgressSince: 0 }];
  b.nextId = 2; boards.commit("S", b);
  d = { boards, jobs, cfg: DEFAULTS, now: 1000, sessionId: "S", respawn: () => ({ ok: true }), notify: () => {}, isIdle: () => true, kill: () => {} };
});

it("retryAt due immediately respawns (F45)", () => {
  jobs.put(j("R", { retryAt: 500 }));
  let called = 0;
  d.respawn = () => { called++; return { ok: true }; };
  expect(sweepRespawns(d)).toBe(1);
  expect(called).toBe(1);
});

it("retryAt not due does not respawn", () => {
  jobs.put(j("R", { retryAt: 5000 }));
  expect(sweepRespawns(d)).toBe(0);
});

it("pendingReverify without termination triggers one respawn (F85)", () => {
  jobs.put(j("R", { status: "completed", exitCode: 0, pendingReverify: true, fpVerdict: "stale" }));
  let called = 0;
  d.respawn = () => { called++; return { ok: true }; };
  expect(sweepRespawns(d)).toBe(1);
  expect(called).toBe(1);
});

it("pendingReverify quota exhausted → terminal parked, not left pending (F85)", () => {
  jobs.put(j("R", { status: "completed", exitCode: 0, pendingReverify: true, attempt: 6 }));
  jobs.put(j("R2", { rootId: "R", retryOf: "R", staleReverifyOf: "R" }));
  d.respawn = () => ({ ok: false });
  sweepRespawns(d);
  expect(jobs.get("R")?.pendingReverify).toBe(false);
});

it("F85 recovered reverify inherits the chain max attempt and stays within 7 jobs", () => {
  jobs.put(j("R", { attempt: 1, status: "completed", exitCode: 0, pendingReverify: true, fpVerdict: "stale" }));
  for (let i = 2; i <= 5; i++) {
    jobs.put(j(`R${i}`, { rootId: "R", retryOf: i === 2 ? "R" : `R${i - 1}`,
      attempt: i, status: "failed", exitCode: 1 }));
  }
  let req: { attempt?: number; staleReverifyOf?: string } | undefined;
  d.respawn = (r) => { req = r; return { ok: true }; };
  expect(sweepRespawns(d)).toBe(1);
  expect(req?.attempt).toBe(5);                 // not root.attempt=1
  expect(req?.staleReverifyOf).toBe("R");
  expect(jobs.get("R")?.pendingReverify).toBe(false);
});

it("catch-up scans root granularity only: intermediate failed jobs are not in the scan set (F89)", () => {
  jobs.put(j("R", { attempt: 6, finalized: true, evidenceApplied: true, notifyState: "sent", notifySentAt: 0 }));
  jobs.put(j("M", { rootId: "R", attempt: 2, notifyState: "pending" }));
  expect(catchUpScan(d)).toEqual(["R"]);
});

it("acked is never redelivered (F8)", () => {
  jobs.put(j("R", { finalized: true, evidenceApplied: true, notifyState: "acked" }));
  expect(catchUpScan(d)).toEqual([]);
});

it("sent under 10min is not redelivered", () => {
  jobs.put(j("R", { finalized: true, evidenceApplied: true, notifyState: "sent", notifySentAt: 900 }));
  expect(catchUpScan(d)).toEqual([]);
});

it("non-idle skips sent redelivery (F80)", () => {
  jobs.put(j("R", { finalized: true, evidenceApplied: true, notifyState: "sent", notifySentAt: 0 }));
  expect(catchUpScan({ ...d, isIdle: () => false })).toEqual([]);
});

it("unprojected finalized chains enter the scan set first (F84)", () => {
  jobs.put(j("R", { finalized: true, evidenceApplied: false, notifyState: "pending" }));
  expect(catchUpScan(d)).toEqual(["R"]);
});

it("sweepAll summarizes respawn / catch-up / retention", () => {
  jobs.put(j("R", { attempt: 6, finalized: true, evidenceApplied: true, notifyState: "acked" }));
  const r = sweepAll(d);
  expect(r.respawned).toBe(0);
  expect(r.catchUp).toEqual([]);
  expect(r.retained).toBe(0);
});

it("purged chains are never redelivered (R19)", () => {
  jobs.put(j("R", { finalized: true, evidenceApplied: true, notifyState: "pending", purged: true }));
  expect(catchUpScan(d)).toEqual([]);
});

it("trigger:self terminations are not redelivered (F81)", () => {
  jobs.put(j("R", { finalized: true, evidenceApplied: true, notifyState: "pending",
    finalResult: { ok: false, note: "killed", trigger: "self", at: 2 } }));
  expect(catchUpScan(d)).toEqual([]);
});

it("purged chains are not respawned (BLOCKER)", () => {
  jobs.put(j("R", { retryAt: 100, purged: true }));
  let calls = 0;
  d.respawn = () => { calls++; return { ok: true }; };
  expect(sweepRespawns(d)).toBe(0);
  expect(calls).toBe(0);
});

it("F117 sweepAll retention clears old, keeps new, and purges", () => {
  const b = boards.get("S");
  b.tasks = [
    { id: 1, subject: "old", status: "completed", statusSince: 1, jobs: ["R"] },
    { id: 2, subject: "new", status: "completed", statusSince: 99_000 },
    { id: 3, subject: "deleted", status: "deleted", statusSince: 1 },
  ];
  b.nextId = 4;
  boards.commit("S", b);
  jobs.put(j("R", { taskId: 1, status: "completed", exitCode: 0, endedAt: 2 }));
  const r = sweepAll({ ...d, cfg: { ...DEFAULTS, taskRetentionMs: 1000 }, now: 100_000 });
  expect(r.retained).toBe(2);
  expect(boards.get("S").tasks.map((t) => t.id)).toEqual([2]);
  expect(jobs.get("R")?.purged).toBe(true);
});

it("F118 reverify respawn failure → task parked with no free slot for reverify", () => {
  jobs.put(j("R", { status: "completed", exitCode: 0, pendingReverify: true, taskId: 1 }));
  d.respawn = () => ({ ok: false });
  expect(sweepRespawns(d)).toBe(0);
  expect(jobs.get("R")?.pendingReverify).toBe(false);
  const task = boards.get("S").tasks[0];
  expect(task.status).toBe("parked");
  expect(task.park?.reason).toContain("no free slot for reverify");
});

it("respawn error → no retry, clear backoff, task parked(spawn failed) (F32)", () => {
  jobs.put(j("R", { retryAt: 500 }));
  d.respawn = () => ({ ok: false });
  expect(sweepRespawns(d)).toBe(0);
  expect(jobs.get("R")?.retryAt).toBeUndefined();
  expect(boards.get("S").tasks[0].status).toBe("parked");
  expect(boards.get("S").tasks[0].park?.reason).toContain("spawn failed");
});

const countSaves = (store: ReturnType<typeof createJobStore>): (() => number) => {
  let n = 0;
  const save = store.save.bind(store);
  store.save = () => { n++; save(); };
  return () => n;
};

it("F123 idle sweepAll writes zero times (P1 perf regression)", () => {
  jobs.put(j("R", { attempt: 6, finalized: true, evidenceApplied: true, notifyState: "acked" }));
  const saves = countSaves(jobs);
  expect(sweepAll(d)).toEqual({ respawned: 0, catchUp: [], retained: 0, boardDirty: false });
  expect(saves()).toBe(0);
});

it("A1 respawn failure that parks a task reports boardDirty", () => {
  jobs.put(j("R", { retryAt: 500 }));
  d.respawn = () => ({ ok: false });
  const r = sweepAll(d);
  expect(r.respawned).toBe(0);
  expect(r.boardDirty).toBe(true);
  expect(boards.get("S").tasks[0].status).toBe("parked");
});

it("A1 respawn success changes only the sidecar and does not report boardDirty", () => {
  jobs.put(j("R", { retryAt: 500 }));
  expect(sweepAll(d).boardDirty).toBe(false);
});

it("F123 due respawn success writes exactly once (P1)", () => {
  jobs.put(j("R", { retryAt: 500 }));
  const saves = countSaves(jobs);
  expect(sweepRespawns(d)).toBe(1);
  expect(jobs.get("R")?.retryAt).toBeUndefined();
  expect(saves()).toBe(1);
});

it("F123 the respawn failure path also writes only on change (P1)", () => {
  jobs.put(j("R", { retryAt: 500 }));
  d.respawn = () => ({ ok: false });
  const saves = countSaves(jobs);
  expect(sweepRespawns(d)).toBe(0);
  expect(jobs.get("R")?.retryAt).toBeUndefined();
  expect(saves()).toBe(1);
});

it("F123 clearing a stuck pendingReverify counts as one change; a second scan writes nothing (P1)", () => {
  jobs.put(j("R", { status: "completed", exitCode: 0, pendingReverify: true }));
  jobs.put(j("R2", { rootId: "R", retryOf: "R", staleReverifyOf: "R" }));
  const saves = countSaves(jobs);
  expect(sweepRespawns(d)).toBe(0);
  expect(jobs.get("R")?.pendingReverify).toBe(false);
  expect(saves()).toBe(1);
  expect(sweepRespawns(d)).toBe(0);
  expect(saves()).toBe(1);
});

it("B3 a finalized root with a dangling taskId is purged on the first sweep: no catch-up, no timer, idempotent", () => {
  jobs.put(j("ghost", {
    id: "ghost", rootId: "ghost", taskId: 99, attempt: 6,
    finalized: true, evidenceApplied: true, notifyState: "pending",
  }));
  jobs.put(j("ghost-child", { id: "ghost-child", rootId: "ghost", taskId: 99, purged: true, attempt: 5 }));
  expect(catchUpScan(d)).toEqual([]);                    // guard: dangling task is never deliverable
  expect(needsTimer(boards.get("S"), jobs, DEFAULTS)).toBe(false);
  const saves = countSaves(jobs);

  sweepAll(d);
  expect(jobs.get("ghost")?.purged).toBe(true);
  expect(catchUpScan(d)).toEqual([]);
  expect(needsTimer(boards.get("S"), jobs, DEFAULTS)).toBe(false);
  expect(saves()).toBe(1);

  for (let i = 0; i < 4; i++) sweepAll(d);              // five scans in total
  expect(saves()).toBe(1);                              // idempotent: no repeated marking
  expect(catchUpScan(d)).toEqual([]);
  expect(needsTimer(boards.get("S"), jobs, DEFAULTS)).toBe(false);
});

it("B3 a root with taskId undefined is treated as an orphan and purged once", () => {
  jobs.put(j("ghost", {
    id: "ghost", rootId: "ghost", taskId: undefined,
    finalized: true, evidenceApplied: true, notifyState: "pending",
  }));
  expect(catchUpScan(d)).toEqual([]);
  sweepAll(d);
  expect(jobs.get("ghost")?.purged).toBe(true);
  expect(catchUpScan(d)).toEqual([]);
  expect(needsTimer(boards.get("S"), jobs, DEFAULTS)).toBe(false);
});

it("B3 a normal chain whose task exists is not purged and still catch-up projects", () => {
  jobs.put(j("R", {
    taskId: 1, finalized: true, evidenceApplied: false, notifyState: "pending",
    finalResult: { ok: true, note: "done", trigger: "external", at: 2, jobId: "R" },
  }));
  const r = sweepAll(d);
  expect(jobs.get("R")?.purged).toBeUndefined();
  expect(r.catchUp).toContain("R");
  expect(jobs.get("R")?.evidenceApplied).toBe(true);
});

it("parkTask guards undefined / missing / non-in-progress tasks", () => {
  jobs.put(j("A", { retryAt: 500, taskId: undefined }));
  jobs.put(j("B", { retryAt: 500, taskId: 99 }));
  jobs.put(j("C", { retryAt: 500, taskId: 1 }));
  const b = boards.get("S");
  b.tasks[0] = { ...b.tasks[0], status: "completed" };
  boards.commit("S", b);
  d.respawn = () => ({ ok: false });
  expect(sweepRespawns(d)).toBe(0);
  expect(boards.get("S").tasks[0].status).toBe("completed");
});

it("retention with no candidates and with only running-bound candidates retains nothing", () => {
  const b = boards.get("S");
  b.tasks = [{ id: 1, subject: "old", status: "completed", statusSince: 1, jobs: ["J"] }];
  boards.commit("S", b);
  jobs.put(j("J", { rootId: "J", taskId: 1, status: "running", endedAt: null }));
  const cfg = { ...DEFAULTS, taskRetentionMs: 1000 };
  expect(sweepAll({ ...d, cfg, now: 100_000 }).retained).toBe(0);
  b.tasks = []; boards.commit("S", b);
  expect(sweepAll({ ...d, cfg, now: 100_000 }).retained).toBe(0);
});

it("sweepAll combined pass skips self-trigger and halted catch-up while still reaping dangling roots", () => {
  jobs.put(j("R", {
    taskId: 1, finalized: true, evidenceApplied: true, notifyState: "pending",
    finalResult: { ok: false, note: "killed", trigger: "self", at: 2 },
  }));
  expect(sweepAll(d).catchUp).toEqual([]);

  const b = boards.get("S");
  b.counters.halted = true;
  boards.commit("S", b);
  jobs.put(j("ghost", {
    id: "ghost", rootId: "ghost", taskId: 99, finalized: true,
    evidenceApplied: true, notifyState: "pending",
  }));
  expect(sweepAll(d).catchUp).toEqual([]);
  expect(jobs.get("ghost")?.purged).toBe(true);
});

it("after delivery failure, the single timer catches up after 10min (F76)", () => {
  jobs.put(j("R", { finalized: true, evidenceApplied: true, notifyState: "sent", notifySentAt: 1000 }));
  expect(catchUpScan({ ...d, now: 1000 + DEFAULTS.notifyRetryMs + 1 })).toEqual(["R"]);
});

it("Q6 sweepRespawns preserves label and the per-job policy on retries and reverify", () => {
  const seen: any[] = [];
  d.respawn = (req) => { seen.push(req); return { ok: true }; };
  jobs.put(j("R", { retryAt: 500, maxRetries: 0, reverify: false, nonRetryableExitCodes: [9], label: "deploy" }));
  sweepRespawns(d);
  expect(seen[0].label).toBe("deploy");
  expect(seen[0].maxRetries).toBe(0);
  expect(seen[0].reverify).toBe(false);
  expect(seen[0].nonRetryableExitCodes).toEqual([9]);

  jobs.put(j("R2", { status: "completed", exitCode: 0, pendingReverify: true, maxRetries: 1, label: "reverify build" }));
  const before = seen.length;
  sweepRespawns({ ...d, now: 2000 });
  const reverify = seen.slice(before).find((r) => r.staleReverifyOf === "R2");
  expect(reverify?.label).toBe("reverify build");                 // prefix at most once
  expect(reverify?.maxRetries).toBe(1);
});

it("Q6 the retried job keeps the policy and still enforces it on the next failure", () => {
  const seen: any[] = [];
  d.respawn = (req) => { seen.push(req); return { ok: true }; };
  jobs.put(j("R", { retryAt: 500, maxRetries: 1, nonRetryableExitCodes: [7], label: "deploy" }));
  sweepRespawns(d);
  // The chain is rebuilt from the respawn request exactly as spawnJob would build it.
  const next = { ...buildJobRecord({ ...seen[0], id: "R2", startedAt: 1, startStamp: undefined }),
    status: "failed" as const, exitCode: 7, exitCodeKnown: true, endedAt: 2 };
  expect(next.label).toBe("deploy");
  expect(next.maxRetries).toBe(1);
  expect(next.nonRetryableExitCodes).toEqual([7]);

  jobs.put(next);
  const v: any = autofillJob("R2", {
    boards, jobs, cfg: DEFAULTS, now: 2000, sessionId: "S", respawn: () => ({ ok: true }), notify: () => {}, kill: () => {},
  });
  expect(v.action).toBe("parked");
  expect(v.reason).toContain("terminal exit 7");        // the retried job still honours the policy
});

it("Q3/Q6 a recovered pendingReverify with reverify:false is cleared without respawning", () => {
  let calls = 0;
  d.respawn = () => { calls++; return { ok: true }; };
  jobs.put(j("R", { status: "completed", exitCode: 0, pendingReverify: true, reverify: false, fpVerdict: "stale" }));
  expect(sweepRespawns(d)).toBe(0);
  expect(calls).toBe(0);
  expect(jobs.get("R")?.pendingReverify).toBe(false);
});

it("Q4 an auto-park from sweep kills the sibling chains, not the chain that failed", () => {
  const killed: string[] = [];
  d.kill = (id) => { killed.push(id); };
  d.respawn = () => ({ ok: false });                                 // spawn failure ⇒ auto-park
  jobs.put(j("R", { retryAt: 500 }));
  jobs.put(j("B1", { rootId: "B", status: "running", exitCode: null, exitCodeKnown: false, endedAt: null }));
  sweepRespawns(d);
  expect(boards.get("S").tasks[0].status).toBe("parked");
  expect(killed).toEqual(["B"]);
  expect(jobs.get("R")?.kill).toBeUndefined();
});

describe("U6/U7/U8 auto-park notice and accurate final result", () => {
  const withRecorder = () => {
    const notes: string[] = [];
    d.notify = (n) => { notes.push(n); };
    return notes;
  };

  it("U6 a retry respawn failure parks with the real reason, finalizes it as a failure and notifies once", () => {
    const notes = withRecorder();
    jobs.put(j("R", { retryAt: 500, label: "npm test", attempt: 2 }));
    d.respawn = () => ({ ok: false });
    const saves = countSaves(jobs);
    expect(sweepRespawns(d)).toBe(0);
    expect(boards.get("S").tasks[0].status).toBe("parked");
    expect(boards.get("S").tasks[0].park?.reason).toBe("spawn failed");
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain("#1");
    expect(notes[0]).toContain("spawn failed");
    expect(notes[0]).toContain("/todos");
    const root = jobs.get("R")!;
    expect(root.finalResult).toMatchObject({ ok: false, note: "spawn failed", trigger: "external" });
    expect(saves()).toBe(1);                                  // F123: still one sidecar write
    const text = composeWake(["R"], boards.get("S"), jobs, DEFAULTS, undefined);
    expect(text).toContain("spawn failed");
    expect(text).toContain("✗");
  });

  it("U7 a recovered reverify slot failure records a failed result, not the subprocess's exit 0", () => {
    const notes = withRecorder();
    jobs.put(j("R", { status: "completed", exitCode: 0, pendingReverify: true, fpVerdict: "stale", label: "reverify deploy" }));
    d.respawn = () => ({ ok: false });
    sweepRespawns(d);
    expect(boards.get("S").tasks[0].park?.reason).toBe("no free slot for reverify");
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain("no free slot for reverify");
    const root = jobs.get("R")!;
    expect(root.finalResult?.ok).toBe(false);                 // NOT ok:true "completed"
    expect(root.finalResult?.note).toBe("no free slot for reverify");
    const text = composeWake(["R"], boards.get("S"), jobs, DEFAULTS, undefined);
    expect(text).toContain("✗");
    expect(text).toContain("no free slot for reverify");
  });

  it("U8 a repeated sweep emits no second notice and a halted board emits none at all", () => {
    const notes = withRecorder();
    jobs.put(j("R", { retryAt: 500 }));
    d.respawn = () => ({ ok: false });
    sweepRespawns(d);
    expect(notes).toHaveLength(1);
    sweepRespawns(d);
    sweepAll(d);
    expect(notes).toHaveLength(1);                            // the board transition is the dedupe

    const b = boards.get("S");
    b.tasks[0] = { ...b.tasks[0], status: "in_progress" };
    b.counters = { ...b.counters, halted: true };
    boards.commit("S", b);
    jobs.put(j("R2", { retryAt: 400 }));
    sweepRespawns(d);
    expect(notes).toHaveLength(1);                            // halted: no toast, no sweep work
  });
});

it("N2 sweepAll's catchUp reflects a chain finalized by its own auto-park", () => {
  jobs.put(j("R", { retryAt: 500, notifyState: "pending" }));
  d.respawn = () => ({ ok: false });
  const r = sweepAll(d);
  expect(r.respawned).toBe(0);
  expect(r.boardDirty).toBe(true);
  expect(r.catchUp).toContain("R");                       // final result/evidence changed in this same sweep
});
