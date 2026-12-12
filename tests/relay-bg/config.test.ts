import { expect, it } from "vitest";
import { RELAY_DEFAULTS, resolveRelayConfig } from "../../src/relay-bg/config.js";
import { backgroundNotice, decideBashExecution } from "../../src/relay-bg/intercept.js";

it("R8 config: defaults, file/settings chain, bounds and invalid values", () => {
  expect(resolveRelayConfig({}).thresholdSeconds).toBe(RELAY_DEFAULTS.thresholdSeconds);
  expect(resolveRelayConfig({ file: { relayBg: { enabled: false } } }).enabled).toBe(false);
  expect(resolveRelayConfig({ settings: { relayBg: { thresholdSeconds: 30 } } }).thresholdSeconds).toBe(30);
  expect(resolveRelayConfig({ file: { relayBg: { thresholdSeconds: 30 } }, settings: { relayBg: { thresholdSeconds: 900 } } }).thresholdSeconds).toBe(30);
  expect(resolveRelayConfig({ file: { relayBg: { thresholdSeconds: 29 } } }).thresholdSeconds).toBe(120);
  expect(resolveRelayConfig({ file: { relayBg: { defaultTimeoutSeconds: 90_000 } } }).defaultTimeoutSeconds).toBe(120);
  expect(resolveRelayConfig({ file: { relayBg: { enabled: "yes" } } }).enabled).toBe(true);
});

it("R6/R1 routing: short timeouts stay native, long or missing timeouts take over", () => {
  const cfg = { enabled: true, defaultTimeoutSeconds: 120, thresholdSeconds: 120 };
  expect(decideBashExecution({ timeout: 30 }, cfg)).toEqual({ mode: "native" });
  expect(decideBashExecution({ timeout: 120 }, cfg)).toEqual({ mode: "native" });
  expect(decideBashExecution({ timeout: 300 }, cfg)).toEqual({ mode: "takeover", hardTimeoutSeconds: 300 });
  expect(decideBashExecution({}, cfg)).toEqual({ mode: "takeover", hardTimeoutSeconds: undefined });
  expect(decideBashExecution({ timeout: 900 }, { ...cfg, enabled: false })).toEqual({ mode: "native" });
  expect(decideBashExecution({ timeout: 900, isNested: true }, cfg)).toEqual({ mode: "native" });
  expect(decideBashExecution({ timeout: "x" }, cfg)).toEqual({ mode: "takeover", hardTimeoutSeconds: undefined });
});

it("the background notice names the job, pid, log and the hard deadline", () => {
  const text = backgroundNotice({
    jobId: "bg_x", pid: 4242, command: "sleep 900", logPath: "/tmp/bg-run/x/bg_x.log",
    elapsedSeconds: 120, timeoutSeconds: 300,
  });
  expect(text).toContain("bg_x");
  expect(text).toContain("4242");
  expect(text).toContain("/tmp/bg-run/x/bg_x.log");
  expect(text).toContain("still running after 120s");
  expect(text).toContain("Hard deadline: 300s");
  expect(text).toContain("Do not re-run it");
});
