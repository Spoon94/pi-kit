import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { autofillJob, type AutofillDeps } from "../../../src/vigil-todo/bind/autofill.js";
import { createBoardStore } from "../../../src/vigil-todo/board/store.js";
import { emptyBoard, type Task } from "../../../src/vigil-todo/board/types.js";
import { createJobStore } from "../../../src/shared/bg/store.js";
import type { Job } from "../../../src/shared/bg/types.js";
import { DEFAULTS } from "../../../src/vigil-todo/lib/config.js";
import { activeTaskRoots } from "../../../src/vigil-todo/bind/chains.js";
import { sweepRespawns } from "../../../src/vigil-todo/bind/sweep.js";
import { finalizeAndProject } from "../../../src/vigil-todo/bind/finalize.js";
import { composeWake } from "../../../src/vigil-todo/wake/compose.js";

let deps: AutofillDeps;
let boards: ReturnType<typeof createBoardStore>;
let jobs: ReturnType<typeof createJobStore>;
const task = (o: Partial<Task> = {}): Task => ({ id: 1, subject: "t", status: "in_progress", inProgressSince: 50, jobs: ["A"], ...o });
const job = (o: Partial<Job> = {}): Job => ({
  id: "A", label: "a", command: "npm test", logPath: "/tmp/a.log", cwd: "/tmp", pid: 1,
  status: "completed", exitCode: 0, exitCodeKnown: true, startedAt: 100, endedAt: 200,
  fpStart: "X", fpEnd: "X", fpVerdict: "unknown", interferers: [],
  rootId: "A", attempt: 1, taskId: 1, sessionId: "S", evidenceApplied: false, notifyState: "pending", ...o,
});

beforeEach(() => {
  boards = createBoardStore(); jobs = createJobStore(mkdtempSync(join(tmpdir(), "{{SECRET_dzs7b2he}}")));
  const b = emptyBoard(); b.tasks = [task()]; b.nextId = 2; boards.commit("S", b);
  deps = { boards, jobs, cfg: DEFAULTS, now: 300, sessionId: "S", respawn: () => ({ ok: true }), notify: () => {}, kill: () => {} };
});

describe("per-job retry policy (Q1/Q2)", () => {
  const failed = (o: Partial<Job> = {}): Job => job({ status: "failed", exitCode: 1, endedAt: 200, ...o });
  const reset = (): void => {
    boards = createBoardStore(); jobs = createJobStore(mkdtempSync(join(tmpdir(), "vigil-af-")));
    const b = emptyBoard(); b.tasks = [task()]; b.nextId = 2; boards.commit("S", b);
    deps = { boards, jobs, cfg: DEFAULTS, now: 300, sessionId: "S", respawn: () => ({ ok: true }), notify: () => {}, kill: () => {} };
  };
  const taskRow = () => boards.get("S").tasks[0];

  it("Q1 retries:0 parks a non-zero exit immediately, with no backoff and an external wake", () => {
    jobs.put(failed({ maxRetries: 0 }));
    const r = autofillJob("A", deps);
    expect(r.action).toBe("parked");
    expect(r.reason).toContain("failed after 1 attempts");
    expect(jobs.get("A")?.retryAt).toBeUndefined();
    expect(taskRow().status).toBe("parked");
    expect(taskRow().park?.reason).toContain("failed after 1 attempts");
    expect(taskRow().evidence?.[0]?.trigger).toBeUndefined();       // evidence is not self-killed
  });

  it("Q1 retries:2 retries twice and parks on the third attempt", () => {
    jobs.put(failed({ maxRetries: 2, attempt: 1 }));
    expect(autofillJob("A", deps).action).toBe("retry");
    jobs.put(job({ id: "B", rootId: "A", retryOf: "A", attempt: 2, maxRetries: 2, status: "failed", exitCode: 1, taskId: 1, sessionId: "S" }));
    expect(autofillJob("B", deps).action).toBe("retry");
    jobs.put(job({ id: "C", rootId: "A", retryOf: "B", attempt: 3, maxRetries: 2, status: "failed", exitCode: 1, taskId: 1, sessionId: "S" }));
    const r = autofillJob("C", deps);
    expect(r.action).toBe("parked");
    expect(r.reason).toContain("failed after 3 attempts");
  });

  it("Q2 a per-job terminal code parks at once; other codes still retry", () => {
    jobs.put(failed({ nonRetryableExitCodes: [10], exitCode: 10 }));
    const r = autofillJob("A", deps);
    expect(r.action).toBe("parked");
    expect(r.reason).toContain("terminal exit 10");
    expect(jobs.get("A")?.retryAt).toBeUndefined();

    reset();
    jobs.put(failed({ nonRetryableExitCodes: [10], exitCode: 1 }));
    expect(autofillJob("A", deps).action).toBe("retry");            // 1 is not terminal for this chain
  });

  it("Q2 the global default makes 127 terminal, and a per-job [] opts out", () => {
    jobs.put(failed({ exitCode: 127 }));
    expect(autofillJob("A", deps).reason).toContain("terminal exit 127");
    reset();
    jobs.put(failed({ exitCode: 127, nonRetryableExitCodes: [] }));
    expect(autofillJob("A", deps).action).toBe("retry");            // [] replaces the global list
  });
});

