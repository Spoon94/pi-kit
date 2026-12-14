import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import vigilTodo from "../../../extensions/vigil-todo.js";
import { getVigilTodoApi, type VigilTodoApi } from "../../../src/vigil-todo/api.js";
import { createJobStore, runDir } from "../../../src/shared/bg/store.js";
import { emptyBoard, type Task } from "../../../src/vigil-todo/board/types.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (pred: () => boolean, ms = 8000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (pred()) return; await sleep(20); }
};

const snapshot = (tasks: Task[], nextId: number, halted = false) => ({
  type: "custom", customType: "rpiv-todo-state",
  data: { action: "snapshot", params: {}, tasks, nextId, counters: { ...emptyBoard().counters, halted } },
});

const harness = (cwd: string, branch: unknown[], tools: unknown[] = [{ name: "todo", sourceInfo: { source: "pi-kit" } }]) => {
  const toolList = tools as unknown[];
  const handlers = new Map<string, any>();
  const sent: any[] = [];
  const api: any = {
    on: (n: string, f: any) => { const l = handlers.get(n) ?? []; l.push(f); handlers.set(n, l); return () => {}; },
    registerTool: () => {}, registerCommand: () => {}, registerShortcut: () => {},
    appendEntry: (t: string, d: any) => branch.push({ type: "custom", customType: t, data: d }),
    getAllTools: () => toolList, getSettings: () => ({}),
    sendMessage: (m: any) => sent.push(m),
  };
  const ctx: any = {
    cwd, hasUI: false, mode: "text", isIdle: () => true, abort: () => {},
    ui: { notify: () => {}, setWidget: () => {}, setStatus: () => {} },
    executeTool: async () => ({ isError: false, result: { content: [], details: {}, structuredContent: { exit_code: 0 } } }),
    sessionManager: { getSessionId: () => "S", getCwd: () => cwd, getBranch: () => branch, getSessionDir: () => join(cwd, ".s") },
  };
  vigilTodo(api);
  const start = () => handlers.get("session_start")![0]({ type: "session_start", reason: "startup" }, ctx);
  const shutdown = () => handlers.get("session_shutdown")!.forEach((f: any) => f({ type: "session_shutdown" }, ctx));
  return { api, ctx, sent, handlers, start, shutdown, toolList };
};

afterEach(() => vi.useRealTimers());

it("P1 the handle exists right after the factory and createTask+startJob work from session_start", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "vigil-api-"));
  const branch: unknown[] = [snapshot([], 1)];
  const h = harness(cwd, branch);
  const vt = getVigilTodoApi();
  // M2: the handle is usable as soon as the factory ran — the README pattern must work when an
  // orchestrator's session_start fires before vigil-todo's own.
  expect(vt?.isActive()).toBe(true);
  await h.start();
  expect(vt!.isActive()).toBe(true);
  const created = await vt!.createTask({ subject: "api task" }, h.ctx);
  expect(created.ok).toBe(true);
  const taskId = created.ok ? created.data.taskId : 0;
  const started = await vt!.startJob({ taskId, command: "true", label: "api job" }, h.ctx);
  expect(started.ok).toBe(true);
  await waitFor(() => h.sent.length > 0);
  expect(h.sent[0].content).toContain("api job");
  h.shutdown();
});

it("P2 a monitored job completes with evidence and sends a real wake", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "vigil-api-"));
  const branch: unknown[] = [snapshot([], 1)];
  const h = harness(cwd, branch);
  await h.start();
  const vt = getVigilTodoApi()!;
  const c = await vt.createTask({ subject: "watch file" }, h.ctx);
  const id = (c as any).data.taskId;
  const s = await vt.startJob({ taskId: id, command: "sleep 0.2; echo done" }, h.ctx);
  expect((s as any).ok).toBe(true);
  await waitFor(() => h.sent.length > 0, 10_000);
  expect(h.sent[0].customType).toContain("vigil");
  const tasks = (await vt.list({}, h.ctx) as any).data.tasks;
  expect(tasks.find((t: Task) => t.id === id)?.status).toBe("completed");
  expect(tasks.find((t: Task) => t.id === id)?.evidence?.length).toBeGreaterThan(0);
  h.shutdown();
});

