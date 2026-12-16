import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { emptyBoard, type Evidence, type Task } from "../../../src/vigil-todo/board/types.js";
import type { Job } from "../../../src/shared/bg/types.js";
import { createJobStore } from "../../../src/shared/bg/store.js";
import { DEFAULTS } from "../../../src/vigil-todo/lib/config.js";
import { layoutRows, renderDoctor, renderPanel, renderStatus, renderTodos } from "../../../src/vigil-todo/ui/panel.js";

const ev = (o: Partial<Evidence> = {}): Evidence => ({
  ok: true, kind: "job", origin: "async", chainFinal: true, at: 1, known: true, fp: "fresh", exitCode: 0, ref: "R", ...o,
});
const done = (id: number, fp: "fresh" | "unknown" = "fresh"): Task =>
  ({ id, subject: `d${id}`, status: "completed", evidence: [ev({ fp, ref: `R${id}` })] });
const b = (tasks: Task[]) => ({ ...emptyBoard(), tasks, nextId: tasks.length + 1 });
const jobs = () => createJobStore(mkdtempSync(join(tmpdir(), "{{SECRET_z8p3x1cq}}")));
const root = (id: string, o: Partial<Job> = {}): Job => ({
  id, label: id, command: "true", logPath: `/tmp/${id}.log`, cwd: "/tmp", pid: 1,
  status: "completed", exitCode: 0, exitCodeKnown: true, startedAt: 1, endedAt: 2,
  fpVerdict: "fresh", interferers: [], rootId: id, attempt: 1, taskId: 1, sessionId: "S",
  evidenceApplied: true, finalized: true, notifyState: "acked",
  finalResult: { ok: true, note: "done", trigger: "external", at: 2, reverified: false }, ...o,
});
const finals = (...roots: Job[]) => {
  const s = jobs();
  for (const r of roots) s.put(r);
  return s;
};

it("first line includes done/total and the parked count (F25)", () => {
  const s = b([done(1), { id: 2, subject: "p", status: "parked", park: { reason: "needs a decision", at: 1, from: "pending" } }]);
  const rows = renderPanel(s, jobs(), DEFAULTS);
  expect(rows[0]).toContain("1/2");
  expect(rows[0]).toContain("1 parked");
});

it("completed summary line includes job-side evidence and the fp:? count (F58)", () => {
  const s = b([
    { ...done(1), jobs: ["R1"] },
    { ...done(2, "unknown"), jobs: ["R2"] },
    { ...done(3, "unknown"), jobs: ["R3"] },
  ]);
  const jj = finals(
    root("R1", { taskId: 1 }),
    root("R2", { taskId: 2, fpVerdict: "unknown" }),
    root("R3", { taskId: 3, fpVerdict: "unknown" }),
  );
  const rows = renderPanel(s, jj, DEFAULTS);
  const summary = rows.find((r) => r.includes("done ·"));
  expect(summary).toContain("3 done");
  expect(summary).toContain("all exit 0");
  expect(summary).toContain("2 with fp:?");
});

it("U1 parked tasks are one compact summary line; the reason lives in /todos (F25)", () => {
  const s = b([{ id: 1, subject: "p", status: "parked", park: { reason: "public API needs a decision", at: 1, from: "pending" } }]);
  const rows = renderPanel(s, jobs(), DEFAULTS);
  expect(rows.some((r) => r.includes("public API needs a decision"))).toBe(false);   // no repeated reason
  expect(rows.filter(Boolean).at(-1)).toContain("⚠ 1 parked");
  expect(rows.filter(Boolean).at(-1)).toContain("（/todos）");
  expect(renderTodos(s, jobs())).toContain("parked: public API needs a decision");     // full view keeps it
});

it("over budget preserves parked first; truncation shows +N more parked (F25)", () => {
  const tasks: Task[] = Array.from({ length: 10 }, (_, i) => ({
    id: i + 1, subject: `p${i}`, status: "parked" as const, park: { reason: `r${i}`, at: 1, from: "pending" as const },
  }));
  const r = layoutRows(b(tasks), jobs(), 6);
  expect(r.hiddenParked).toBe(10);
  expect(r.rows.join("\n")).toContain("⚠ 10 parked");
  expect(r.rows.join("\n")).not.toContain("newest #");
  expect(r.rows[0]).toContain("10 parked");
});

it("empty list returns an empty array (auto-unload)", () => {
  expect(renderPanel(emptyBoard(), jobs(), DEFAULTS)).toEqual([]);
});

it("C2 status line: progress / running jobs / parked / halted / cleared when empty", () => {
  const empty = jobs();
  expect(renderStatus(emptyBoard(), empty)).toBeUndefined();

  const progress = b([done(1), { id: 2, subject: "p", status: "pending" }]);
  expect(renderStatus(progress, empty)).toBe("vigil ✓ 1/2");

  const parked = b([{ id: 1, subject: "p", status: "parked", park: { reason: "r", at: 1, from: "pending" } }]);
  expect(renderStatus(parked, empty)).toBeUndefined();               // idle board: footer clears (U2)
  const activeWithParked = b([done(1), { id: 2, subject: "p", status: "pending" }, { id: 3, subject: "q", status: "parked", park: { reason: "r", at: 1, from: "pending" } }]);
  expect(renderStatus(activeWithParked, empty)).toBe("vigil ✓ 1/3 · 1 parked");   // calm count, no warning glyph

  const halted = { ...progress, counters: { ...progress.counters, halted: true } };
  expect(renderStatus(halted, empty)).toBe("vigil ⏸ halted");

  const running = jobs();
  running.put({
    id: "bg_x", label: "x", command: "true", logPath: "/tmp/x.log", cwd: "/tmp", pid: 1,
    status: "running", exitCode: null, exitCodeKnown: false, startedAt: 1, endedAt: null,
    fpVerdict: "unknown", interferers: [], rootId: "bg_x", attempt: 1,
    evidenceApplied: false, notifyState: "pending",
  });
  expect(renderStatus(progress, running)).toBe("vigil ● 1 job");
});

it("/todos lists each task with exit code and fp (F58 drill-down)", () => {
  const text = renderTodos(b([done(1), done(2, "unknown")]), jobs());
  expect(text).toContain("#1");
  expect(text).toContain("exit 0");
  expect(text).toContain("fp:unknown");
});

