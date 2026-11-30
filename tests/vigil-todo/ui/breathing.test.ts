// F198: F157-F191 (panelStamp, folding, priority, /todos suffix) are untouched by the spinner.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { emptyBoard, type Task } from "../../../src/vigil-todo/board/types.js";
import { createJobStore } from "../../../src/vigil-todo/jobs/store.js";
import { DEFAULTS } from "../../../src/vigil-todo/lib/config.js";
import { SPIN_FRAMES, anyRunning, applyFrame, createBreathingWidget } from "../../../src/vigil-todo/ui/breathing.js";
import { renderPanel } from "../../../src/vigil-todo/ui/panel.js";

const job = (o: Record<string, unknown> = {}) => ({
  id: "bg_a", rootId: "bg_a", label: "a", command: "true", logPath: "/tmp/a.log", cwd: "/tmp", pid: 1,
  status: "running", exitCode: null, exitCodeKnown: false, startedAt: 0, endedAt: null,
  fpVerdict: "unknown", interferers: [], attempt: 1, taskId: 1, sessionId: "S",
  evidenceApplied: false, notifyState: "pending", ...o,
} as never);

const boardWith = (running = true) => {
  const jobs = createJobStore(mkdtempSync(join(tmpdir(), "vigil-breath-")));
  if (running) jobs.put(job());
  const b = emptyBoard();
  b.tasks = [
    { id: 1, subject: "run", status: "in_progress", inProgressSince: 0, jobs: running ? ["bg_a"] : [] } as Task,
    { id: 2, subject: "wait", status: "pending" } as Task,
  ];
  b.nextId = 3;
  return { jobs, board: b };
};

afterEach(() => vi.useRealTimers());

it("F193 frames advance and only the running row icon changes", () => {
  vi.useFakeTimers();
  const { jobs, board } = boardWith(true);
  const w = createBreathingWidget({ board: () => board, jobs, cfg: () => DEFAULTS });
  const tui = { requestRender: vi.fn() };
  const comp = w.factory(tui);
  const still = applyFrame(renderPanel(board, jobs, DEFAULTS, 100, 0), "X", true);
  expect(still.some((r) => r.includes("X"))).toBe(true);
  for (let i = 0; i < SPIN_FRAMES.length + 2; i++) vi.advanceTimersByTime(DEFAULTS.breathingMs);
  expect(w.frame()).toBe((SPIN_FRAMES.length + 2) % SPIN_FRAMES.length);
  expect(tui.requestRender).toHaveBeenCalledTimes(SPIN_FRAMES.length + 2);
  expect(w.active()).toBe(true);
  const rows = comp.render(100);
  expect(rows.some((r) => r.includes(SPIN_FRAMES[(SPIN_FRAMES.length + 2) % SPIN_FRAMES.length]))).toBe(true);
  const pendingRow = rows.find((r) => r.includes("wait"))!;
  expect(pendingRow).not.toContain("◐");
  comp.dispose();
});

it("F194 no running job means no interval; running disappearing stops it", () => {
  vi.useFakeTimers();
  const { jobs, board } = boardWith(false);
  const baseline = vi.getTimerCount();
  const w = createBreathingWidget({ board: () => board, jobs, cfg: () => DEFAULTS });
  w.factory({ requestRender: () => {} });
  expect(vi.getTimerCount()).toBe(baseline);
  expect(anyRunning(jobs)).toBe(false);

  jobs.put(job());
  w.invalidate();
  expect(vi.getTimerCount()).toBe(baseline + 1);
  jobs.put(job({ status: "completed", endedAt: 1 }));
  w.invalidate();
  expect(vi.getTimerCount()).toBe(baseline);
  w.dispose();
});

it("F195 dispose clears the interval and is idempotent", () => {
  vi.useFakeTimers();
  const { jobs, board } = boardWith(true);
  const baseline = vi.getTimerCount();
  const w = createBreathingWidget({ board: () => board, jobs, cfg: () => DEFAULTS });
  w.factory({ requestRender: () => {} });
  expect(vi.getTimerCount()).toBe(baseline + 1);
  w.dispose();
  expect(vi.getTimerCount()).toBe(baseline);
  expect(() => { w.dispose(); w.dispose(); }).not.toThrow();
});

it("F196 breathingLight off renders the static panel unchanged with no interval", () => {
  vi.useFakeTimers();
  const { jobs, board } = boardWith(true);
  const off = { ...DEFAULTS, breathingLight: "off" as const };
  const baseline = vi.getTimerCount();
  const w = createBreathingWidget({ board: () => board, jobs, cfg: () => off });
  const comp = w.factory({ requestRender: () => {} });
  expect(vi.getTimerCount()).toBe(baseline);
  expect(comp.render(100)).toEqual(renderPanel(board, jobs, off, 100));
  expect(comp.render(100).join("\n")).toContain("◐");
  comp.dispose();
});

it("F199 a spinner frame renders 200 tasks (80 parked) well under 1ms", () => {
  const { jobs } = boardWith(true);
  const tasks: Task[] = [];
  for (let i = 1; i <= 200; i++) {
    if (i === 1) tasks.push({ id: i, subject: "run", status: "in_progress", inProgressSince: 0, jobs: ["bg_a"] } as Task);
    else if (i <= 120) tasks.push({ id: i, subject: `p${i}`, status: "pending" } as Task);
    else tasks.push({ id: i, subject: `k${i}`, status: "parked", park: { reason: "r", at: 1, from: "pending" } } as Task);
  }
  const board = { ...emptyBoard(), tasks, nextId: 201 };
  const w = createBreathingWidget({ board: () => board, jobs, cfg: () => DEFAULTS });
  const comp = w.factory({ requestRender: () => {} });
  const run = (): number => { const t0 = performance.now(); comp.render(100); return performance.now() - t0; };
  run(); run();
  const times = Array.from({ length: 40 }, run).sort((a, b) => a - b);
  const median = times[Math.floor(times.length / 2)];
  console.log(`breathing frame 200 tasks: median ${median.toFixed(4)} ms (max ${times.at(-1)!.toFixed(4)})`);
  expect(median).toBeLessThan(1);
  comp.dispose();
});
