import { expect, it } from "vitest";
import { RELAY_DEFAULTS, resolveRelayConfig } from "../../src/relay-bg/config.js";
import { backgroundReason, decideBashCall } from "../../src/relay-bg/intercept.js";

it("R1 config: defaults, file/settings chain, bounds and invalid values", () => {
  expect(resolveRelayConfig({}).thresholdSeconds).toBe(RELAY_DEFAULTS.thresholdSeconds);
  expect(resolveRelayConfig({ file: { relayBg: { enabled: false } } }).enabled).toBe(false);
  expect(resolveRelayConfig({ settings: { relayBg: { thresholdSeconds: 30 } } }).thresholdSeconds).toBe(30);
  expect(resolveRelayConfig({ file: { relayBg: { thresholdSeconds: 30 } }, settings: { relayBg: { thresholdSeconds: 900 } } }).thresholdSeconds).toBe(30);
  expect(resolveRelayConfig({ file: { relayBg: { thresholdSeconds: 29 } } }).thresholdSeconds).toBe(120);
  expect(resolveRelayConfig({ file: { relayBg: { defaultTimeoutSeconds: 90_000 } } }).defaultTimeoutSeconds).toBe(120);
  expect(resolveRelayConfig({ file: { relayBg: { enabled: "yes" } } }).enabled).toBe(true);
});

it("R2/R3 decision: inject, background and pass", () => {
  const cfg = { enabled: true, defaultTimeoutSeconds: 120, thresholdSeconds: 120 };
  expect((decideBashCall({ timeout: "x" }, cfg) as any).injectTimeout).toBe(120);   // invalid value -> default
  const inj = decideBashCall({}, cfg) as any;
  expect(inj.injectTimeout).toBe(120);
  expect(decideBashCall({ timeout: 121 }, cfg).action).toBe("background");
  expect(decideBashCall({ timeout: 120 }, cfg).action).toBe("pass");
  expect(decideBashCall({ timeout: 900 }, { ...cfg, enabled: false }).action).toBe("pass");
});

it("R2 reason tells the model the job id, log path and that a wake will arrive", () => {
  const reason = backgroundReason({ jobId: "bg_x", command: "sleep 900", logPath: "/tmp/bg-run/x/bg_x.log", timeoutSeconds: 900 });
  expect(reason).toContain("bg_x");
  expect(reason).toContain("/tmp/bg-run/x/bg_x.log");
  expect(reason).toContain("wake");
  expect(reason).toContain("Do not re-run");
});
