import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, mkdirSync, openSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";
import { getShellConfig, type BashOperations } from "@earendil-works/pi-coding-agent";
import { killNow } from "../shared/bg/kill.js";
import { buildJobRecord, newJobId } from "../shared/bg/spawn.js";
import type { Job } from "../shared/bg/types.js";

/** 64 KiB of output stays in RAM; beyond that the sync-phase spill goes to the job log. */
const RAM_LIMIT = 64 * 1024;
/** Mirrors pi's waitForChildProcess: a detached descendant may hold the pipes open without writing. */
const PIPE_IDLE_GRACE_MS = 100;

/** Thrown from `exec` when the live child was handed to the background layer; the tool turns it into a normal result. */
export class RelayBackgroundedError extends Error {
  constructor(
    readonly job: Job,
    readonly elapsedSeconds: number,
    readonly timeoutSeconds?: number,
  ) {
    super(`relay-bg: ${job.id} moved to the background after ${elapsedSeconds}s`);
    this.name = "RelayBackgroundedError";
  }
}

export interface TakeoverDeps {
  /** Wall-clock sync threshold before the running process is promoted to a background job. */
  thresholdMs: () => number;
  dirFor: (cwd: string) => string;
  /** Register the live child with the shared job service (store + monitor + owner dispatch). */
  onTakeover: (dir: string, job: Job, child: ChildProcess, hardTimeoutMs?: number) => void;
  /** True once shutdown began: no takeover may promote a job during teardown. */
  isShuttingDown: () => boolean;
}

export interface RelayBashOperations extends BashOperations {
  /** Kill every sync-waiting child (shutdown / reload / cwd switch). Returns the reaped pids. */
  reapInFlight: (reason: string) => number[];
  inFlightCount: () => number;
}

