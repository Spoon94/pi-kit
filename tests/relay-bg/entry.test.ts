import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import relayBg from "../../extensions/relay-bg.js";
import vigilTodo from "../../extensions/vigil-todo.js";
import { createJobStore, runDir } from "../../src/shared/bg/store.js";
import { createMonitor } from "../../src/shared/bg/monitor.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const harness = (cwd: string, settings: unknown = {}) => {
  const handlers = new Map<string, any>();
  const sent: any[] = [];
  const api = {
    on: (n: string, f: any) => { const l = handlers.get(n) ?? []; l.push(f); handlers.set(n, l); return () => {}; },
    getSettings: () => settings,
    sendMessage: (m: any) => { sent.push(m); },
  } as any;
  const ctx = { cwd } as any;
  relayBg(api);
  handlers.get("session_start")![0]({ type: "session_start", reason: "startup" }, ctx);
  const call = (timeout: number | undefined, tool = "bash", extra: any = {}) => {
    const input: any = { command: "echo ok", ...(timeout === undefined ? {} : { timeout }) };
    return handlers.get("tool_call")![0]({ toolName: tool, input, ...extra }, ctx);
  };
  const shutdown = () => handlers.get("session_shutdown")![0]({ type: "session_shutdown" });
  return { call, shutdown, sent, handlers, api };
};

const waitFor = async (pred: () => boolean, ms = 5000): Promise<void> => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (pred()) return; await sleep(20); }
};

it("R1 missing timeout gets the default; explicit values are preserved", () => {
  const cwd = mkdtempSync(join(tmpdir(), "relay-"));
  const h = harness(cwd);
  const missing: any = { command: "echo hi" };
  h.handlers.get("tool_call")![0]({ toolName: "bash", input: missing }, { cwd });
  expect(missing.timeout).toBe(120);
  const explicit: any = { command: "echo hi", timeout: 60 };
  h.handlers.get("tool_call")![0]({ toolName: "bash", input: explicit }, { cwd });
  expect(explicit.timeout).toBe(60);
});

it("R2 long timeout blocks and moves the command to the background", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "relay-"));
  const h = harness(cwd);
  const r = h.call(900);
  expect(r.block).toBe(true);
  expect(r.reason).toContain("moved to the background");
  expect(r.reason).toContain("bg_");
  expect(r.reason).toContain("Log:");
  const store = createJobStore(runDir(cwd));
  store.load();
  const job = store.all().find((j) => r.reason.includes(j.id));
  expect(job).toBeDefined();
  await waitFor(() => { store.load(); return store.get(job!.id)?.status !== "running"; });
  store.load();
  expect(store.get(job!.id)?.status).toBe("completed");
});

it("R3 a timeout at or below the threshold passes through untouched", () => {
  const cwd = mkdtempSync(join(tmpdir(), "relay-"));
  const h = harness(cwd);
  expect(h.call(60)).toBeUndefined();
  expect(h.call(120)).toBeUndefined();
});

it("R4 completion sends a steer wake with the log tail", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "relay-"));
  const h = harness(cwd);
  const r = h.call(900);
  await waitFor(() => h.sent.length > 0);
  expect(h.sent[0].content).toContain("[relay-bg]");
  expect(h.sent[0].content).toContain("log tail");
  expect(h.sent[0].content).toContain("ok");
  expect(r.block).toBe(true);
});

it("R5 enabled=false neither injects nor blocks", () => {
  const cwd = mkdtempSync(join(tmpdir(), "relay-"));
  const h = harness(cwd, { relayBg: { enabled: false } });
  const input: any = { command: "echo hi" };
  expect(h.handlers.get("tool_call")![0]({ toolName: "bash", input }, { cwd })).toBeUndefined();
  expect(input.timeout).toBeUndefined();
  expect(h.call(900)).toBeUndefined();
});

it("R6 nested calls and other tools are ignored", () => {
  const cwd = mkdtempSync(join(tmpdir(), "relay-"));
  const h = harness(cwd);
  expect(h.call(900, "bash", { parentToolCallId: "x" })).toBeUndefined();
  expect(h.call(900, "read")).toBeUndefined();
});