it("doctor reports conflict and degradation (F13/F12)", () => {
  const text = renderDoctor(emptyBoard(), jobs(), true, "sidecar corrupted");
  expect(text).toContain("todo tool conflict");
  expect(text).toContain("sidecar corrupted");
});

it("doctor reports halted / purged / overdue / orphan jobs, each with an actionable next step", () => {
  const b = emptyBoard();
  b.counters.halted = true;
  b.tasks = [{ id: 1, subject: "old", status: "completed", statusSince: 1 }];
  const text = renderDoctor(b, jobs(), false, undefined, { purgedRoots: 2, retentionOverdue: 1, orphanJobs: 3 });
  expect(text).toContain("Halted → /vigil-todo resume to resume");
  expect(text).toContain("2 chains purged");
  expect(text).toContain("no action needed");
  expect(text).toContain("create a new task to rerun");
  expect(text).toContain("overdue for cleanup");
  expect(text).toContain("/vt clear to clear history (terminal only)");
  expect(text).toContain("orphan jobs");
  expect(text).toContain("bg_list to inspect");
  expect(text).toContain('bg_kill({job_id:"…"}) to reclaim');
});

it("doctor: in_progress without a bound job gives a verify next step and the specific task id", () => {
  const s = b([
    { id: 7, subject: "a", status: "in_progress" },
    { id: 9, subject: "b", status: "in_progress" },
  ]);
  const text = renderDoctor(s, jobs(), false, undefined,
    { purgedRoots: 0, retentionOverdue: 0, orphanJobs: 0 });
  expect(text).toContain("2 in_progress tasks have no bound job");
  expect(text).toContain("e.g. #7");
  expect(text).toContain('todo({action:"verify", id:7})');
  expect(text).toContain("or start a job");
});

it("turn limit reached is marked on the panel's first line and in doctor (F24)", () => {
  const s = b([{ id: 1, subject: "p", status: "pending" }]);
  s.counters.turnsUsed = DEFAULTS.maxTurns;
  expect(renderPanel(s, jobs(), DEFAULTS)[0]).toContain("turn limit reached");
  expect(renderDoctor(s, jobs(), false)).toContain("Turn limit reached");
});

it("in_progress row shows ✶ elapsed; retry limit follows config (§8.1)", () => {
  const now = 1_000_000;
  const s = b([{ id: 1, subject: "add unit tests", status: "in_progress", activeForm: "writing tests" }]);
  const jj = jobs();
  const running: Job = {
    id: "bg_x", label: "x", command: "true", logPath: "/tmp/x.log", cwd: "/tmp", pid: 1,
    status: "running", exitCode: null, exitCodeKnown: false, startedAt: now - 130_000, endedAt: null,
    fpVerdict: "unknown", interferers: [], rootId: "bg_x", attempt: 1, taskId: 1, sessionId: "S",
    evidenceApplied: false, notifyState: "pending",
  };
  jj.put(running);
  const { rows } = layoutRows(s, jj, 12, DEFAULTS, now);
  const line = rows.find((r) => r.includes("#1")) ?? "";
  expect(line).toContain("✶ 2m");                       // default granularity is one minute (§24)
  const seconds = layoutRows(s, jj, 12, { ...DEFAULTS, elapsedGranularityMs: 1000 }, now);
  expect(seconds.rows.find((r) => r.includes("#1")) ?? "").toContain("✶ 2m10s");
  expect(line).toContain("retry 1/6");                 // default total attempts is 6
  const custom = layoutRows(s, jj, 12, { ...DEFAULTS, retries: 1 }, now);
  expect(custom.rows.find((r) => r.includes("#1")) ?? "").toContain("retry 1/2");
});

it("summary does not show all exit 0 when evidence rolled (MINOR #3)", () => {
  const evidence: Evidence[] = Array.from({ length: 8 }, (_, i) => ({
    ok: false, kind: "job", origin: "async", chainFinal: false,
    at: i, known: true, fp: "fresh", exitCode: 1, ref: `bg_${i}`,
  }));
  const s = b([{ id: 1, subject: "d", status: "completed", jobs: ["bg_a"], evidence }]);
  const summary = renderPanel(s, jobs(), DEFAULTS).find((r) => r.includes("done ·")) ?? "";
  expect(summary).toContain("evidence rolled");
  expect(summary).not.toContain("all exit 0");
});

it("WIP oversold is visible in the panel and doctor (MINOR #5)", () => {
  const tasks: Task[] = [
    { id: 1, subject: "i1", status: "in_progress" },
    { id: 2, subject: "i2", status: "in_progress" },
    { id: 3, subject: "i3", status: "in_progress" },
    { id: 4, subject: "p", status: "pending" },
  ];
  const s = b(tasks);
  expect(renderPanel(s, jobs(), { ...DEFAULTS, wipLimit: 1 })[0]).toContain("WIP oversold (3/1)");
  const doc = renderDoctor(s, jobs(), false, undefined,
    { purgedRoots: 0, retentionOverdue: 0, orphanJobs: 0, wipLimit: 1 });
  expect(doc).toContain("exceeds wipLimit=1");
  expect(doc).not.toContain("nothing actionable");
});

it("panel truncates to width with an ellipsis; /todos is not truncated (F115)", () => {
  const long = "x".repeat(300);
  const s = b([
    { id: 1, subject: long, status: "pending" },
    { id: 2, subject: "p", status: "parked", park: { reason: long, at: 1, from: "pending" } },
  ]);
  const rows = renderPanel(s, jobs(), DEFAULTS).filter((r) => r !== "");
  for (const r of rows) expect(Array.from(r).length).toBeLessThanOrEqual(100);
  expect(rows.join("\n")).toContain("…");

  const narrow = layoutRows(s, jobs(), 12, DEFAULTS, 1, 60).rows;
  for (const r of narrow) expect(Array.from(r).length).toBeLessThanOrEqual(60);

  expect(renderTodos(s, jobs())).toContain(long);
});

