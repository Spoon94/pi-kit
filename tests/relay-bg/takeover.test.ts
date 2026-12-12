import { mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { killNow } from "../../src/shared/bg/kill.js";
import type { Job } from "../../src/shared/bg/types.js";
import { RelayBackgroundedError, createRelayBashOperations, wireStdin } from "../../src/relay-bg/takeover.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const dir = () => mkdtempSync(join(tmpdir(), "relay-tk-"));
const tracked = new Set<number>();
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };

/** Hard gate (R-clean-1): every test cleans its own processes, even on failure. */
afterEach(async () => {
  for (const pid of tracked) killNow(pid);
  await sleep(50);
  for (const pid of tracked) expect(alive(pid)).toBe(false);
  tracked.clear();
});

const mkOps = (over: Partial<Parameters<typeof createRelayBashOperations>[0]> & { threshold?: number } = {}) => {
  const taken: Array<{ dir: string; job: Job; hardTimeoutMs?: number }> = [];
  let shuttingDown = false;
  const ops = createRelayBashOperations({
    thresholdMs: () => over.threshold ?? 200,
    dirFor: (c) => c,
    isShuttingDown: () => shuttingDown,
    onTakeover: (d, job, _child, hardTimeoutMs) => {
      tracked.add(job.pid);
      taken.push({ dir: d, job, hardTimeoutMs });
      const child = _child;
      child.once("close", () => { /* monitor is stubbed in unit tests */ });
    },
    ...over,
  });
  // Count "job completions" for assertions without depending on the monitor.
  const waitExit = async (job: Job, ms = 8000): Promise<void> => {
    const end = Date.now() + ms;
    while (Date.now() < end) { if (!alive(job.pid)) return; await sleep(20); }
  };
  return { ops, taken, waitExit, setShuttingDown: (v: boolean) => { shuttingDown = v; } };
};

it("R12c output stays byte-exact across two 64 KiB spill boundaries and the takeover", async () => {
  const d = dir();
  const { ops, waitExit } = mkOps({ threshold: 400 });
  // HEAD -> 70000 x A -> MID1 -> 70000 x B -> MID2 -> (sleep past the threshold) -> TAIL
  const command = `printf 'HEAD\\n'; head -c 70000 /dev/zero | tr '\\0' 'A'; printf '\\nMID1\\n'; `
    + `head -c 70000 /dev/zero | tr '\\0' 'B'; printf '\\nMID2\\n'; sleep 0.7; printf 'TAIL\\n'`;
  const err = await ops.exec(command, d, { onData: () => {} }).then(() => undefined, (e) => e);
  const job = (err as RelayBackgroundedError).job;
  await waitExit(job);
  const log = readFileSync(job.logPath, "utf8");
  // Any reordering (new chunk before the replay, or post-spill bytes re-buffered) breaks equality.
  expect(log).toBe(`HEAD\n${"A".repeat(70000)}\nMID1\n${"B".repeat(70000)}\nMID2\nTAIL\n`);
});

it("R1b a fast command creates no log file and returns its exit code", async () => {
  const d = dir();
  const { ops, taken } = mkOps();
  let out = "";
  const r = await ops.exec("echo hello", d, { onData: (b) => { out += b.toString(); } });
  expect(r.exitCode).toBe(0);
  expect(out).toContain("hello");
  expect(taken).toHaveLength(0);
  expect(readdirSync(d).filter((f) => f.endsWith(".log"))).toEqual([]);
  expect(ops.inFlightCount()).toBe(0);
});

it("R3 the live process keeps its pid across the takeover", async () => {
  const d = dir();
  const { ops, taken, waitExit } = mkOps();
  let out = "";
  const err = await ops.exec("echo $$; sleep 0.6; echo $$", d, { onData: (b) => { out += b.toString(); } })
    .then(() => undefined, (e) => e);
  expect(err).toBeInstanceOf(RelayBackgroundedError);
  const job = (err as RelayBackgroundedError).job;
  expect(taken[0].job.pid).toBe(job.pid);
  expect(out.trim()).toBe(String(job.pid));                  // pre-takeover output streamed to the tool
  await waitExit(job);
  const log = readFileSync(job.logPath, "utf8").trim().split("\n");
  // Same shell pid before and after the takeover: the process was never restarted.
  expect(log).toEqual([String(job.pid), String(job.pid)]);
  expect(ops.inFlightCount()).toBe(0);
});

