import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import vigilTodo from "../../../extensions/vigil-todo.js";
import { getVigilTodoApi } from "../../../src/vigil-todo/api.js";
import { emptyBoard } from "../../../src/vigil-todo/board/types.js";

const snapshot = () => ({
  type: "custom", customType: "rpiv-todo-state",
  data: { action: "snapshot", params: {}, tasks: [], nextId: 1, counters: emptyBoard().counters },
});

const harness = (cwd: string, executeTool?: (name: string, args: any) => Promise<any>) => {
  const handlers = new Map<string, any>();
  const commands = new Map<string, any>();
  const notes: string[] = [];
  const api: any = {
    on: (n: string, f: any) => { const l = handlers.get(n) ?? []; l.push(f); handlers.set(n, l); return () => {}; },
    registerTool: () => {},
    registerCommand: (n: string, o: any) => commands.set(n, o),
    registerShortcut: () => {},
    appendEntry: () => {},
    getAllTools: () => [{ name: "todo", sourceInfo: { source: "pi-kit" } }],
    getSettings: () => ({}),
    sendMessage: () => {},
  };
  const ctx: any = {
    cwd, hasUI: false, mode: "text", isIdle: () => true, abort: () => {},
    ui: { notify: (t: string) => notes.push(t), setWidget: () => {}, setStatus: () => {} },
    executeTool: executeTool ?? (async () => ({ isError: false, result: { content: [], details: {} } })),
    sessionManager: { getSessionId: () => "S", getSessionFile: () => join(cwd, "s.jsonl"), getCwd: () => cwd, getBranch: () => [snapshot()], getSessionDir: () => join(cwd, ".s") },
  };
  vigilTodo(api);
  const emit = (n: string, e: any, c: any = ctx) => (handlers.get(n) ?? []).reduce(async (p: any, f: any) => { await p; return f(e, c); }, Promise.resolve());
  return { api, ctx, handlers, commands, notes, emit };
};

it("verify through the API without a tool context fails cleanly", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "vigil-def-"));
  const h = harness(cwd);
  await h.emit("session_start", { type: "session_start", reason: "startup" });
  const vt = getVigilTodoApi()!;
  const created = await vt.createTask({ subject: "v", verify: { kind: "command", command: "true" } }, h.ctx);
  expect(created.ok).toBe(true);
  const r: any = await vt.todo({ action: "verify", id: (created as any).data.taskId }, h.ctx);
  expect(r.isError).toBe(true);                            // no toolCtx in an event-driven call
  await h.emit("session_shutdown", { type: "session_shutdown" });
});

it("a bash result without structuredContent reports no exit code", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "vigil-def-"));
  const h = harness(cwd, async () => ({ isError: false, result: { content: [], details: {} } }));
  await h.emit("session_start", { type: "session_start", reason: "startup" });
  const vt = getVigilTodoApi()!;
  const created = await vt.createTask({ subject: "v2", verify: { kind: "command", command: "true" } }, h.ctx);
  const r: any = await vt.todo({ action: "verify", id: (created as any).data.taskId }, h.ctx);
  expect(JSON.stringify(r)).toContain("unknown");
  await h.emit("session_shutdown", { type: "session_shutdown" });
});

it("/bg k with a missing id reports it instead of throwing", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "vigil-def-"));
  const h = harness(cwd);
  await h.emit("session_start", { type: "session_start", reason: "startup" });
  const bg = h.commands.get("bg");
  await bg.handler("k nope", h.ctx);
  await bg.handler("k", h.ctx);                            // no id at all
  expect(h.notes.join("\n")).toMatch(/not found|\(missing id\)/);
  await h.emit("session_shutdown", { type: "session_shutdown" });
});

it("before_agent_start tolerates a non-string appendSystemPrompt and a non-interactive input", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "vigil-def-"));
  const h = harness(cwd);
  await h.emit("session_start", { type: "session_start", reason: "startup" });
  await h.emit("before_agent_start", {
    type: "before_agent_start", messageType: "user", prompt: "hi", systemPrompt: "",
    systemPromptOptions: { appendSystemPrompt: 42 },
  });
  await h.emit("input", { type: "input", source: "extension", text: "x" });
  await h.emit("input", { type: "input", source: "keyboard", text: "x" });
  await h.emit("session_shutdown", { type: "session_shutdown" });
});

it("handlers fired after shutdown do not touch a dead session", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "vigil-def-"));
  const h = harness(cwd);
  await h.emit("session_start", { type: "session_start", reason: "startup" });
  await h.emit("session_shutdown", { type: "session_shutdown" });
  await expect(h.emit("agent_settled", { type: "agent_settled" })).resolves.toBeUndefined();
  const vt = getVigilTodoApi();
  if (vt) expect((await vt.list({}, h.ctx)).ok).toBe(false);   // disposed handles refuse
});
