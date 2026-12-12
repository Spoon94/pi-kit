import { existsSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import relayBg from "../../extensions/relay-bg.js";
import vigilTodo from "../../extensions/vigil-todo.js";
import { killNow } from "../../src/shared/bg/kill.js";
import { createJobStore, runDir } from "../../src/shared/bg/store.js";
import type { Job } from "../../src/shared/bg/types.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
const tracked = new Set<number>();

/** Hard gate (R-clean-1): every test reaps what it spawned, even when an assertion fails. */
afterEach(async () => {
  for (const pid of tracked) killNow(pid);
  await sleep(60);
  for (const pid of tracked) expect(alive(pid)).toBe(false);
  tracked.clear();
  delete process.env.PI_KIT_RELAY_THRESHOLD_MS;
});

const waitFor = async (pred: () => boolean, ms = 8000): Promise<void> => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (pred()) return; await sleep(20); }
};

const harness = (cwd: string, settings: unknown = {}) => {
  const handlers = new Map<string, any>();
  const sent: any[] = [];
  const tools = new Map<string, any>();
  const api: any = {
    on: (n: string, f: any) => { const l = handlers.get(n) ?? []; l.push(f); handlers.set(n, l); return () => {}; },
    getSettings: () => settings,
    sendMessage: (m: any) => sent.push(m),
    registerTool: (d: any) => tools.set(d.name, d),
    registerCommand: () => {}, registerShortcut: () => {}, appendEntry: () => {},
    getAllTools: () => [{ name: "todo", sourceInfo: { source: "pi-kit" } }],
  };
  const ctx: any = {
    cwd, hasUI: false, mode: "text", isIdle: () => true, abort: () => {},
    ui: { notify: () => {}, setWidget: () => {}, setStatus: () => {} },
    executeTool: async () => ({ isError: false, result: { content: [], details: {}, structuredContent: { exit_code: 0 } } }),
    sessionManager: { getSessionId: () => "S", getSessionFile: () => join(cwd, "s.jsonl"), getCwd: () => cwd, getBranch: () => [], getSessionDir: () => join(cwd, ".s") },
  };
  relayBg(api);
  handlers.get("session_start")![0]({ type: "session_start", reason: "startup" }, ctx);
  const emit = (n: string, e: any) => (handlers.get(n) ?? []).reduce(async (p: any, f: any) => { await p; return f(e, ctx); }, Promise.resolve());
  const bash = (params: any, signal?: AbortSignal) =>
    tools.get("bash").execute("call-1", params, signal, undefined, ctx);
  const shutdown = () => emit("session_shutdown", { type: "session_shutdown" });
  return { api, ctx, tools, sent, handlers, emit, bash, shutdown, call: bash };
};

const jobsIn = (cwd: string): Job[] => {
  const s = createJobStore(runDir(cwd));
  s.load();
  return s.all();
};

it("R1 ls with timeout 300 returns synchronously: no job, no log, not backgrounded", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "relay-"));
  process.env.PI_KIT_RELAY_THRESHOLD_MS = "250";
  const h = harness(cwd);
  const t0 = Date.now();
  const r: any = await h.bash({ command: "ls", timeout: 300 });
  const elapsed = Date.now() - t0;
  expect(r.isError).toBeFalsy();
  expect(r.details?.backgrounded).toBeUndefined();
  expect(JSON.stringify(r.content)).not.toContain("moved to the background");
  expect(elapsed).toBeLessThan(250);                       // never reached the takeover threshold
  expect(jobsIn(cwd)).toEqual([]);                          // no job record
  const logFiles = existsSync(runDir(cwd)) ? readdirSync(runDir(cwd)).filter((f) => f.endsWith(".log")) : [];
  expect(logFiles).toEqual([]);                              // no temp log left behind
  await h.shutdown();
});

it("R2 a fast command without a timeout also stays synchronous", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "relay-"));
  process.env.PI_KIT_RELAY_THRESHOLD_MS = "250";
  const h = harness(cwd);
  const r: any = await h.bash({ command: "echo ok" });
  expect(r.isError).toBeFalsy();
  expect(JSON.stringify(r.content)).toContain("ok");
  expect(jobsIn(cwd)).toEqual([]);
  await h.shutdown();
});