it("R8 relay-bg works without vigil-todo loaded (shared/bg only)", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "relay-"));
  const h = harness(cwd);
  const r = h.call(900);
  expect(r.block).toBe(true);
  await waitFor(() => h.sent.length === 1);
  expect(h.sent[0].details.exitCode).toBe(0);
});

it("R9 shutdown leaves no running relay job or child process", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "relay-"));
  const h = harness(cwd);
  const r = h.call(3600, "bash", {});
  void r;
  const store = createJobStore(runDir(cwd));
  store.load();
  const job = store.all().find((j) => j.status === "running")!;
  expect(job).toBeDefined();
  h.shutdown();
  await waitFor(() => { try { process.kill(job.pid, 0); return false; } catch { return true; } }, 5000);
  expect(() => process.kill(job.pid, 0)).toThrow();
  store.load();
  expect(store.get(job.id)?.status).not.toBe("running");
  const mon = createMonitor();
  expect(mon.pending()).toBe(0);
});

it("R10 fifty backgrounded jobs leave no accumulated monitor state", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "relay-"));
  const h = harness(cwd);
  let woke = 0;
  for (let i = 0; i < 50; i++) {
    if (h.call(900)) woke++;
  }
  expect(woke).toBe(50);
  await waitFor(() => h.sent.length >= 50, 20000);
  expect(h.sent.length).toBeGreaterThanOrEqual(50);
  const store = createJobStore(runDir(cwd));
  store.load();
  expect(store.all().filter((j) => j.status === "running")).toHaveLength(0);
  expect(createMonitor().pending()).toBe(0);
  expect(existsSync(runDir(cwd))).toBe(true);
}, 40_000);

it("R7 relay-bg and vigil-todo coexist; the relay job is visible to vigil-todo", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "relay-"));
  const h = harness(cwd);
  const r = h.call(900);
  const jobId = /bg_[a-z0-9]+/.exec(r.reason)![0];
  const tools = new Map<string, any>();
  const vHandlers = new Map<string, any>();
  const branch: any[] = [{ type: "custom", customType: "rpiv-todo-state", data: { action: "snapshot", params: {}, tasks: [], nextId: 1, counters: { turnsUsed: 0, wakeWatermark: 0, renudgeBudget: 0 } } }];
  const vApi: any = {
    on: (n: string, f: any) => { const l = vHandlers.get(n) ?? []; l.push(f); vHandlers.set(n, l); return () => {}; },
    registerTool: (d: any) => tools.set(d.name, d),
    registerCommand: () => {}, registerShortcut: () => {},
    appendEntry: (t: string, d: any) => branch.push({ type: "custom", customType: t, data: d }),
    getAllTools: () => [{ name: "todo", sourceInfo: { source: "pi-kit" } }],
    getSettings: () => ({}), sendMessage: () => {},
  };
  vigilTodo(vApi);
  const vCtx: any = {
    cwd, hasUI: false, mode: "text", isIdle: () => true, abort: () => {},
    ui: { notify: () => {}, setWidget: () => {}, setStatus: () => {} },
    executeTool: async () => ({ isError: false, result: { content: [], details: {}, structuredContent: { exit_code: 0 } } }),
    sessionManager: { getSessionId: () => "S", getCwd: () => cwd, getBranch: () => branch, getSessionDir: () => join(cwd, ".s") },
  };
  await vHandlers.get("session_start")![0]({ type: "session_start", reason: "startup" }, vCtx);
  expect([...tools.keys()].sort()).toEqual(["bg_kill", "bg_list", "bg_run", "todo"]);
  const list = await tools.get("bg_list").execute("t", {}, undefined, undefined, vCtx);
  expect(list.content[0].text).toContain(jobId);
});

