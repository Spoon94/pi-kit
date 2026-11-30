// F198: F157-F191 (panelStamp, folding, priority, /todos suffix) are untouched by the spinner.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { emptyBoard, type Task } from "../../../src/vigil-todo/board/types.js";
import { createJobStore } from "../../../src/vigil-todo/jobs/store.js";
import { DEFAULTS } from "../../../src/vigil-todo/lib/config.js";
import { RETRY_FRAMES, SPIN_FRAMES, STAR_FRAMES, anyRunning, applyFrame, createBreathingWidget, framesFor } from "../../../src/vigil-todo/ui/breathing.js";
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
  const still = applyFrame(renderPanel(board, jobs, DEFAULTS, 100, 0), framesFor(0), true);
  expect(still.some((r) => r.includes(SPIN_FRAMES[0]))).toBe(true);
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

const runningBoard = () => {
  const jobs = createJobStore(mkdtempSync(join(tmpdir(), "vigil-icons-")));
  jobs.put(job({ attempt: 2 }));
  const b = emptyBoard();
  b.tasks = [
    { id: 1, subject: "training", status: "in_progress", inProgressSince: 0, jobs: ["bg_a"] } as Task,
    { id: 2, subject: "wait", status: "pending" } as Task,
    { id: 3, subject: "paused", status: "parked", park: { reason: "r", at: 1, from: "pending" } } as Task,
    { id: 4, subject: "done", status: "completed" } as Task,
  ];
  b.nextId = 5;
  return { jobs, board: b };
};

it("F200 all three icons advance together; a row without retry only changes spin and star", () => {
  const { jobs, board } = runningBoard();
  const rows = renderPanel(board, jobs, DEFAULTS, 100, 5 * 60_000);
  const f0 = applyFrame(rows, framesFor(0));
  const f1 = applyFrame(rows, framesFor(1));
  const r0 = f0.find((r) => r.includes("training"))!;
  const r1 = f1.find((r) => r.includes("training"))!;
  expect(r0).toContain(SPIN_FRAMES[0]);
  expect(r0).toContain(RETRY_FRAMES[0]);
  expect(r0).toContain(STAR_FRAMES[0]);
  expect(r1).toContain(SPIN_FRAMES[1]);
  expect(r1).toContain(RETRY_FRAMES[1]);
  expect(r1).toContain(STAR_FRAMES[1]);
  expect(r0).toContain("↑ retry 2/6");
  expect(r1).toContain("↗ retry 2/6");
});

it("F201 the frame families cycle on their own lengths without crossing frames", () => {
  for (let i = 0; i < 13; i++) {
    const icons = framesFor(i);
    expect(icons.spin).toBe(SPIN_FRAMES[i % SPIN_FRAMES.length]);
    expect(icons.retry).toBe(RETRY_FRAMES[i % RETRY_FRAMES.length]);
    expect(icons.star).toBe(STAR_FRAMES[i % STAR_FRAMES.length]);
  }
  expect(framesFor(10).spin).toBe(SPIN_FRAMES[0]);
  expect(framesFor(8).retry).toBe(RETRY_FRAMES[0]);
  expect(framesFor(6).star).toBe(STAR_FRAMES[0]);
});

it("F202 pending, parked and done rows are identical in every frame", () => {
  const { jobs, board } = runningBoard();
  const rows = renderPanel(board, jobs, DEFAULTS, 100, 5 * 60_000);
  const staticRows = rows.filter((r) => !r.includes("training"));
  for (let i = 0; i < 10; i++) {
    const framed = applyFrame(rows, framesFor(i));
    expect(framed.filter((r) => !r.includes("training"))).toEqual(staticRows);
  }
});

it("F203/F208 off keeps all three icons static and creates no interval", () => {
  vi.useFakeTimers();
  const { jobs, board } = runningBoard();
  const off = { ...DEFAULTS, breathingLight: "off" as const };
  const baseline = vi.getTimerCount();
  const w = createBreathingWidget({ board: () => board, jobs, cfg: () => off });
  const icons = framesFor(3);
  const still = applyFrame(renderPanel(board, jobs, off, 100), icons, false);
  const text = still.join("\n");
  expect(text).toContain("◐");
  expect(text).toContain("↻ retry 2/6");
  expect(text).toContain("✶");
  expect(text).not.toContain("↑ retry");
  expect(vi.getTimerCount()).toBe(baseline);
  w.dispose();
});

// F213: the three-icon frame (after suffix protection) is the same <1ms gate as F205.
it("F205/F213 a three-icon frame stays under 1ms with 200 tasks (80 parked)", () => {
  const { jobs } = runningBoard();
  const tasks: Task[] = [];
  for (let i = 1; i <= 200; i++) {
    if (i === 1) tasks.push({ id: i, subject: "training", status: "in_progress", inProgressSince: 0, jobs: ["bg_a"] } as Task);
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
  console.log(`three-icon frame 200 tasks: median ${median.toFixed(4)} ms (max ${times.at(-1)!.toFixed(4)})`);
  expect(median).toBeLessThan(1);
  comp.dispose();
});

// F204/F212: F157-F205 (registration, dispose, no-timer-without-running, stamp gate, layout) are untouched.

it("F206 retry rotates through eight arrows and the star walks six frames", () => {
  const { jobs, board } = runningBoard();
  const rows = renderPanel(board, jobs, DEFAULTS, 100, 5 * 60_000);
  const seenRetry = new Set<string>();
  const seenStar = new Set<string>();
  for (let i = 0; i < 8; i++) {
    const row = applyFrame(rows, framesFor(i)).find((r) => r.includes("training"))!;
    seenRetry.add(row.match(/([^\s]) retry/)![1]);
    seenStar.add(row.match(/· ([^\s]) 5m/)![1]);
  }
  expect([...seenRetry]).toEqual(Array.from(RETRY_FRAMES));
  expect(seenRetry.has("↻")).toBe(false);
  expect(seenRetry.has("↺")).toBe(false);
  for (let i = 0; i < 6; i++) expect(STAR_FRAMES).toContain(framesFor(i).star);
  expect(new Set([0, 1, 2, 3, 4, 5].map((i) => framesFor(i).star)).size).toBe(6);
});

it("F207 the three families wrap independently (10/8/6)", () => {
  for (let i = 0; i < 24; i++) {
    const icons = framesFor(i);
    expect(icons.spin).toBe(SPIN_FRAMES[i % 10]);
    expect(icons.retry).toBe(RETRY_FRAMES[i % 8]);
    expect(icons.star).toBe(STAR_FRAMES[i % 6]);
  }
  expect(framesFor(120).spin).toBe(SPIN_FRAMES[0]);          // 120 % 10
  expect(framesFor(120).retry).toBe(RETRY_FRAMES[0]);        // 120 % 8
  expect(framesFor(120).star).toBe(STAR_FRAMES[0]);          // 120 % 6
});

it("F211 leaving the running state repaints exactly once and stays idempotent", () => {
  vi.useFakeTimers();
  const { jobs, board } = boardWith(true);
  const host = { requestRender: vi.fn() };
  const w = createBreathingWidget({ board: () => board, jobs, cfg: () => DEFAULTS });
  w.factory(host);
  expect(vi.getTimerCount()).toBeGreaterThan(0);
  host.requestRender.mockClear();

  jobs.put(job({ status: "completed", endedAt: 1 }));
  w.invalidate();                                        // running -> none
  expect(host.requestRender).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);

  w.component.render(100);                               // stays stopped: renders do not re-trigger
  w.component.render(100);
  expect(host.requestRender).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
  w.dispose();
});
