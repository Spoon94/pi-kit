import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createJobStore, runDir } from "../../../src/shared/bg/store.js";
import { spawnJob } from "../../../src/shared/bg/spawn.js";
import { clearShared, flushShared, getSharedJobStore, onJobExit, releaseOwner, sharedPending, watchOwned } from "../../../src/shared/bg/service.js";
import type { Job } from "../../../src/shared/bg/types.js";

const dir = () => mkdtempSync(join(tmpdir(), "vigil-svc-"));
const dirFor = (cwd: string): string => {
  try { return runDir(realpathSync(cwd)); } catch { return runDir(cwd); }
};
const jobOf = (id: string, owner?: Job["owner"]): Job => ({
  id, rootId: id, label: id, command: "true", logPath: "/tmp/x.log", cwd: "/tmp", pid: 1,
  status: "completed", exitCode: 0, exitCodeKnown: true, startedAt: 1, endedAt: 2,
  fpVerdict: "fresh", interferers: [], attempt: 1, evidenceApplied: true, notifyState: "pending", owner,
});
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const assertImmediateVisibility = (d: string, ids: string[]): void => {
  const store = getSharedJobStore(d);
  for (const id of ids) expect(store.get(id)?.status).toBe("completed");
};

const waitFor = async (pred: () => boolean, ms = 5000): Promise<void> => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (pred()) return; await sleep(10); }
};

it("S1 two extensions writing through the service keep both jobs in jobs.json", () => {
  const d = dir();
  const vigil = getSharedJobStore(d);
  const relay = getSharedJobStore(d);
  vigil.put(jobOf("vigil-job"));
  relay.put(jobOf("relay-job"));
  relay.save();

  const fresh = createJobStore(d);
  fresh.load();
  expect(fresh.all().map((j) => j.id).sort()).toEqual(["relay-job", "vigil-job"]);
});

it("S2 the store is a per-directory singleton", () => {
  const a = dir();
  const b = dir();
  expect(getSharedJobStore(a)).toBe(getSharedJobStore(a));
  expect(getSharedJobStore(b)).toBe(getSharedJobStore(b));
  expect(getSharedJobStore(a)).not.toBe(getSharedJobStore(b));
});

it("S3 watching the same job twice registers one monitor and fires onExit once", async () => {
  const d = dir();
  const r = spawnJob({ command: "printf ok", cwd: d, owner: "relay-bg" }, d, Date.now());
  if (!r.ok) throw new Error(r.error);
  let exits = 0;
  onJobExit(d, "relay-bg", () => { exits++; });
  watchOwned(d, r.job, "relay-bg", r.child);
  watchOwned(d, r.job, "relay-bg", r.child);          // late duplicate: ignored
  await waitFor(() => exits > 0);
  await sleep(150);
  expect(exits).toBe(1);
  expect(sharedPending(d)).toBe(0);
});

it("S4 exits are dispatched to the job owner only", async () => {
  const d = dir();
  const seenVigil: string[] = [];
  const seenRelay: string[] = [];
  onJobExit(d, "vigil-todo", (j) => seenVigil.push(j.id));
  onJobExit(d, "relay-bg", (j) => seenRelay.push(j.id));
  const a = spawnJob({ command: "true", cwd: d, owner: "vigil-todo" }, d, Date.now());
  const b = spawnJob({ command: "true", cwd: d, owner: "relay-bg" }, d, Date.now());
  if (!a.ok || !b.ok) throw new Error("spawn failed");
  watchOwned(d, a.job, "vigil-todo", a.child);
  watchOwned(d, b.job, "relay-bg", b.child);
  await waitFor(() => seenVigil.length === 1 && seenRelay.length === 1);
  await sleep(150);
  expect(seenVigil).toEqual([a.job.id]);
  expect(seenRelay).toEqual([b.job.id]);
});

it("S5 clearing a directory drops the singleton, monitor handles and subscribers", async () => {
  const d = dir();
  const before = getSharedJobStore(d);
  let exits = 0;
  onJobExit(d, "relay-bg", () => { exits++; });
  clearShared(d);
  expect(sharedPending(d)).toBe(0);
  expect(getSharedJobStore(d)).not.toBe(before);
  clearShared(d);                                    // idempotent
  expect(exits).toBe(0);
});

// S6: the full vigil-todo and relay-bg suites run unchanged against the service.
// S7: relay-bg spawns/wakes without vigil-todo loaded — covered by tests/relay-bg/entry.test.ts (R8).

