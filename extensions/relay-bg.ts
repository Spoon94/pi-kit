import { mkdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { killNow, requestKill } from "../src/shared/bg/kill.js";
import { spawnJob } from "../src/shared/bg/spawn.js";
import { runDir, type JobStore } from "../src/shared/bg/store.js";
import { flushShared, getSharedJobStore, onJobExit, releaseOwner, watchOwned } from "../src/shared/bg/service.js";
import type { Job } from "../src/shared/bg/types.js";
import { tailLines } from "../src/vigil-todo/lib/tail.js";
import { backgroundReason, decideBashCall, type BashInput } from "../src/relay-bg/intercept.js";
import { RELAY_DEFAULTS, resolveRelayConfig, type RelayConfig } from "../src/relay-bg/config.js";

const WAKE_TYPE = "relay-bg-wake";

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
  let jobs: JobStore = getSharedJobStore(dirFor(cwd));
  const owned = new Set<string>();
  let exitSub: (() => void) | undefined;
  let cfg: RelayConfig = RELAY_DEFAULTS;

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
    jobs.put(job);
    jobs.save();
    wake(job);
  };

  pi.on("session_start", (_event, ctx: ExtensionContext) => {
    cwd = ctx.cwd;
    jobs = getSharedJobStore(dirFor(cwd));
    exitSub?.();
    exitSub = onJobExit(dirFor(cwd), "relay-bg", onExit);
    reloadConfig();
  });

  pi.on("session_shutdown", () => {
    // No relay-owned process survives the session: cancel its chain and hard-kill the group.
    for (const id of [...owned]) {
      const job = jobs.get(id);
      if (!job) continue;
      if (job.status === "running") {
        requestKill(jobs, id, "self", Date.now());
        killNow(job.pid);
        jobs.put({ ...job, status: "killed", exitCode: null, exitCodeKnown: false, endedAt: Date.now() });
      }
    }
    jobs.save();
    exitSub?.();
    exitSub = undefined;
    flushShared(dirFor(cwd));
      releaseOwner(dirFor(cwd), "relay-bg");
    owned.clear();
  });

  pi.on("tool_call", (event, ctx: ExtensionContext) => {
    if (event.toolName !== "bash" || event.parentToolCallId) return undefined;
    if (ctx.cwd !== cwd) {
      cwd = ctx.cwd;
      mkdirSync(dirFor(cwd), { recursive: true });
      jobs = getSharedJobStore(dirFor(cwd));
      exitSub?.();
      exitSub = onJobExit(dirFor(cwd), "relay-bg", onExit);
    }
    reloadConfig();
    const input = event.input as BashInput;
    const decision = decideBashCall(input, cfg);
    if (decision.action === "pass") {
      if (decision.injectTimeout !== undefined && input.timeout === undefined) input.timeout = decision.injectTimeout;
      return undefined;
    }
    const command = typeof input.command === "string" ? input.command : "";
    if (!command.trim()) return undefined;
    const r = spawnJob({ command, cwd, sessionId: "relay-bg", owner: "relay-bg" }, dirFor(cwd), Date.now());
    if (!r.ok) return undefined;      // spawn failed: let pi run the original call instead of blocking
    jobs.put(r.job);
    jobs.save();
    watchOwned(dirFor(cwd), r.job, "relay-bg", r.child);
    owned.add(r.job.id);
    return {
      block: true,
      reason: backgroundReason({
        jobId: r.job.id, command, logPath: r.job.logPath, timeoutSeconds: decision.timeoutSeconds,
      }),
    };
  });
}
