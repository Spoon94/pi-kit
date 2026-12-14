import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { emptyBoard } from "../../../src/vigil-todo/board/types.js";
import { createJobStore } from "../../../src/shared/bg/store.js";
import { jobFactsOf } from "../../../src/shared/bg/facts.js";
import type { Job } from "../../../src/shared/bg/types.js";
import { createBgKillTool, createBgListTool, createBgRunTool, createTodoTool, detectToolConflict, preflight, type ToolDeps } from "../../../src/vigil-todo/tool/register.js";
import { DEFAULTS } from "../../../src/vigil-todo/lib/config.js";
import type { RuleContext } from "../../../src/vigil-todo/board/invariants.js";

const ctx = (): RuleContext => ({
  wipLimit: 1, now: 1,
  facts: { hasRunning: () => false, hasBackoff: () => false, startedAt: () => undefined, exists: () => true },
});

it("Conflict detected when the old package occupies the tool (F13)", () => {
  expect(detectToolConflict([{ name: "todo", sourceInfo: { source: "npm:@juicesharp/rpiv-todo" } }], "npm:pi-kit")).toBe(true);
  expect(detectToolConflict([{ name: "todo", sourceInfo: { source: "npm:pi-kit" } }], "npm:pi-kit")).toBe(false);
  expect(detectToolConflict([], "npm:pi-kit")).toBe(false);
  expect(detectToolConflict([{ name: "todo", sourceInfo: { source: "cli" } }], "pi-kit")).toBe(false);
  // M3: -e extensions all report source "cli"; only our own path (or entry name) is ours.
  expect(detectToolConflict([{ name: "todo", sourceInfo: { source: "cli", path: "/opt/pi-kit/extensions/vigil-todo.ts" } }], "pi-kit", "/opt/pi-kit/extensions/vigil-todo.ts")).toBe(false);
  expect(detectToolConflict([{ name: "todo", sourceInfo: { source: "cli", path: "/tmp/foreign-todo-ext.ts" } }], "pi-kit", "/opt/pi-kit/extensions/vigil-todo.ts")).toBe(true);
  expect(detectToolConflict([{ name: "todo", sourceInfo: { source: "cli", path: "/tmp/foreign-todo.ts" } }], "pi-kit")).toBe(true);
  expect(detectToolConflict([{ name: "todo", sourceInfo: { source: "cli", path: "/x/extensions/vigil-todo.ts" } }], "pi-kit")).toBe(false);
  expect(detectToolConflict([{ name: "todo" }], "npm:pi-kit")).toBe(true);
});

it("L1 preflight blocks obvious violations and provides a message", () => {
  const b = emptyBoard();
  b.tasks = [{ id: 1, subject: "a", status: "in_progress" }, { id: 2, subject: "b", status: "pending" }];
  const r = preflight({ toolName: "todo", input: { action: "update", id: 2, status: "in_progress" } }, b, ctx());
  expect(r?.block).toBe(true);
  expect(r?.reason).toContain("WIP full");
});

it("L1 skips nested calls (F15)", () => {
  const b = emptyBoard();
  b.tasks = [{ id: 1, subject: "a", status: "in_progress" }, { id: 2, subject: "b", status: "pending" }];
  expect(preflight({ toolName: "todo", parentToolCallId: "p1", input: { action: "update", id: 2, status: "in_progress" } }, b, ctx())).toBeUndefined();
});

it("L1 ignores other tools (F14)", () => {
  expect(preflight({ toolName: "read", input: { path: "a" } }, emptyBoard(), ctx())).toBeUndefined();
});

it("L1 handles only update + numeric id", () => {
  const b = emptyBoard();
  b.tasks = [{ id: 1, subject: "a", status: "in_progress" }];
  expect(preflight({ toolName: "todo", input: { action: "get", id: 1 } }, b, ctx())).toBeUndefined();
  expect(preflight({ toolName: "todo", input: { action: "update", id: "1" } }, b, ctx())).toBeUndefined();
});

it("Malformed input does not throw (Review Focus 1)", () => {
  expect(preflight({ toolName: "todo", input: null }, emptyBoard(), ctx())).toBeUndefined();
  expect(preflight({ toolName: "todo", input: { action: "update" } }, emptyBoard(), ctx())).toBeUndefined();
});