it("P3 halted blocks writes but list still works", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "vigil-api-"));
  const branch: unknown[] = [snapshot([], 1, true)];
  const h = harness(cwd, branch);
  await h.start();
  const vt = getVigilTodoApi()!;
  const c = await vt.createTask({ subject: "nope" }, h.ctx);
  expect(c.ok).toBe(false);
  expect((c as any).error.toLowerCase()).toContain("halt");
  const l = await vt.list({}, h.ctx);
  expect(l.ok).toBe(true);
  h.shutdown();
});

it("P4 the API cannot bypass WIP=1 or read-only fields", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "vigil-api-"));
  const branch: unknown[] = [snapshot([
    { id: 1, subject: "busy", status: "in_progress" },
    { id: 2, subject: "next", status: "pending" },
  ] as Task[], 3)];
  const h = harness(cwd, branch);
  await h.start();
  const vt = getVigilTodoApi()!;
  const s = await vt.startJob({ taskId: 2, command: "true" }, h.ctx);
  expect(s.ok).toBe(false);
  const r = await vt.todo({ action: "update", id: 2, status: "in_progress" }, h.ctx) as any;
  expect(r.isError).toBe(true);
  const forged = await vt.todo({ action: "update", id: 1, evidence: [] }, h.ctx) as any;
  expect(forged.isError).toBe(true);
  h.shutdown();
});

it("P5 an old handle is disposed after shutdown/reload and never touches the new instance", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "vigil-api-"));
  const h1 = harness(cwd, [snapshot([], 1)]);
  await h1.start();
  const old = getVigilTodoApi()!;
  h1.shutdown();
  expect(old.isActive()).toBe(false);
  const after = await old.createTask({ subject: "stale" }, h1.ctx);
  expect(after.ok).toBe(false);
  expect((after as any).error).toContain("disposed");

  const h2 = harness(cwd, [snapshot([], 1)]);
  await h2.start();
  const fresh = getVigilTodoApi()!;
  expect(fresh.isActive()).toBe(true);
  expect(fresh).not.toBe(old);
  const ok = await fresh.createTask({ subject: "fresh" }, h2.ctx);
  expect(ok.ok).toBe(true);
  h2.shutdown();
});

it("P7 calling before any session_start without ctx is refused", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "vigil-api-"));
  const h = harness(cwd, [snapshot([], 1)]);
  const vt = getVigilTodoApi()!;
  const c = await vt.createTask({ subject: "too early" });
  expect(c.ok).toBe(false);
  expect((c as any).error).toContain("session not started");
  const l = await vt.list();
  expect(l.ok).toBe(false);
  h.shutdown();
});

it("P8 list, killJob and todo(park) go through the real tools", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "vigil-api-"));
  const branch: unknown[] = [snapshot([], 1)];
  const h = harness(cwd, branch);
  await h.start();
  const vt = getVigilTodoApi()!;
  const c = await vt.createTask({ subject: "kill me" }, h.ctx);
  const id = (c as any).data.taskId;
  const s = await vt.startJob({ taskId: id, command: "sleep 5" }, h.ctx);
  const jobId = (s as any).data.jobId;
  const listed = await vt.list({}, h.ctx);
  expect((listed as any).data.jobs.some((j: any) => j.id === jobId)).toBe(true);
  const killed = await vt.killJob(jobId, h.ctx);
  expect(killed.ok).toBe(true);
  await waitFor(() => h.sent.length > 0, 10_000);

  const parked = await vt.todo({ action: "update", id, status: "parked", reason: "later" }, h.ctx) as any;
  expect(parked.isError).toBeFalsy();
  h.shutdown();
});

it("P9 a foreign todo tool disables the API and unregisters the handle", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "vigil-api-"));
  const h = harness(cwd, [snapshot([], 1)], [{ name: "todo", sourceInfo: { source: "npm:@juicesharp/rpiv-todo" } }]);
  const vt = getVigilTodoApi()!;                              // real handle captured before start
  await h.start();
  expect(getVigilTodoApi()).toBeUndefined();                  // conflict unregisters it
  expect(vt.isActive()).toBe(false);
  const r = await vt.createTask({ subject: "conflicted" }, h.ctx);
  expect(r.ok).toBe(false);
  h.shutdown();
});

it("P1b the API can bootstrap the session itself when called with ctx before session_start", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "vigil-api-"));
  const branch: unknown[] = [snapshot([], 1)];
  const h = harness(cwd, branch);
  const vt = getVigilTodoApi()!;
  const early = await vt.createTask({ subject: "early task" }, h.ctx);
  expect(early.ok).toBe(true);
  expect(vt.isActive()).toBe(true);                          // ensureStarted ran initSession
  await h.start();                                            // idempotent
  const s = await vt.startJob({ taskId: (early as any).data.taskId, command: "true" }, h.ctx);
  expect(s.ok).toBe(true);
  expect((s as any).data.taskId).toBe((early as any).data.taskId);
  await waitFor(() => h.sent.length > 0);
  h.shutdown();
});