it("summary line covers nonzero exit / reverified / verify changed branches", () => {
  const s = b([
    { id: 1, subject: "a", status: "completed", verifyChanged: true, jobs: ["R1"] },
    { id: 2, subject: "b", status: "completed", jobs: ["R2"] },
  ]);
  const jj = finals(
    root("R1", { taskId: 1, status: "failed", exitCode: 1, finalResult: { ok: false, note: "exit 1", trigger: "external", at: 2 } }),
    root("R2", { taskId: 2, finalResult: { ok: true, note: "done", trigger: "external", at: 2, reverified: true } }),
  );
  const summary = renderPanel(s, jj, DEFAULTS).find((r) => r.includes("done ·")) ?? "";
  expect(summary).toContain("nonzero exit");
  expect(summary).toContain("reverified");
  expect(summary).toContain("verify changed");
});

it("parked without reason, budget truncation, and renderTodos empty-evidence branch", () => {
  const parked = b([{ id: 1, subject: "p", status: "parked" }]);
  expect(renderPanel(parked, jobs(), DEFAULTS).some((r) => r.includes("└─"))).toBe(true);

  const many: Task[] = [
    ...Array.from({ length: 4 }, (_, i) => ({ id: i + 1, subject: `i${i}`, status: "in_progress" as const })),
    ...Array.from({ length: 4 }, (_, i) => ({ id: i + 5, subject: `p${i}`, status: "pending" as const })),
  ];
  const { rows } = layoutRows(b(many), jobs(), 3);
  expect(rows).toHaveLength(3);

  const doneNoFin = b([{ id: 1, subject: "a", status: "completed" }]);
  expect(renderTodos(doneNoFin, jobs())).toContain("[completed] #1 a");
  expect(renderTodos(emptyBoard(), jobs())).toBe("No tasks");
});

it("F160 elapsed display is coarse by default and second-level at granularity 1000", async () => {
  const { formatElapsedCoarse } = await import("../../../src/vigil-todo/lib/format.js");
  expect(formatElapsedCoarse(343_000, 60_000)).toBe("5m");
  expect(formatElapsedCoarse(59_000, 60_000)).toBe("<1m");
  expect(formatElapsedCoarse(3_900_000, 60_000)).toBe("1h 5m");
  expect(formatElapsedCoarse(343_000, 1_000)).toBe("5m43s");
  expect(formatElapsedCoarse(343_000, 1_000)).toContain("s");
});

it("F158 panel lines stay byte-identical inside one minute and change after it", async () => {
  const { panelStamp, samePanelStamp } = await import("../../../src/vigil-todo/ui/panel.js");
  const jobs = createJobStore(mkdtempSync(join(tmpdir(), "vigil-panel-")));
  jobs.put({
    id: "R", rootId: "R", label: "r", command: "x", logPath: "/tmp/x", cwd: "/tmp", pid: 1,
    status: "running", exitCode: null, exitCodeKnown: false, startedAt: 0, endedAt: null,
    fpVerdict: "unknown", interferers: [], attempt: 1, taskId: 1, sessionId: "S",
    evidenceApplied: false, notifyState: "pending",
  } as Job);
  const b = emptyBoard();
  b.tasks = [{ id: 1, subject: "run", status: "in_progress", inProgressSince: 0, jobs: ["R"] }];
  b.nextId = 2;

  const a = renderPanel(b, jobs, DEFAULTS, 100, 300_000);   // 5m
  const sameMinute = renderPanel(b, jobs, DEFAULTS, 100, 330_000);
  const nextMinute = renderPanel(b, jobs, DEFAULTS, 100, 360_000);
  expect(sameMinute).toEqual(a);
  expect(sameMinute.join("\n")).toContain("✶ 5m");
  expect(nextMinute.join("\n")).toContain("✶ 6m");
  expect(nextMinute).not.toEqual(a);

  const stamp = panelStamp(b, jobs, 300_000, false);
  expect(samePanelStamp(stamp, panelStamp(b, jobs, 300_000, false))).toBe(true);
  expect(samePanelStamp(stamp, panelStamp(b, jobs, 360_000, false))).toBe(false);
  expect(samePanelStamp(stamp, panelStamp({ ...b }, jobs, 300_000, false))).toBe(false);
});

it("F157 status line singular/plural and todos drill-down without exit code", async () => {
  const jobs = createJobStore(mkdtempSync(join(tmpdir(), "vigil-status-")));
  const one = emptyBoard();
  one.tasks = [{ id: 1, subject: "a", status: "in_progress" }];
  jobs.put({
    id: "R", rootId: "R", label: "r", command: "x", logPath: "/tmp/x", cwd: "/tmp", pid: 1,
    status: "running", exitCode: null, exitCodeKnown: false, startedAt: 0, endedAt: null,
    fpVerdict: "unknown", interferers: [], attempt: 1, taskId: 1, sessionId: "S",
    evidenceApplied: false, notifyState: "pending",
  } as Job);
  expect(renderStatus(one, jobs)).toBe("vigil ● 1 job");
  jobs.put({
    id: "R2", rootId: "R2", label: "r", command: "x", logPath: "/tmp/x", cwd: "/tmp", pid: 2,
    status: "running", exitCode: null, exitCodeKnown: false, startedAt: 0, endedAt: null,
    fpVerdict: "unknown", interferers: [], attempt: 1, taskId: 1, sessionId: "S",
    evidenceApplied: false, notifyState: "pending",
  } as Job);
  expect(renderStatus(one, jobs)).toBe("vigil ● 2 jobs");

  const b2 = emptyBoard();
  b2.tasks = [{ id: 1, subject: "done", status: "completed", evidence: [ev({ exitCode: undefined })] }];
  expect(renderTodos(b2, jobs)).toContain("exit ?");
});

it("F157 every differing stamp field is detected (no stale panel)", async () => {
  const { panelStamp, samePanelStamp } = await import("../../../src/vigil-todo/ui/panel.js");
  const jobs = createJobStore(mkdtempSync(join(tmpdir(), "vigil-stamp-")));
  const b = emptyBoard();
  b.tasks = [{ id: 1, subject: "a", status: "pending" }];
  b.nextId = 2;
  const base = panelStamp(b, jobs, 60_000, false);
  expect(samePanelStamp(undefined, base)).toBe(false);              // first paint
  expect(samePanelStamp(base, panelStamp(b, jobs, 60_000, false))).toBe(true);
  expect(samePanelStamp(base, panelStamp({ ...b }, jobs, 60_000, false))).toBe(false);   // board identity
  jobs.put({
    id: "R", rootId: "R", label: "r", command: "x", logPath: "/tmp/x", cwd: "/tmp", pid: 1,
    status: "completed", exitCode: 0, exitCodeKnown: true, startedAt: 0, endedAt: 1,
    fpVerdict: "fresh", interferers: [], attempt: 1, taskId: 1, sessionId: "S",
    evidenceApplied: true, finalized: true, notifyState: "acked", retryAt: 5,
  } as Job);
  expect(samePanelStamp(base, panelStamp(b, jobs, 60_000, false))).toBe(false);   // jobs/retry
  const busy = { ...b, counters: { ...b.counters, halted: true, turnsUsed: 3 } };
  expect(samePanelStamp(base, panelStamp(busy, jobs, 60_000, false))).toBe(false); // halted/turns
  expect(samePanelStamp(base, panelStamp(b, jobs, 120_000, false))).toBe(false);   // quantized now
  expect(samePanelStamp(base, panelStamp(b, jobs, 60_000, true))).toBe(false);     // collapsed
});