describe("success path", () => {
  it("fresh + valid evidence → automatically completed (F4)", () => {
    jobs.put(job());
    expect(autofillJob("A", deps).action).toBe("completed");
    expect(boards.get("S").tasks[0].status).toBe("completed");
  });
  it("unknown also completes automatically (F58)", () => {
    jobs.put(job({ fpEnd: "Y", interferers: ["B"] }));
    jobs.put(job({ id: "B", taskId: 2, rootId: "B", startedAt: 150, endedAt: 250, fpStart: "X", fpEnd: "Z" }));
    expect(autofillJob("A", deps).action).toBe("completed");
  });
  it("repeated calls write only one evidence record (F31)", () => {
    jobs.put(job());
    autofillJob("A", deps); autofillJob("A", deps);
    expect(boards.get("S").tasks[0].evidence).toHaveLength(1);
  });
});

describe("stale auto-reverify", () => {
  it("first stale triggers reverify without parking or completing (F64)", () => {
    jobs.put(job({ fpEnd: "Y", reverify: true }));            // §32: re-running job.command is opt-in
    const r = autofillJob("A", deps);
    expect(r.action).toBe("reverify");
    expect(boards.get("S").tasks[0].status).toBe("in_progress");
    expect(jobs.get("A")?.pendingReverify).toBe(true);
  });
  it("Q3 default (no task.verify, reverify omitted) records instead of re-running the command", () => {
    let calls = 0;
    deps.respawn = () => { calls++; return { ok: true }; };
    jobs.put(job({ fpEnd: "Y" }));
    const r = autofillJob("A", deps);
    expect(r.action).toBe("recorded");
    expect(calls).toBe(0);                                    // consumed command is never re-executed
    expect(boards.get("S").tasks[0].status).toBe("in_progress");
    expect(jobs.get("A")?.pendingReverify).toBeUndefined();
  });
  it("reverify runs task.verify.command when present (F68)", () => {
    const b = boards.get("S"); b.tasks[0].verify = { kind: "command", command: "npm run check" }; boards.commit("S", b);
    let cmd = "";
    deps.respawn = (req) => { cmd = req.command; return { ok: true }; };
    jobs.put(job({ fpEnd: "Y" }));
    autofillJob("A", deps);
    expect(cmd).toBe("npm run check");
  });
  it("reverify quota exhausted → parked (F20)", () => {
    jobs.put(job({ fpEnd: "Y", reverify: true }));
    jobs.put(job({ id: "R1", rootId: "A", retryOf: "A", staleReverifyOf: "A", fpEnd: "Z" }));
    expect(autofillJob("A", { ...deps, now: 400 }).action).toBe("parked");
  });
  it("reverify rejected by capacity → parked (F69)", () => {
    deps.respawn = () => ({ ok: false, error: "capacity" });
    jobs.put(job({ fpEnd: "Y", reverify: true }));
    const r = autofillJob("A", deps);
    expect(r.action).toBe("parked");
    expect(r.reason).toContain("slot");
  });
  it("Q3 reverify:true with no task.verify re-runs the job command", () => {
    let cmd = "";
    deps.respawn = (req) => { cmd = req.command; return { ok: true }; };
    jobs.put(job({ fpEnd: "Y", reverify: true }));
    expect(autofillJob("A", deps).action).toBe("reverify");
    expect(cmd).toBe("npm test");
  });
  it("Q3 reverify:false suppresses reverify even when task.verify is set", () => {
    const b = boards.get("S"); b.tasks[0].verify = { kind: "command", command: "npm run check" }; boards.commit("S", b);
    let calls = 0;
    deps.respawn = () => { calls++; return { ok: true }; };
    jobs.put(job({ fpEnd: "Y", reverify: false }));
    expect(autofillJob("A", deps).action).toBe("recorded");
    expect(calls).toBe(0);
    expect(boards.get("S").tasks[0].status).toBe("in_progress");
  });
  it("Q3 the reverify job inherits the policy and never doubles the 'reverify ' prefix", () => {
    const seen: any[] = [];
    deps.respawn = (req) => { seen.push(req); return { ok: true }; };
    jobs.put(job({ fpEnd: "Y", label: "reverify deploy", reverify: true, maxRetries: 0, nonRetryableExitCodes: [3] }));
    autofillJob("A", deps);
    expect(seen[0].label).toBe("reverify deploy");
    expect(seen[0].maxRetries).toBe(0);
    expect(seen[0].nonRetryableExitCodes).toEqual([3]);
  });

  it("a task with verifyChanged cannot auto-complete (F53)", () => {
    const b = boards.get("S"); b.tasks[0].verifyChanged = true; boards.commit("S", b);
    jobs.put(job());
    expect(autofillJob("A", deps).action).toBe("recorded");
    expect(boards.get("S").tasks[0].status).toBe("in_progress");
  });
});