it("R3/R5/R12 a long command is taken over: same pid, visible in bg_list, wake carries the last log line", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "relay-"));
  process.env.PI_KIT_RELAY_THRESHOLD_MS = "250";
  const h = harness(cwd);
  const before = Date.now();
  const r: any = await h.bash({ command: "echo first; sleep 0.8; echo last-line", timeout: 300 });
  expect(r.isError).toBeFalsy();                             // a normal result, not an error
  expect(r.details?.backgrounded).toBe(true);
  expect(r.details?.jobId).toMatch(/^bg_/);
  expect(Date.now() - before).toBeLessThan(3000);
  const jobId: string = r.details.jobId;
  tracked.add(r.details.pid);

  const store = createJobStore(runDir(cwd));
  store.load();
  const job = store.get(jobId)!;
  expect(job.pid).toBe(r.details.pid);                       // same live process
  expect(job.status).toBe("running");
  expect(job.owner).toBe("relay-bg");
  expect(job.taskId).toBeUndefined();

  await waitFor(() => h.sent.length > 0, 10_000);
  const wake = String(h.sent[0].content);
  expect(wake).toContain(jobId);
  expect(wake).toContain("✓ exit 0");
  expect(wake).toContain("last-line");                       // no flush race: the final line is in the tail
  store.load();
  expect(store.get(jobId)?.status).toBe("completed");
  await h.shutdown();
});

it("R7 a note-timeout command is backgrounded then hard-killed by its deadline, with no live pid", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "relay-"));
  process.env.PI_KIT_RELAY_THRESHOLD_MS = "250";
  const h = harness(cwd);
  const r: any = await h.bash({ command: "sleep 10", timeout: 1 });   // 1s hard deadline, 250ms threshold
  expect(r.details?.backgrounded).toBe(true);
  const pid: number = r.details.pid;
  tracked.add(pid);
  expect(alive(pid)).toBe(true);
  await waitFor(() => !alive(pid), 5000);                    // the post-takeover deadline timer kills it
  expect(alive(pid)).toBe(false);
  await waitFor(() => h.sent.length > 0, 5000);
  expect(String(h.sent[0].content)).toContain("killed");
  const store = createJobStore(runDir(cwd));
  store.load();
  expect(store.all().filter((j) => j.status === "running")).toEqual([]);
  expect(store.get(r.details.jobId)?.status).toBe("killed");
  await h.shutdown();
});

it("R6 a short explicit timeout stays on pi's native path and is killed by pi, not backgrounded", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "relay-"));
  process.env.PI_KIT_RELAY_THRESHOLD_MS = "5000";           // pi's own 1s timeout is below the threshold
  const h = harness(cwd);
  const r: any = await h.bash({ command: "sleep 5", timeout: 1 }).then((x: any) => x, (e: any) => e);
  // Native path: pi's own deadline kills it and reports the standard timeout error.
  expect(String(r?.message ?? JSON.stringify(r?.content ?? ""))).toMatch(/timed out/i);
  expect(r?.details?.backgrounded).toBeUndefined();
  expect(jobsIn(cwd)).toEqual([]);                            // pi killed it; no relay job
  await h.shutdown();
});

it("R8 enabled:false keeps everything native even past the threshold", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "relay-"));
  process.env.PI_KIT_RELAY_THRESHOLD_MS = "250";
  const h = harness(cwd, { relayBg: { enabled: false } });
  const r: any = await h.bash({ command: "sleep 0.6; echo done", timeout: 300 });
  expect(r.details?.backgrounded).toBeUndefined();
  expect(JSON.stringify(r.content)).toContain("done");
  expect(jobsIn(cwd)).toEqual([]);
  await h.shutdown();
});