const toolDeps = (
  board: ReturnType<typeof emptyBoard>,
  over: Partial<ToolDeps> = {},
): ToolDeps => ({
  sessionId: () => "S", cwd: () => "/tmp", board: () => board, commit: () => {}, appendEntry: () => {},
  ruleCtx: ctx, jobs: createJobStore(mkdtempSync(join(tmpdir(), "vigil-reg-"))), cfg: DEFAULTS,
  spawn: () => ({ ok: true, jobId: "bg_x" }), kill: () => {},
  runVerify: async () => ({ ok: true, exitCode: 0 }), now: () => 1, ...over,
});

it("F133 halted freezes model mutations but allows reads and bg_kill", async () => {
  const b = emptyBoard();
  b.tasks = [{ id: 1, subject: "a", status: "in_progress", verify: { kind: "command", command: "true" } }];
  b.nextId = 2;
  b.counters.halted = true;
  const jobs = createJobStore(mkdtempSync(join(tmpdir(), "vigil-reg-")));
  const running: Job = {
    id: "bg_r", label: "r", command: "true", logPath: "/tmp/r.log", cwd: "/tmp", pid: 1,
    status: "running", exitCode: null, exitCodeKnown: false, startedAt: 1, endedAt: null,
    fpVerdict: "unknown", interferers: [], rootId: "bg_r", attempt: 1,
    evidenceApplied: false, notifyState: "pending",
  };
  jobs.put(running);
  const deps = toolDeps(b, { jobs });
  const todo = createTodoTool(deps);
  const bgRun = createBgRunTool(deps);
  const bgList = createBgListTool(deps);
  const bgKill = createBgKillTool(deps);

  for (const params of [
    { action: "create", subject: "x" },
    { action: "update", id: 1, status: "parked", reason: "r" },
    { action: "delete", id: 1 },
    { action: "clear" },
    { action: "verify", id: 1 },
  ]) {
    const r = await todo.execute(params as Record<string, unknown>);
    expect(r.isError, JSON.stringify(params)).toBe(true);
    expect(r.content[0].text).toContain("/vt resume");
  }
  const bg = await bgRun.execute({ command: "true", task_id: 1 });
  expect(bg.isError).toBe(true);
  expect(bg.content[0].text).toContain("/vt resume");

  for (const params of [{ action: "list" }, { action: "get", id: 1 }]) {
    expect((await todo.execute(params)).isError).toBeFalsy();
  }
  expect((await bgList.execute({})).isError).toBeFalsy();
  expect((await bgKill.execute({ job_id: "bg_r" })).isError).toBeFalsy();
});

it("The same job cannot bind to two tasks (F30)", async () => {
  const b = emptyBoard();
  b.tasks = [
    { id: 1, subject: "a", status: "in_progress", jobs: ["bg_x"] },
    { id: 2, subject: "b", status: "pending" },
  ];
  b.nextId = 3;
  const killed: string[] = [];
  const deps = toolDeps(b, {
    ruleCtx: () => ({ wipLimit: 3, now: 1,
      facts: { hasRunning: () => false, hasBackoff: () => false, startedAt: () => undefined, exists: () => true } }),
    kill: (id) => { killed.push(id); },
  });
  const r = await createBgRunTool(deps).execute({ command: "true", task_id: 2 });
  expect(r.isError).toBe(true);
  expect(r.content[0].text).toContain("already bound");
  expect(killed).toEqual(["bg_x"]);
});

it("bg_run against pending with WIP full is rejected: no bind, no advance (F41)", async () => {
  const b = emptyBoard();
  b.tasks = [
    { id: 1, subject: "a", status: "in_progress" },
    { id: 2, subject: "b", status: "pending" },
  ];
  b.nextId = 3;
  let spawned = 0;
  const deps = toolDeps(b, { spawn: () => { spawned++; return { ok: true, jobId: "bg_y" }; } });
  const r = await createBgRunTool(deps).execute({ command: "true", task_id: 2 });
  expect(r.isError).toBe(true);
  expect(r.content[0].text).toContain("WIP full");
  expect(spawned).toBe(0);
  expect(b.tasks[1].jobs).toBeUndefined();
  expect(b.tasks[1].status).toBe("pending");
});

it("Manual park during verify is not overwritten by an old snapshot (BLOCKER)", async () => {
  let board = emptyBoard();
  board.tasks = [{ id: 1, subject: "v", status: "in_progress", verify: { kind: "command", command: "true" } }];
  board.nextId = 2;
  let resolveVerify!: (r: { ok: boolean; exitCode: number | null }) => void;
  const deps = toolDeps(board, {
    board: () => board,
    commit: (s) => { board = s; },
    runVerify: () => new Promise((res) => { resolveVerify = res; }),
  });
  const pending = createTodoTool(deps).execute({ action: "verify", id: 1 });
  board = { ...board, tasks: [{ ...board.tasks[0], status: "parked", park: { reason: "manual", at: 5, from: "in_progress" } }] };
  resolveVerify({ ok: true, exitCode: 0 });
  const r = await pending;
  expect(r.isError).toBeUndefined();
  expect(board.tasks[0].status).toBe("parked");
  expect(board.tasks[0].park?.reason).toBe("manual");
  expect(board.tasks[0].evidence).toHaveLength(1);
});