describe("failure and termination", () => {
  it("failure before exhaustion → retry and write lastFailure (F16)", () => {
    jobs.put(job({ status: "failed", exitCode: 1 }));
    const r = autofillJob("A", deps);
    expect(r.action).toBe("retry");
    expect(boards.get("S").tasks[0].lastFailure?.exitCode).toBe(1);
  });
  it("5th failure still retries (6 total attempts)", () => {
    jobs.put(job({ status: "failed", exitCode: 1, attempt: 5 }));
    const r = autofillJob("A", deps);
    expect(r.action).toBe("retry");
    expect(jobs.get("A")?.retryAt).toBeGreaterThan(300);
  });
  it("only the 6th failure parks (exhausted)", () => {
    jobs.put(job({ status: "failed", exitCode: 1, attempt: 6 }));
    expect(autofillJob("A", deps).action).toBe("parked");
    expect(boards.get("S").tasks[0].status).toBe("parked");
  });
  it("killed does not write lastFailure (F50/F73)", () => {
    jobs.put(job({ status: "killed", exitCode: null, exitCodeKnown: false, kill: { requestedBy: "external", at: 250 } }));
    expect(autofillJob("A", deps).action).toBe("parked");
    expect(boards.get("S").tasks[0].lastFailure).toBeUndefined();
  });
  it("killing a running job does not retry and parks(killed) (F17)", () => {
    jobs.put(job({ status: "killed", exitCode: null, exitCodeKnown: false, kill: { requestedBy: "external", at: 250 } }));
    const r = autofillJob("A", deps);
    expect(r.action).toBe("parked");
    expect(jobs.get("A")?.retryAt).toBeUndefined();
    expect(boards.get("S").tasks[0].park?.reason).toBe("killed");
  });
  it("recovered known:false → parked, never completed (F5)", () => {
    jobs.put(job({ status: "failed", exitCode: null, exitCodeKnown: false }));
    expect(autofillJob("A", deps).action).toBe("parked");
    expect(boards.get("S").tasks[0].status).toBe("parked");
  });
});

