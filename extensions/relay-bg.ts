import { readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ChildProcess } from "node:child_process";
import {
  createBashToolDefinition, createLocalBashOperations,
  type ExtensionAPI, type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { killNow, requestKill } from "../src/shared/bg/kill.js";
import { runDir, type JobStore } from "../src/shared/bg/store.js";
import { flushShared, getSharedJobStore, onJobExit, releaseOwner, watchOwned } from "../src/shared/bg/service.js";
import type { Job } from "../src/shared/bg/types.js";
import { tailLines } from "../src/vigil-todo/lib/tail.js";
import { backgroundNotice, decideBashExecution } from "../src/relay-bg/intercept.js";
import { RELAY_DEFAULTS, resolveRelayConfig, type RelayConfig } from "../src/relay-bg/config.js";
import { RelayBackgroundedError, createRelayBashOperations } from "../src/relay-bg/takeover.js";

const WAKE_TYPE = "relay-bg-wake";
const NAME = "bash";

/** Same directory string for /tmp/... and /private/tmp/... (pi may hand either to the tool context). */
const dirFor = (cwd: string): string => {
  try { return runDir(realpathSync(cwd)); } catch { return runDir(cwd); }
};

const configFile = (): string => join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "pi-kit", "config.json");

const readFileConfig = (): unknown => {
  try {
    const path = configFile();
    statSync(path);
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
};

export default function relayBg(pi: ExtensionAPI): void {
  let cwd = process.cwd();
  let cfg: RelayConfig = RELAY_DEFAULTS;
  let shuttingDown = false;
  /** Every directory that ever had a relay job: keeps wakes flowing after a cwd switch. */
  const dirs = new Map<string, { jobs: JobStore; unsub: () => void }>();
  const owned = new Set<string>();
  const hardTimers = new Map<string, NodeJS.Timeout>();
  const nestedCalls = new Set<string>();

  const reloadConfig = (): void => {
    const settings = (() => {
      try { return pi.getSettings(); } catch { return {}; }
    })();
    cfg = resolveRelayConfig({ file: readFileConfig(), settings });
  };

  const wake = (job: Job): void => {
    const ok = job.exitCodeKnown && job.exitCode === 0;
    const tail = job.logPath ? tailLines(job.logPath, 10, 8192) : [];
    const text = `[relay-bg] ${job.id} ${ok ? "✓ exit 0" : job.status === "killed" ? "✗ killed" : `✗ exit ${job.exitCode ?? "?"}`}`
      + (tail.length ? `\n  log tail (last ${tail.length}):\n${tail.map((l) => `    ${l}`).join("\n")}` : "")
      + "\nNo action needed unless you want to inspect with bg_list.";
    try {
      pi.sendMessage(
        { customType: WAKE_TYPE, content: text, display: false, details: { jobId: job.id, exitCode: job.exitCode } },
        { deliverAs: "steer", triggerTurn: true },
      );
    } catch { /* wake is best effort; the job record remains for bg_list */ }
  };

  const onExit = (job: Job): void => {
    owned.delete(job.id);
    const timer = hardTimers.get(job.id);
    if (timer) { clearTimeout(timer); hardTimers.delete(job.id); }
    const store = dirs.get(dirFor(job.cwd))!.jobs;
    // A kill requested after the monitor captured this child (hard deadline, bg_kill) is only in the
    // store: merge it so the record and the wake report "killed" instead of a bare signal exit.
    const prev = store.get(job.id);
    const next: Job = prev?.kill && job.status !== "completed"
      ? { ...job, status: "killed", kill: prev.kill }
      : job;
    store.put(next);
    store.save();
    wake(next);
  };

  const trackDir = (dir: string): void => {
    if (dirs.has(dir)) return;
    const jobs = getSharedJobStore(dir);
    dirs.set(dir, { jobs, unsub: onJobExit(dir, "relay-bg", onExit) });
  };

  /** Take over the live child: same pid, one store record, monitor + optional hard deadline. */
  const onTakeover = (dir: string, job: Job, child: ChildProcess, hardTimeoutMs?: number): void => {
    trackDir(dir);
    const entry = dirs.get(dir)!;
    entry.jobs.put(job);
    entry.jobs.save();
    watchOwned(dir, job, "relay-bg", child);
    owned.add(job.id);
    if (hardTimeoutMs !== undefined) {
      const timer = setTimeout(() => {
        hardTimers.delete(job.id);
        if (!owned.has(job.id)) return;
        const store = dirs.get(dir)!.jobs;
        requestKill(store, job.id, "self", Date.now());
        killNow(job.pid);
      }, hardTimeoutMs);
      timer.unref?.();
      hardTimers.set(job.id, timer);
    }
  };

  // PI_KIT_RELAY_THRESHOLD_MS is a test-only hook (never documented as config): real-process tests
  // need a ~250ms threshold instead of the 30s config floor. Routing and the runtime timer must
  // agree on it, otherwise a test timeout would be classified by a different rule than it runs under.
  const thresholdMs = (): number =>
    Number(process.env.PI_KIT_RELAY_THRESHOLD_MS) || Math.max(1, cfg.thresholdSeconds * 1000);
  const effectiveCfg = (): RelayConfig => ({
    ...cfg, thresholdSeconds: process.env.PI_KIT_RELAY_THRESHOLD_MS ? thresholdMs() / 1000 : cfg.thresholdSeconds,
  });

  const ops = createRelayBashOperations({
    thresholdMs,
    dirFor,
    onTakeover,
    isShuttingDown: () => shuttingDown,
  });

  const nativeBash = createBashToolDefinition(cwd, { operations: createLocalBashOperations() });
  const relayBash = () => createBashToolDefinition(cwd, { operations: ops });

  pi.registerTool({
    ...nativeBash,
    async execute(toolCallId: string, params: any, signal: any, onUpdate: any, ctx: any) {
      const isNested = nestedCalls.delete(toolCallId);
      reloadConfig();
      if (ctx?.cwd && ctx.cwd !== cwd) {
        cwd = ctx.cwd;
        ops.reapInFlight("cwd-switch");           // no sync-waiting child may survive a directory switch
      }
      const plan = decideBashExecution({ timeout: params?.timeout, isNested }, effectiveCfg());
      if (plan.mode === "native" || shuttingDown) {
        return nativeBash.execute(toolCallId, params, signal, onUpdate, ctx);
      }
      try {
        return await relayBash().execute(toolCallId, params, signal, onUpdate, ctx);
      } catch (err) {
        if (!(err instanceof RelayBackgroundedError)) throw err;
        return {
          content: [{ type: "text" as const, text: backgroundNotice({
            jobId: err.job.id, pid: err.job.pid, command: err.job.command,
            logPath: err.job.logPath, elapsedSeconds: err.elapsedSeconds, timeoutSeconds: err.timeoutSeconds,
          }) }],
          details: { backgrounded: true, jobId: err.job.id, pid: err.job.pid, logPath: err.job.logPath },
        };
      }
    },
  } as any);

  pi.on("tool_call", (event: any, _ctx: any) => {
    if (event.toolName === NAME && event.parentToolCallId) nestedCalls.add(event.toolCallId);
    return undefined;
  });

  pi.on("tool_result", (event: any, _ctx: any) => {
    if (event.toolName === NAME) nestedCalls.delete(event.toolCallId);
  });

  pi.on("session_start", (_event: any, ctx: ExtensionContext) => {
    cwd = ctx.cwd;
    shuttingDown = false;
    trackDir(dirFor(cwd));
    reloadConfig();
  });

  pi.on("session_shutdown", (_event: any, _ctx: any) => {
    // Hard gate: no relay process and no `running` zombie may survive the session.
    shuttingDown = true;
    ops.reapInFlight("shutdown");
    for (const [id, timer] of hardTimers) { clearTimeout(timer); }
    hardTimers.clear();
    for (const id of [...owned]) {
      const store = [...dirs.values()].map((d) => d.jobs).find((s) => s.get(id)) ?? getSharedJobStore(dirFor(cwd));
      const job = store.get(id);
      if (!job) continue;
      if (job.status === "running") {
        requestKill(store, id, "self", Date.now());
        killNow(job.pid);
        store.put({ ...job, status: "killed", exitCode: null, exitCodeKnown: false, endedAt: Date.now() });
      }
    }
    for (const [dir, entry] of [...dirs]) {
      entry.jobs.save();
      entry.unsub();
      flushShared(dir);
      releaseOwner(dir, "relay-bg");
    }
    dirs.clear();
    owned.clear();
  });
}