it("Task deleted during verify is not revived (BLOCKER)", async () => {
  let board = emptyBoard();
  board.tasks = [{ id: 1, subject: "v", status: "in_progress", verify: { kind: "command", command: "true" } }];
  board.nextId = 2;
  let resolveVerify!: (r: { ok: boolean; exitCode: number | null }) => void;
  let commits = 0;
  const deps = toolDeps(board, {
    board: () => board,
    commit: (s) => { commits++; board = s; },
    runVerify: () => new Promise((res) => { resolveVerify = res; }),
  });
  const pending = createTodoTool(deps).execute({ action: "verify", id: 1 });
  board = { ...board, tasks: [] };
  resolveVerify({ ok: true, exitCode: 0 });
  const r = await pending;
  expect(r.isError).toBe(true);
  expect(board.tasks).toHaveLength(0);
  expect(commits).toBe(0);
});

it("verify without an execution context returns isError and records untrusted evidence (§6.4)", async () => {
  let board = emptyBoard();
  board.tasks = [{ id: 1, subject: "v", status: "in_progress", verify: { kind: "command", command: "true" } }];
  board.nextId = 2;
  const deps = toolDeps(board, {
    board: () => board,
    commit: (s) => { board = s; },
    runVerify: async () => ({ ok: false, exitCode: null }),
  });
  const r = await createTodoTool(deps).execute({ action: "verify", id: 1 });
  expect(r.isError).toBe(true);
  expect(r.content[0].text).toContain("Verify command could not run");
  expect(board.tasks[0].evidence?.at(-1)).toMatchObject({ ok: false, known: false });
});

it("bg_run spawn failure returns isError and leaves state unchanged", async () => {
  const b = emptyBoard();
  b.tasks = [{ id: 1, subject: "a", status: "pending" }];
  b.nextId = 2;
  const deps = toolDeps(b, { spawn: () => ({ ok: false, error: "boom" }) });
  const r = await createBgRunTool(deps).execute({ command: "true", task_id: 1 });
  expect(r.isError).toBe(true);
  expect(r.content[0].text).toContain("boom");
  expect(b.tasks[0].status).toBe("pending");
});

it("bg_kill with unknown id returns isError", async () => {
  const b = emptyBoard();
  const r = await createBgKillTool(toolDeps(b)).execute({ job_id: "nope" });
  expect(r.isError).toBe(true);
  expect(r.content[0].text).toContain("not found");
});

it("clear via tool: deletes completed, markPurged, appendEntry", async () => {
  let board = emptyBoard();
  board.tasks = [
    { id: 1, subject: "done", status: "completed", jobs: ["R"] },
    { id: 2, subject: "keep", status: "pending" },
  ];
  board.nextId = 3;
  const jobs = createJobStore(mkdtempSync(join(tmpdir(), "vigil-reg-")));
  jobs.put({ ...toolJob("R"), taskId: 1, status: "completed", exitCode: 0, exitCodeKnown: true });
  let entries = 0;
  const deps = toolDeps(board, {
    jobs, board: () => board, commit: (s) => { board = s; }, appendEntry: () => { entries++; },
  });
  const r = await createTodoTool(deps).execute({ action: "clear" });
  expect(r.isError).toBeFalsy();
  expect(r.content[0].text).toContain("Cleared 1 tasks");
  expect(board.tasks.map((t) => t.id)).toEqual([2]);
  expect(jobs.get("R")?.purged).toBe(true);
  expect(entries).toBe(1);
});

it("bg_run binds pending and advances to in_progress on success", async () => {
  let board = emptyBoard();
  board.tasks = [{ id: 1, subject: "a", status: "pending" }];
  board.nextId = 2;
  let commits = 0;
  let req: any;
  const deps = toolDeps(board, {
    board: () => board,
    commit: (s) => { commits++; board = s; },
    spawn: (r) => { req = r; return { ok: true, jobId: "bg_x" }; },
  });
  const r = await createBgRunTool(deps).execute({ command: "sleep 1", task_id: 1 });
  expect(r.content[0].text).toContain("Started bg_x");
  expect(req.command).toBe("sleep 1");
  expect(board.tasks[0].status).toBe("in_progress");
  expect(board.tasks[0].jobs).toEqual(["bg_x"]);
  expect(commits).toBe(1);
});