describe("human-first (R2-5)", () => {
  it("when the task is already parked, record evidence only and keep its reason (F49)", () => {
    const b = boards.get("S");
    b.tasks[0].status = "parked";
    b.tasks[0].park = { reason: "my reason", at: 250, from: "in_progress" };
    boards.commit("S", b);
    jobs.put(job({ status: "killed", exitCode: null, exitCodeKnown: false, kill: { requestedBy: "self", at: 260 } }));
    expect(autofillJob("A", deps).action).toBe("recorded");
    expect(boards.get("S").tasks[0].park?.reason).toBe("my reason");
  });
  it("a non-owner session does not write another board (F84)", () => {
    jobs.put(job({ sessionId: "OTHER" }));
    expect(autofillJob("A", { ...deps, sessionId: "S" }).action).toBe("recorded");
    expect(boards.get("S").tasks[0].evidence ?? []).toHaveLength(0);
  });
  it("an out-of-bounds logPath is not read into lastFailure (MINOR #2)", () => {
    const dir = mkdtempSync(join(tmpdir(), "{{SECRET_dzs7b2he}}"));
    const secret = join(dir, "secret.txt");
    writeFileSync(secret, "TOPSECRET");
    jobs.put(job({ status: "failed", exitCode: 1, attempt: 6, logPath: secret }));
    autofillJob("A", deps);
    expect(boards.get("S").tasks[0].lastFailure?.note).toBeUndefined();
    expect(boards.get("S").tasks[0].park?.reason ?? "").not.toContain("TOPSECRET");
  });
  it("a failed job does not downgrade an already-completed task to parked (BLOCKER)", () => {
    const b = boards.get("S"); b.tasks[0].status = "completed"; boards.commit("S", b);
    jobs.put(job({ status: "failed", exitCode: 1 }));
    const r = autofillJob("A", deps);
    expect(r.action).toBe("recorded");
    expect(boards.get("S").tasks[0].status).toBe("completed");
    expect(boards.get("S").tasks[0].lastFailure).toBeUndefined();
    expect(jobs.get("A")?.retryAt).toBeUndefined();
  });
  it("a failed job does not retry or overwrite the reason of an already-parked task (BLOCKER)", () => {
    const b = boards.get("S");
    b.tasks[0].status = "parked";
    b.tasks[0].park = { reason: "manual", at: 250, from: "in_progress" };
    boards.commit("S", b);
    jobs.put(job({ status: "failed", exitCode: 1 }));
    const r = autofillJob("A", deps);
    expect(r.action).toBe("recorded");
    expect(boards.get("S").tasks[0].park?.reason).toBe("manual");
    expect(boards.get("S").tasks[0].lastFailure).toBeUndefined();
    expect(jobs.get("A")?.retryAt).toBeUndefined();
  });
  it("a stale job does not trigger reverify when the task is already parked (BLOCKER)", () => {
    const b = boards.get("S");
    b.tasks[0].status = "parked";
    b.tasks[0].park = { reason: "manual", at: 250, from: "in_progress" };
    boards.commit("S", b);
    let calls = 0;
    deps.respawn = () => { calls++; return { ok: true }; };
    jobs.put(job({ fpEnd: "Y" }));
    expect(autofillJob("A", deps).action).toBe("recorded");
    expect(calls).toBe(0);
    expect(boards.get("S").tasks[0].park?.reason).toBe("manual");
  });
});

describe("reverify branch boundedness (§5.2.1 / BLOCKER)", () => {
  const chain = (n: number, lastStale: boolean) => {
    const ids = Array.from({ length: n }, (_, i) => `a${i + 1}`);
    ids.forEach((id, i) => jobs.put(job({
      id, rootId: "R", retryOf: i ? ids[i - 1] : undefined, attempt: i + 1,
      status: i === n - 1 && lastStale ? "completed" : "failed",
      exitCode: i === n - 1 && lastStale ? 0 : 1,
      endedAt: 10 + i, fpStart: "X", fpEnd: i === n - 1 && lastStale ? "Y" : "Z",
      fpVerdict: i === n - 1 && lastStale ? "stale" : "unknown",
      taskId: 1, sessionId: "S",
      reverify: true,                                          // §32: keep the bound proof exercising reverify
    })));
    return ids;
  };

  it("a6 stale no longer triggers reverify without quota (BLOCKER)", () => {
    chain(6, true);
    let calls = 0;
    deps.respawn = () => { calls++; return { ok: true }; };
    const r = autofillJob("a6", deps);
    expect(r.action).toBe("parked");
    expect(calls).toBe(0);
  });

  it("a5 stale triggers reverify; a failed reverify can still retry (BLOCKER)", () => {
    const ids = chain(5, true);
    let calls = 0;
    deps.respawn = () => { calls++; return { ok: true }; };
    expect(autofillJob("a5", deps).action).toBe("reverify");
    expect(calls).toBe(1);
    jobs.put(job({
      id: "RV", rootId: "R", retryOf: "a5", staleReverifyOf: "a5", attempt: 5,
      status: "failed", exitCode: 1, endedAt: 20, taskId: 1, sessionId: "S",
    }));
    expect(ids).toHaveLength(5);
    expect(autofillJob("RV", deps).action).toBe("retry");
    expect(jobs.get("RV")?.retryAt).toBeDefined();
  });
});