export function createRelayBashOperations(deps: TakeoverDeps): RelayBashOperations {
  const inFlight = new Map<number, () => void>();

  const reapInFlight = (_reason: string): number[] => {
    const pids = [...inFlight.keys()];
    for (const cancel of [...inFlight.values()]) cancel();
    inFlight.clear();
    return pids;
  };

  return {
    reapInFlight,
    inFlightCount: () => inFlight.size,
    async exec(command, cwd, { onData, signal, timeout, env }) {
      if (signal?.aborted) throw new Error("aborted");
      const shell = getShellConfig();
      const commandFromStdin = shell.commandTransport === "stdin";
      const startedAt = Date.now();
      const child = spawn(shell.shell, commandFromStdin ? shell.args : [...shell.args, command], {
        cwd,
        detached: process.platform !== "win32",
        env: env ?? process.env,
        stdio: [commandFromStdin ? "pipe" : "ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      if (child.pid === undefined) throw new Error("relay-bg: spawn returned no pid");
      const pid = child.pid;
      wireStdin(child, commandFromStdin, command);
      child.once("error", () => { /* the exit promise below owns semantics; this only prevents a crash */ });

      const dir = deps.dirFor(cwd);
      const jobId = newJobId();
      const logPath = join(dir, `${jobId}.log`);
      let chunks: Buffer[] = [];
      let buffered = 0;
      let logFd: number | undefined;
      let handedOff = false;
      let done = false;

      const openLog = (): number => {
        if (logFd === undefined) {
          mkdirSync(dir, { recursive: true });
          logFd = openSync(logPath, "w");
        }
        return logFd;
      };
      const writeLog = (chunk: Buffer): void => {
        try { writeSync(openLog(), chunk); } catch { /* log write failure must not kill the tool call */ }
      };
      const spill = (): void => {
        if (logFd === undefined && chunks.length === 0) return;
        for (const c of chunks) writeLog(c);
        chunks = [];
        buffered = 0;
      };
      const closeLog = (): void => {
        if (logFd === undefined) return;
        try { closeSync(logFd); } catch { /* already closed */ }
        logFd = undefined;
      };
      const dropLog = (): void => {
        closeLog();
        try { unlinkSync(logPath); } catch { /* never created */ }
      };

      const failed = deferred<never>();
      const rejectOnce = failed.reject;

      const onChunk = (data: Buffer): void => {
        if (handedOff) { writeLog(data); return; }
        onData(data);
        // Buffer only while nothing has spilled yet: once a log fd exists every chunk must go
        // straight to it, and the buffered bytes must be replayed BEFORE the new chunk.
        if (logFd === undefined && buffered + data.length <= RAM_LIMIT) {
          chunks.push(data);
          buffered += data.length;
          return;
        }
        spill();
        writeLog(data);
      };
      child.stdout?.on("data", onChunk);
      child.stderr?.on("data", onChunk);

      const exited = waitForExit(child);

      const settleClean = async (): Promise<{ exitCode: number | null }> => {
        const { code, sig } = await exited;                 // the timer must stay armed until then
        done = true;
        clearTimeout(takeoverTimer);
        inFlight.delete(pid);
        signal?.removeEventListener("abort", onAbort);
        if (!handedOff) dropLog();                        // fast path leaves no temp log; a handed-off log is the job log
        if (signal?.aborted) throw new Error("aborted");
        return { exitCode: code ?? (sig ? 128 + (signalNumber(sig) ?? 0) : null) };
      };

      const takeoverTimer = setTimeout(() => {
        if (done || handedOff || deps.isShuttingDown()) return;
        handedOff = true;
        done = true;
        inFlight.delete(pid);
        signal?.removeEventListener("abort", onAbort);
        try {
          openLog();
          spill();
        } catch (e) {
          killNow(pid);
          dropLog();
          rejectOnce(new Error(`relay-bg: cannot open the takeover log: ${String(e)}`));
          return;
        }
        // Register the fd close BEFORE the monitor so the wake's tail read sees every byte.
        child.once("close", closeLog);
        const job = buildJobRecord({
          id: jobId, command, cwd, logPath, pid, startedAt,
          owner: "relay-bg", sessionId: "relay-bg",
        });
        const elapsedMs = Date.now() - startedAt;
        const hardTimeoutMs = timeout !== undefined ? Math.max(1, timeout * 1000 - elapsedMs) : undefined;
        try {
          deps.onTakeover(dir, job, child, hardTimeoutMs);
        } catch (e) {
          killNow(pid);
          dropLog();
          rejectOnce(new Error(`relay-bg: takeover bookkeeping failed: ${String(e)}`));
          return;
        }
        rejectOnce(new RelayBackgroundedError(job, Math.round(elapsedMs / 1000), timeout));
      }, Math.max(1, deps.thresholdMs()));

      const onAbort = (): void => {
        if (done || handedOff) return;
        done = true;
        clearTimeout(takeoverTimer);
        inFlight.delete(pid);
        killNow(pid);
        dropLog();
        rejectOnce(new Error("aborted"));
      };
      if (signal) {
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
      }

      inFlight.set(pid, onAbort);

      try {
        return await Promise.race([settleClean(), failed.promise]);
      } finally {
        clearTimeout(takeoverTimer);
        inFlight.delete(pid);
      }
    },
  };
}

const signalNumber = (sig: NodeJS.Signals): number | undefined => {
  const table: Partial<Record<NodeJS.Signals, number>> = { SIGHUP: 1, SIGINT: 2, SIGKILL: 9, SIGTERM: 15, SIGPIPE: 13 };
  return table[sig];
};

/** Legacy WSL bash takes the command on stdin instead of argv. */
export function wireStdin(child: ChildProcess, commandFromStdin: boolean, command: string): void {
  if (!commandFromStdin) return;
  child.stdin?.on("error", () => {});
  child.stdin?.end(command);
}

function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void; reject: (e: Error) => void } {
  let resolve!: (v: T) => void;
  let reject!: (e: Error) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

/** Resolve on `close`, or 100ms after `exit` when an inherited pipe stays open without writing. */
function waitForExit(child: ChildProcess): Promise<{ code: number | null; sig: NodeJS.Signals | null }> {
  return new Promise((resolve) => {
    let idle: NodeJS.Timeout | undefined;
    const finish = (code: number | null, sig: NodeJS.Signals | null): void => {
      if (idle) clearTimeout(idle);
      resolve({ code, sig });
    };
    child.once("close", (code, sig) => finish(code, sig));
    child.once("exit", (code, sig) => {
      idle = setTimeout(() => finish(code, sig), PIPE_IDLE_GRACE_MS);
      idle.unref?.();
    });
  });
}