it("bg_run parameter/status/capacity error branches", async () => {
  const b = emptyBoard();
  b.tasks = [
    { id: 1, subject: "a", status: "in_progress" },
    { id: 2, subject: "b", status: "in_progress" },
    { id: 3, subject: "c", status: "parked", park: { reason: "r", at: 1, from: "pending" } },
  ];
  b.nextId = 4;
  const tool = createBgRunTool(toolDeps(b));
  expect((await tool.execute({ command: "  " })).isError).toBe(true);
  expect((await tool.execute({ command: "true" })).content[0].text).toContain("task_id required");
  expect((await tool.execute({ command: "true", task_id: 99 })).content[0].text).toContain("not found");
  expect((await tool.execute({ command: "true", task_id: 3 })).content[0].text).toContain("parked");

  const jobs = createJobStore(mkdtempSync(join(tmpdir(), "vigil-reg-")));
  for (let i = 0; i < 10; i++) jobs.put({ ...toolJob(`r${i}`), status: "running", endedAt: null });
  const full = createBgRunTool(toolDeps(b, { jobs }));
  expect((await full.execute({ command: "true", task_id: 1 })).content[0].text).toContain("capacity full");
});

it("An error during the bg_run bind stage kills the job and returns isError", async () => {
  const b = emptyBoard();
  b.tasks = [{ id: 1, subject: "a", status: "pending" }];
  b.nextId = 2;
  const killed: string[] = [];
  const deps = toolDeps(b, {
    commit: () => { throw new Error("commit boom"); },
    spawn: () => ({ ok: true, jobId: "bg_x" }),
    kill: (id) => { killed.push(id); },
  });
  const r = await createBgRunTool(deps).execute({ command: "true", task_id: 1 });
  expect(r.isError).toBe(true);
  expect(r.content[0].text).toContain("bind failed");
  expect(killed).toEqual(["bg_x"]);
});

it("verify unknown task and no verify command branches", async () => {
  const b = emptyBoard();
  b.tasks = [{ id: 1, subject: "a", status: "in_progress" }];
  b.nextId = 2;
  const tool = createTodoTool(toolDeps(b));
  expect((await tool.execute({ action: "verify", id: 99 })).isError).toBe(true);
  expect((await tool.execute({ action: "verify", id: 1 })).content[0].text).toContain("no verify command");
});

it("clear scope:all without force is rejected; tasks bound to running jobs are skipped", async () => {
  const b = emptyBoard();
  b.tasks = [{ id: 1, subject: "done", status: "completed", jobs: ["bg_a"] }];
  b.nextId = 2;
  const jobs = createJobStore(mkdtempSync(join(tmpdir(), "vigil-reg-")));
  jobs.put({ ...toolJob("bg_a"), taskId: 1, status: "running", endedAt: null });
  const tool = createTodoTool(toolDeps(b, {
    jobs,
    ruleCtx: () => ({ wipLimit: 1, now: 1, facts: jobFactsOf(jobs) }),
  }));
  expect((await tool.execute({ action: "clear", scope: "all" })).isError).toBe(true);
  const skipped = await tool.execute({ action: "clear", scope: "completed" });
  expect(skipped.content[0].text).toContain("skipped");
});

it("bg_run may omit task_id when exactly one task is in_progress", async () => {
  const b = emptyBoard();
  b.tasks = [{ id: 1, subject: "a", status: "in_progress" }];
  b.nextId = 2;
  let taskId: number | undefined;
  const deps = toolDeps(b, {
    spawn: (r) => { taskId = r.taskId; return { ok: true, jobId: "bg_x" }; },
  });
  const r = await createBgRunTool(deps).execute({ command: "true" });
  expect(r.content[0].text).toContain("Started");
  expect(taskId).toBe(1);
});

it("bg_kill missing job_id returns isError", async () => {
  const r = await createBgKillTool(toolDeps(emptyBoard())).execute({});
  expect(r.isError).toBe(true);
  expect(r.content[0].text).toContain("job_id");
});

const toolJob = (id: string): Job => ({
  id, label: id, command: "true", logPath: `/tmp/${id}.log`, cwd: "/tmp", pid: 1,
  status: "failed", exitCode: null, exitCodeKnown: false, startedAt: 1, endedAt: 2,
  fpVerdict: "unknown", interferers: [], rootId: id, attempt: 1,
  evidenceApplied: false, notifyState: "pending",
});