it("F169 doctor flags in_progress tasks that already have passing evidence", () => {
  const jobs = createJobStore(mkdtempSync(join(tmpdir(), "vigil-doc-")));
  jobs.put({
    id: "bg_ok", rootId: "bg_ok", label: "ok", command: "true", logPath: "/tmp/x", cwd: "/tmp",
    pid: 1, status: "completed", exitCode: 0, exitCodeKnown: true, startedAt: 5000, endedAt: 5001,
    fpVerdict: "fresh", interferers: [], attempt: 1, taskId: 1, sessionId: "S",
    evidenceApplied: true, finalized: true, notifyState: "pending",
  } as never);
  const b = emptyBoard();
  b.tasks = [{
    id: 1, subject: "stuck", status: "in_progress", inProgressSince: 5000, jobs: ["bg_ok"],
    evidence: [{ ok: true, kind: "job", origin: "async", chainFinal: true, at: 5001,
      known: true, fp: "fresh", exitCode: 0, ref: "bg_ok" }],
  } as never];
  b.nextId = 2;
  const doc = renderDoctor(b, jobs, false);
  expect(doc).toContain("passing evidence but were not completed");
  expect(doc).toContain('todo({action:"update", id:1, status:"completed"})');

  const clean = emptyBoard();
  clean.tasks = [{ id: 1, subject: "fine", status: "in_progress", inProgressSince: 5000, jobs: ["bg_ok"] }];
  clean.nextId = 2;
  expect(renderDoctor(clean, jobs, false)).not.toContain("passing evidence");
});

// F184: the round-1 F171-F178 cases above are kept verbatim; folding only changes the tail row.
const parkedTask = (id: number, reason = `why ${id}`): Task => ({
  id, subject: `p${id}`, status: "parked" as const, park: { reason, at: 1, from: "pending" as const },
});

it("F171 user scenario: 3 done + 5 parked + 1 running + 2 pending stays inside pi's 10-line widget", () => {
  const jobsStore = jobs();
  jobsStore.put({
    id: "bg_run", rootId: "bg_run", label: "train", command: "train", logPath: "/tmp/x", cwd: "/tmp",
    pid: 1, status: "running", exitCode: null, exitCodeKnown: false, startedAt: 0, endedAt: null,
    fpVerdict: "unknown", interferers: [], attempt: 2, taskId: 4, sessionId: "S",
    evidenceApplied: false, notifyState: "pending",
  } as Job);
  const tasks: Task[] = [
    ...[1, 2, 3].map((id) => ({ id, subject: `done${id}`, status: "completed" as const })),
    { id: 4, subject: "training run", status: "in_progress" as const, inProgressSince: 0, jobs: ["bg_run"] },
    { id: 5, subject: "pending A", status: "pending" as const },
    { id: 6, subject: "pending B", status: "pending" as const },
    ...[7, 8, 9, 10, 11].map((id) => parkedTask(id, "waiting upstream")),
  ];
  const rows = renderPanel({ ...emptyBoard(), tasks, nextId: 12 }, jobsStore, DEFAULTS, 100, 59_000);
  expect(rows.length).toBeLessThanOrEqual(10);
  const text = rows.join("\n");
  const runningIdx = rows.findIndex((r) => r.includes("#4"));
  expect(runningIdx).toBeGreaterThan(0);
  expect(runningIdx).toBeLessThan(3);
  expect(rows[runningIdx]).toContain("✶");
  expect(rows[runningIdx]).toContain("↻ retry");
  expect(text).toContain("parked");
});

it("U1/F172 two parked tasks stay a compact summary even with spare budget; /todos keeps both", () => {
  const board = { ...emptyBoard(), tasks: [parkedTask(1, "a"), parkedTask(2, "b")], nextId: 3 };
  const rows = renderPanel(board, jobs(), DEFAULTS);
  const text = rows.join("\n");
  expect(text).not.toContain("#1 p1");
  expect(text).not.toContain("#2 p2");
  expect(text).not.toContain("newest #");
  expect(text).toContain("⚠ 2 parked");
  expect(renderTodos(board, jobs())).toContain("#1 p1");
  expect(renderTodos(board, jobs())).toContain("parked: b");
});

it("U1/F173 crowded parked stay one compact summary line (no per-task rows, no reasons)", () => {
  const tasks = [1, 2, 3, 4, 5, 6, 7, 8].map((id) => parkedTask(id, `reason ${id}`));
  const rows = renderPanel({ ...emptyBoard(), tasks, nextId: 9 }, jobs(), DEFAULTS, 100, 0);
  const text = rows.join("\n");
  expect(text).toContain("⚠ 8 parked");
  expect(text).not.toContain("reason 1");
  expect(rows.length).toBeLessThanOrEqual(10);
  const tiny = layoutRows({ ...emptyBoard(), tasks, nextId: 9 }, jobs(), 3);
  expect(tiny.rows.join("\n")).toContain("⚠ 8 parked");
  expect(tiny.rows.join("\n")).toContain("（/todos）");
});

it("F174 overflow summary names both hidden pending and parked and points at /todos", () => {
  const tasks: Task[] = [
    { id: 1, subject: "busy", status: "in_progress" as const, inProgressSince: 0 },
    ...Array.from({ length: 12 }, (_, i) => ({ id: 2 + i, subject: `p${i}`, status: "pending" as const })),
    ...[30, 31, 32].map((id) => parkedTask(id)),
  ];
  const text = renderPanel({ ...emptyBoard(), tasks, nextId: 40 }, jobs(), DEFAULTS).join("\n");
  expect(text).toContain("/todos");
  expect(text).toMatch(/\+\d+ pending/);
  expect(text).toMatch(/⚠ \d+ parked/);                   // one merged row, not a second "+N parked"
});