describe("auto-park kills sibling chains (Q4/Q5)", () => {
  const rootB = (o: Partial<Job> = {}): Job => job({
    id: "B1", rootId: "B", label: "sibling", command: "sleep 10", status: "running",
    exitCode: null, exitCodeKnown: false, endedAt: null, taskId: 1, sessionId: "S", ...o,
  });

  it("Q4 a terminal exit kills the sibling chain but not the chain that triggered the park", () => {
    const killed: string[] = [];
    deps.kill = (id) => { killed.push(id); };
    jobs.put(job({ status: "failed", exitCode: 10, nonRetryableExitCodes: [10], endedAt: 250 }));
    jobs.put(rootB());
    const r = autofillJob("A", deps);
    expect(r.action).toBe("parked");
    expect(killed).toEqual(["B"]);                       // sibling only
    expect(killed).not.toContain("A");                   // self-kill would suppress the failure wake (R6-5)
    expect(jobs.get("B1")?.kill).toBeUndefined();        // the stub does not mutate; real kill is covered by Q9
    expect(boards.get("S").tasks[0].status).toBe("parked");
  });

  it("Q4 a backoff sibling (retryAt) is killed too; purged chains are ignored", () => {
    const killed: string[] = [];
    deps.kill = (id) => { killed.push(id); };
    jobs.put(job({ status: "failed", exitCode: 1, attempt: 6 }));   // exhausted ⇒ park
    jobs.put(rootB({ status: "failed", retryAt: 999 }));
    jobs.put(rootB({ id: "P1", rootId: "P", purged: true }));
    autofillJob("A", deps);
    expect(killed).toEqual(["B"]);
  });

  it("Q4 a failing reverify child must not self-kill its root (the root still looks active)", () => {
    // Real sequence: root A exits 0 with fp:stale → autofill spawns reverify child RV and sets
    // A.pendingReverify = true; RV fails before sweep clears that flag; a sibling B is running.
    const killed: string[] = [];
    deps.kill = (id) => { killed.push(id); };
    jobs.put(job({
      status: "completed", exitCode: 0, fpEnd: "Y", fpVerdict: "stale",
      pendingReverify: true, endedAt: 100, label: "deploy", maxRetries: 0,
    }));
    jobs.put(job({
      id: "RV", rootId: "A", retryOf: "A", staleReverifyOf: "A", attempt: 1, maxRetries: 0,
      status: "failed", exitCode: 1, exitCodeKnown: true, endedAt: 200, label: "reverify deploy",
      taskId: 1, sessionId: "S",
    }));
    jobs.put(rootB());
    const r = autofillJob("RV", deps);
    expect(r.action).toBe("parked");
    expect(killed).toEqual(["B"]);                        // sibling only
    expect(killed).not.toContain("A");                    // self-killing A would suppress RV's failure wake (R6-5)
    // A is genuinely active here (pendingReverify), which is exactly why the exclusion is required.
    expect(activeTaskRoots(1, jobs, "A")).not.toContain("A");
    expect(activeTaskRoots(1, jobs)).toContain("A");
  });

  it("Q5 a self kill while a sibling runs records instead of parking", () => {
    const killed: string[] = [];
    deps.kill = (id) => { killed.push(id); };
    jobs.put(job({ status: "killed", exitCode: null, exitCodeKnown: false, kill: { requestedBy: "self", at: 250 } }));
    jobs.put(rootB());
    const r = autofillJob("A", deps);
    expect(r.action).toBe("recorded");
    expect(boards.get("S").tasks[0].status).toBe("in_progress");
    expect(killed).toEqual([]);                          // the sibling keeps running
    expect(jobs.get("B1")?.kill).toBeUndefined();
  });

  it("Q5 a self kill with no sibling still parks the task", () => {
    const killed: string[] = [];
    deps.kill = (id) => { killed.push(id); };
    jobs.put(job({ status: "killed", exitCode: null, exitCodeKnown: false, kill: { requestedBy: "self", at: 250 } }));
    const r = autofillJob("A", deps);
    expect(r.action).toBe("parked");
    expect(r.reason).toBe("killed");
    expect(killed).toEqual([]);
  });

  it("Q5 an external kill parks and kills the running sibling", () => {
    const killed: string[] = [];
    deps.kill = (id) => { killed.push(id); };
    jobs.put(job({ status: "killed", exitCode: null, exitCodeKnown: false, kill: { requestedBy: "external", at: 250 } }));
    jobs.put(rootB());
    expect(autofillJob("A", deps).action).toBe("parked");
    expect(killed).toEqual(["B"]);
    expect(boards.get("S").tasks[0].status).toBe("parked");
  });

  it("Q5 an unknown exit code parks and kills the sibling", () => {
    const killed: string[] = [];
    deps.kill = (id) => { killed.push(id); };
    jobs.put(job({ status: "failed", exitCode: null, exitCodeKnown: false, endedAt: 250 }));
    jobs.put(rootB());
    expect(autofillJob("A", deps).action).toBe("parked");
    expect(killed).toEqual(["B"]);
  });
});