it("F166 bg_run advances from the same clock sample it hands to spawn", async () => {
  const b = emptyBoard();
  b.tasks = [{ id: 1, subject: "fresh", status: "pending" }];
  b.nextId = 2;
  const seen: any[] = [];
  let committed: any;
  const deps = toolDeps(b, {
    now: () => 5000,
    spawn: (req) => { seen.push(req); return { ok: true, jobId: "bg_fixed" }; },
    commit: (s) => { committed = s; },
  });
  const r = await createBgRunTool(deps).execute({ command: "true", task_id: 1 });
  expect(r.isError).toBeFalsy();
  expect(seen).toHaveLength(1);
  expect(seen[0].now).toBe(5000);                       // spawn receives the injected clock
  const task = committed.tasks.find((t: any) => t.id === 1);
  expect(task.inProgressSince).toBe(5000);
  expect(task.statusSince).toBe(5000);
  expect(seen[0].now).toBe(task.inProgressSince);        // one source: equal, not "startedAt < since"

  const jobs = createJobStore(mkdtempSync(join(tmpdir(), "vigil-reg-")));
  jobs.put({
    id: "bg_fixed", rootId: "bg_fixed", label: "l", command: "true", logPath: "/tmp/x", cwd: "/tmp",
    pid: 1, status: "completed", exitCode: 0, exitCodeKnown: true, startedAt: 5000, endedAt: 5001,
    fpVerdict: "fresh", interferers: [], attempt: 1, taskId: 1, sessionId: "S",
    evidenceApplied: true, finalized: true, notifyState: "pending",
  } as never);
  const evidence = {
    ok: true, kind: "job" as const, origin: "async" as const, chainFinal: true, at: 5001,
    known: true, fp: "fresh" as const, exitCode: 0, ref: "bg_fixed",
  };
  const { passingEvidence } = await import("../../../src/vigil-todo/board/evidence.js");
  const { jobFactsOf } = await import("../../../src/shared/bg/facts.js");
  expect(passingEvidence({ ...task, evidence: [evidence] }, jobFactsOf(jobs))).toBeTruthy();
});

it("F167 the update-then-bg_run path keeps startedAt later than inProgressSince", async () => {
  const b = emptyBoard();
  b.tasks = [{ id: 1, subject: "later", status: "in_progress", inProgressSince: 1000, statusSince: 1000 }];
  b.nextId = 2;
  const seen: any[] = [];
  let committed: any;
  const deps = toolDeps(b, {
    now: () => 2000,
    spawn: (req) => { seen.push(req); return { ok: true, jobId: "bg_late" }; },
    commit: (s) => { committed = s; },
  });
  const r = await createBgRunTool(deps).execute({ command: "true", task_id: 1 });
  expect(r.isError).toBeFalsy();
  const task = committed.tasks.find((t: any) => t.id === 1);
  expect(task.inProgressSince).toBe(1000);              // not rewritten
  expect(seen[0].now).toBe(2000);
  expect(seen[0].now).toBeGreaterThan(task.inProgressSince);
});

it("F170 a synchronous spawn failure leaves the task pending, not in_progress", async () => {
  const b = emptyBoard();
  b.tasks = [{ id: 1, subject: "will fail", status: "pending" }];
  b.nextId = 2;
  let committed = false;
  const deps = toolDeps(b, {
    now: () => 3000,
    spawn: () => ({ ok: false, error: "boom" }),
    commit: () => { committed = true; },
  });
  const r = await createBgRunTool(deps).execute({ command: "true", task_id: 1 });
  expect(r.isError).toBe(true);
  expect(committed).toBe(false);
  expect(b.tasks[0].status).toBe("pending");
  expect(b.tasks[0].inProgressSince).toBeUndefined();
});

it("parking an in_progress task cancels its bound chain in the same call", async () => {
  const b = emptyBoard();
  b.tasks = [{ id: 1, subject: "busy", status: "in_progress", jobs: ["bg_chain"] }];
  b.nextId = 2;
  const killed: string[] = [];
  const jobs = createJobStore(mkdtempSync(join(tmpdir(), "vigil-reg-")));
  jobs.put({
    id: "bg_chain", rootId: "bg_chain", label: "l", command: "true", logPath: "/tmp/x", cwd: "/tmp",
    pid: 1, status: "running", exitCode: null, exitCodeKnown: false, startedAt: 1, endedAt: null,
    fpVerdict: "unknown", interferers: [], attempt: 1, taskId: 1, sessionId: "S",
    evidenceApplied: false, notifyState: "pending",
  } as never);
  const deps = toolDeps(b, { jobs, kill: (id) => { killed.push(id); }, now: () => 10 });
  const r = await createTodoTool(deps).execute({ action: "update", id: 1, status: "parked", reason: "waiting" });
  expect(r.isError).toBeFalsy();
  expect(killed).toEqual(["bg_chain"]);
});