it("F175 the default budget keeps every render inside the widget cap", () => {
  expect(DEFAULTS.maxWidgetLines).toBe(9);
  const boards = [
    { ...emptyBoard(), tasks: [parkedTask(1)], nextId: 2 },
    { ...emptyBoard(), tasks: Array.from({ length: 30 }, (_, i) => parkedTask(i + 1)), nextId: 31 },
    { ...emptyBoard(), tasks: Array.from({ length: 40 }, (_, i) => ({ id: i + 1, subject: `t${i}`, status: "pending" as const })), nextId: 41 },
  ];
  for (const b of boards) expect(renderPanel(b, jobs(), DEFAULTS).length).toBeLessThanOrEqual(10);
});

it("F176 active rows rank above pending, which rank above parked and the done summary", () => {
  const tasks: Task[] = [
    { id: 1, subject: "done", status: "completed" as const },
    { id: 2, subject: "parked", status: "parked" as const, park: { reason: "r", at: 1, from: "pending" } },
    { id: 3, subject: "waiting", status: "pending" as const },
    { id: 4, subject: "running", status: "in_progress" as const, inProgressSince: 0 },
  ];
  const rows = renderPanel({ ...emptyBoard(), tasks, nextId: 5 }, jobs(), DEFAULTS);
  const idx = (needle: string) => rows.findIndex((r) => r.includes(needle));
  expect(idx("#4 running")).toBeLessThan(idx("#3 waiting"));
  expect(idx("#3 waiting")).toBeLessThan(idx("done"));       // done summary is reserved before the tail
  expect(idx("done")).toBeLessThan(idx("└─ ⚠ 1 parked"));   // parked is only the compact tail segment
});

it("F177 an empty or fully deleted board still returns no rows", () => {
  expect(renderPanel(emptyBoard(), jobs(), DEFAULTS)).toEqual([]);
  const deleted = { ...emptyBoard(), tasks: [{ id: 1, subject: "x", status: "deleted" as const }], nextId: 2 };
  expect(renderPanel(deleted, jobs(), DEFAULTS)).toEqual([]);
});

it("F171-F178 edge cases: parked only, empty/ANSI reasons, gaps, tiny budget, narrow width", () => {
  const onlyParked = renderPanel({ ...emptyBoard(), tasks: [parkedTask(7, "solo")], nextId: 8 }, jobs(), DEFAULTS);
  expect(onlyParked.filter(Boolean).at(-1)).toContain("⚠ 1 parked");

  const blank = renderPanel({ ...emptyBoard(), tasks: [parkedTask(1, "")], nextId: 2 }, jobs(), DEFAULTS);
  expect(blank.filter(Boolean).at(-1)).toContain("⚠ 1 parked");

  const legacy = Array.from({ length: 6 }, (_, i) => ({ id: i + 5, subject: "legacy", status: "parked" }) as Task);
  const missing = layoutRows({ ...emptyBoard(), tasks: legacy, nextId: 20 }, jobs(), 3);
  expect(missing.rows.join("\n")).toContain("⚠ 6 parked");    // park is absent → still a clean summary

  const hostile = renderPanel({
    ...emptyBoard(), tasks: [parkedTask(3, "line1\nline2 \u001b[31mred")], nextId: 4,
  }, jobs(), DEFAULTS);
  expect(hostile.join("\n")).not.toContain("\u001b");

  const gaps = [parkedTask(2), parkedTask(9), parkedTask(5)];
  const g = renderPanel({ ...emptyBoard(), tasks: gaps, nextId: 10 }, jobs(), DEFAULTS, 100, 0).join("\n");
  expect(g).toContain("⚠ 3 parked");

  const tight = layoutRows({ ...emptyBoard(), tasks: [parkedTask(1), parkedTask(2)], nextId: 3 }, jobs(), 3);
  expect(tight.rows.length).toBeLessThanOrEqual(3);
  expect(tight.rows.join("\n")).toContain("parked");

  const narrow = renderPanel({ ...emptyBoard(), tasks: [parkedTask(1)], nextId: 2 }, jobs(), DEFAULTS, 12);
  for (const row of narrow) expect(row.length).toBeLessThanOrEqual(12);
});

it("F174 a pending-only overflow omits the parked count", () => {
  const tasks: Task[] = [
    { id: 1, subject: "busy", status: "in_progress" as const, inProgressSince: 0 },
    ...Array.from({ length: 15 }, (_, i) => ({ id: 2 + i, subject: `p${i}`, status: "pending" as const })),
  ];
  const text = renderPanel({ ...emptyBoard(), tasks, nextId: 30 }, jobs(), DEFAULTS).join("\n");
  expect(text).toContain("/todos");
  expect(text).toMatch(/\+\d+ pending/);
  expect(text).not.toMatch(/\(\/todos\)[\s\S]*parked/);
});

it("F172 parked expansion respects the done summary and keeps the last row terminated", () => {
  const tasks: Task[] = [
    { id: 1, subject: "done", status: "completed" as const },
    ...[2, 3, 4].map((id) => parkedTask(id, `r${id}`)),
  ];
  const rows = layoutRows({ ...emptyBoard(), tasks, nextId: 10 }, jobs(), 8);
  expect(rows.rows[0]).toContain("vigil-todo");
  expect(rows.rows.at(-1)!.startsWith("└─")).toBe(true);
});

it("F179 folded parked are counted once (plus the head badge)", () => {
  const tasks: Task[] = [
    { id: 1, subject: "run", status: "in_progress" as const, inProgressSince: 0 },
    { id: 2, subject: "done", status: "completed" as const },
    ...[10, 11, 12, 13, 14].map((id) => parkedTask(id, `r${id}`)),
  ];
  const text = renderPanel({ ...emptyBoard(), tasks, nextId: 20 }, jobs(), DEFAULTS).join("\n");
  const countRows = text.split("\n").filter((l, i) => i > 0 && /\d+ parked/.test(l));
  expect(countRows.length).toBe(1);                           // one summary row, expanded rows are "#id ... parked"
  expect(text).not.toMatch(/\+\d+ parked/);
});