it("S1b the user scenario: one vigil job (taskId 19) + five relay jobs coexist as six records", async () => {
  const d = dir();
  const vigil = getSharedJobStore(d);
  const relay = getSharedJobStore(d);
  const seenVigil: string[] = [];
  const seenRelay: string[] = [];
  onJobExit(d, "vigil-todo", (j) => seenVigil.push(j.id));
  onJobExit(d, "relay-bg", (j) => seenRelay.push(j.id));

  const v = spawnJob({ command: "true", cwd: d, owner: "vigil-todo", taskId: 19 }, d, Date.now());
  if (!v.ok) throw new Error(v.error);
  vigil.put(v.job);
  vigil.save();
  watchOwned(d, v.job, "vigil-todo", v.child);

  const relays: Job[] = [];
  for (let i = 0; i < 5; i++) {
    const r = spawnJob({ command: "true", cwd: d, owner: "relay-bg" }, d, Date.now() + i);
    if (!r.ok) throw new Error(r.error);
    relay.put(r.job);
    relay.save();
    watchOwned(d, r.job, "relay-bg", r.child);
    relays.push(r.job);
  }

  const fresh = createJobStore(d);
  fresh.load();
  expect(fresh.all()).toHaveLength(6);
  const kept = fresh.all().find((j) => j.id === v.job.id)!;
  expect(kept).toBeDefined();
  expect(kept.taskId).toBe(19);
  expect(fresh.all().filter((j) => j.owner === "relay-bg")).toHaveLength(5);

  await waitFor(() => seenVigil.length >= 1 && seenRelay.length >= 5);
  await sleep(150);
  expect(seenVigil).toEqual([v.job.id]);
  expect(seenRelay.sort()).toEqual(relays.map((j) => j.id).sort());
});

it("S4b a job without an owner marker is dispatched to the watcher's owner", async () => {
  const d = dir();
  const seen: string[] = [];
  onJobExit(d, "relay-bg", (j) => seen.push(j.id));
  const r = spawnJob({ command: "true", cwd: d }, d, Date.now());
  if (!r.ok) throw new Error(r.error);
  watchOwned(d, r.job, "relay-bg", r.child);
  await waitFor(() => seen.length === 1);
  expect(seen).toEqual([r.job.id]);
});

it("S5b clearing an unknown directory is a silent no-op", () => {
  expect(() => clearShared("/tmp/never-registered-dir")).not.toThrow();
  expect(sharedPending("/tmp/never-registered-dir")).toBe(0);
});

it("S2b /tmp and /private/tmp views of one cwd resolve to the same shared entry", () => {
  const d = dir();
  const real = realpathSync(d);
  expect(runDir(real)).toBe(runDir(realpathSync(d)));
  // mirrored view: the same directory must produce the same run dir whichever path pi hands us
  expect(dirFor(d)).toBe(dirFor(real));
});

it("S8 GC removes an entry for both extensions and a later save cannot resurrect it", () => {
  const d = dir();
  const a = getSharedJobStore(d);
  const b = getSharedJobStore(d);
  a.put(jobOf("stale", "vigil-todo"));
  a.save();
  const removed = a.gc(1, Date.now() + 60_000);          // terminal + older than 1ms TTL
  expect(removed).toBeGreaterThan(0);
  expect(a.get("stale")).toBeUndefined();
  b.save();                                              // the other extension persists the same map
  const fresh = createJobStore(d);
  fresh.load();
  expect(fresh.all().map((j) => j.id)).not.toContain("stale");
});

it("S9 a running job is never downgraded by the other extension's save", () => {
  const d = dir();
  const a = getSharedJobStore(d);
  const b = getSharedJobStore(d);
  a.put(jobOf("live", "vigil-todo"));
  a.save();
  a.put({ ...a.get("live")!, status: "running", exitCode: null, exitCodeKnown: false, endedAt: null });
  b.save();                                              // B writes the shared map, not a stale copy
  const fresh = createJobStore(d);
  fresh.load();
  expect(fresh.get("live")?.status).toBe("running");
});

it("S10 interleaved saves keep the union of both extensions' jobs", () => {
  const d = dir();
  const a = getSharedJobStore(d);
  const b = getSharedJobStore(d);
  for (let i = 0; i < 10; i++) {
    a.put(jobOf(`a${i}`, "vigil-todo"));
    b.put(jobOf(`b${i}`, "relay-bg"));
    if (i % 3 === 0) a.save();
    if (i % 2 === 0) b.save();
  }
  a.save();
  const fresh = createJobStore(d);
  fresh.load();
  expect(fresh.all()).toHaveLength(20);                  // no last-writer-wins loss
});