it("bg_run rejects parked tasks and refuses a job already bound elsewhere", async () => {
  const b = emptyBoard();
  b.tasks = [{ id: 1, subject: "parked", status: "parked", park: { reason: "r", at: 1, from: "pending" } }];
  b.nextId = 2;
  const parked = await createBgRunTool(toolDeps(b)).execute({ command: "true", task_id: 1 });
  expect(parked.isError).toBe(true);
  expect(parked.content[0].text).toContain("cannot start a job");

  const b2 = emptyBoard();
  b2.tasks = [
    { id: 1, subject: "mine", status: "pending" },
    { id: 2, subject: "other", status: "pending", jobs: ["bg_dup"] },
  ];
  b2.nextId = 3;
  const killed: string[] = [];
  const dup = await createBgRunTool(toolDeps(b2, {
    spawn: () => ({ ok: true, jobId: "bg_dup" }),
    kill: (id) => { killed.push(id); },
  })).execute({ command: "true", task_id: 1 });
  expect(dup.isError).toBe(true);
  expect(killed).toEqual(["bg_dup"]);
});

it("bg_list reports an empty store explicitly", async () => {
  const r = await createBgListTool(toolDeps(emptyBoard())).execute({});
  expect(r.content[0].text).toBe("No background jobs");
});

it("A3 deleting through the tool purges the task's finished chain", async () => {
  const jobs = createJobStore(mkdtempSync(join(tmpdir(), "vigil-reg-")));
  jobs.put({
    id: "bg_fin", rootId: "bg_fin", label: "l", command: "true", logPath: "/tmp/x", cwd: "/tmp",
    pid: 1, status: "completed", exitCode: 0, exitCodeKnown: true, startedAt: 1, endedAt: 2,
    fpVerdict: "fresh", interferers: [], attempt: 1, taskId: 1, sessionId: "S",
    evidenceApplied: true, finalized: true, notifyState: "acked",
  } as never);
  const b = emptyBoard();
  b.tasks = [{ id: 1, subject: "done", status: "completed", jobs: ["bg_fin"] }];
  b.nextId = 2;
  const r = await createTodoTool(toolDeps(b, { jobs })).execute({ action: "delete", id: 1 });
  expect(r.isError).toBeFalsy();
  expect(jobs.get("bg_fin")?.purged).toBe(true);

  // the update(status:"deleted") side door purges as well
  const jobs2 = createJobStore(mkdtempSync(join(tmpdir(), "vigil-reg-")));
  const fin = jobs.get("bg_fin") as unknown as Record<string, unknown>;
  jobs2.put({ ...fin, purged: false } as never);
  const b2 = emptyBoard();
  b2.tasks = [{ id: 1, subject: "done", status: "completed", jobs: ["bg_fin"] }];
  b2.nextId = 2;
  const r2 = await createTodoTool(toolDeps(b2, { jobs: jobs2 })).execute({ action: "update", id: 1, status: "deleted" });
  expect(r2.isError).toBeFalsy();
  expect(jobs2.get("bg_fin")?.purged).toBe(true);
});

it("S4 a task with several jobs stays undeletable while any chain is active; delete purges all its chains only", async () => {
  const jobs = createJobStore(mkdtempSync(join(tmpdir(), "vigil-reg-")));
  const base = {
    label: "l", command: "true", logPath: "/tmp/x", cwd: "/tmp", pid: 1, exitCodeKnown: true,
    fpVerdict: "fresh", interferers: [], attempt: 1, sessionId: "S", evidenceApplied: true,
    finalized: true, notifyState: "acked",
  };
  jobs.put({ ...base, id: "bg_fail", rootId: "bg_fail", status: "failed", exitCode: 1, startedAt: 1, endedAt: 2, taskId: 1 } as never);
  jobs.put({ ...base, id: "bg_run", rootId: "bg_run", status: "running", exitCode: null, exitCodeKnown: false, startedAt: 1, endedAt: null, taskId: 1 } as never);
  jobs.put({ ...base, id: "bg_other", rootId: "bg_other", status: "completed", exitCode: 0, startedAt: 1, endedAt: 2, taskId: 2 } as never);

  const b = emptyBoard();
  b.tasks = [
    { id: 1, subject: "two jobs", status: "in_progress", jobs: ["bg_fail", "bg_run"] },
    { id: 2, subject: "other", status: "completed", jobs: ["bg_other"] },
  ];
  b.nextId = 3;
  const deps = toolDeps(b, { jobs, ruleCtx: () => ({ wipLimit: 1, now: 1, facts: jobFactsOf(jobs) }) });
  const blocked = await createTodoTool(deps).execute({ action: "delete", id: 1 });
  expect(blocked.isError).toBe(true);
  expect(blocked.content[0].text).toContain("bg_kill");
  expect(jobs.get("bg_fail")?.purged).toBeUndefined();           // nothing purged on refusal

  jobs.put({ ...jobs.get("bg_run")!, status: "completed", exitCode: 0, exitCodeKnown: true, endedAt: 3 });
  const ok = await createTodoTool(deps).execute({ action: "delete", id: 1 });
  expect(ok.isError).toBeFalsy();
  expect(jobs.get("bg_fail")?.purged).toBe(true);
  expect(jobs.get("bg_run")?.purged).toBe(true);
  expect(jobs.get("bg_other")?.purged).toBeUndefined();          // another task's chain untouched
});