it("F180 the done summary survives a crowded board", () => {
  const tasks: Task[] = [
    { id: 1, subject: "done", status: "completed" as const },
    { id: 7, subject: "running", status: "in_progress" as const, inProgressSince: 0 },
    ...Array.from({ length: 6 }, (_, i) => ({ id: 8 + i, subject: `t${i}`, status: "pending" as const })),
    ...[2, 3, 4, 5, 6].map((id) => parkedTask(id, "blocked upstream")),
  ];
  const rows = renderPanel({ ...emptyBoard(), tasks, nextId: 20 }, jobs(), DEFAULTS);
  const text = rows.join("\n");
  expect(text).toContain("✓ 1 done");
  expect(text).toContain("all exit 0");
  expect(rows.length).toBeLessThanOrEqual(10);
});

it("U1/F181 the merged tail row carries the parked count, pending and /todos once", () => {
  const tasks: Task[] = [
    { id: 7, subject: "running", status: "in_progress" as const, inProgressSince: 0 },
    ...Array.from({ length: 9 }, (_, i) => ({ id: 8 + i, subject: `t${i}`, status: "pending" as const })),
    ...[1, 2, 3, 4, 5].map((id) => parkedTask(id, "blocked upstream")),
  ];
  const rows = renderPanel({ ...emptyBoard(), tasks, nextId: 30 }, jobs(), DEFAULTS);
  const last = rows.filter((r) => r.startsWith("└─"));
  expect(last).toHaveLength(1);
  expect(last[0]).toContain("⚠ 5 parked");
  expect(last[0]).not.toContain("blocked upstream");                 // reasons never repeat live
  expect(last[0]).toContain("pending");
  expect(last[0]).toContain("（/todos）");
});

it("F182 pending-only overflow keeps the plain pending form", () => {
  const tasks: Task[] = [
    { id: 1, subject: "run", status: "in_progress" as const, inProgressSince: 0 },
    ...Array.from({ length: 20 }, (_, i) => ({ id: 2 + i, subject: `p${i}`, status: "pending" as const })),
  ];
  const rows = renderPanel({ ...emptyBoard(), tasks, nextId: 30 }, jobs(), DEFAULTS);
  const tail = rows.find((r) => r.startsWith("└─"))!;
  expect(tail).toMatch(/^└─ \+\d+ pending（\/todos）$/);
  expect(tail).not.toContain("parked");
});

it("F183 parked-only folding ends with the merged row and /todos", () => {
  const tasks = Array.from({ length: 8 }, (_, i) => parkedTask(i + 1, `r${i + 1}`));
  const rows = renderPanel({ ...emptyBoard(), tasks, nextId: 20 }, jobs(), DEFAULTS);
  const tail = rows.filter((r) => r.startsWith("└─"));
  expect(tail).toHaveLength(1);
  expect(tail[0]).toBe("└─ ⚠ 8 parked（/todos）");
  expect(rows.filter((r) => /\+\d+ parked/.test(r))).toHaveLength(0);
  const tight = layoutRows({ ...emptyBoard(), tasks, nextId: 20 }, jobs(), 3);
  expect(tight.rows.join("\n")).toContain("⚠ 8 parked");
});

const runningTask = (id: number, subject = "running"): Task => ({
  id, subject, status: "in_progress" as const, inProgressSince: 0,
});

it("F185 a tiny budget still shows the running row; the done summary yields instead", () => {
  const tasks: Task[] = [
    { id: 1, subject: "done", status: "completed" as const },
    runningTask(5, "running job"),
    ...[2, 3, 4].map((id) => parkedTask(id, "waiting upstream")),
    ...[6, 7].map((id) => ({ id, subject: `t${id}`, status: "pending" as const })),
  ];
  const rows = renderPanel({ ...emptyBoard(), tasks, nextId: 8 }, jobs(), { ...DEFAULTS, maxWidgetLines: 3 });
  const running = rows.findIndex((r) => r.includes("#5"));
  expect(running).toBeGreaterThan(0);
  expect(rows[running]).toContain("◐");
  const doneIdx = rows.findIndex((r) => r.includes("✓ 1 done"));
  expect(running).toBeLessThan(doneIdx === -1 ? Number.MAX_SAFE_INTEGER : doneIdx);
  expect(rows.length).toBeLessThanOrEqual(4);                 // 3 content + trailing blank row
});

it("F186 when the done summary yields, the head completion count is still visible", () => {
  const tasks: Task[] = [
    { id: 1, subject: "done", status: "completed" as const },
    runningTask(5, "running job"),
    ...[2, 3, 4].map((id) => parkedTask(id, "waiting upstream")),
    ...[6, 7].map((id) => ({ id, subject: `t${id}`, status: "pending" as const })),
  ];
  const rows = renderPanel({ ...emptyBoard(), tasks, nextId: 8 }, jobs(), { ...DEFAULTS, maxWidgetLines: 3 });
  expect(rows[0]).toContain("1/7");
  expect(rows.some((r) => r.includes("#5"))).toBe(true);
});

it("F187 more running tasks than rows keeps head + one running and reports the overflow", () => {
  const tasks = Array.from({ length: 5 }, (_, i) => runningTask(i + 1, `run${i + 1}`));
  const rows = renderPanel({ ...emptyBoard(), tasks, nextId: 6 }, jobs(), { ...DEFAULTS, maxWidgetLines: 3 });
  expect(rows[0]).toContain("vigil-todo");
  expect(rows.some((r) => r.includes("◐"))).toBe(true);
  expect(rows.join("\n")).toContain("in_progress");
});

it("F188 the /todos guidance survives every narrow width", () => {
  const tasks: Task[] = [
    runningTask(1),
    ...Array.from({ length: 10 }, (_, i) => ({ id: 2 + i, subject: `p${i}`, status: "pending" as const })),
    ...[20, 21, 22, 23, 24].map((id) => parkedTask(id, "waiting for upstream result")),
  ];
  const board = { ...emptyBoard(), tasks, nextId: 30 };
  for (const width of [100, 40, 30, 24, 20]) {
    const rows = renderPanel(board, jobs(), DEFAULTS, width);
    const tail = rows.find((r) => r.startsWith("└─"))!;
    expect(tail, `width ${width}`).toContain("（/todos）");
    expect(tail.endsWith("（/todos）"), `width ${width}`).toBe(true);
    for (const row of rows) expect(row.length).toBeLessThanOrEqual(width);
  }
});