it("R4 a non-idempotent command is never re-run", async () => {
  const d = dir();
  const marker = join(d, "marker.txt");
  const { ops, waitExit } = mkOps();
  const err = await ops.exec(`echo start >> ${marker}; sleep 0.5; echo end >> ${marker}`, d, { onData: () => {} })
    .then(() => undefined, (e) => e);
  const job = (err as RelayBackgroundedError).job;
  await waitExit(job);
  expect(readFileSync(marker, "utf8")).toBe("start\nend\n");  // "start" exactly once
});

it("R7 the hard deadline kills the backgrounded process group and leaves no pid", async () => {
  const d = dir();
  const { ops, taken, waitExit } = mkOps();
  const err = await ops.exec("sleep 10", d, { onData: () => {}, timeout: 1 })
    .then(() => undefined, (e) => e);
  const job = (err as RelayBackgroundedError).job;
  expect(taken[0].hardTimeoutMs).toBeGreaterThan(500);
  expect(taken[0].hardTimeoutMs).toBeLessThanOrEqual(1000);
  // Emulate the extension's hard timer.
  const t = setTimeout(() => killNow(job.pid), taken[0].hardTimeoutMs);
  await waitExit(job, 4000);
  clearTimeout(t);
  expect(alive(job.pid)).toBe(false);
});

it("R10 aborting during the sync phase kills the child and creates no job", async () => {
  const d = dir();
  const { ops, taken } = mkOps();
  const ac = new AbortController();
  const p = ops.exec("sleep 5", d, { onData: () => {}, signal: ac.signal }).then(() => "resolved", (e) => e);
  await sleep(60);
  expect(ops.inFlightCount()).toBe(1);
  ac.abort();
  const err = await p;
  expect((err as Error).message).toBe("aborted");
  await sleep(100);
  expect(taken).toHaveLength(0);
  expect(ops.inFlightCount()).toBe(0);
});

it("R11a shutdown during the sync wait reaps the child and cancels the takeover", async () => {
  const d = dir();
  const { ops, taken, setShuttingDown } = mkOps({ threshold: 500 });
  const p = ops.exec("sleep 5", d, { onData: () => {} }).then(() => "resolved", (e) => e);
  await sleep(60);
  setShuttingDown(true);
  const pids = ops.reapInFlight("shutdown");
  expect(pids).toHaveLength(1);
  await p;
  await sleep(300);
  expect(taken).toHaveLength(0);                            // no late promotion after shutdown
  for (const pid of pids) expect(alive(pid)).toBe(false);
});

it("R12b noisy output spills past 64 KiB and the temp log is removed when the command still exits early", async () => {
  const d = dir();
  const { ops, taken } = mkOps({ threshold: 2000 });
  const r = await ops.exec("head -c 200000 /dev/zero | tr '\\0' 'x'", d, { onData: () => {} });
  expect(r.exitCode).toBe(0);
  expect(taken).toHaveLength(0);
  const leftovers = require("node:fs").readdirSync(d).filter((f: string) => f.endsWith(".log"));
  expect(leftovers).toEqual([]);                            // spill file cleaned up
});

it("R7b a synchronously failing command reports its exit code without creating a job", async () => {
  const d = dir();
  const { ops, taken } = mkOps();
  const r = await ops.exec("exit 3", d, { onData: () => {} });
  expect(r.exitCode).toBe(3);
  expect(taken).toHaveLength(0);
  expect(statSync(d).isDirectory()).toBe(true);
});

it("R-clean legacy stdin transport wiring is a no-op on argv shells", () => {
  const fake: any = { stdin: { on: (_e: string, _f: any) => { fake.listener = true; }, end: (c: string) => { fake.sent = c; } } };
  wireStdin(fake, false, "echo hi");
  expect(fake.sent).toBeUndefined();
  wireStdin(fake, true, "echo hi");
  expect(fake.sent).toBe("echo hi");
  expect(fake.listener).toBe(true);
});

