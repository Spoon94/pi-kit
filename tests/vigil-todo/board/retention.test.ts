import { expect, it } from "vitest";
import { emptyBoard, type Task } from "../../../src/vigil-todo/board/types.js";
import { createBoardStore } from "../../../src/vigil-todo/board/store.js";
import { createJobStore } from "../../../src/shared/bg/store.js";
import { snapshotJobFacts } from "../../../src/shared/bg/facts.js";
import { planCleanup, retentionCandidates } from "../../../src/vigil-todo/board/cleanup.js";
import { applyRetention } from "../../../src/vigil-todo/bind/sweep.js";
import { applyMutation } from "../../../src/vigil-todo/board/reducer.js";
import { DEFAULTS } from "../../../src/vigil-todo/lib/config.js";
import type { Job } from "../../../src/shared/bg/types.js";

const DAY = 24 * 3600_000;
const task = (id: number, status: Task["status"], statusSince: number, extra: Partial<Task> = {}): Task => ({
  id, subject: `t${id}`, status, statusSince, ...extra,
});
const job = (id: string, o: Partial<Job> = {}): Job => ({
  id, rootId: id, label: id, command: "true", logPath: "/tmp/x.log", cwd: "/tmp", pid: 1,
  status: "completed", exitCode: 0, exitCodeKnown: true, startedAt: 1, endedAt: 2,
  fpVerdict: "fresh", interferers: [], attempt: 1, evidenceApplied: true, notifyState: "acked", ...o,
});
const sweep = (tasks: Task[], jobs: Job[], now: number, cfg = DEFAULTS, halted = false) => {
  const boards = createBoardStore();
  const b = emptyBoard();
  b.tasks = tasks;
  b.nextId = 100;
  b.counters.halted = halted;
  boards.commit("S", b);
  const store = createJobStore(`/tmp/vigil-ret-${Math.random().toString(36).slice(2)}`);
  for (const j of jobs) store.put(j);
  let saves = 0;
  const save = store.save;
  store.save = () => { saves++; save(); };
  const retained = applyRetention({ boards, jobs: store, cfg, now, sessionId: "S", boardChanged: () => {} } as never);
  return { retained, boards, store, saves, board: boards.get("S") };
};

it("A4 the default retention is seven days and explicit 0 disables it", () => {
  expect(DEFAULTS.taskRetentionMs).toBe(7 * DAY);
  expect(retentionCandidates({ ...emptyBoard(), tasks: [task(1, "completed", 0)] }, 0, DAY * 8)).toEqual([]);
});

it("A5 expired completed/deleted tasks are cleared and their chains purged", () => {
  const old = 0;
  const r = sweep([task(1, "completed", old, { jobs: ["bg_1"] }), task(2, "deleted", old, { jobs: ["bg_2"] }), task(3, "pending", old)],
    [job("bg_1", { taskId: 1 }), job("bg_2", { taskId: 2 })], DAY * 8);
  expect(r.retained).toBe(2);
  expect(r.board.tasks.map((t) => t.id)).toEqual([3]);
  expect(r.store.get("bg_1")?.purged).toBe(true);
  expect(r.store.get("bg_2")?.purged).toBe(true);
  expect(r.saves).toBe(1);                                   // one sidecar write for the batch
});

it("A6 parked/pending/in_progress are never auto-cleared, however old", () => {
  const ancient = 0;
  const r = sweep([task(1, "parked", ancient), task(2, "pending", ancient), task(3, "in_progress", ancient)], [], DAY * 365);
  expect(r.retained).toBe(0);
  expect(r.board.tasks).toHaveLength(3);
});

it("A7 running or backoff jobs protect a nominally expired task (auto and manual clear)", () => {
  const running = job("bg_run", { taskId: 1, status: "running", endedAt: null, exitCode: null, exitCodeKnown: false });
  const backoff = job("bg_back", { taskId: 2, status: "failed", retryAt: 999 });
  const reverify = job("bg_rev", { taskId: 2, status: "completed", pendingReverify: true, finalized: false });
  const facts = snapshotJobFacts((() => {
    const s = createJobStore(`/tmp/vigil-ret-${Math.random().toString(36).slice(2)}`);
    for (const j of [running, backoff, reverify]) s.put(j);
    return s;
  })());
  expect(facts.hasRunning(1)).toBe(true);
  expect(facts.hasBackoff(2)).toBe(true);
  const b = { ...emptyBoard(), tasks: [task(1, "completed", 0), task(2, "completed", 0)], nextId: 3 };
  const plan = planCleanup(b, "settled", undefined, facts);
  expect(plan.remove).toEqual([]);
  expect(plan.skipped.sort()).toEqual([1, 2]);

  const r = sweep([task(1, "completed", 0)], [running], DAY * 8);
  expect(r.retained).toBe(0);
  expect(r.board.tasks).toHaveLength(1);
});