it("R9 a nested bash call never takes over", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "relay-"));
  process.env.PI_KIT_RELAY_THRESHOLD_MS = "250";
  const h = harness(cwd);
  await h.emit("tool_call", { type: "tool_call", toolName: "bash", toolCallId: "nested-1", parentToolCallId: "outer", input: {} });
  const r: any = await h.tools.get("bash").execute("nested-1", { command: "sleep 0.6; echo nested", timeout: 300 }, undefined, undefined, h.ctx);
  expect(r.details?.backgrounded).toBeUndefined();
  expect(JSON.stringify(r.content)).toContain("nested");
  expect(jobsIn(cwd)).toEqual([]);
  await h.shutdown();
});

it("R10 aborting during the sync wait kills the process and records no job", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "relay-"));
  process.env.PI_KIT_RELAY_THRESHOLD_MS = "1000";
  const h = harness(cwd);
  const ac = new AbortController();
  const p = h.bash({ command: "sleep 5", timeout: 300 }, ac.signal).then(() => "resolved", (e: any) => e);
  await sleep(80);
  ac.abort();
  const err = await p;
  expect(String(err)).toContain("aborted");
  await sleep(100);
  expect(jobsIn(cwd)).toEqual([]);
  await h.shutdown();
});

it("R11a shutdown during the sync wait reaps the child and persists nothing", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "relay-"));
  process.env.PI_KIT_RELAY_THRESHOLD_MS = "1500";
  const h = harness(cwd);
  const p = h.bash({ command: "sleep 5", timeout: 300 }).then(() => "resolved", (e: any) => e);
  await sleep(80);
  await h.shutdown();
  await p;
  await sleep(200);
  expect(jobsIn(cwd).filter((j) => j.status === "running")).toEqual([]);
});

it("R12 takeover jobs are visible to vigil-todo's bg_list as (unbound) and seed no task", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "relay-"));
  process.env.PI_KIT_RELAY_THRESHOLD_MS = "250";
  const h = harness(cwd);
  const tools = new Map<string, any>();
  const vh = new Map<string, any>();
  const branch: any[] = [{ type: "custom", customType: "rpiv-todo-state", data: { action: "snapshot", params: {}, tasks: [], nextId: 1, counters: { turnsUsed: 0, wakeWatermark: 0, renudgeBudget: 0 } } }];
  const vApi: any = {
    on: (n: string, f: any) => { const l = vh.get(n) ?? []; l.push(f); vh.set(n, l); return () => {}; },
    registerTool: (d: any) => tools.set(d.name, d),
    registerCommand: () => {}, registerShortcut: () => {},
    appendEntry: (t: string, d: any) => branch.push({ type: "custom", customType: t, data: d }),
    getAllTools: () => [{ name: "todo", sourceInfo: { source: "pi-kit" } }],
    getSettings: () => ({}), sendMessage: () => {},
  };
  vigilTodo(vApi);
  const vCtx: any = { ...h.ctx, sessionManager: { ...h.ctx.sessionManager, getBranch: () => branch } };
  await vh.get("session_start")![0]({ type: "session_start", reason: "startup" }, vCtx);

  const r: any = await h.bash({ command: "sleep 0.5; echo relayout", timeout: 300 });
  tracked.add(r.details.pid);
  const list = await tools.get("bg_list").execute("t", {}, undefined, undefined, vCtx);
  expect(list.content[0].text).toContain(r.details.jobId);
  expect(list.content[0].text).toContain("(unbound)");
  const lastSnap = (branch.filter((e: any) => e.customType === "rpiv-todo-state").at(-1))?.data;
  expect(lastSnap.tasks).toEqual([]);                        // no task was seeded
  await h.shutdown();
  await vh.get("session_shutdown")!.forEach((f: any) => f({ type: "session_shutdown" }, vCtx));
});

it("R11b shutdown while a job is backgrounded kills it, persists killed and leaves no running record", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "relay-"));
  process.env.PI_KIT_RELAY_THRESHOLD_MS = "250";
  const h = harness(cwd);
  const r: any = await h.bash({ command: "sleep 10", timeout: 300 });
  const pid: number = r.details.pid;
  tracked.add(pid);
  expect(alive(pid)).toBe(true);
  await h.shutdown();
  await waitFor(() => !alive(pid), 5000);
  expect(alive(pid)).toBe(false);
  const store = createJobStore(runDir(cwd));
  store.load();
  expect(store.get(r.details.jobId)?.status).toBe("killed");
  expect(store.all().filter((j) => j.status === "running")).toEqual([]);
});

