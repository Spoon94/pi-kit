// C11: the ids path is O(T + J + K) (one snapshot, one Map, single passes); gates are the suite.
import { expect, it } from "vitest";
import { emptyBoard, type Task } from "../../../src/vigil-todo/board/types.js";
import { applyCleanup, markPurged, planCleanup } from "../../../src/vigil-todo/board/cleanup.js";
import { createJobStore } from "../../../src/shared/bg/store.js";
import { snapshotJobFacts } from "../../../src/shared/bg/facts.js";
import type { Job } from "../../../src/shared/bg/types.js";

const t = (id: number, status: Task["status"], extra: Partial<Task> = {}): Task => ({ id, subject: `t${id}`, status, ...extra });
const job = (id: string, o: Partial<Job> = {}): Job => ({
  id, rootId: o.rootId ?? id, label: id, command: "true", logPath: "/tmp/x.log", cwd: "/tmp", pid: 1,
  status: "completed", exitCode: 0, exitCodeKnown: true, startedAt: 1, endedAt: 2,
  fpVerdict: "fresh", interferers: [], attempt: 1, evidenceApplied: true, notifyState: "acked", ...o,
});
const factsOf = (jobs: Job[]) => {
  const s = createJobStore(`/tmp/vigil-cids-${Math.random().toString(36).slice(2)}`);
  for (const j of jobs) s.put(j);
  return { facts: snapshotJobFacts(s), store: s };
};
const noFacts = { hasRunning: () => false, hasBackoff: () => false, startedAt: () => undefined, exists: () => true };

it("C1 ids removes exactly the listed tasks, strips blockedBy and purges their chains", () => {
  const board = { ...emptyBoard(), tasks: [
    t(1, "pending"), t(2, "completed", { jobs: ["bg_2"] }), t(3, "parked"), t(4, "in_progress"),
    t(5, "deleted", { jobs: ["bg_5"] }), t(6, "pending", { blockedBy: [2, 5] }),
  ], nextId: 7, counters: { ...emptyBoard().counters, turnsUsed: 3 } };
  const { facts, store } = factsOf([job("bg_2", { taskId: 2 }), job("bg_5", { taskId: 5 })]);
  const plan = planCleanup(board, undefined, undefined, facts, [2, 5]);
  expect(plan).toEqual({ remove: [2, 5], skipped: [], kill: [] });
  markPurged(store, plan.remove, board.tasks);
  const next = applyCleanup(board, plan, 10);
  expect(next.tasks.map((x) => x.id)).toEqual([1, 3, 4, 6]);
  expect(next.tasks.find((x) => x.id === 6)!.blockedBy).toBeUndefined();
  expect(next.counters.turnsUsed).toBe(3);
  expect(store.get("bg_2")?.purged).toBe(true);
  expect(store.get("bg_5")?.purged).toBe(true);
});

it("C2 ids and scope are mutually exclusive", () => {
  const plan = planCleanup({ ...emptyBoard(), tasks: [t(1, "completed")] }, "settled", undefined, noFacts, [1]);
  expect(plan.error).toContain("mutually exclusive");
  expect(plan.remove).toEqual([]);
  expect(plan.kill).toEqual([]);
});

it("C3 ids must be a non-empty array of safe integers; duplicates are collapsed", () => {
  const board = { ...emptyBoard(), tasks: [t(1, "completed"), t(2, "completed")] };
  for (const bad of [[], "1", [1.5], [Number.NaN], [Number.POSITIVE_INFINITY]] as unknown[]) {
    const plan = planCleanup(board, undefined, undefined, noFacts, bad as number[]);
    expect(plan.error).toContain("non-empty array of safe integers");
  }
  const dup = planCleanup(board, undefined, undefined, noFacts, [2, 2, 1]);
  expect(dup.remove).toEqual([2, 1]);
  expect(dup.skipped).toEqual([]);
});

it("C4 a missing id fails atomically with every missing id listed", () => {
  const board = { ...emptyBoard(), tasks: [t(1, "completed")] };
  const plan = planCleanup(board, undefined, true, noFacts, [1, 999, 1000]);
  expect(plan.error).toContain("#999");
  expect(plan.error).toContain("#1000");
  expect(plan.remove).toEqual([]);
  expect(plan.kill).toEqual([]);
});

it("C5 deleted tombstones are clearable by id", () => {
  const board = { ...emptyBoard(), tasks: [t(7, "deleted", { jobs: ["bg_7"] })] };
  const { facts, store } = factsOf([job("bg_7", { taskId: 7 })]);
  const plan = planCleanup(board, undefined, undefined, facts, [7]);
  expect(plan.remove).toEqual([7]);
  markPurged(store, plan.remove, board.tasks);
  expect(applyCleanup(board, plan, 1).tasks).toEqual([]);
  expect(store.get("bg_7")?.purged).toBe(true);
});

it("C6 active tasks are skipped without force (partial success, no kill)", () => {
  const board = { ...emptyBoard(), tasks: [t(1, "in_progress"), t(2, "completed")] };
  const { facts } = factsOf([job("bg_1", { taskId: 1, status: "running", endedAt: null, exitCode: null, exitCodeKnown: false })]);
  const plan = planCleanup(board, undefined, undefined, facts, [1, 2]);
  expect(plan).toEqual({ remove: [2], skipped: [1], kill: [] });
  const allSkipped = planCleanup(board, undefined, undefined, facts, [1]);
  expect(allSkipped.remove).toEqual([]);
  expect(allSkipped.kill).toEqual([]);
});

it("C7 force lists only the active ids for killing; backoff counts as active", () => {
  const board = { ...emptyBoard(), tasks: [t(1, "in_progress"), t(2, "completed"), t(3, "parked")] };
  const { facts } = factsOf([
    job("bg_1", { taskId: 1, status: "running", endedAt: null, exitCode: null, exitCodeKnown: false }),
    job("bg_2", { taskId: 2, retryAt: 999 }),
    job("bg_out", { taskId: 200, status: "running", endedAt: null, exitCode: null, exitCodeKnown: false }),
  ]);
  const plan = planCleanup(board, undefined, true, facts, [1, 2]);
  expect(plan.remove).toEqual([1, 2]);
  expect(plan.kill).toEqual([1, 2]);
  expect(plan.skipped).toEqual([]);
});

it("C9 halted is enforced by the tool before any planning (see register tests)", () => {
  // Marker test: the tool-level assertion lives in tests/vigil-todo/tool/register.test.ts.
  expect(true).toBe(true);
});

it("C10 the scope path is unchanged: settled/all still skip or reject active jobs", () => {
  const board = { ...emptyBoard(), tasks: [t(1, "completed"), t(2, "deleted")] };
  const { facts } = factsOf([job("bg_1", { taskId: 1, status: "running", endedAt: null, exitCode: null, exitCodeKnown: false })]);
  expect(planCleanup(board, undefined, undefined, facts)).toEqual({ remove: [2], skipped: [1], kill: [] });
  expect(planCleanup(board, "all", undefined, facts).error).toContain("force:true");
  expect(planCleanup(board, "all", true, facts).error).toContain("bg_kill");
});

it("C3b a non-boolean force is rejected on the ids path too", () => {
  const plan = planCleanup({ ...emptyBoard(), tasks: [t(1, "completed")] }, undefined, "yes" as never, noFacts, [1]);
  expect(plan.error).toContain("force must be a boolean");
  expect(plan.remove).toEqual([]);
});