it("C7 ids + force kills only the listed active chains and reports it", async () => {
  const jobs = createJobStore(mkdtempSync(join(tmpdir(), "vigil-reg-")));
  const base = { label: "l", command: "true", logPath: "/tmp/x", cwd: "/tmp", pid: 1, exitCodeKnown: true,
    fpVerdict: "fresh", interferers: [], attempt: 1, sessionId: "S", evidenceApplied: true, finalized: true, notifyState: "acked" };
  jobs.put({ ...base, id: "bg_1", rootId: "bg_1", status: "running", exitCode: null, exitCodeKnown: false, startedAt: 1, endedAt: null, taskId: 1 } as never);
  jobs.put({ ...base, id: "bg_200", rootId: "bg_200", status: "running", exitCode: null, exitCodeKnown: false, startedAt: 1, endedAt: null, taskId: 200 } as never);
  const b = emptyBoard();
  b.tasks = [
    { id: 1, subject: "active", status: "in_progress", jobs: ["bg_1"] },
    { id: 2, subject: "done", status: "completed" },
    { id: 200, subject: "other", status: "in_progress", jobs: ["bg_200"] },
  ];
  b.nextId = 201;
  const killed: string[] = [];
  const deps = toolDeps(b, { jobs, kill: (id) => { killed.push(id); }, ruleCtx: () => ({ wipLimit: 2, now: 1, facts: jobFactsOf(jobs) }) });
  const r = await createTodoTool(deps).execute({ action: "clear", ids: [1, 2], force: true });
  expect(r.isError).toBeFalsy();
  expect(killed).toEqual(["bg_1"]);                          // #200's chain untouched
  expect(r.content[0].text).toContain("killed 1 chains");
  expect(jobs.get("bg_1")?.purged).toBe(true);
  expect(jobs.get("bg_200")?.purged).toBeUndefined();
});

it("C6 ids without force skips active tasks and points at force/bg_kill", async () => {
  const jobs = createJobStore(mkdtempSync(join(tmpdir(), "vigil-reg-")));
  jobs.put({ id: "bg_1", rootId: "bg_1", label: "l", command: "true", logPath: "/tmp/x", cwd: "/tmp", pid: 1,
    status: "running", exitCode: null, exitCodeKnown: false, startedAt: 1, endedAt: null, taskId: 1,
    fpVerdict: "fresh", interferers: [], attempt: 1, sessionId: "S", evidenceApplied: false, notifyState: "pending" } as never);
  const b = emptyBoard();
  b.tasks = [{ id: 1, subject: "active", status: "in_progress", jobs: ["bg_1"] }, { id: 2, subject: "done", status: "completed" }];
  b.nextId = 3;
  const commits: number[] = [];
  let snapshots = 0;
  const deps = toolDeps(b, {
    jobs,
    commit: (s) => commits.push(s.tasks.length),
    appendEntry: () => { snapshots++; },
    ruleCtx: () => ({ wipLimit: 2, now: 1, facts: jobFactsOf(jobs) }),
  });
  const r = await createTodoTool(deps).execute({ action: "clear", ids: [1, 2] });
  expect(r.content[0].text).toContain("skipped (active jobs): #1");
  expect(r.content[0].text).toContain("force:true");
  expect(commits).toEqual([1]);                              // only #2 removed, #1 stays

  const onlySkipped = await createTodoTool(toolDeps(b, {
    jobs, commit: (s) => commits.push(s.tasks.length), appendEntry: () => { snapshots++; },
    ruleCtx: () => ({ wipLimit: 2, now: 1, facts: jobFactsOf(jobs) }),
  })).execute({ action: "clear", ids: [1] });
  expect(onlySkipped.isError).toBeFalsy();
  expect(snapshots).toBe(1);                                 // no empty snapshot for an all-skipped clear
});