it("R4b a failing background command wakes with its exit code and no success claim", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "relay-"));
  const h = harness(cwd);
  const input: any = { command: "exit 3", timeout: 900 };
  expect(h.handlers.get("tool_call")![0]({ toolName: "bash", input }, { cwd }).block).toBe(true);
  await waitFor(() => h.sent.length === 1);
  expect(h.sent[0].content).toContain("exit 3");
  expect(h.sent[0].content).not.toContain("✓ exit 0");
});

it("R2b empty commands and spawn failures fall back to the original bash call", () => {
  const cwd = mkdtempSync(join(tmpdir(), "relay-"));
  const h = harness(cwd);
  expect(h.handlers.get("tool_call")![0]({ toolName: "bash", input: { command: "  ", timeout: 900 } }, { cwd })).toBeUndefined();
  // Point the session at a directory that disappears, so the shared spawn layer fails.
  const gone = mkdtempSync(join(tmpdir(), "relay-gone-"));
  h.handlers.get("session_start")![0]({ type: "session_start", reason: "startup" }, { cwd: gone });
  rmSync(gone, { recursive: true, force: true });
  expect(h.handlers.get("tool_call")![0]({ toolName: "bash", input: { command: "echo hi", timeout: 900 } }, { cwd: gone })).toBeUndefined();
});

it("R5b a throwing wake channel does not break the job lifecycle", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "relay-"));
  const handlers = new Map<string, any>();
  const api: any = {
    on: (n: string, f: any) => { const l = handlers.get(n) ?? []; l.push(f); handlers.set(n, l); return () => {}; },
    getSettings: () => ({}),
    sendMessage: () => { throw new Error("channel down"); },
  };
  relayBg(api);
  handlers.get("session_start")![0]({ type: "session_start", reason: "startup" }, { cwd });
  const r = handlers.get("tool_call")![0]({ toolName: "bash", input: { command: "echo ok", timeout: 900 } }, { cwd });
  expect(r.block).toBe(true);
  await sleep(600);
  const store = createJobStore(runDir(cwd));
  store.load();
  expect(store.all().some((j) => j.status === "completed")).toBe(true);
});

it("R9b shutdown skips finished jobs and tolerates missing records", () => {
  const cwd = mkdtempSync(join(tmpdir(), "relay-"));
  const h = harness(cwd);
  h.call(900);
  h.shutdown();                                  // one job may already be finished: no throw
  h.shutdown();                                  // second shutdown: nothing left to do
  const store = createJobStore(runDir(cwd));
  store.load();
  expect(store.all().every((j) => j.status !== "running")).toBe(true);
});

it("R8b a changed working directory is picked up from the tool context", () => {
  const cwd = mkdtempSync(join(tmpdir(), "relay-"));
  const h = harness(cwd);
  const other = mkdtempSync(join(tmpdir(), "relay2-"));
  const missing: any = { command: "echo hi" };
  h.handlers.get("tool_call")![0]({ toolName: "bash", input: missing }, { cwd: other });
  expect(missing.timeout).toBe(120);
  expect(existsSync(runDir(other))).toBe(true);
});

it("R2c non-string commands are left to pi", () => {
  const cwd = mkdtempSync(join(tmpdir(), "relay-"));
  const h = harness(cwd);
  expect(h.handlers.get("tool_call")![0]({ toolName: "bash", input: { command: 42, timeout: 900 } }, { cwd })).toBeUndefined();
});

it("R4c a silent command wakes without a log-tail block", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "relay-"));
  const h = harness(cwd);
  expect(h.handlers.get("tool_call")![0]({ toolName: "bash", input: { command: "true", timeout: 900 } }, { cwd }).block).toBe(true);
  await waitFor(() => h.sent.length === 1);
  expect(h.sent[0].content).toContain("✓ exit 0");
  expect(h.sent[0].content).not.toContain("log tail");
});