it("A8 halted sessions do not auto-clean; WIP semantics are untouched", () => {
  const r = sweep([task(1, "completed", 0)], [], DAY * 8, DEFAULTS, true);
  expect(r.retained).toBe(0);
  const board = { ...emptyBoard(), tasks: [task(1, "parked", 0)], nextId: 2 };
  const res = applyMutation(board, { action: "update", id: 1, status: "in_progress" },
    { wipLimit: 1, now: 1, facts: { hasRunning: () => false, hasBackoff: () => false, startedAt: () => undefined, exists: () => true } });
  expect(res.op.kind).toBe("update");                          // parked does not occupy WIP
});

it("A9 nothing expired means zero sidecar writes and no board change", () => {
  const r = sweep([task(1, "completed", DAY * 7), task(2, "pending", 0)], [], DAY * 7 + 1);
  expect(r.retained).toBe(0);
  expect(r.saves).toBe(0);
  expect(r.board.tasks).toHaveLength(2);
});

it("A3 delete keeps the tombstone evidence and makes the task settled for dependencies", () => {
  const b = { ...emptyBoard(), tasks: [
    task(1, "completed", 1, { evidence: [{ ok: true, kind: "job", origin: "async", chainFinal: true, at: 1, known: true, fp: "fresh", ref: "bg_1" }] }),
    task(2, "pending", 1, { blockedBy: [1] }),
  ], nextId: 3 } as never;
  const facts = { hasRunning: () => false, hasBackoff: () => false, startedAt: () => undefined, exists: () => true };
  const r = applyMutation(b, { action: "delete", id: 1 }, { wipLimit: 1, now: 10, facts });
  expect(r.op.kind).toBe("delete");
  expect(r.state.tasks[0].status).toBe("deleted");
  expect(r.state.tasks[0].statusSince).toBe(10);
  expect(r.state.tasks[0].evidence?.length).toBe(1);            // audit record retained
  const next = applyMutation(r.state, { action: "update", id: 2, status: "in_progress" }, { wipLimit: 1, now: 11, facts });
  expect(next.op.kind).toBe("update");                          // deleted counts as settled
});

it("A9b snapshot facts expose startedAt/exists without scanning per task", () => {
  const store = createJobStore(`/tmp/vigil-facts-${Math.random().toString(36).slice(2)}`);
  store.put(job("bg_x", { taskId: 1, startedAt: 42 }));
  store.put(job("bg_unbound", { taskId: undefined }));
  const facts = snapshotJobFacts(store);
  expect(facts.startedAt("bg_x")).toBe(42);
  expect(facts.exists("bg_x")).toBe(true);
  expect(facts.exists("nope")).toBe(false);
  expect(facts.hasRunning(1)).toBe(false);
});

it("S4 relay jobs (taskId-less) cost zero scans when nothing expires and two scans when tasks expire", () => {
  const DAY = 24 * 3600_000;
  const build = () => {
    const store = createJobStore(`/tmp/vigil-relay-${Math.random().toString(36).slice(2)}`);
    for (let i = 0; i < 500; i++) {
      store.put(job(`relay_${i}`, { taskId: undefined, status: "running", endedAt: null, exitCode: null, exitCodeKnown: false, owner: "relay-bg" }));
    }
    const tasks: Task[] = [];
    for (let i = 1; i <= 100; i++) {
      tasks.push({ id: i, subject: `t${i}`, status: i <= 50 ? "completed" : "pending", statusSince: i <= 50 ? 0 : DAY * 7 });
    }
    let scans = 0;
    const original = store.all;
    store.all = () => { scans++; return original(); };
    return { store, tasks, scans: () => scans };
  };
  const boards = createBoardStore();
  const commit = (tasks: Task[]) => {
    const b = emptyBoard();
    b.tasks = tasks;
    b.nextId = 1000;
    boards.commit("S", b);
  };

  // Nothing expired: retention returns before touching jobs at all.
  const fresh = build();
  commit(fresh.tasks.map((t) => ({ ...t, status: "pending" as const, statusSince: DAY * 7 })));
  const none = applyRetention({ boards, jobs: fresh.store, cfg: DEFAULTS, now: DAY * 7 + 1, sessionId: "S", boardChanged: () => {} } as never);
  expect(none).toBe(0);
  expect(fresh.scans()).toBe(0);

  // Fifty expired terminal tasks: snapshot facts + markPurged = exactly two passes over jobs.
  const expired = build();
  commit(expired.tasks);
  const retained = applyRetention({ boards, jobs: expired.store, cfg: DEFAULTS, now: DAY * 8, sessionId: "S", boardChanged: () => {} } as never);
  expect(retained).toBe(50);
  expect(expired.scans()).toBe(2);
  for (let i = 0; i < 500; i++) {
    const j = expired.store.get(`relay_${i}`)!;
    expect(j.status).toBe("running");
    expect(j.purged).toBeUndefined();                       // unrelated relay jobs are never touched
  }
});