it("C9 halted freezes clear ids + force before planning", async () => {
  const b = emptyBoard();
  b.tasks = [{ id: 1, subject: "a", status: "in_progress" }];
  b.nextId = 2;
  b.counters.halted = true;
  const killed: string[] = [];
  const r = await createTodoTool(toolDeps(b, { kill: (id) => { killed.push(id); } })).execute({ action: "clear", ids: [1], force: true });
  expect(r.isError).toBe(true);
  expect(r.content[0].text.toLowerCase()).toContain("halt");
  expect(killed).toEqual([]);
});

it("C10b a scope clear still reports skipped active jobs without the ids hint", async () => {
  const jobs = createJobStore(mkdtempSync(join(tmpdir(), "vigil-reg-")));
  jobs.put({ id: "bg_1", rootId: "bg_1", label: "l", command: "true", logPath: "/tmp/x", cwd: "/tmp", pid: 1,
    status: "running", exitCode: null, exitCodeKnown: false, startedAt: 1, endedAt: null, taskId: 1,
    fpVerdict: "fresh", interferers: [], attempt: 1, sessionId: "S", evidenceApplied: false, notifyState: "pending" } as never);
  const b = emptyBoard();
  b.tasks = [{ id: 1, subject: "active", status: "completed", jobs: ["bg_1"] }];
  b.nextId = 2;
  const r = await createTodoTool(toolDeps(b, { jobs, ruleCtx: () => ({ wipLimit: 1, now: 1, facts: jobFactsOf(jobs) }) }))
    .execute({ action: "clear", scope: "settled" });
  expect(r.content[0].text).toContain("skipped (active jobs): #1");
  expect(r.content[0].text).not.toContain("force:true");
});

it("Q7 bg_run validates the three policy parameters and forwards them", async () => {
  const b = emptyBoard();
  b.tasks = [{ id: 1, subject: "policy", status: "pending" }];
  b.nextId = 2;
  const seen: any[] = [];
  const deps = toolDeps(b, { spawn: (req) => { seen.push(req); return { ok: true, jobId: "bg_p" }; } });
  const tool = createBgRunTool(deps);
  for (const bad of [{ retries: -1 }, { retries: 21 }, { retries: 1.5 }, { reverify: "yes" },
    { non_retryable_exit_codes: [0] }, { non_retryable_exit_codes: [256] }, { non_retryable_exit_codes: [1.5] },
    { non_retryable_exit_codes: Array.from({ length: 65 }, (_, i) => (i % 255) + 1) }]) {
    const r = await tool.execute({ command: "true", task_id: 1, ...bad });
    expect(r.isError, JSON.stringify(bad)).toBe(true);
    expect(r.content[0].text).toMatch(/^Error:/);
  }
  expect(seen).toHaveLength(0);                                  // nothing was spawned

  const ok = await tool.execute({ command: "true", task_id: 1, retries: 0, reverify: false, non_retryable_exit_codes: [3, 3, 10] });
  expect(ok.isError).toBeFalsy();
  expect(seen[0].maxRetries).toBe(0);
  expect(seen[0].reverify).toBe(false);
  expect(seen[0].nonRetryableExitCodes).toEqual([3, 10]);         // deduplicated
});

it("P3 bg_list shows the original label of a retried job, not a truncated command", async () => {
  const jobs = createJobStore(mkdtempSync(join(tmpdir(), "vigil-reg-")));
  const long = "bash scripts/deploy.sh --environment production --wait-for-health-checks";
  jobs.put({
    id: "R2", rootId: "R2", label: "deploy", command: long, logPath: "/tmp/x", cwd: "/tmp", pid: 1,
    status: "running", exitCode: null, exitCodeKnown: false, startedAt: 1, endedAt: null,
    fpVerdict: "unknown", interferers: [], attempt: 2, retryOf: "R1", taskId: 1, sessionId: "S",
    evidenceApplied: false, notifyState: "pending",
  } as never);
  const b = emptyBoard();
  b.tasks = [{ id: 1, subject: "deploy", status: "in_progress" }];
  b.nextId = 2;
  const text = (await createBgListTool(toolDeps(b, { jobs })).execute({})).content[0].text;
  expect(text).toContain("deploy");
  expect(text).not.toContain(long.slice(0, 50) + "  ");     // no "command.slice(0,50)" label
});