it("R12c a cwd switch reaps the sync-waiting child and keeps the new directory's jobs separate", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "relay-"));
  const other = mkdtempSync(join(tmpdir(), "relay2-"));
  process.env.PI_KIT_RELAY_THRESHOLD_MS = "1500";
  const h = harness(cwd);
  const p = h.bash({ command: "sleep 5", timeout: 300 }).then(() => "resolved", (e: any) => e);
  await sleep(80);
  const otherCtx = { ...h.ctx, cwd: other };
  const r: any = await h.tools.get("bash").execute("call-2", { command: "echo switched", timeout: 1 }, undefined, undefined, otherCtx);
  expect(JSON.stringify(r.content)).toContain("switched");
  const err = await p;
  expect(String(err)).toContain("aborted");                  // reaped by the cwd switch
  await sleep(100);
  expect(jobsIn(cwd)).toEqual([]);
  await h.shutdown();
});

it("the default threshold path works without the test override (fast command, no job)", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "relay-"));
  const h = harness(cwd);
  const r: any = await h.bash({ command: "echo default-threshold", timeout: 300 });
  expect(JSON.stringify(r.content)).toContain("default-threshold");
  expect(jobsIn(cwd)).toEqual([]);
  await h.shutdown();
});

it("a throwing settings source, a throwing wake channel and a second session_start stay harmless", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "relay-"));
  process.env.PI_KIT_RELAY_THRESHOLD_MS = "250";
  const handlers = new Map<string, any>();
  const api: any = {
    on: (n: string, f: any) => { const l = handlers.get(n) ?? []; l.push(f); handlers.set(n, l); return () => {}; },
    getSettings: () => { throw new Error("settings unavailable"); },
    sendMessage: () => { throw new Error("channel down"); },
    registerTool: () => {}, registerCommand: () => {}, registerShortcut: () => {},
  };
  const ctx: any = { cwd, sessionManager: { getSessionId: () => "S", getSessionFile: () => join(cwd, "s.jsonl") } };
  relayBg(api);
  handlers.get("session_start")![0]({ type: "session_start" }, ctx);
  handlers.get("session_start")![0]({ type: "session_start" }, ctx);      // idempotent: dir already tracked
  const handler = handlers.get("tool_call")![0];
  expect(handler({ toolName: "bash", toolCallId: "x", input: {} }, ctx)).toBeUndefined();
  expect(handler({ toolName: "read", toolCallId: "y", input: {} }, ctx)).toBeUndefined();
  expect(handlers.get("tool_result")![0]({ toolName: "bash", toolCallId: "x" }, ctx)).toBeUndefined();
  await sleep(50);
  handlers.get("session_shutdown")![0]({ type: "session_shutdown" }, ctx);
});

it("R5b a backgrounded command that fails wakes with its exit code and persists failed", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "relay-"));
  process.env.PI_KIT_RELAY_THRESHOLD_MS = "250";
  const h = harness(cwd);
  const r: any = await h.bash({ command: "echo about-to-fail; sleep 0.5; exit 3", timeout: 300 });
  expect(r.details?.backgrounded).toBe(true);
  tracked.add(r.details.pid);
  await waitFor(() => h.sent.length > 0, 10_000);
  const wake = String(h.sent[0].content);
  expect(wake).toContain("✗ exit 3");
  expect(wake).not.toContain("✓ exit 0");
  expect(wake).toContain("about-to-fail");                  // tail still available for a failure
  const store = createJobStore(runDir(cwd));
  store.load();
  expect(store.get(r.details.jobId)?.status).toBe("failed");
  expect(store.get(r.details.jobId)?.exitCode).toBe(3);
  await h.shutdown();
});
