import { expect, it } from "vitest";
import { apiKey, getApi, registerApi } from "../../../src/shared/api/registry.js";

it("P6 a stale token cannot unregister a newer handle", () => {
  const h1 = { n: 1 };
  const h2 = { n: 2 };
  const off1 = registerApi("registry-test", h1);
  registerApi("registry-test", h2);
  off1();
  expect(getApi<typeof h1>("registry-test")).toBe(h2);
});

it("P10 the naming convention is pi-kit.<ext>.api", () => {
  expect(apiKey("vigil-todo")).toBe(Symbol.for("pi-kit.vigil-todo.api"));
  expect(apiKey("relay-bg")).toBe(Symbol.for("pi-kit.relay-bg.api"));
});