const pidOf = async (execPromise: Promise<unknown>, out: { text: string }): Promise<number> => {
  const end = Date.now() + 2000;
  while (Date.now() < end && !/\d+/.test(out.text)) await sleep(20);
  const pid = Number(out.text.trim().split("\n")[0]);
  tracked.add(pid);
  await execPromise;
  return pid;
};

it("R11/R11c a failed takeover log open kills the child and rejects instead of leaking", async () => {
  const d = dir();
  const blocker = join(d, "blocker");
  writeFileSync(blocker, "x");
  const { ops, taken } = mkOps({ dirFor: () => join(blocker, "nested") });   // mkdirSync fails: ENOTDIR
  const out = { text: "" };
  const p = ops.exec("echo $$; sleep 5", d, { onData: (b) => { out.text += b.toString(); } }).then(() => undefined, (e) => e);
  const pid = await pidOf(p as Promise<unknown>, out);
  const err = await p;
  expect(String(err)).toContain("cannot open the takeover log");
  expect(taken).toHaveLength(0);
  await sleep(150);
  expect(alive(pid)).toBe(false);                           // R-clean-2: the child is really gone
  expect(ops.inFlightCount()).toBe(0);
});

it("R11d a throw inside takeover bookkeeping kills the child and rejects", async () => {
  const d = dir();
  const { ops } = mkOps({
    onTakeover: () => { throw new Error("bookkeeping boom"); },
  });
  const out = { text: "" };
  const p = ops.exec("echo $$; sleep 5", d, { onData: (b) => { out.text += b.toString(); } }).then(() => undefined, (e) => e);
  const pid = await pidOf(p as Promise<unknown>, out);
  const err = await p;
  expect(String(err)).toContain("takeover bookkeeping failed");
  await sleep(150);
  expect(alive(pid)).toBe(false);
});

it("a notice without an explicit timeout omits the hard-deadline sentence", async () => {
  const { backgroundNotice } = await import("../../src/relay-bg/intercept.js");
  const text = backgroundNotice({ jobId: "bg_n", pid: 7, command: "x", logPath: "/tmp/x", elapsedSeconds: 120 });
  expect(text).toContain("still running after 120s");
  expect(text).not.toContain("Hard deadline");
});

it("R10b aborting after the takeover does not kill the backgrounded job", async () => {
  const d = dir();
  const { ops, waitExit } = mkOps();
  const ac = new AbortController();
  const err = await ops.exec("sleep 0.7; echo survived", d, { onData: () => {}, signal: ac.signal })
    .then(() => undefined, (e) => e);
  const job = (err as RelayBackgroundedError).job;
  ac.abort();                                               // late abort: the listener is already detached
  await sleep(120);
  expect(alive(job.pid)).toBe(true);
  await waitExit(job);
  expect(readFileSync(job.logPath, "utf8")).toContain("survived");
});

it("an already-aborted signal returns before spawning", async () => {
  const d = dir();
  const { ops } = mkOps();
  const ac = new AbortController();
  ac.abort();
  await expect(ops.exec("echo never", d, { onData: () => {}, signal: ac.signal })).rejects.toThrow("aborted");
});

it("a signal-terminated command maps to the 128+signal convention", async () => {
  const d = dir();
  const { ops } = mkOps({ threshold: 5000 });
  const r = await ops.exec("kill -TERM $$", d, { onData: () => {}, env: { ...process.env } });
  expect(r.exitCode).toBe(128 + 15);
  const r2 = await ops.exec("kill -USR2 $$", d, { onData: () => {} });
  expect(r2.exitCode).toBe(128);                            // unmapped signal still reports a failure code
});

it("shutdown just before the timer still settles the call cleanly instead of promoting it", async () => {
  const d = dir();
  const { ops, taken, setShuttingDown } = mkOps({ threshold: 300 });
  const p = ops.exec("sleep 0.5; echo late", d, { onData: () => {} });
  await sleep(150);
  setShuttingDown(true);                                    // timer fires while shutting down: no takeover
  const r = await p;
  expect(r.exitCode).toBe(0);
  expect(taken).toHaveLength(0);
});