describe("U7/U8 autofill auto-park notice and failure result", () => {
  it("U7 a reverify slot failure is finalized as failed with the real reason, and notifies once", () => {
    const notes: string[] = [];
    deps.notify = (n) => { notes.push(n); };
    deps.respawn = () => ({ ok: false, error: "capacity" });
    jobs.put(job({ fpEnd: "Y", reverify: true, label: "deploy" }));
    const r = autofillJob("A", deps);
    expect(r.action).toBe("parked");
    expect(r.reason).toBe("no free slot for reverify");
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain("#1");
    expect(notes[0]).toContain("no free slot for reverify");
    expect(notes[0]).toContain("/todos");
    const root = jobs.get("A")!;
    expect(root.finalResult?.ok).toBe(false);                 // even though the job exited 0
    expect(root.finalResult?.note).toBe("no free slot for reverify");
    expect(root.finalResult?.trigger).toBe("external");
  });

  it("U8 halted boards and self-initiated kills emit no auto-park toast", () => {
    const notes: string[] = [];
    deps.notify = (n) => { notes.push(n); };
    const b = boards.get("S");
    b.counters = { ...b.counters, halted: true };
    boards.commit("S", b);
    jobs.put(job({ status: "failed", exitCode: 1, attempt: 6 }));
    autofillJob("A", deps);
    expect(notes).toHaveLength(0);

    boards.commit("S", { ...emptyBoard(), tasks: [{ id: 1, subject: "t", status: "in_progress", inProgressSince: 50, jobs: ["A"] }], nextId: 2 });
    jobs.put(job({ status: "killed", exitCode: null, exitCodeKnown: false, kill: { requestedBy: "self", at: 250 }, attempt: 1 }));
    autofillJob("A", deps);
    expect(notes).toHaveLength(0);
  });
});

describe("M1 stale reverify exit 0 with a pending root marker", () => {
  it("U7/M1 a stale reverify child exiting 0 parks, clears the reverify mission and wakes with the failure", () => {
    const notes: string[] = [];
    deps.notify = (n) => { notes.push(n); };
    jobs.put(job({ pendingReverify: true, fpVerdict: "stale", fpEnd: "Y" }));     // root still flagged
    jobs.put(job({ id: "RV", retryOf: "A", staleReverifyOf: "A", reverify: true,
      startedAt: 210, endedAt: 290, fpEnd: "Y" }));                              // exit 0 but stale
    const r = autofillJob("RV", deps);
    expect(r).toMatchObject({ action: "parked", reason: "workspace kept changing; evidence unverified" });
    expect(jobs.get("A")?.pendingReverify).toBe(false);                           // mission ended before finalize
    expect(jobs.get("A")?.finalResult).toMatchObject({
      ok: false, note: "workspace kept changing; evidence unverified", trigger: "external",
    });
    expect(notes).toHaveLength(1);

    // Same terminal fallback the extension runs after the exit: sweep clears any flag, then a last
    // successful exit tries to finalize. The chain is already finalized, so the failure reason wins.
    sweepRespawns({ ...deps, cfg: DEFAULTS, now: deps.now, sessionId: "S", isIdle: () => true } as never);
    finalizeAndProject("A", jobs, boards, "S", deps.now, "completed", true);
    expect(notes).toHaveLength(1);                                               // still one notice
    const wake = composeWake(["A"], boards.get("S"), jobs, DEFAULTS, undefined);
    expect(wake).toContain("✗ exit 0");
    expect(wake).toContain("workspace kept changing; evidence unverified");
    expect(wake).not.toContain("✓ exit 0");
  });
});