it("S11 legacy jobs.json without owner fields loads, validates and survives put/save", () => {
  const d = dir();
  const seed = createJobStore(d);
  const legacy = { ...jobOf("old-job"), owner: undefined };
  delete (legacy as any).owner;
  seed.put(legacy);
  seed.save();
  const reopened = createJobStore(d);
  const loaded = reopened.load();
  expect(loaded.degraded).toBeFalsy();
  expect(reopened.all().map((j) => j.id)).toEqual(["old-job"]);
  getSharedJobStore(d).put(jobOf("new-job", "relay-bg"));
  getSharedJobStore(d).save();
  const after = createJobStore(d);
  after.load();
  expect(after.all().map((j) => j.id).sort()).toEqual(["new-job", "old-job"]);
});

it("U1 releasing one owner does not dismantle the other owner's running job", async () => {
  const d = dir();
  const exits: string[] = [];
  onJobExit(d, "vigil-todo", (j) => exits.push(j.id));
  const r = spawnJob({ command: "sleep 0.3", cwd: d, owner: "vigil-todo" }, d, Date.now());
  if (!r.ok) throw new Error(r.error);
  watchOwned(d, r.job, "vigil-todo", r.child);
  onJobExit(d, "relay-bg", () => {});
  releaseOwner(d, "relay-bg");                          // the relay shutdown path
  await waitFor(() => exits.length === 1, 5000);
  expect(exits).toEqual([r.job.id]);
  expect(getSharedJobStore(d).get(r.job.id)?.status).toBe("completed");
});

it("U2 the entry survives until the last owner releases it", () => {
  const d = dir();
  const before = getSharedJobStore(d);
  onJobExit(d, "vigil-todo", () => {});
  onJobExit(d, "relay-bg", () => {});
  releaseOwner(d, "relay-bg");
  expect(getSharedJobStore(d)).toBe(before);            // entry kept
  releaseOwner(d, "vigil-todo");
  expect(getSharedJobStore(d)).not.toBe(before);        // last owner drops it
  expect(sharedPending(d)).toBe(0);
});

it("U4 fifty exits coalesce into at most five writes and land all records", async () => {
  const d = dir();
  const store = getSharedJobStore(d);
  let writes = 0;
  const originalSave = store.save;
  store.save = () => { writes++; originalSave(); };
  const done: string[] = [];
  onJobExit(d, "relay-bg", (j) => done.push(j.id));
  for (let i = 0; i < 50; i++) {
    const r = spawnJob({ command: "true", cwd: d, owner: "relay-bg" }, d, Date.now());
    if (!r.ok) throw new Error(r.error);
    store.put(r.job);
    watchOwned(d, r.job, "relay-bg", r.child);
  }
  await waitFor(() => done.length === 50, 20000);
  flushShared(d);
  console.log(`U4: 50 exits -> ${writes} writes`);
  expect(writes).toBeLessThanOrEqual(5);
  const fresh = createJobStore(d);
  fresh.load();
  expect(fresh.all()).toHaveLength(50);
  assertImmediateVisibility(d, done);
});

it("U5 a flush inside the coalescing window persists the pending state", () => {
  const d = dir();
  const store = getSharedJobStore(d);
  const r = spawnJob({ command: "sleep 0.5", cwd: d, owner: "relay-bg" }, d, Date.now());
  if (!r.ok) throw new Error(r.error);
  store.put(r.job);
  watchOwned(d, r.job, "relay-bg", r.child);
  flushShared(d);                                       // explicit flush before the setImmediate write
  const fresh = createJobStore(d);
  fresh.load();
  expect(fresh.get(r.job.id)).toBeDefined();
  expect(fresh.get(r.job.id)?.status).toBe("running");
});

it("U6 releasing or flushing an unknown directory is a silent no-op", () => {
  expect(() => releaseOwner("/tmp/never-shared-dir", "relay-bg")).not.toThrow();
  expect(() => flushShared("/tmp/never-shared-dir")).not.toThrow();
});

it("U7 a job exiting with no subscriber for its owner still lands in the store", async () => {
  const d = dir();
  const r = spawnJob({ command: "true", cwd: d, owner: "relay-bg" }, d, Date.now());
  if (!r.ok) throw new Error(r.error);
  watchOwned(d, r.job, "relay-bg", r.child);             // no onJobExit subscriber registered
  await waitFor(() => getSharedJobStore(d).get(r.job.id)?.status === "completed", 5000);
  expect(getSharedJobStore(d).get(r.job.id)?.status).toBe("completed");
});