it("R1b the config file is read from XDG_CONFIG_HOME and can disable relay-bg", () => {
  const home = mkdtempSync(join(tmpdir(), "relay-home-"));
  mkdirSync(join(home, "pi-kit"), { recursive: true });
  writeFileSync(join(home, "pi-kit", "config.json"), JSON.stringify({ relayBg: { enabled: false } }));
  const old = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = home;
  try {
    const cwd = mkdtempSync(join(tmpdir(), "relay-"));
    const h = harness(cwd);
    const input: any = { command: "echo hi" };
    h.handlers.get("tool_call")![0]({ toolName: "bash", input }, { cwd });
    expect(input.timeout).toBeUndefined();
  } finally {
    if (old === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = old;
  }
});

it("R1c a throwing settings source falls back to defaults", () => {
  const cwd = mkdtempSync(join(tmpdir(), "relay-"));
  const handlers = new Map<string, any>();
  const api: any = {
    on: (n: string, f: any) => { const l = handlers.get(n) ?? []; l.push(f); handlers.set(n, l); return () => {}; },
    getSettings: () => { throw new Error("settings unavailable"); },
    sendMessage: () => {},
  };
  relayBg(api);
  handlers.get("session_start")![0]({ type: "session_start", reason: "startup" }, { cwd });
  const input: any = { command: "echo hi" };
  handlers.get("tool_call")![0]({ toolName: "bash", input }, { cwd });
  expect(input.timeout).toBe(120);
});

it("R4d an externally killed job wakes with an unknown exit code", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "relay-"));
  const h = harness(cwd);
  h.handlers.get("tool_call")![0]({ toolName: "bash", input: { command: "sleep 5", timeout: 900 } }, { cwd });
  const store = createJobStore(runDir(cwd));
  store.load();
  const job = store.all().find((j) => j.status === "running")!;
  process.kill(job.pid, "SIGKILL");
  await waitFor(() => h.sent.length === 1, 5000);
  expect(h.sent[0].content).toMatch(/✗ exit \?/);
});

it("R9c shutdown tolerates records that disappeared with a previous session", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "relay-"));
  const h = harness(cwd);
  h.handlers.get("tool_call")![0]({ toolName: "bash", input: { command: "sleep 5", timeout: 900 } }, { cwd });
  const other = mkdtempSync(join(tmpdir(), "relay-other-"));
  h.handlers.get("session_start")![0]({ type: "session_start", reason: "resume" }, { cwd: other });
  expect(() => h.shutdown()).not.toThrow();
});

it("R7b vigil's bg_list shows relay jobs too (one shared state)", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "relay-"));
  const h = harness(cwd);
  const r = h.call(900);
  const relayId = /bg_[a-z0-9]+/.exec(r.reason)![0];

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
  const vCtx: any = {
    cwd, hasUI: false, mode: "text", isIdle: () => true, abort: () => {},
    ui: { notify: () => {}, setWidget: () => {}, setStatus: () => {} },
    executeTool: async () => ({ isError: false, result: { content: [], details: {}, structuredContent: { exit_code: 0 } } }),
    sessionManager: { getSessionId: () => "S", getCwd: () => cwd, getBranch: () => branch, getSessionDir: () => join(cwd, ".s") },
  };
  await vh.get("session_start")![0]({ type: "session_start", reason: "startup" }, vCtx);
  // Vigil starts its own job as well, then lists: both must be visible.
  await tools.get("todo").execute("t", { action: "create", subject: "vigil work" }, undefined, undefined, vCtx);
  const started = await tools.get("bg_run").execute("t", { command: "true", task_id: 1 }, undefined, undefined, vCtx);
  const vigilId = /bg_[a-z0-9]+/.exec(started.content[0].text)![0];
  const list = await tools.get("bg_list").execute("t", {}, undefined, undefined, vCtx);
  expect(list.content[0].text).toContain(relayId);
  expect(list.content[0].text).toContain("(unbound)");      // relay job with taskId=None is listed, labelled
  expect(list.content[0].text).toContain(vigilId);
  // sharing only makes jobs visible: no vigil task was seeded for the relay job
  const lastSnap = (branch.filter((e: any) => e.customType === "rpiv-todo-state").at(-1))?.data;
  expect(lastSnap.tasks).toHaveLength(1);
});