it("P9b a conflict discovered after registration unregisters the handle", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "vigil-api-"));
  const branch: unknown[] = [snapshot([], 1)];
  const h = harness(cwd, branch);
  const vt = getVigilTodoApi()!;
  h.toolList[0] = { name: "todo", sourceInfo: { source: "npm:@juicesharp/rpiv-todo" } };
  const r = await vt.createTask({ subject: "conflicted" }, h.ctx);
  expect(r.ok).toBe(false);
  expect((r as any).error).toContain("conflict");
  expect(getVigilTodoApi()).toBeUndefined();
  h.shutdown();
});

it("P8b list filters, unknown kill target and disposed calls all behave", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "vigil-api-"));
  const branch: unknown[] = [snapshot([
    { id: 1, subject: "open", status: "pending" },
    { id: 2, subject: "gone", status: "deleted", statusSince: Date.now() },
  ] as Task[], 3)];
  const h = harness(cwd, branch);
  await h.start();
  const vt = getVigilTodoApi()!;
  const visible = await vt.list({}, h.ctx);
  expect((visible as any).data.tasks.map((t: Task) => t.id)).toEqual([1]);
  const all = await vt.list({ includeDeleted: true }, h.ctx);
  expect((all as any).data.tasks.map((t: Task) => t.id)).toEqual([1, 2]);
  const onlyDeleted = await vt.list({ includeDeleted: true, status: "deleted" as never }, h.ctx);
  expect((onlyDeleted as any).data.tasks.map((t: Task) => t.id)).toEqual([2]);

  const unknown = await vt.killJob("bg_missing", h.ctx);
  expect(unknown.ok).toBe(false);                             // real bg_kill refuses an unknown job
  const got = await vt.todo({ action: "get", id: 1 }, h.ctx) as any;
  expect(got.isError).toBeFalsy();

  h.shutdown();
  for (const call of [
    vt.startJob({ command: "true" }, h.ctx),
    vt.list({}, h.ctx),
    vt.killJob("bg_x", h.ctx),
    vt.todo({ action: "list" }, h.ctx),
  ]) {
    const r = await call as any;
    const failed = r?.ok === false || r?.isError === true;
    expect(failed).toBe(true);
  }
});

it("M1 createTask/startJob report the newly created ids even when the board already has tasks and jobs", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "vigil-api-"));
  const branch: unknown[] = [snapshot([
    { id: 1, subject: "old one", status: "pending" },
    { id: 2, subject: "old two", status: "pending" },
  ] as Task[], 3)];
  const h = harness(cwd, branch);
  await h.start();
  const vt = getVigilTodoApi()!;
  const c = await vt.createTask({ subject: "new task" }, h.ctx);
  expect(c.ok).toBe(true);
  expect((c as any).data.taskId).toBe(3);                     // not the stale #1
  const s = await vt.startJob({ taskId: 3, command: "true" }, h.ctx);
  expect(s.ok).toBe(true);
  expect((s as any).data.taskId).toBe(3);
  const jobsNow = ((await vt.list({}, h.ctx)) as any).data.jobs;
  expect(jobsNow.map((j: any) => j.id)).toContain((s as any).data.jobId);   // not a historical disk job
  await waitFor(() => h.sent.length > 0);
  h.shutdown();
});

it("M1b killJob reports the chain from the bg_kill result after a cwd/session switch", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "vigil-api-"));
  const branch: unknown[] = [snapshot([], 1)];
  const h = harness(cwd, branch);
  await h.start();
  const vt = getVigilTodoApi()!;
  const c = await vt.createTask({ subject: "kill" }, h.ctx);
  const s = await vt.startJob({ taskId: (c as any).data.taskId, command: "sleep 5" }, h.ctx);
  const jobId = (s as any).data.jobId;
  const k = await vt.killJob(jobId, h.ctx);
  expect(k.ok).toBe(true);
  expect((k as any).data.rootId).toBe(jobId);
  expect((k as any).data.jobs).toEqual([jobId]);
  h.shutdown();
});

