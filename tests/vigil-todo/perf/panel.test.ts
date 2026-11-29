import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { emptyBoard, type Task } from "../../../src/vigil-todo/board/types.js";
import { createJobStore } from "../../../src/vigil-todo/jobs/store.js";
import { DEFAULTS } from "../../../src/vigil-todo/lib/config.js";
import { renderPanel } from "../../../src/vigil-todo/ui/panel.js";

it("F171 renderPanel stays under 1ms with 200 tasks (80 parked) and 10 jobs", () => {
  const jobs = createJobStore(mkdtempSync(join(tmpdir(), "vigil-panel-perf-")));
  for (let i = 0; i < 10; i++) {
    jobs.put({
      id: `j${i}`, rootId: `j${i}`, label: "l", command: "x", logPath: "/tmp/x", cwd: "/tmp", pid: 1,
      status: i < 3 ? "running" : "completed", exitCode: 0, exitCodeKnown: true,
      startedAt: 0, endedAt: i < 3 ? null : 1, fpVerdict: "fresh", interferers: [], attempt: 1,
      taskId: i + 1, sessionId: "S", evidenceApplied: true, finalized: true, notifyState: "acked",
    } as never);
  }
  const tasks: Task[] = [];
  for (let i = 1; i <= 200; i++) {
    if (i <= 3) tasks.push({ id: i, subject: `run${i}`, status: "in_progress", inProgressSince: 0, jobs: [`j${i - 1}`] } as Task);
    else if (i <= 120) tasks.push({ id: i, subject: `p${i}`, status: "pending" } as Task);
    else tasks.push({ id: i, subject: `parked${i}`, status: "parked", park: { reason: `why ${i}`, at: 1, from: "pending" } } as Task);
  }
  const board = { ...emptyBoard(), tasks, nextId: 201 };
  const run = (): number => {
    const t0 = performance.now();
    const rows = renderPanel(board, jobs, DEFAULTS);
    const ms = performance.now() - t0;
    expect(rows.length).toBeLessThanOrEqual(10);
    return ms;
  };
  run(); run();
  const times = Array.from({ length: 40 }, run).sort((a, b) => a - b);
  const median = times[Math.floor(times.length / 2)];
  console.log(`renderPanel 200 tasks (80 parked): median ${median.toFixed(4)} ms (max ${times.at(-1)!.toFixed(4)})`);
  expect(median).toBeLessThan(1);
});