it("F189 an overlong reason still leaves the /todos suffix intact at the end of the row", () => {
  const tasks: Task[] = [
    runningTask(1),
    ...Array.from({ length: 6 }, (_, i) => ({ id: 2 + i, subject: `p${i}`, status: "pending" as const })),
    ...Array.from({ length: 5 }, (_, i) => parkedTask(20 + i, "R".repeat(200))),
  ];
  const rows = renderPanel({ ...emptyBoard(), tasks, nextId: 40 }, jobs(), DEFAULTS, 30);
  const tail = rows.find((r) => r.startsWith("└─"))!;
  expect(tail.endsWith("（/todos）")).toBe(true);
  expect(tail.length).toBeLessThanOrEqual(30);
});

it("F190 an empty or missing park reason leaves no stray space before the suffix", () => {
  const empty = [{ id: 3, subject: "p", status: "parked" as const, park: { reason: "", at: 1, from: "pending" } }];
  const text = layoutRows({ ...emptyBoard(), tasks: empty as Task[], nextId: 4 }, jobs(), 3).rows.join("\n");
  expect(text).toContain("⚠ 1 parked（/todos）");                 // no reason text and no stray space
  expect(text).not.toContain("#3 （");

  const missing = [{ id: 3, subject: "p", status: "parked" } as Task];
  const text2 = layoutRows({ ...emptyBoard(), tasks: missing, nextId: 4 }, jobs(), 3).rows.join("\n");
  expect(text2).toContain("⚠ 1 parked（/todos）");
});

// F191: F171-F184 above are untouched by this round (only F174/F176 updated in round 2, documented).

it("F188 a width narrower than the suffix still shows the guidance alone", () => {
  const tasks: Task[] = [runningTask(1), ...Array.from({ length: 4 }, (_, i) => parkedTask(2 + i, "r"))];
  const rows = renderPanel({ ...emptyBoard(), tasks, nextId: 10 }, jobs(), DEFAULTS, 6);
  expect(rows.filter(Boolean).at(-1)).toBe("（/todos）");
});

it("F185 a one-row budget drops the merged tail rather than overflowing", () => {
  const tasks: Task[] = [runningTask(1), { id: 2, subject: "p", status: "pending" as const }, parkedTask(3)];
  const { rows } = layoutRows({ ...emptyBoard(), tasks, nextId: 10 }, jobs(), 1);
  expect(rows[0]).toContain("vigil-todo");
  expect(rows.some((r) => r.includes("#1"))).toBe(true);
});

it("F209/F210 a long running subject truncates first so the elapsed and retry suffix stay whole", () => {
  const jobsStore = jobs();
  jobsStore.put({
    id: "bg_long", rootId: "bg_long", label: "l", command: "run", logPath: "/tmp/x", cwd: "/tmp",
    pid: 1, status: "running", exitCode: null, exitCodeKnown: false, startedAt: 0, endedAt: null,
    fpVerdict: "unknown", interferers: [], attempt: 2, taskId: 1, sessionId: "S",
    evidenceApplied: false, notifyState: "pending",
  } as Job);
  const tasks: Task[] = [{
    id: 1, subject: "S".repeat(200), status: "in_progress", inProgressSince: 0, jobs: ["bg_long"],
  } as Task];
  const board = { ...emptyBoard(), tasks, nextId: 2 };
  for (const width of [60, 40, 30, 24]) {
    const row = renderPanel(board, jobsStore, DEFAULTS, width, 5 * 60_000).find((r) => r.includes("retry"))!;
    expect(row, `width ${width}`).toContain("✶ 5m");
    expect(row, `width ${width}`).toContain("↻ retry 2/6");
    expect(row.length).toBeLessThanOrEqual(width);
    expect(row, `width ${width}`).not.toMatch(/✶ <1$/);
  }
});

const longRunningBoard = (subject = "S".repeat(200)) => {
  const jobsStore = jobs();
  jobsStore.put({
    id: "bg_long", rootId: "bg_long", label: "l", command: "run", logPath: "/tmp/x", cwd: "/tmp",
    pid: 1, status: "running", exitCode: null, exitCodeKnown: false, startedAt: 0, endedAt: null,
    fpVerdict: "unknown", interferers: [], attempt: 2, taskId: 1, sessionId: "S",
    evidenceApplied: false, notifyState: "pending",
  } as Job);
  const tasks: Task[] = [{ id: 1, subject, status: "in_progress", inProgressSince: 0, jobs: ["bg_long"] } as Task];
  return { jobsStore, board: { ...emptyBoard(), tasks, nextId: 2 } };
};

it("F214 the running id and icon survive very narrow widths", () => {
  const { jobsStore, board } = longRunningBoard();
  for (const width of [24, 20, 16]) {
    const row = renderPanel(board, jobsStore, DEFAULTS, width, 5 * 60_000).find((r) => r.includes("retry"))!;
    expect(row, `width ${width}`).toContain("#1");
    expect(row, `width ${width}`).toContain("◐");
    expect(row, `width ${width}`).toContain("✶ 5m");
    expect(row, `width ${width}`).toContain("↻ retry 2/6");
  }
});

it("F215 truncation only removes subject text", () => {
  const { jobsStore, board } = longRunningBoard();
  const row = renderPanel(board, jobsStore, DEFAULTS, 24, 5 * 60_000).find((r) => r.includes("retry"))!;
  expect(row).toContain("S");                              // some subject text survives
  expect(row).toMatch(/S…|S S?/);
  expect(row).not.toContain("S".repeat(10));               // the long run is cut
  expect(row).toContain("#1");

  const short = longRunningBoard("short task");
  const full = renderPanel(short.board, short.jobsStore, DEFAULTS, 100, 5 * 60_000).find((r) => r.includes("retry"))!;
  expect(full).toContain("short task");
  expect(full).toContain("✶ 5m");
});

it("F216 a suffix wider than the row stays whole while the marker survives", () => {
  const { jobsStore, board } = longRunningBoard();
  const row = renderPanel(board, jobsStore, DEFAULTS, 12, 5 * 60_000).find((r) => r.includes("retry"))!;
  expect(row).toContain("✶ 5m");
  expect(row).toContain("↻ retry 2/6");
  expect(row).toContain("#1");
  expect(row).toContain("◐");
});

