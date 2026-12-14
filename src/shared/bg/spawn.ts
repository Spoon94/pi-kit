import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { closeSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import type { Job } from "./types.js";

export interface SpawnRequest {
  command: string; label?: string; cwd: string; taskId?: number; sessionId?: string;
  rootId?: string; retryOf?: string; attempt?: number; staleReverifyOf?: string;
  fpStart?: string;
  /** Caller-provided clock so the job start and its task's inProgressSince come from one sample. */
  now?: number;
  owner?: Job["owner"];
  maxRetries?: number;
  reverify?: boolean;
  nonRetryableExitCodes?: number[];
}

export type SpawnResult =
  | { ok: true; job: Job; child: ChildProcess }
  | { ok: false; error: string };

const spawned = new Map<string, ChildProcess>();
export function takeChild(id: string): ChildProcess | undefined {
  const child = spawned.get(id);
  spawned.delete(id);
  return child;
}

export interface TrackDeps {
  put(job: Job): void;
  save(): void;
  watch(job: Job, onExit: (j: Job) => void): void;
  abandon(job: Job): void;
}

/** Post-spawn bookkeeping; if any step fails ⇒ abandon the child (caller kills it), leaving no orphan process (B3). */
export function trackSpawned(job: Job, onExit: (j: Job) => void, d: TrackDeps): { ok: true } | { ok: false; error: string } {
  try {
    d.put(job);
    d.save();
    d.watch(job, onExit);
    return { ok: true };
  } catch (e) {
    d.abandon(job);
    return { ok: false, error: `spawn bookkeeping failed: ${String(e)}` };
  }
}

export function readStartStamp(pid: number): string | undefined {
  try { return execFileSync("ps", ["-p", String(pid), "-o", "lstart="], { encoding: "utf8" }).trim() || undefined; }
  catch { return undefined; }
}

let seq = 0;
export const newJobId = (): string => `bg_${Date.now().toString(36)}${(seq++).toString(36)}`;

export interface JobRecordInput {
  id: string; command: string; cwd: string; logPath: string; pid: number;
  startedAt: number; startStamp?: string; label?: string;
  fpStart?: string; rootId?: string; retryOf?: string; attempt?: number; staleReverifyOf?: string;
  taskId?: number; sessionId?: string; owner?: Job["owner"];
  maxRetries?: number; reverify?: boolean; nonRetryableExitCodes?: number[];
}

/** Single Job constructor: spawned jobs and relay-bg takeovers must produce identical records. */
export function buildJobRecord(i: JobRecordInput): Job {
  return {
    id: i.id, label: i.label?.trim() || i.command.trim().slice(0, 50), command: i.command,
    logPath: i.logPath, cwd: i.cwd, pid: i.pid, status: "running",
    exitCode: null, exitCodeKnown: false, startedAt: i.startedAt, endedAt: null,
    startStamp: i.startStamp ?? readStartStamp(i.pid),
    fpStart: i.fpStart,
    fpVerdict: "unknown", interferers: [],
    rootId: i.rootId ?? i.id, retryOf: i.retryOf, attempt: i.attempt ?? 1,
    staleReverifyOf: i.staleReverifyOf,
    taskId: i.taskId, sessionId: i.sessionId, owner: i.owner,
    // Copied so a caller cannot mutate a stored record through its own array.
    maxRetries: i.maxRetries, reverify: i.reverify,
    nonRetryableExitCodes: i.nonRetryableExitCodes ? [...i.nonRetryableExitCodes] : undefined,
    evidenceApplied: false, notifyState: "pending",
  };
}

export function spawnJob(req: SpawnRequest, dir: string, now: number): SpawnResult {
  if (!req.command?.trim()) return { ok: false, error: "Command cannot be empty" };
  mkdirSync(dir, { recursive: true });
  const id = newJobId();
  const logPath = join(dir, `${id}.log`);
  let fd: number;
  try { fd = openSync(logPath, "w"); } catch (e) { return { ok: false, error: `log file: ${String(e)}` }; }
  try {
    const child = spawn("sh", ["-c", req.command], {
      cwd: req.cwd, detached: true, stdio: ["ignore", fd, fd], env: { ...process.env, PWD: req.cwd },
    });
    // Attach the async error immediately: failure paths like invalid cwd must not become unhandled events
    child.once("error", () => { /* monitor or caller owns semantics; this only prevents a crash */ });
    if (child.pid === undefined) return { ok: false, error: "spawn returned no pid" };
    const job = buildJobRecord({
      id, command: req.command, cwd: req.cwd, logPath, pid: child.pid,
      startedAt: req.now ?? now, label: req.label, fpStart: req.fpStart, rootId: req.rootId,
      retryOf: req.retryOf, attempt: req.attempt, staleReverifyOf: req.staleReverifyOf,
      taskId: req.taskId, sessionId: req.sessionId, owner: req.owner,
      maxRetries: req.maxRetries, reverify: req.reverify, nonRetryableExitCodes: req.nonRetryableExitCodes,
    });
    spawned.set(id, child);
    return { ok: true, job, child };
  } catch (e) { return { ok: false, error: `spawn failed: ${String(e)}` }; }
  finally { try { closeSync(fd); } catch { /* ignore */ } }
}