it("M3 a foreign cli extension with its own path is still a conflict", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "vigil-api-"));
  const h = harness(cwd, [snapshot([], 1)], [{ name: "todo", sourceInfo: { source: "cli", path: "/tmp/foreign-todo-ext.ts" } }]);
  const vt = getVigilTodoApi()!;
  await h.start();
  expect(getVigilTodoApi()).toBeUndefined();
  expect(vt.isActive()).toBe(false);
  h.shutdown();
});

it("M1c startJob without a task id derives the bound task from the result", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "vigil-api-"));
  const branch: unknown[] = [snapshot([{ id: 1, subject: "only active", status: "in_progress" }] as Task[], 2)];
  const h = harness(cwd, branch);
  await h.start();
  const vt = getVigilTodoApi()!;
  const s = await vt.startJob({ command: "true" }, h.ctx);
  expect(s.ok).toBe(true);
  expect((s as any).data.taskId).toBe(1);
  await waitFor(() => h.sent.length > 0);
  h.shutdown();
});

it("M1d an orchestrator calling before session_start gets the new ids, not restored ones", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "vigil-api-"));
  createJobStore(runDir(cwd)).save();                        // empty store on disk
  const branch: unknown[] = [snapshot([
    { id: 1, subject: "restored one", status: "pending" },
    { id: 2, subject: "restored two", status: "pending" },
  ] as Task[], 3)];
  const h = harness(cwd, branch);
  const vt = getVigilTodoApi()!;
  const c = await vt.createTask({ subject: "brand new" }, h.ctx);   // ensureStarted loads [1,2] first
  expect(c.ok).toBe(true);
  expect((c as any).data.taskId).toBe(3);                     // old code reported #1
  const s = await vt.startJob({ taskId: 3, command: "true" }, h.ctx);
  expect(s.ok).toBe(true);
  expect((s as any).data.jobId).not.toContain("old");
  await waitFor(() => h.sent.length > 0);
  h.shutdown();
});

it("API error paths: unknown tool result, missing details and pre-start list", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "vigil-api-"));
  const h = harness(cwd, [snapshot([], 1)]);
  const vt = getVigilTodoApi()!;
  // Before start with a ctx: the gateway bootstraps, so list is allowed; without ctx it is refused.
  const early = await vt.list();
  expect(early.ok).toBe(false);
  await h.start();
  const killMissing = await vt.killJob("bg_absent", h.ctx);
  expect(killMissing.ok).toBe(false);
  const started = await vt.startJob({ command: "true", taskId: 999 }, h.ctx);
  expect(started.ok).toBe(false);
  expect((started as any).error).toMatch(/not found|no task/i);
  h.shutdown();
});

it("a conflict discovered on a later call disposes the handle for good", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "vigil-api-"));
  const h = harness(cwd, [snapshot([], 1)]);
  await h.start();
  const vt = getVigilTodoApi()!;
  h.toolList[0] = { name: "todo", sourceInfo: { source: "npm:foreign" } };
  const r = await vt.list({}, h.ctx);
  expect(r.ok).toBe(false);
  expect(getVigilTodoApi()).toBeUndefined();
  const again = await vt.createTask({ subject: "x" }, h.ctx);
  expect(again.ok).toBe(false);
  h.shutdown();
});

it("Q7 startJob forwards the policy fields through the same validation as bg_run", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "vigil-api-"));
  const h = harness(cwd, [snapshot([], 1)]);
  await h.start();
  const vt = getVigilTodoApi()!;
  const c = await vt.createTask({ subject: "policy" }, h.ctx);
  const taskId = (c as any).data.taskId;
  for (const bad of [{ retries: -1 }, { retries: 21 }, { reverify: "yes" as never },
    { nonRetryableExitCodes: [0] }, { nonRetryableExitCodes: [256] }]) {
    const r = await vt.startJob({ taskId, command: "true", ...bad }, h.ctx);
    expect(r.ok, JSON.stringify(bad)).toBe(false);
  }
  const ok = await vt.startJob({ taskId, command: "true", retries: 0, reverify: false, nonRetryableExitCodes: [7] }, h.ctx);
  expect(ok.ok).toBe(true);
  const store = createJobStore(runDir(cwd));
  store.load();
  const job = store.all().find((j) => j.id === (ok as any).data.jobId)!;
  expect([job.maxRetries, job.reverify, job.nonRetryableExitCodes]).toEqual([0, false, [7]]);
  await waitFor(() => h.sent.length > 0);
  h.shutdown();
});