it("F215 an empty running subject leaves no stray space in either truncation branch", () => {
  const { jobsStore, board } = longRunningBoard("");
  for (const width of [100, 24]) {
    const row = renderPanel(board, jobsStore, DEFAULTS, width, 5 * 60_000).find((r) => r.includes("retry"))!;
    expect(row).toContain("#1");
    expect(row).not.toContain("  ");                       // no double space where the subject would be
    expect(row).toContain("✶ 5m");
    expect(row).toContain("↻ retry 2/6");
  }
});

it("S4 a deleted task disappears from the panel and /todos, even at a tiny budget", async () => {
  const { applyMutation } = await import("../../../src/vigil-todo/board/reducer.js");
  const facts = { hasRunning: () => false, hasBackoff: () => false, startedAt: () => undefined, exists: () => true };
  const done1 = { id: 1, subject: "finished one", status: "completed" as const, jobs: ["bg_1"] };
  const run2 = { id: 2, subject: "still running", status: "in_progress" as const, inProgressSince: 0 } as Task;
  const back3 = { id: 3, subject: "queued", status: "pending" as const } as Task;
  const b = { ...emptyBoard(), tasks: [done1, run2, back3], nextId: 4 } as never;
  const r = applyMutation(b, { action: "delete", id: 1 }, { wipLimit: 1, now: 10, facts });
  expect(r.op.kind).toBe("delete");
  const board = r.state;

  const panel = renderPanel(board, jobs(), DEFAULTS, 100, 0).join("\n");
  const todos = renderTodos(board, jobs());
  expect(panel).not.toContain("#1");
  expect(todos).not.toContain("#1");
  expect(panel).toContain("#2");
  expect(todos).toContain("#2");

  const tiny = renderPanel(board, jobs(), { ...DEFAULTS, maxWidgetLines: 3 }, 100, 0);
  expect(tiny.length).toBeLessThanOrEqual(10);
  expect(tiny.join("\n")).toContain("#2");
});

it("P3 the running row's retry counter follows the job's own budget and keeps rendering", () => {
  const jobsStore = jobs();
  jobsStore.put({
    id: "bg_r2", rootId: "bg_r2", label: "deploy", command: "bash scripts/deploy.sh --environment production",
    logPath: "/tmp/x", cwd: "/tmp", pid: 1, status: "running", exitCode: null, exitCodeKnown: false,
    startedAt: 0, endedAt: null, fpVerdict: "unknown", interferers: [], attempt: 2, maxRetries: 1,
    taskId: 1, sessionId: "S", evidenceApplied: false, notifyState: "pending",
  } as Job);
  const tasks: Task[] = [{ id: 1, subject: "deploy", status: "in_progress", inProgressSince: 0, jobs: ["bg_r2"] } as Task];
  const rows = renderPanel({ ...emptyBoard(), tasks, nextId: 2 }, jobsStore, DEFAULTS, 100, 1000);
  const running = rows.find((r) => r.includes("#1"))!;
  expect(running).toContain("↻ retry 2/2");        // 1 + maxRetries(1), not 1 + cfg.retries(5)
  expect(running).not.toContain("2/6");
});

it("U3 priority, narrow widths and tiny budgets keep the running row, suffix and /todos intact", () => {
  const tasks: Task[] = [
    { id: 1, subject: "done", status: "completed" as const },
    { id: 2, subject: "running job with a long name", status: "in_progress" as const, inProgressSince: 0 },
    { id: 3, subject: "queued", status: "pending" as const },
    parkedTask(4), parkedTask(5), parkedTask(6),
  ];
  const b = { ...emptyBoard(), tasks, nextId: 7 };
  // budget 3: head + running + one merged tail; the done summary yields.
  const tiny = renderPanel(b, jobs(), { ...DEFAULTS, maxWidgetLines: 3 }, 100, 0);
  expect(tiny.filter(Boolean)[1]).toContain("◐ #2");
  expect(tiny.filter(Boolean).at(-1)).toContain("⚠ 3 parked");
  expect(tiny.join("\n")).not.toContain("✓ 1 done");
  // budget 1: head + the protected running row survive; the tail is dropped cleanly.
  const one = layoutRows(b, jobs(), 1).rows;
  expect(one).toHaveLength(2);
  expect(one[1]).toContain("◐ #2");
  expect(one.join("\n")).not.toContain("（/todos）");
  // very narrow widths keep the suffix and the guidance whole.
  for (const width of [20, 6]) {
    const rows = renderPanel(b, jobs(), DEFAULTS, width, 0);
    const tail = rows.filter(Boolean).at(-1)!;
    expect(tail.endsWith("（/todos）")).toBe(true);
    const running = rows.find((r) => r.includes("◐"))!;
    expect(running).toContain("#2");
  }
  // running row protection at width 24 (F214 behaviour) still holds alongside the compact tail.
  const narrow = renderPanel(b, jobs(), DEFAULTS, 24, 0).join("\n");
  expect(narrow).toContain("◐ #2");
  expect(narrow).toContain("（/todos）");
});

it("U9 parked stays durable: out of WIP, never cleared or auto-removed, still resumable", async () => {
  const { wipCount } = await import("../../../src/vigil-todo/board/selectors.js");
  const { planCleanup, retentionCandidates } = await import("../../../src/vigil-todo/board/cleanup.js");
  const { applyMutation } = await import("../../../src/vigil-todo/board/reducer.js");
  const parkedBoard = {
    ...emptyBoard(),
    tasks: [
      { id: 1, subject: "p", status: "parked" as const, statusSince: 0, park: { reason: "r", at: 1, from: "pending" as const } },
    ],
    nextId: 2,
  };
  expect(wipCount(parkedBoard)).toBe(0);                                   // no WIP slot used
  const facts = { hasRunning: () => false, hasBackoff: () => false, startedAt: () => undefined, exists: () => true };
  expect(planCleanup(parkedBoard, "settled", undefined, facts).remove).toEqual([]);   // /vt clear skips it
  expect(retentionCandidates(parkedBoard, 1, 365 * 24 * 3600_000)).toEqual([]);        // 7-day retention never touches it
  const resumed = applyMutation(parkedBoard, { action: "update", id: 1, status: "pending" },
    { wipLimit: 1, now: 10, facts });
  expect(resumed.op.kind).toBe("update");                                  // still resumable
});
